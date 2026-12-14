import { z } from "zod";

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const LOCAL_DATETIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/;
const SAFE_RRULE = /^(?:FREQ=(?:DAILY|WEEKLY|MONTHLY|YEARLY))(?:;[A-Z]+=[A-Z0-9,+-]+)*$/;

export const CalendarEventSchema = z.object({
  uid: z
    .string()
    .regex(/^[a-z0-9][a-z0-9-]{3,40}$/)
    .nullable()
    .describe(
      "For 'update' or 'cancel', the exact uid of one of the listed events CalDrop sent recently (e.g. 'caldrop-a1b2c3d4'). Otherwise null.",
    ),
  title: z
    .string()
    .min(1)
    .max(160)
    .describe("Concise calendar event title in the same language as the user's message or image."),
  allDay: z
    .boolean()
    .describe("True for all-day or multi-day date-only events (no specific clock time)."),
  startDate: z
    .string()
    .regex(ISO_DATE)
    .describe("Start calendar date in YYYY-MM-DD format."),
  endDate: z
    .string()
    .regex(ISO_DATE)
    .nullable()
    .describe(
      "For all-day events: inclusive last date (YYYY-MM-DD, same as startDate for a single day). For timed events: end date if it differs from startDate, otherwise null.",
    ),
  startTime: z
    .string()
    .regex(LOCAL_DATETIME)
    .nullable()
    .describe(
      "For timed events (allDay=false): local wall-clock start in YYYY-MM-DDTHH:MM format (no offset/Z). Null when allDay=true.",
    ),
  endTime: z
    .string()
    .regex(LOCAL_DATETIME)
    .nullable()
    .describe(
      "For timed events (allDay=false): local wall-clock end in YYYY-MM-DDTHH:MM format (no offset/Z). If end time wasn't mentioned, default to 60 minutes after startTime. Null when allDay=true.",
    ),
  timezone: z
    .string()
    .min(1)
    .max(64)
    .describe(
      "IANA time zone for this event (e.g. 'America/Los_Angeles', 'Asia/Shanghai', 'UTC'). Use the zone explicitly mentioned in the input, or fall back to the provided default time zone.",
    ),
  location: z
    .string()
    .max(240)
    .nullable()
    .describe("Venue, street address, room, or meeting link if mentioned; otherwise null."),
  description: z
    .string()
    .max(1200)
    .nullable()
    .describe("Useful notes, agenda, booking/confirmation codes, flight numbers, or links; otherwise null."),
  url: z
    .string()
    .max(500)
    .nullable()
    .describe("Event or meeting URL (https://...) if present; otherwise null."),
  reminderMinutes: z
    .number()
    .int()
    .min(0)
    .max(40320)
    .nullable()
    .describe("Minutes before the event to alert (e.g. 15, 30, 60). Default to 15 for timed events, null for all-day events unless asked."),
  rrule: z
    .string()
    .regex(SAFE_RRULE)
    .nullable()
    .describe(
      "Optional RFC 5545 recurrence rule without the 'RRULE:' prefix (e.g. 'FREQ=WEEKLY;BYDAY=TU' or 'FREQ=DAILY;COUNT=5'). Null for non-recurring events.",
    ),
});

export type CalendarEvent = z.infer<typeof CalendarEventSchema>;

export const ExtractionResultSchema = z.object({
  action: z
    .enum(["create", "update", "cancel", "clarify", "chat"])
    .describe(
      "'create' for new event(s); 'update' or 'cancel' for one of the listed events CalDrop sent recently; 'clarify' when the user intends an event but date or time is genuinely ambiguous/missing, or several listed events could match; 'chat' for greetings, help requests, unrelated messages, or changes to an event that isn't listed.",
    ),
  events: z
    .array(CalendarEventSchema)
    .max(12)
    .describe("Extracted event(s). Required non-empty for create/update/cancel; empty for clarify/chat."),
  reply: z
    .string()
    .min(1)
    .max(900)
    .describe(
      "Short, friendly plain-text reply (no markdown asterisks or headers) in the user's language. For create/update/cancel, state what the attached calendar card holds (title, date/time, location). For clarify, ask only for the missing detail. For chat, briefly explain how to use CalDrop.",
    ),
});

export type ExtractionResult = z.infer<typeof ExtractionResultSchema>;
