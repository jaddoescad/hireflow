import test from "node:test";
import assert from "node:assert/strict";
import { googleMeetUrl, interviewCalendarTitle, interviewInvitationText, interviewNotificationMessage, interviewTitleFromCalendar, interviewSchema, interviewTimezone, localDateTime, localInterviewWindow, parseLocalDateTime, type InterviewNotification } from "../src/lib/interviews";
test("calendar titles include candidate names without accumulating suffixes", () => {
  assert.equal(interviewCalendarTitle("Interview", "Alex Example"), "Interview — Alex Example");
  assert.equal(interviewCalendarTitle("Interview — Alex Example", "alex example"), "Interview — Alex Example");
  assert.equal(interviewCalendarTitle("Alex Example", "Alex Example"), "Alex Example");
  assert.equal(interviewTitleFromCalendar("Technical round — Alex Example", "Alex Example"), "Technical round");
  assert.equal(interviewTitleFromCalendar("Custom calendar title", "Alex Example"), "Custom calendar title");
  assert.equal(interviewTitleFromCalendar("Interview — A. (Example)", "A. (Example)"), "Interview");
  assert.equal(interviewTitleFromCalendar("X".repeat(200), "Alex"), "X".repeat(160));
});
test("organizer confirmations distinguish scheduling, updates and cancellation with explicit time zones", () => {
  const session: InterviewNotification = {
    id: crypto.randomUUID(), company_id: crypto.randomUUID(), version: 1, title: "Interview", candidate_name: "Alex Example",
    organizer: "organizer@example.com", starts_at: "2026-09-25T03:45:00Z", ends_at: "2026-09-25T04:15:00Z",
    timezone: "America/Toronto", status: "scheduled", meet_url: "https://meet.google.com/abc-defg-hij", organizer_notified_version: 0,
  };
  const scheduled = interviewNotificationMessage(session);
  assert.equal(scheduled.subject, "Interview scheduled: Interview — Alex Example");
  assert.match(scheduled.text, /Sep 25, 2026/);
  assert.match(scheduled.text, /Sep 24, 2026/);
  assert.match(scheduled.text, /11:45 p\.m\. EDT/);
  assert.match(scheduled.text, /Time zone: Eastern time \(EST\/EDT\) · America\/Toronto/);
  assert.match(scheduled.text, /Join Google Meet: https:\/\/meet.google.com\/abc-defg-hij/);
  assert.match(interviewNotificationMessage({ ...session, organizer_notified_version: 1, version: 2 }).subject, /^Interview updated:/);
  const cancelled = interviewNotificationMessage({ ...session, status: "cancelled" });
  assert.match(cancelled.subject, /^Interview cancelled:/);
  assert.doesNotMatch(cancelled.text, /Join Google Meet/);
});
test("only canonical Google Meet links are accepted", () => {
  assert.equal(googleMeetUrl("https://meet.google.com/abc-defg-hij?authuser=0"), "https://meet.google.com/abc-defg-hij");
  assert.equal(googleMeetUrl("http://meet.google.com/abc-defg-hij"), null);
  assert.equal(googleMeetUrl("https://meet.google.com.example.com/abc-defg-hij"), null);
  assert.equal(googleMeetUrl("https://meet.google.com/lookup/abc"), null);
});
test("interviews need a bounded duration, an interviewer and a candidate email", () => {
  const base = { id: crypto.randomUUID(), candidate_id: crypto.randomUUID(), title: "Interview",
    starts_at: "2026-09-22T15:00:00.000Z", ends_at: "2026-09-22T15:30:00.000Z", interviewer_ids: [crypto.randomUUID()], candidate_email: " Alex@Example.com " };
  assert.equal(interviewSchema.parse(base).version, 0);
  assert.equal(interviewSchema.parse(base).candidate_email, "alex@example.com");
  assert.equal(interviewSchema.parse(base).allow_another, false);
  assert.throws(() => interviewSchema.parse({ ...base, candidate_email: "not-an-email" }));
  assert.throws(() => interviewSchema.parse({ ...base, ends_at: base.starts_at }));
  assert.throws(() => interviewSchema.parse({ ...base, ends_at: "2026-09-23T04:00:00.000Z" }));
  assert.throws(() => interviewSchema.parse({ ...base, interviewer_ids: [] }));
  assert.equal(interviewSchema.parse(base).timezone, interviewTimezone);
  // A page opened before Eastern-only booking still sends the device's zone; the save goes through in Eastern time.
  assert.equal(interviewSchema.parse({ ...base, timezone: "America/New_York" }).timezone, interviewTimezone);
  assert.equal(interviewSchema.parse({ ...base, timezone: "Mars/Base" }).timezone, interviewTimezone);
});
test("interview end times come from the start and length", () => {
  const sameDay = localInterviewWindow("2026-09-22", "09:00", 45);
  assert.equal(Date.parse(sameDay.ends_at) - Date.parse(sameDay.starts_at), 45 * 60000);
  const overnight = localInterviewWindow("2026-09-22", "23:30", 45);
  assert.equal(localDateTime(overnight.ends_at), "2026-09-23T00:15");
  assert.throws(() => localInterviewWindow("2026-09-22", "09:00", 0));
  assert.throws(() => localInterviewWindow("2026-09-22", "", 30));
});
test("Eastern booking, editing and invitation times stay fixed across device timezones and DST", () => {
  const previous = process.env.TZ;
  try {
    for (const zone of ["UTC", "Africa/Algiers", "America/Toronto", "America/Los_Angeles", "Asia/Kolkata", "Pacific/Kiritimati"]) {
      process.env.TZ = zone;
      for (const [day, utcHour] of [["2026-01-15", "07"], ["2026-07-15", "06"], ["2026-03-09", "06"], ["2026-11-02", "07"]]) {
        const window = localInterviewWindow(day, "02:30", 45);
        assert.equal(window.starts_at, `${day}T${utcHour}:30:00.000Z`, zone);
        assert.equal(localDateTime(window.starts_at), `${day}T02:30`, zone);
        assert.equal(localDateTime(window.ends_at), `${day}T03:15`, zone);
      }
      const window = localInterviewWindow("2026-12-31", "23:45", 45);
      assert.equal(localDateTime(window.ends_at), "2027-01-01T00:30", zone);
      assert.equal(localDateTime("2026-05-01T03:30:00Z"), "2026-04-30T23:30", zone);
      assert.equal(parseLocalDateTime("2026-05-01T00:00"), "2026-05-01T04:00:00.000Z", zone);
      const text = interviewInvitationText(localInterviewWindow("2026-10-22", "15:00", 30), "https://meet.google.com/abc-defg-hij");
      assert.match(text, /Eastern time \(EST\/EDT\) · America\/Toronto/);
      assert.match(text, /3:00 p\.m\. EDT/);
      assert.match(text, /3:30 p\.m\. EDT/);
    }
  } finally {
    if (previous === undefined) delete process.env.TZ; else process.env.TZ = previous;
  }
});
test("invalid dates, times and lengths cannot be silently normalized", () => {
  for (const day of ["2026-02-29", "2026-04-31", "2026-13-01"])
    assert.throws(() => localInterviewWindow(day, "09:00", 30));
  assert.equal(localDateTime(localInterviewWindow("2028-02-29", "00:00", 30).starts_at), "2028-02-29T00:00");
  for (const time of ["24:00", "12:60", "9:00"])
    assert.throws(() => localInterviewWindow("2026-10-22", time, 30));
  for (const minutes of [NaN, Infinity, 0.5, -1, 721])
    assert.throws(() => localInterviewWindow("2026-10-22", "09:00", minutes));
});

test("Eastern daylight-saving gaps are rejected and the repeated hour resolves consistently", () => {
  assert.throws(() => localInterviewWindow("2026-03-08", "02:30", 30));
  assert.equal(localInterviewWindow("2026-11-01", "01:30", 30).starts_at, "2026-11-01T05:30:00.000Z");
});
