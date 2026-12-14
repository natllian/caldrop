import crypto from "node:crypto";
import { tzlib_get_ical_block } from "timezones-ical-library";
import type { CalendarEvent } from "./schema.js";

export interface CompiledEvent {
  uid: string;
  sequence: number;
  status: "CONFIRMED" | "CANCELLED";
  event: CalendarEvent;
}

export interface CompiledCalendar {
  ics: string;
  filename: string;
  events: Array<{
    uid: string;
    sequence: number;
    title: string;
  }>;
}

const CRLF = "\r\n";
const MAX_LINE_OCTETS = 75;

/** Generates a compact, readable UID stem such as "caldrop-9f3c1a2b". */
export function newEventUid(): string {
  return `caldrop-${crypto.randomBytes(4).toString("hex")}`;
}

/** RFC 5545 §3.3.11 TEXT escaping. */
export function escapeIcsText(value: string): string {
  return value
    .replace(/\\/g, "\\\\")
    .replace(/\r\n|\r|\n/g, "\\n")
    .replace(/;/g, "\\;")
    .replace(/,/g, "\\,");
}

/**
 * RFC 5545 §3.1 line folding at 75 UTF-8 octets.
 * Steps by Unicode code points so multi-byte characters (e.g. CJK, emoji) are never split.
 */
export function foldIcsLine(line: string): string {
  if (Buffer.byteLength(line, "utf8") <= MAX_LINE_OCTETS) {
    return line;
  }
  const chunks: string[] = [];
  let current = "";
  let currentBytes = 0;
  let limit = MAX_LINE_OCTETS;

  for (const ch of line) {
    const chBytes = Buffer.byteLength(ch, "utf8");
    if (currentBytes + chBytes > limit && current.length > 0) {
      chunks.push(current);
      current = ch;
      currentBytes = chBytes;
      // Continuation lines start with a single leading space (1 octet).
      limit = MAX_LINE_OCTETS - 1;
    } else {
      current += ch;
      currentBytes += chBytes;
    }
  }
  if (current.length > 0) {
    chunks.push(current);
  }
  return chunks.join(`${CRLF} `);
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

export function formatUtcTimestamp(date: Date): string {
  return (
    `${date.getUTCFullYear()}${pad2(date.getUTCMonth() + 1)}${pad2(date.getUTCDate())}` +
    `T${pad2(date.getUTCHours())}${pad2(date.getUTCMinutes())}${pad2(date.getUTCSeconds())}Z`
  );
}

function parseDateParts(isoDate: string): { year: number; month: number; day: number } {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate);
  if (!match) throw new Error(`Invalid ISO date: ${isoDate}`);
  return {
    year: Number(match[1]),
    month: Number(match[2]),
    day: Number(match[3]),
  };
}

function parseLocalDateTime(localDt: string): {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
} {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(localDt);
  if (!match) throw new Error(`Invalid local datetime: ${localDt}`);
  return {
    year: Number(match[1]),
    month: Number(match[2]),
    day: Number(match[3]),
    hour: Number(match[4]),
    minute: Number(match[5]),
    second: match[6] ? Number(match[6]) : 0,
  };
}

/**
 * Adds whole days to a calendar date (YYYY-MM-DD) using UTC calendar arithmetic,
 * returning YYYYMMDD suitable for VALUE=DATE.
 */
export function addDaysToCompactDate(isoDate: string, days: number): string {
  const { year, month, day } = parseDateParts(isoDate);
  const d = new Date(Date.UTC(year, month - 1, day + days));
  return `${d.getUTCFullYear()}${pad2(d.getUTCMonth() + 1)}${pad2(d.getUTCDate())}`;
}

function getTimeZoneOffsetMs(instant: Date, timeZone: string): number {
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
  const parts = formatter.formatToParts(instant);
  const lookup = (type: Intl.DateTimeFormatPartTypes): number =>
    Number(parts.find((p) => p.type === type)?.value ?? "0");
  const asUtc = Date.UTC(
    lookup("year"),
    lookup("month") - 1,
    lookup("day"),
    lookup("hour"),
    lookup("minute"),
    lookup("second"),
  );
  return asUtc - instant.getTime();
}

/**
 * Converts a wall-clock local date/time in an IANA time zone into its exact UTC Date.
 * Runs two refinement passes so DST transitions resolve accurately.
 */
export function zonedLocalToUtc(localDt: string, timeZone: string): Date {
  const { year, month, day, hour, minute, second } = parseLocalDateTime(localDt);
  const naiveUtcMs = Date.UTC(year, month - 1, day, hour, minute, second);

  let guess = naiveUtcMs;
  for (let i = 0; i < 2; i++) {
    const offsetMs = getTimeZoneOffsetMs(new Date(guess), timeZone);
    guess = naiveUtcMs - offsetMs;
  }
  return new Date(guess);
}

function formatCompactLocal(localDt: string): string {
  const { year, month, day, hour, minute, second } = parseLocalDateTime(localDt);
  return `${year}${pad2(month)}${pad2(day)}T${pad2(hour)}${pad2(minute)}${pad2(second)}`;
}

/**
 * The zone's VTIMEZONE from tzdata, with its daylight-saving rules, and the TZID it
 * defines (aliases such as US/Pacific resolve to their canonical zone).
 */
function vtimezone(timeZone: string): { tzid: string; lines: string[] } {
  const block = tzlib_get_ical_block(timeZone);
  if (!Array.isArray(block) || !block[0] || !block[1]) {
    throw new Error(`No VTIMEZONE for time zone: ${timeZone}`);
  }
  return { tzid: block[1].replace(/^TZID=/, ""), lines: block[0].split(/\r?\n/) };
}

