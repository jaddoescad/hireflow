import { dispatchFireflies } from "./fireflies";
import { recorderPresence, type MeetParticipant } from "./recorder-presence";
import "server-only";
import { adminDb } from "./supabase/server";
import { openGmail } from "./gmail-crypto";
import { googleOAuth } from "./google";
import { googleMeetUrl, interviewCalendarTitle, interviewInvitationText, interviewTimezone, interviewTitleFromCalendar, type Interview } from "./interviews";
import { notifyInterviewOrganizer } from "./interview-notifications";

const eventsApi = "https://workspaceevents.googleapis.com/v1";
export const meetEventTypes = [
  "google.workspace.meet.conference.v2.started",
  "google.workspace.meet.conference.v2.ended",
];
// Workspace colleagues enter directly; Google also trusts invited guests. Other guests still ask to join.
const roomConfig = {
  accessType: "TRUSTED", entryPointAccess: "ALL", moderation: "ON",
  moderationRestrictions: {
    chatRestriction: "NO_RESTRICTION", reactionRestriction: "NO_RESTRICTION",
    presentRestriction: "NO_RESTRICTION", defaultJoinAsViewerType: "OFF",
  },
};
type Method = "GET" | "POST" | "PATCH" | "DELETE";
export function googleApi(credentials: string) {
  const client = googleOAuth(credentials);
  return async <T = unknown>(url: string, method: Method = "GET", data?: unknown) =>
    (await client.request<T>({ url, method, data, timeout: 15000, retry: false })).data;
}
type Google = ReturnType<typeof googleApi>;
type Connection = {
  company_id: string; organizer: string; google_user: string | null; credentials: string;
  generation: string; lease_id: string; events_subscription: string | null; events_expire_at: string | null;
};
type GoogleEvent = {
  id: string; status?: string; summary?: string; hangoutLink?: string;
  start?: { dateTime?: string }; end?: { dateTime?: string };
  attendees?: { email?: string; responseStatus?: string; resource?: boolean }[];
  extendedProperties?: { private?: Record<string,string> };
  conferenceData?: { createRequest?: { status?: { statusCode?: string } } };
};
type Page<K extends string, T> = { [key in K]?: T[] } & { nextPageToken?: string };
function httpStatus(error: unknown) {
  return (error as { response?: { status?: number } })?.response?.status;
}
function authFailure(error: unknown) {
  return httpStatus(error) === 401 || String((error as Error)?.message).includes("invalid_grant");
}
// A problem with a specific explanation for the team.
class SyncProblem extends Error {}
export function meetError(error: unknown) {
  if (error instanceof SyncProblem) return error.message;
  const code = httpStatus(error);
  if (authFailure(error)) return "Google authorization expired. An admin needs to reconnect Google in Integrations.";
  if (code === 403) return "Google denied access. Check Calendar and Meet API permissions, organizer access, and Workspace settings.";
  if (code === 429) return "Google is busy. HireFlow will retry automatically.";
  return "Google sync failed. HireFlow will retry; existing sessions and recordings are preserved.";
}
async function pages<K extends string, T>(google: Google, url: string, key: K, deadline: number) {
  const items: T[] = [];
  let token: string | undefined;
  do {
    if (Date.now() > deadline) throw new Error("Sync deadline");
    const page: Page<K, T> = await google(url + (url.includes("?") ? "&" : "?") +
      new URLSearchParams({ pageSize: "100", ...(token ? { pageToken: token } : {}) }));
    items.push(...(page[key] || []));
    token = page.nextPageToken;
  } while (token);
  return items;
}

