import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import ts from "typescript";
import * as interviews from "../src/lib/interviews";

test("Google invitations keep the Eastern instant through scheduling, retries, edits and cancellation", async () => {
  const filters: unknown[][] = [];
  let authorEnabled = true;
  const signInEmail = "interviewer-login@example.com";
  const teamEmail = "interviewer-calendar@example.com";
  let rejectCohost = false;
  let recorderRequests = 0;
  const warnings: { status: number; reasons: string[] }[] = [];
  const db = { from(table: string) {
    let selected = "";
    return {
      select(value: string) { selected = value; return this; },
      eq(...args: unknown[]) { filters.push([table, ...args]); return this; },
      in() { return this; },
      async maybeSingle() { return { data: { enabled: authorEnabled } }; },
      async single() { return { data: { name: "Alex Example" } }; },
      then(resolve: (value: unknown) => unknown) {
        return resolve({ data: selected === "user_id" ? [{ user_id: "member" }] : [], error: null });
      },
    };
  }, async rpc(name: string, args: unknown) {
    assert.equal(name, "hf_meet_cohost_emails");
    assert.equal((args as { cid: string }).cid, "company");
    return { data: [{ email: signInEmail }], error: null };
  } };
  const exports: { syncSession?: (...args: unknown[]) => Promise<void> } = {};
  const source = readFileSync(new URL("../src/lib/meet.ts", import.meta.url), "utf8") + "\nexport { syncSession };";
  const modules: Record<string, unknown> = {
    "./supabase/server": { adminDb: () => db }, "./interviews": interviews,
    "./fireflies": { dispatchFireflies: async () => { recorderRequests++; } },
  };
  vm.runInNewContext(ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText, { exports, require: (name: string) => modules[name] || {}, Date, URL, URLSearchParams,
    console: { info() {}, warn(_message: string, { status, reasons }: { status: number; reasons: string[] }) {
      warnings.push({ status, reasons: [...reasons] });
    } } });
  const window = interviews.localInterviewWindow("2026-12-31", "23:45", 45);
  const session = {
    ...window, id: "session", candidate_id: "candidate", title: "Interview", organizer: "organizer@example.com",
    timezone: interviews.interviewTimezone, version: 1, synced_version: 0, updated_by: "member", interviewer_ids: ["member"],
    attendees: [{ email: "alex@example.com" }, { email: teamEmail }], meet_url: null, meet_space: null, google_event_id: "stable-event",
  };
  let event: Record<string, any> | null = null;
  const writes: { method: string; url: string; body: any }[] = [];
  const cohostAssignments: { email: string; role: string }[] = [];
  let memberAssigned = false;
  const google = async (url: string, method = "GET", body?: any) => {
    if (url.includes("/calendar/v3/")) {
      if (method === "GET") {
        if (!event) throw { response: { status: 404 } };
        return event;
      }
      writes.push({ method, url, body });
      event = { ...body, id: "stable-event" };
      return event;
    }
    if (url.endsWith("/spaces") && method === "POST") return { name: "spaces/test", meetingUri: "https://meet.google.com/abc-defg-hij" };
    if (url.includes("/members")) {
      if (method === "GET") return { members: memberAssigned ? [{ email: signInEmail, role: "COHOST" }] : [] };
      cohostAssignments.push({ email: body.email, role: body.role });
      if (rejectCohost) throw { response: { status: 403, data: { error: { details: [{ reason: "ACCESS_TOKEN_SCOPE_INSUFFICIENT" }] } } } };
      memberAssigned = true;
      return {};
    }
    if (url.includes("/conferenceRecords?")) return { conferenceRecords: [] };
    return { config: { accessType: "TRUSTED" } };
  };
  const commits: Record<string, unknown>[] = [];
  const run = (value = session) => exports.syncSession!("company", value, google,
    async (_session: unknown, payload: Record<string, unknown>) => { commits.push(payload); return true; }, Date.now() + 10000);
  rejectCohost = true;
  await run();
  assert.equal(writes.length, 1);
  assert.equal(writes[0].method, "POST");
  assert.match(writes[0].url, /sendUpdates=all$/);
  assert.equal(writes[0].body.start.dateTime, "2027-01-01T04:45:00.000Z");
  assert.equal(writes[0].body.start.timeZone, "America/Toronto");
  assert.equal(writes[0].body.end.dateTime, "2027-01-01T05:30:00.000Z");
  assert.match(writes[0].body.description, /Eastern time \(EST\/EDT\)/);
  assert.match(writes[0].body.description, /11:45 p\.m\. EST/);
  assert.match(writes[0].body.description, /Jan 1, 2027, 12:30 a\.m\. EST/);
  assert.equal(writes[0].body.attendees.map((a: { email: string }) => a.email).join(","), `alex@example.com,${teamEmail}`);
  assert.deepEqual(cohostAssignments, [{ email: signInEmail, role: "COHOST" }]);
  assert.equal(recorderRequests, 1, "Google denying the co-host must not suppress the recorder request");
  assert.ok(commits.some(payload => String(payload.error).includes("Google denied Meet co-host access")));
  assert.deepEqual(warnings, [{ status: 403, reasons: ["ACCESS_TOKEN_SCOPE_INSUFFICIENT"] }]);
  rejectCohost = false;
  await run();
  assert.equal(cohostAssignments.length, 2, "Retry must still assign the co-host");
  assert.equal(writes.length, 1, "Retry must not send a duplicate invitation");
  await run({ ...session, ...interviews.localInterviewWindow("2027-01-01", "15:00", 30), version: 2, synced_version: 1 });
  assert.equal(writes[1].method, "PATCH");
  assert.equal(writes[1].body.start.dateTime, "2027-01-01T20:00:00.000Z");
  assert.match(writes[1].url, /sendUpdates=all$/);
  authorEnabled = false;
  await run({ ...session, version: 3 });
  assert.equal(writes.length, 2, "Disabled authors must not send invitations");
  assert.ok(filters.some(f => f[0] === "hf_members" && f[1] === "company_id" && f[2] === "company"));
  authorEnabled = true;
  await run({ ...session, version: 3, cancel_requested: true } as typeof session);
  assert.equal(writes[2].method, "DELETE");
  assert.match(writes[2].url, /sendUpdates=all$/);
});