function safeHttpUrl(raw: string | null): string | null {
  if (!raw) return null;
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return parsed.toString();
    }
    return null;
  } catch {
    return null;
  }
}

export function slugifyFilename(title: string, startDate: string): string {
  const ascii = title
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  const stem = ascii || "event";
  return `${stem}-${startDate}.ics`;
}

export function compileCalendar(
  items: readonly CompiledEvent[],
  now: Date = new Date(),
): CompiledCalendar {
  if (items.length === 0) {
    throw new Error("Cannot compile an empty calendar");
  }

  const dtstamp = formatUtcTimestamp(now);
  const lines: string[] = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//CalDrop//Photon Calendar Agent//EN",
    "CALSCALE:GREGORIAN",
    "METHOD:PUBLISH",
  ];

  // Recurring timed events keep local wall-clock time across DST, so they carry a TZID
  // and its VTIMEZONE; one-off events are written in UTC.
  const zones = new Map<string, { tzid: string; lines: string[] }>();
  for (const { event } of items) {
    if (!event.allDay && event.rrule && event.startTime && !zones.has(event.timezone)) {
      zones.set(event.timezone, vtimezone(event.timezone));
    }
  }
  const emittedTzids = new Set<string>();
  for (const zone of zones.values()) {
    if (emittedTzids.has(zone.tzid)) continue;
    emittedTzids.add(zone.tzid);
    lines.push(...zone.lines);
  }

  const summaryEvents: CompiledCalendar["events"] = [];

  for (const item of items) {
    const { uid, sequence, status, event } = item;
    const tz = event.timezone;

    lines.push("BEGIN:VEVENT");
    lines.push(`UID:${uid}@caldrop.photon.codes`);
    lines.push(`DTSTAMP:${dtstamp}`);
    lines.push(`SEQUENCE:${sequence}`);
    lines.push(`STATUS:${status}`);
    lines.push(`SUMMARY:${escapeIcsText(event.title)}`);

    if (event.allDay || !event.startTime) {
      const startCompact = addDaysToCompactDate(event.startDate, 0);
      const inclusiveEnd =
        event.endDate && event.endDate >= event.startDate ? event.endDate : event.startDate;
      // RFC 5545 §3.6.1: DTEND for VALUE=DATE is exclusive (+1 day after inclusive end).
      const exclusiveEndCompact = addDaysToCompactDate(inclusiveEnd, 1);
      lines.push(`DTSTART;VALUE=DATE:${startCompact}`);
      lines.push(`DTEND;VALUE=DATE:${exclusiveEndCompact}`);
    } else if (event.rrule) {
      const { tzid } = zones.get(tz)!;
      const startUtc = zonedLocalToUtc(event.startTime, tz);
      const endLocal =
        event.endTime && zonedLocalToUtc(event.endTime, tz) > startUtc
          ? event.endTime
          : formatLocalInZone(new Date(startUtc.getTime() + 60 * 60_000), tz);
      lines.push(`DTSTART;TZID=${tzid}:${formatCompactLocal(event.startTime)}`);
      lines.push(`DTEND;TZID=${tzid}:${formatCompactLocal(endLocal)}`);
    } else {
      const startUtc = zonedLocalToUtc(event.startTime, tz);
      let endUtc = event.endTime ? zonedLocalToUtc(event.endTime, tz) : new Date(startUtc.getTime() + 60 * 60_000);
      if (endUtc <= startUtc) {
        endUtc = new Date(startUtc.getTime() + 60 * 60_000);
      }
      lines.push(`DTSTART:${formatUtcTimestamp(startUtc)}`);
      lines.push(`DTEND:${formatUtcTimestamp(endUtc)}`);
    }

    if (event.rrule) {
      lines.push(`RRULE:${event.rrule}`);
    }
    if (event.location) {
      lines.push(`LOCATION:${escapeIcsText(event.location)}`);
    }
    if (event.description) {
      lines.push(`DESCRIPTION:${escapeIcsText(event.description)}`);
    }
    const cleanUrl = safeHttpUrl(event.url);
    if (cleanUrl) {
      lines.push(`URL:${cleanUrl}`);
    }

    if (status === "CONFIRMED" && event.reminderMinutes !== null && event.reminderMinutes >= 0) {
      lines.push("BEGIN:VALARM");
      lines.push("ACTION:DISPLAY");
      lines.push(`DESCRIPTION:${escapeIcsText(event.title)}`);
      lines.push(`TRIGGER:-PT${event.reminderMinutes}M`);
      lines.push("END:VALARM");
    }

    lines.push("END:VEVENT");
    summaryEvents.push({ uid, sequence, title: event.title });
  }

  lines.push("END:VCALENDAR");

  const first = items[0]!;
  const filename =
    items.length === 1
      ? slugifyFilename(first.event.title, first.event.startDate)
      : `events-${first.event.startDate}.ics`;

  const ics = lines.map(foldIcsLine).join(CRLF) + CRLF;
  return { ics, filename, events: summaryEvents };
}

function formatLocalInZone(date: Date, timeZone: string): string {
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
  const parts = formatter.formatToParts(date);
  const pick = (type: Intl.DateTimeFormatPartTypes): string =>
    parts.find((p) => p.type === type)?.value ?? "00";
  return `${pick("year")}-${pick("month")}-${pick("day")}T${pick("hour")}:${pick("minute")}:${pick("second")}`;
}