type Options = { budget?: number; renewEvents?: boolean };
export async function syncMeet(company: string, actor: string | null = null, sessionId?: string, options: Options = {}) {
  const db = adminDb();
  const claim = await db.rpc("hf_meet_claim", { cid: company, actor });
  if (claim.error) throw new Error("Could not start Google sync.");
  const state = claim.data.state as "ready" | "busy" | "disconnected" | "reauthorize";
  if (state !== "ready") return { synced: 0, state, error: null };
  const connection = claim.data as Connection;
  const commit = async (session: Interview | null, payload: Record<string,unknown>) => {
    const result = await db.rpc("hf_meet_commit", {
      cid: company, generation_id: connection.generation, worker: connection.lease_id,
      sid: session?.id || null, revision: session?.version || 0, payload,
    });
    if (result.error) throw new Error("Google connection changed during sync.");
    return result.data as boolean;
  };
  let synced = 0;
  let failure: string | null = null;
  const deadline = Date.now() + Math.min(options.budget ?? 180000, 180000);
  try {
    const google = googleApi(connection.credentials);
    await renewEvents(connection, google, commit, !!options.renewEvents);
    const done: string[] = [];
    while (Date.now() < deadline) {
      if (sessionId && done.length) break;
      const result = sessionId
        ? await db.from("hf_interviews").select("*").eq("company_id", company)
          .eq("organizer", connection.organizer).eq("id", sessionId)
        : await db.rpc("hf_meet_due", { cid: company, address: connection.organizer, skip: done, max_rows: 10 });
      if (result.error) throw result.error;
      const sessions = result.data as Interview[];
      if (!sessions.length) break;
      for (const session of sessions) {
        if (Date.now() > deadline) break;
        done.push(session.id);
        try {
          await syncSession(company, session, google, commit, deadline);
          if (Date.now() < deadline) await notifyInterviewOrganizer(company, connection.generation, connection.lease_id, session.id, session.version);
          synced++;
        }
        catch (e) {
          if (authFailure(e)) throw e;
          failure = meetError(e);
          await commit(session, { error: failure });
        }
      }
    }
  } catch (e) { failure = meetError(e); }
  finally {
    try { await commit(null, { release: failure }); } catch { /* A newer connection owns the lease. */ }
  }
  return { synced, state, error: failure };
}

