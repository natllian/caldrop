import assert from "node:assert/strict";
import test from "node:test";
import {
  compileCalendar,
  escapeIcsText,
  foldIcsLine,
  slugifyFilename,
  zonedLocalToUtc,
} from "../src/ics.js";
import type { CalendarEvent } from "../src/schema.js";

function baseEvent(overrides: Partial<CalendarEvent> = {}): CalendarEvent {
  return {
    uid: null,
    title: "Coffee with Felix",
    allDay: false,
    startDate: "2026-12-17",
    endDate: null,
    startTime: "2026-12-17T15:00",
    endTime: "2026-12-17T16:00",
    timezone: "America/Los_Angeles",
    location: "Blue Bottle, Mint Plaza",
    description: "Review CalDrop template; test iOS .ics card\nBring laptop",
    url: "https://photon.codes",
    reminderMinutes: 15,
    rrule: null,
    ...overrides,
  };
}

test("compiles timed event in America/Los_Angeles to exact UTC timestamps", () => {
  const now = new Date("2026-12-14T00:00:00Z");
  const result = compileCalendar(
    [{ uid: "caldrop-11223344", sequence: 0, status: "CONFIRMED", event: baseEvent() }],
    now,
  );

  assert.equal(result.filename, "coffee-with-felix-2026-12-17.ics");
  assert.ok(result.ics.endsWith("\r\n"));
  assert.ok(result.ics.includes("UID:caldrop-11223344@caldrop.photon.codes\r\n"));
  // December in America/Los_Angeles is PST (UTC-8): 15:00 PST == 23:00Z.
  assert.ok(result.ics.includes("DTSTART:20261217T230000Z\r\n"));
  assert.ok(result.ics.includes("DTEND:20261218T000000Z\r\n"));
  assert.ok(result.ics.includes("LOCATION:Blue Bottle\\, Mint Plaza\r\n"));
  assert.ok(result.ics.includes("TRIGGER:-PT15M\r\n"));
  assert.ok(result.ics.includes("URL:https://photon.codes/\r\n"));
});

test("compiles all-day single-day and multi-day events with RFC 5545 exclusive DTEND", () => {
  const single = compileCalendar([
    {
      uid: "caldrop-aaaa0001",
      sequence: 0,
      status: "CONFIRMED",
      event: baseEvent({
        title: "Christmas Day",
        allDay: true,
        startDate: "2026-12-25",
        endDate: "2026-12-25",
        startTime: null,
        endTime: null,
        reminderMinutes: null,
      }),
    },
  ]);

  assert.ok(single.ics.includes("DTSTART;VALUE=DATE:20261225\r\n"));
  assert.ok(single.ics.includes("DTEND;VALUE=DATE:20261226\r\n"));
  assert.ok(!single.ics.includes("BEGIN:VALARM"));

  const multi = compileCalendar([
    {
      uid: "caldrop-aaaa0002",
      sequence: 0,
      status: "CONFIRMED",
      event: baseEvent({
        title: "Tokyo Trip",
        allDay: true,
        startDate: "2026-12-20",
        endDate: "2026-12-22",
        startTime: null,
        endTime: null,
      }),
    },
  ]);

  assert.ok(multi.ics.includes("DTSTART;VALUE=DATE:20261220\r\n"));
  assert.ok(multi.ics.includes("DTEND;VALUE=DATE:20261223\r\n"));
});

test("compiles recurring event with VTIMEZONE and TZID", () => {
  const result = compileCalendar([
    {
      uid: "caldrop-bbbb0001",
      sequence: 0,
      status: "CONFIRMED",
      event: baseEvent({
        title: "Engineering Standup",
        timezone: "Asia/Shanghai",
        startDate: "2026-12-15",
        startTime: "2026-12-15T10:00",
        endTime: "2026-12-15T10:30",
        rrule: "FREQ=WEEKLY;BYDAY=TU,TH",
      }),
    },
  ]);

  assert.ok(result.ics.includes("BEGIN:VTIMEZONE\r\nTZID:Asia/Shanghai\r\n"));
  assert.ok(result.ics.includes("TZOFFSETTO:+0800\r\n"));
  assert.ok(result.ics.includes("DTSTART;TZID=Asia/Shanghai:20261215T100000\r\n"));
  assert.ok(result.ics.includes("DTEND;TZID=Asia/Shanghai:20261215T103000\r\n"));
  assert.ok(result.ics.includes("RRULE:FREQ=WEEKLY;BYDAY=TU,TH\r\n"));
});

