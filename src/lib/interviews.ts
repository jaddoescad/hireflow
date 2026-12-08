import { z } from "zod";

export const interviewTimezone = "America/Toronto";
export const interviewTimezoneLabel = "Eastern time (EST/EDT)";
const interviewTimeFormat = new Intl.DateTimeFormat("en-CA", {
  timeZone: interviewTimezone, weekday: "short", year: "numeric", month: "short", day: "numeric",
  hour: "numeric", minute: "2-digit", timeZoneName: "short",
});
const localDateTimeFormat = new Intl.DateTimeFormat("en-CA", {
  timeZone: interviewTimezone, year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit", hourCycle: "h23",
});

export function interviewInvitationText(session: Pick<Interview, "starts_at" | "ends_at">, meetUrl: string) {
  return [
    `Interview time: ${interviewTimezoneLabel} · ${interviewTimezone}`,
    `Starts: ${interviewTimeFormat.format(new Date(session.starts_at))}`,
    `Ends: ${interviewTimeFormat.format(new Date(session.ends_at))}`, "",
    `Join Google Meet: ${meetUrl}`, "",
    "Join using your invited Google account. If Google asks you to request access, your interviewer will let you in.",
  ].join("\n");
}

export const interviewSchema = z.object({
  id: z.uuid(), version: z.number().int().nonnegative().default(0),
  candidate_id: z.uuid(), title: z.string().trim().min(1).max(160),
  starts_at: z.iso.datetime(), ends_at: z.iso.datetime(),
  interviewer_ids: z.array(z.uuid()).min(1).max(30),
  // Saved on the candidate record so invitations and email matching use the corrected address.
  candidate_email: z.string().trim().toLowerCase().email("Enter a valid candidate email.").max(254),
  allow_another: z.boolean().default(false),
}).refine(value => {
  const duration = Date.parse(value.ends_at) - Date.parse(value.starts_at);
  return duration > 0 && duration <= 12 * 60 * 60 * 1000;
}, "Interviews must last between 1 minute and 12 hours.")
  // Every interview is booked in Eastern time. Pages opened before that change still send the device's zone, which is ignored.
  .transform(value => ({ ...value, timezone: interviewTimezone }));

export type Interview = {
  id: string; company_id: string; candidate_id: string; title: string;
  starts_at: string; ends_at: string; timezone: string; interviewer_ids: string[];
  attendees: { email: string; responseStatus?: string }[]; organizer: string;
  status: "pending" | "scheduled" | "cancelled"; cancel_requested: boolean;
  version: number; synced_version: number; google_event_id: string;
  meet_url: string | null; meet_space: string | null;
  meeting_started_at: string | null; meeting_ended_at: string | null;
  last_error: string | null; synced_at: string | null; updated_by: string | null;
  organizer_notified_version: number; organizer_notification_error: string | null;
};
export function interviewCalendarTitle(title: string, candidate: string) {
  const name = candidate.trim();
  const label = title.trim();
  return !name || label.toLocaleLowerCase() === name.toLocaleLowerCase() ||
    label.toLocaleLowerCase().endsWith(` — ${name.toLocaleLowerCase()}`)
    ? label : `${label} — ${name}`;
}
export function interviewTitleFromCalendar(title: string, candidate: string) {
  const suffix = ` — ${candidate.trim()}`;
  const base = title.toLocaleLowerCase().endsWith(suffix.toLocaleLowerCase()) ? title.slice(0, -suffix.length) : title;
  return (base.trim() || title).slice(0, 160);
}
export type InterviewNotification = Pick<Interview,
  "id" | "company_id" | "version" | "title" | "organizer" | "starts_at" | "ends_at" | "timezone" | "status" | "meet_url" | "organizer_notified_version"
> & { candidate_name: string };
export function interviewNotificationMessage(session: InterviewNotification) {
  const title = interviewCalendarTitle(session.title, session.candidate_name);
  const action = session.status === "cancelled" ? "cancelled" : session.organizer_notified_version ? "updated" : "scheduled";
  return {
    subject: `Interview ${action}: ${title}`,
    text: [
      `Your interview has been ${action}.`, "", title,
      `Candidate: ${session.candidate_name}`,
      `Starts: ${interviewTimeFormat.format(new Date(session.starts_at))}`,
      `Ends: ${interviewTimeFormat.format(new Date(session.ends_at))}`,
      `Time zone: ${interviewTimezoneLabel} · ${interviewTimezone}`, "",
      ...(session.status !== "cancelled" && session.meet_url ? [`Join Google Meet: ${session.meet_url}`, ""] : []),
      "This is your organizer confirmation from HireFlow. Google Calendar handles guest invitations and updates separately.",
    ].join("\n"),
  };
}
export type RecordingState = "scheduled" | "joining" | "waiting" | "recording" | "processing" | "done" | "failed" | "cancelled";
// An interview can have several saved recording parts.
export type Recording = {
  interview_id: string; name: string; fireflies_id?: string | null; has_video?: boolean; transcript?: {speaker_name:string;text:string;start_time:number;end_time:number}[] | null; state: RecordingState; planned_start: string | null; join_at: string | null;
  starts_at: string | null; ends_at: string | null; error: string | null; created_at: string;
  storage_key: string | null; storage_error: string | null;
};
export type GoogleConnection = {
  connected: boolean; available: boolean; account: string | null;
  synced_at: string | null; last_error: string | null;
  instant_updates: boolean; events_error: string | null;
};
export function googleMeetUrl(value: string | undefined | null) {
  if (!value) return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.hostname === "meet.google.com" &&
      /^\/[a-z]{3}-[a-z]{4}-[a-z]{3}$/.test(url.pathname) ? url.origin + url.pathname : null;
  } catch { return null; }
}
export function localDateTime(iso: string) {
  const parts = localDateTimeFormat.formatToParts(new Date(iso));
  const part = (type: Intl.DateTimeFormatPartTypes) => parts.find(p => p.type === type)!.value;
  return `${part("year")}-${part("month")}-${part("day")}T${part("hour")}:${part("minute")}`;
}
export function parseLocalDateTime(value: string) {
  // Resolve Eastern daylight/standard time independently of the device's timezone.
  // The repeated fall-back hour uses its first occurrence, matching native Date behavior.
  for (const offset of ["-04:00", "-05:00"]) {
    const date = new Date(`${value}${offset}`);
    if (Number.isFinite(date.getTime()) && localDateTime(date.toISOString()) === value)
      return date.toISOString();
  }
  throw new Error("This Eastern time does not exist. Choose another time.");
}
export const interviewLengths = [15, 30, 45, 60, 90];
export function localInterviewWindow(day: string, startTime: string, minutes: number) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !/^\d{2}:\d{2}$/.test(startTime) || !Number.isInteger(minutes) || minutes < 1 || minutes > 720)
    throw new Error("Choose a date, start time and length.");
  const starts_at = parseLocalDateTime(`${day}T${startTime}`);
  return { starts_at, ends_at: new Date(Date.parse(starts_at) + minutes * 60000).toISOString() };
}