async function syncSession(company: string, session: Interview, google: Google,
  commit: (session: Interview | null, payload: Record<string,unknown>) => Promise<boolean>, deadline: number) {
  const db = adminDb();
  const pending = session.version !== session.synced_version;
  // A queued change is not authority to act after its author or interviewers lose access.
  if (pending) {
    const author = session.updated_by ? await db.from("hf_members").select("enabled")
      .eq("company_id", company).eq("user_id", session.updated_by).maybeSingle() : null;
    if (!author || author.error || !author.data?.enabled) {
      await commit(session, { error: "The user who scheduled this change no longer has access. An enabled member must edit the session." });
      return;
    }
    if (!session.cancel_requested) {
      const members = await db.from("hf_members").select("user_id").eq("company_id", company)
        .in("user_id", session.interviewer_ids).eq("enabled", true);
      if (members.error || members.data.length !== session.interviewer_ids.length) {
        await commit(session, { error: "An interviewer is no longer enabled. Edit the session to select current team members." });
        return;
      }
    }
  }
  const base = `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(session.organizer)}/events`;
  const eventUrl = `${base}/${session.google_event_id}`;
  let event: GoogleEvent | null = null;
  try { event = await google<GoogleEvent>(eventUrl); }
  catch (e) { if (![404, 410].includes(httpStatus(e) || 0)) throw e; }

  if (session.cancel_requested || event?.status === "cancelled") {
    if (session.cancel_requested && event && event.status !== "cancelled") {
      try { await google(eventUrl + "?sendUpdates=all", "DELETE"); }
      catch (e) { if (![404, 410].includes(httpStatus(e) || 0)) throw e; }
    }
    const facts = await observe(session.meet_space, google, deadline);
    await commit(session, { sync: { status: "cancelled" }, observed: facts?.saved });
    return;
  }
  if (!event && session.synced_version > 0) {
    await commit(session, { error: "The Google Calendar event is missing from the organizer's calendar. Check the connected account, or cancel and reschedule." });
    return;
  }
  const known = new Map((event?.attendees || []).map(a => [a.email?.toLowerCase(), a.responseStatus]));
  const candidate = await db.from("hf_candidates").select("name").eq("company_id", company)
    .eq("id", session.candidate_id).single();
  if (candidate.error) throw new Error("Could not load interview candidate.");
  const calendarTitle = interviewCalendarTitle(session.title, candidate.data.name);
  // Interviews scheduled before HireFlow created its own rooms keep Calendar's Meet link, which lets invited
  // guests straight in. A Meet link added later in Calendar does not replace HireFlow's room.
  const legacy = !!event?.hangoutLink && (!session.meet_space || googleMeetUrl(event.hangoutLink) === session.meet_url);
  let space = session.meet_space;
  let meetUrl = legacy ? googleMeetUrl(event!.hangoutLink) : session.meet_url;
  if (!legacy && !space) {
    let room: { name: string; meetingUri?: string };
    try { room = await google<{ name: string; meetingUri?: string }>("https://meet.googleapis.com/v2/spaces", "POST", { config: roomConfig }); }
    catch (e) {
      if (httpStatus(e) === 403 && !authFailure(e))
        throw new SyncProblem("Google did not let HireFlow create the Meet room. An admin needs to reconnect Google in Integrations.");
      throw e;
    }
    meetUrl = googleMeetUrl(room.meetingUri);
    if (!meetUrl) throw new Error("Google returned an unexpected Meet link.");
    space = room.name;
    // Saved before the invitation goes out so a retry reuses this room. A newer edit is handled by its own sync.
    if (!(await commit(session, { space: { name: space, meet_url: meetUrl } }))) return;
  }
  if (!legacy && space) {
    const room = await google<{ config?: { accessType?: string } }>(`https://meet.googleapis.com/v2/${space}`);
    if (room.config?.accessType !== roomConfig.accessType)
      await google(`https://meet.googleapis.com/v2/${space}?updateMask=config.accessType`, "PATCH", {
        config: { accessType: roomConfig.accessType },
      });
  }
  const body = {
    summary: calendarTitle,
    ...(meetUrl ? { ...(!legacy ? { location: meetUrl } : {}), description: interviewInvitationText(session, meetUrl) } : {}),
    start: { dateTime: session.starts_at, timeZone: interviewTimezone },
    end: { dateTime: session.ends_at, timeZone: interviewTimezone },
    attendees: session.attendees.map(a => ({ email: a.email, responseStatus: known.get(a.email) || a.responseStatus || "needsAction" })),
    guestsCanModify: false, guestsCanInviteOthers: false,
    extendedProperties: { private: { hireflow_session: session.id, hireflow_company: company, hireflow_revision: String(session.version), hireflow_candidate_title: "1" } },
  };
  if (!event) {
    try {
      event = await google<GoogleEvent>(base + "?sendUpdates=all", "POST", { ...body, id: session.google_event_id });
    } catch (e) {
      if (httpStatus(e) !== 409) throw e;
      event = await google<GoogleEvent>(eventUrl);
    }
  } else if (pending && event.extendedProperties?.private?.hireflow_revision !== String(session.version)) {
    event = await google<GoogleEvent>(eventUrl + "?sendUpdates=all", "PATCH", body);
  } else if (!pending && !event.extendedProperties?.private?.hireflow_candidate_title && Date.parse(session.ends_at) > Date.now()) {
    // Add names to existing upcoming events once, without sending another guest invitation.
    // Preserve any title edited directly in Google Calendar.
    const title = interviewCalendarTitle(event.summary || session.title, candidate.data.name);
    event = await google<GoogleEvent>(eventUrl + "?sendUpdates=none", "PATCH", {
      summary: title,
      extendedProperties: { private: { ...event.extendedProperties?.private, hireflow_candidate_title: "1" } },
    });
  }
  if (legacy && !meetUrl) {
    const failed = event.conferenceData?.createRequest?.status?.statusCode === "failure";
    await commit(session, { error: failed
      ? "Google could not create the Meet link. Check the organizer's Meet access and reconnect."
      : "Google is preparing the Meet link. It will appear after the next sync." });
    return;
  }
  if (legacy && !space && meetUrl) {
    try { space = (await google<{ name: string }>(`https://meet.googleapis.com/v2/spaces/${meetUrl.split("/").pop()}`)).name; }
    catch (e) { if (authFailure(e)) throw e; }
  }
  const attendees = (event.attendees || []).filter(a => a.email && !a.resource)
    .map(a => ({ email: a.email!.toLowerCase(), responseStatus: a.responseStatus || "needsAction" }));
  const facts = await observe(space, google, deadline);
  const fresh = await commit(session, {
    sync: { status: "scheduled", meet_url: meetUrl, meet_space: space,
      title: event.summary === calendarTitle ? session.title : event.summary ? interviewTitleFromCalendar(event.summary, candidate.data.name) : undefined,
      attendees: attendees.length ? attendees : undefined,
      starts_at: event.start?.dateTime, ends_at: event.end?.dateTime },
    observed: facts?.saved,
  });
  if (!fresh || !space) return;
  // Calendar updates can change Meet roles. Sync them independently of recorder dispatch.
  const [recording, hosts] = await Promise.allSettled([
    dispatchFireflies(company, session.id, facts?.presence?.humans.length ? facts.live! : "scheduled", facts?.presence),
    syncCohosts(company, session, space, google, deadline),
  ]);
  const hostProblem = hosts.status === "rejected" ? cohostError(hosts.reason) : hosts.value;
  if (recording.status === "rejected") throw recording.reason;
  if (hostProblem) await commit(session, { error: hostProblem });
}