test("recurring events carry the zone's daylight-saving rules so they keep local time", () => {
  const result = compileCalendar([
    {
      uid: "caldrop-bbbb0002",
      sequence: 0,
      status: "CONFIRMED",
      event: baseEvent({
        title: "Weekly Standup",
        timezone: "America/Los_Angeles",
        startDate: "2027-01-04",
        startTime: "2027-01-04T09:00",
        endTime: "2027-01-04T09:30",
        rrule: "FREQ=WEEKLY;BYDAY=MO",
      }),
    },
  ]);

  // PST -0800 until the second Sunday of March, then PDT -0700 until the first Sunday of November.
  assert.match(
    result.ics,
    /BEGIN:DAYLIGHT\r\n(?:[^\r\n]*\r\n)*?TZOFFSETFROM:-0800\r\nTZOFFSETTO:-0700\r\n(?:[^\r\n]*\r\n)*?RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=2SU\r\n/,
  );
  assert.match(
    result.ics,
    /BEGIN:STANDARD\r\n(?:[^\r\n]*\r\n)*?TZOFFSETFROM:-0700\r\nTZOFFSETTO:-0800\r\n(?:[^\r\n]*\r\n)*?RRULE:FREQ=YEARLY;BYMONTH=11;BYDAY=1SU\r\n/,
  );
  assert.ok(result.ics.includes("DTSTART;TZID=America/Los_Angeles:20270104T090000\r\n"));
});

test("an aliased zone uses the same TZID in DTSTART and its VTIMEZONE", () => {
  const result = compileCalendar([
    {
      uid: "caldrop-bbbb0003",
      sequence: 0,
      status: "CONFIRMED",
      event: baseEvent({
        timezone: "US/Pacific",
        startTime: "2026-12-17T15:00",
        endTime: "2026-12-17T16:00",
        rrule: "FREQ=DAILY;COUNT=3",
      }),
    },
  ]);

  assert.ok(result.ics.includes("TZID:America/Los_Angeles\r\n"));
  assert.ok(result.ics.includes("DTSTART;TZID=America/Los_Angeles:20261217T150000\r\n"));
  assert.equal(result.ics.match(/BEGIN:VTIMEZONE/g)?.length, 1);
});

test("folds long multi-byte UTF-8 and emoji lines at <= 75 octets without splitting characters", () => {
  // 3-byte CJK code points and 4-byte emoji code points via escapes to verify UTF-8 octet folding.
  const multiByteTitle =
    "\u6771\u4eac".repeat(12) + " Launch Mixer \u{1F389}\u{1F4C5} " + "\u6771\u4eac".repeat(12);
  const longLine = "SUMMARY:" + escapeIcsText(multiByteTitle);
  const folded = foldIcsLine(longLine);
  const physicalLines = folded.split("\r\n");

  assert.ok(physicalLines.length >= 2);
  for (const part of physicalLines) {
    assert.ok(
      Buffer.byteLength(part, "utf8") <= 75,
      `Line exceeded 75 bytes (${Buffer.byteLength(part, "utf8")}): ${part}`,
    );
  }

  // RFC 5545 unfolding removes CRLF + single space and must recover the exact original string.
  const unfolded = folded.replace(/\r\n /g, "");
  assert.equal(unfolded, longLine);
});

test("drops unsafe URL schemes and omits VALARM on cancelled events", () => {
  const result = compileCalendar([
    {
      uid: "caldrop-cccc0001",
      sequence: 2,
      status: "CANCELLED",
      event: baseEvent({
        url: "javascript:alert(1)",
        reminderMinutes: 15,
      }),
    },
  ]);

  assert.ok(result.ics.includes("SEQUENCE:2\r\n"));
  assert.ok(result.ics.includes("STATUS:CANCELLED\r\n"));
  assert.ok(!result.ics.includes("javascript:"));
  assert.ok(!result.ics.includes("BEGIN:VALARM"));
});

test("handles multi-event bundles and non-ASCII filenames safely", () => {
  const result = compileCalendar([
    {
      uid: "caldrop-dddd0001",
      sequence: 0,
      status: "CONFIRMED",
      event: baseEvent({ title: "Outbound Flight SFO -> NRT", startDate: "2026-12-20" }),
    },
    {
      uid: "caldrop-dddd0002",
      sequence: 0,
      status: "CONFIRMED",
      event: baseEvent({ title: "Return Flight NRT -> SFO", startDate: "2026-12-27" }),
    },
  ]);

  assert.equal(result.filename, "events-2026-12-20.ics");
  assert.equal(result.events.length, 2);
  assert.equal(result.ics.match(/BEGIN:VEVENT/g)?.length, 2);
  assert.equal(slugifyFilename("\u6771\u4eac\u30c7\u30a3\u30ca\u30fc", "2026-12-18"), "event-2026-12-18.ics");
});

test("zonedLocalToUtc handles summer DST in America/Los_Angeles (UTC-7)", () => {
  const summer = zonedLocalToUtc("2026-07-15T09:30", "America/Los_Angeles");
  assert.equal(summer.toISOString(), "2026-07-15T16:30:00.000Z");
});
