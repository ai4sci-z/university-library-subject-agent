import assert from "node:assert/strict";
import { test } from "node:test";
import { eventCalendar } from "../src/lib/event-calendar.ts";

const event = {
  id: 71, title: "Academic event", startsAt: new Date("2030-09-10T01:30:05Z"),
  endsAt: new Date("2030-09-10T04:30:06Z"), createdAt: new Date("2026-09-19T02:00:00Z"),
  location: "Main hall", description: "Shared research", changeNotice: null,
  officialUrl: "https://example.edu/events/71"
};
const revision = { sequence: 42, modifiedAt: new Date("2026-09-19T03:00:00Z") };
const unfold = (content: string) => content.replace(/\r\n /g, "");

test("calendar contains UTC instants, stable identity and monotonic revision without invented attendee data", () => {
  const first = eventCalendar(event, revision);
  const next = eventCalendar({ ...event, startsAt: new Date("2030-09-11T01:30:05Z") }, { ...revision, sequence: 43 });
  assert.equal(first.filename, "academic-event-71.ics");
  assert.equal(first.mimeType, "text/calendar;charset=utf-8");
  assert.match(first.content, /DTSTART:20300910T013005Z\r\nDTEND:20300910T043006Z/);
  assert.match(first.content, /SEQUENCE:42\r\nDTSTAMP:20260919T030000Z/);
  assert.equal(first.content.match(/UID:[^\r]+/)?.[0], next.content.match(/UID:[^\r]+/)?.[0]);
  assert.match(next.content, /SEQUENCE:43/);
  assert.doesNotMatch(first.content, /ATTENDEE|ORGANIZER|VALARM|METHOD:/);
  assert.ok(first.content.endsWith("END:VCALENDAR\r\n"));
  assert.doesNotMatch(first.content, /(?<!\r)\n/);
});

test("calendar escapes text injection and folds Chinese and astral characters by UTF-8 bytes", () => {
  const title = "学术交流😀".repeat(60) + "\r\nATTENDEE:intruder;A,B\\C";
  const { content } = eventCalendar({ ...event, title, changeNotice: "地点变更\n请核对" }, revision);
  for (const line of content.split("\r\n")) assert.ok(Buffer.byteLength(line) <= 75);
  assert.doesNotMatch(content, /\r\nATTENDEE:/);
  assert.equal(unfold(content).split("\r\n").filter(line => line.startsWith("SUMMARY:")).length, 1);
  assert.match(unfold(content), /\\nATTENDEE:intruder\\;A\\,B\\\\C/);
  assert.ok(unfold(content).includes("学术交流😀".repeat(60)));
  assert.doesNotMatch(content, /\ufffd/);
});

test("calendar does not invent an end time or export malformed or credential-bearing links", () => {
  for (const endsAt of [null, event.startsAt, new Date("2030-01-01")]) {
    assert.doesNotMatch(eventCalendar({ ...event, endsAt }, revision).content, /DTEND:/);
  }
  for (const officialUrl of ["javascript:alert(1)", "http://example.edu", "https://user:pass@example.edu", "bad", "https://example.edu\r\nX:1"]) {
    assert.doesNotMatch(eventCalendar({ ...event, officialUrl }, revision).content, /\r\nURL:/);
  }
});

test("calendar rejects invalid identity and timestamps", () => {
  assert.throws(() => eventCalendar({ ...event, id: -1 }, revision));
  assert.throws(() => eventCalendar({ ...event, startsAt: new Date("invalid") }, revision));
  assert.throws(() => eventCalendar(event, { ...revision, sequence: -1 }));
});