function cohostError(error: unknown) {
  const status = httpStatus(error);
  const details = (error as { response?: { data?: { error?: { details?: { reason?: string }[] } } } })?.response?.data?.error?.details;
  const reasons = Array.isArray(details) ? details.map(d => d?.reason)
    .filter(reason => typeof reason === "string" && /^[A-Z][A-Z0-9_]{0,79}$/.test(reason)) : [];
  if (status) console.warn("Google Meet co-host request failed", { status, reasons });
  if (authFailure(error)) return meetError(error);
  if (status === 400) return "Google could not make an enabled team member a Meet co-host. Check that their HireFlow sign-in email belongs to a Google account.";
  if (status === 403) return "Google denied Meet co-host access. Check the organizer's Google Workspace plan and Meet permissions.";
  return "HireFlow could not sync Meet co-hosts. It will retry automatically.";
}

// Enabled company members become co-hosts so any internal member can admit the candidate.
// Returns a problem to show when Google refuses someone.
async function syncCohosts(company: string, session: Interview, space: string, google: Google, deadline: number) {
  const { data, error } = await adminDb().rpc("hf_meet_cohost_emails", { cid: company });
  if (error) throw new Error("Could not load verified company sign-in emails.");
  const wanted = new Set((data as { email: string }[]).map(m => m.email).filter(email => email !== session.organizer));
  const members = await pages<"members", { name: string; email?: string; role?: string }>(google, `https://meet.googleapis.com/v2/${space}/members`, "members", deadline);
  for (const member of members)
    if (!member.email || !wanted.has(member.email.toLowerCase())) await google(`https://meet.googleapis.com/v2/${member.name}`, "DELETE");
  const current = new Map(members.map(m => [m.email?.toLowerCase(), m]));
  let problem: string | null = null;
  for (const email of wanted) {
    const member = current.get(email);
    if (member?.role === "COHOST") continue;
    try {
      if (member) await google(`https://meet.googleapis.com/v2/${member.name}?updateMask=role`, "PATCH", { role: "COHOST" });
      else await google(`https://meet.googleapis.com/v2/${space}/members`, "POST", { email, role: "COHOST" });
      console.info("Google Meet co-host assigned");
    }
    catch (e) {
      if (httpStatus(e) !== 400 || authFailure(e)) throw e;
      problem = cohostError(e);
    }
  }
  return problem;
}

// Conference records expire after 30 days, so start and end times are saved as soon as they are seen.
// A failed check is omitted and retried on the next sync instead of blocking scheduling updates.
async function observe(space: string | null, google: Google, deadline: number) {
  if (!space) return undefined;
  try { return await meetingFacts(space, google, deadline); }
  catch (e) { if (authFailure(e)) throw e; return undefined; }
}
async function meetingFacts(space: string, google: Google, deadline: number) {
  const conferences = await pages<"conferenceRecords", { name: string; startTime?: string; endTime?: string }>(
    google, `https://meet.googleapis.com/v2/conferenceRecords?${new URLSearchParams({ filter: `space.name = "${space}"` })}`,
    "conferenceRecords", deadline);
  if (!conferences.length) return undefined;
  const starts = conferences.map(c => c.startTime).filter(Boolean).sort();
  const liveSince = conferences.filter(c => !c.endTime).map(c => c.startTime || new Date().toISOString()).sort().at(-1);
  const live = conferences.filter(c => !c.endTime).sort((a,b)=>(b.startTime||"").localeCompare(a.startTime||""))[0]?.name;
  let presence;
  if (live) {
    const all = await pages<"participants", MeetParticipant>(google,
      `https://meet.googleapis.com/v2/${live}/participants`, "participants", deadline);
    const current = await pages<"participants", MeetParticipant>(google,
      `https://meet.googleapis.com/v2/${live}/participants?${new URLSearchParams({filter: "latest_end_time IS NULL"})}`, "participants", deadline);
    const people = recorderPresence(all).humans;
    presence = { ...recorderPresence(current), firstHumanAt: people.map(p=>p.earliestStartTime).filter((t): t is string=>!!t).sort()[0] || null };
  }
  return {
    live, presence,
    saved: { started_at: starts[0] || null, ended_at: liveSince ? null : conferences.map(c => c.endTime!).sort().at(-1) },
  };
}

// Workspace Events push meeting start and end; the scheduled sync remains the recovery path.
async function renewEvents(connection: Connection, google: Google,
  commit: (session: Interview | null, payload: Record<string,unknown>) => Promise<boolean>, force: boolean) {
  const topic = process.env.MEET_EVENTS_TOPIC;
  if (!topic || !connection.google_user) return;
  const expires = connection.events_expire_at ? Date.parse(connection.events_expire_at) : 0;
  if (!force && connection.events_subscription && expires - Date.now() > 2 * 86400000) return;
  const target = `//cloudidentity.googleapis.com/users/${connection.google_user}`;
  type Subscription = { name: string; state?: string; expireTime?: string; eventTypes?: string[]; notificationEndpoint?: { pubsubTopic?: string } };
  try {
    let current: Subscription | null = null;
    if (connection.events_subscription) {
      try { current = await google<Subscription>(`${eventsApi}/${connection.events_subscription}`); }
      catch (e) { if (httpStatus(e) !== 404) throw e; }
    }
    // Subscriptions made for earlier event types are replaced.
    if (current && [...(current.eventTypes || [])].sort().join() !== [...meetEventTypes].sort().join()) {
      await google(`${eventsApi}/${current.name}`, "DELETE");
      current = null;
    }
    if (current?.state === "SUSPENDED") await google(`${eventsApi}/${current.name}:reactivate`, "POST", {});
    else if (current) await google(`${eventsApi}/${current.name}?updateMask=ttl`, "PATCH", { ttl: "0s" });
    else {
      try {
        await google(`${eventsApi}/subscriptions`, "POST", {
          targetResource: target, eventTypes: meetEventTypes,
          notificationEndpoint: { pubsubTopic: topic }, payloadOptions: { includeResource: false },
        });
      } catch (e) { if (httpStatus(e) !== 409) throw e; }
    }
    // Subscription changes are long-running operations; read the current state back.
    const filter = `event_types:"${meetEventTypes[0]}" AND target_resource="${target}"`;
    const list = await google<{ subscriptions?: Subscription[] }>(`${eventsApi}/subscriptions?${new URLSearchParams({ filter })}`);
    const found = list.subscriptions?.find(s => s.notificationEndpoint?.pubsubTopic === topic);
    await commit(null, { events: {
      subscription: found?.name || null, expire_at: found?.expireTime || null,
      error: found ? null : "Google is still creating the instant-update subscription.",
    } });
  } catch (e) {
    if (authFailure(e)) throw e;
    await commit(null, { events: { error: "Instant updates are unavailable, so HireFlow checks Google every minute. " + meetError(e) } });
  }
}

// Maps a Workspace event to its interview and syncs that session. Returns true when Google should redeliver.
export async function handleMeetEvent(subscription: string, type: string, data: { conferenceRecord?: { name?: string } }) {
  const db = adminDb();
  const { data: connections, error } = await db.from("hf_meet_connections")
    .select("company_id,google:hf_google_connections!inner(credentials)")
    .eq("events_subscription", subscription).not("google.credentials", "is", null);
  if (error) throw new Error("Could not load Google connections.");
  let retry = false;
  for (const connection of connections) {
    if (type.startsWith("google.workspace.events.subscription.")) {
      const result = await syncMeet(connection.company_id, null, undefined, { budget: 50000, renewEvents: true });
      retry = result.state === "busy" || !!result.error || retry;
      continue;
    }
    const conference = (data.conferenceRecord?.name || "").match(/^conferenceRecords\/[^/]+/)?.[0];
    if (!conference) continue;
    // One-to-one embed: PostgREST returns the connection row as an object.
    const { credentials } = connection.google as unknown as { credentials: string };
    const record = await googleApi(credentials)<{ space?: string }>(`https://meet.googleapis.com/v2/${conference}`);
    const session = await db.from("hf_interviews").select("id").eq("company_id", connection.company_id)
      .eq("meet_space", record.space || "").limit(1).maybeSingle();
    if (session.error) throw new Error("Could not locate the interview.");
    if (!session.data) continue;
    const result = await syncMeet(connection.company_id, null, session.data.id, { budget: 50000 });
    retry = result.state === "busy" || !!result.error || retry;
  }
  return retry;
}

// Removes the event subscription and revokes the grant unless another connection still uses this Google account.
export async function releaseGoogle(credentials: string, account: string, subscription: string | null) {
  const db = adminDb();
  const google = googleApi(credentials);
  if (subscription) {
    try { await google(`${eventsApi}/${subscription}`, "DELETE"); } catch { /* Expires within seven days. */ }
  }
  const others = await db.from("hf_google_connections").select("company_id", { count: "exact", head: true })
    .eq("account", account).not("credentials", "is", null);
  if (others.error || others.count) return;
  try { await googleOAuth().revokeToken(openGmail<{ refresh_token: string }>(credentials).refresh_token); }
  catch { /* Already revoked. */ }
}
