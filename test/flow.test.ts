import assert from "node:assert/strict";
import test from "node:test";
import { handleInboundMessage, resetRateLimiter } from "../src/handler.js";
import type { CompiledCalendar } from "../src/ics.js";
import { extractPriorRefs, formatRefFooter, type PhotonAdapter } from "../src/photon.js";
import type { InboundMessage } from "../src/webhook.js";

function sampleInbound(overrides: Partial<InboundMessage> = {}): InboundMessage {
  return {
    messageId: "pho_msg_100",
    platform: "imessage",
    spaceId: "pho_spc_100",
    agentId: "pho_usr_agent",
    senderHandle: "+14155550100",
    text: "Coffee with Felix tomorrow at 3pm at Blue Bottle",
    attachmentIds: [],
    receivedAt: "2026-12-14T00:00:00Z",
    ...overrides,
  };
}

test("creates .ics on first turn and reuses UID with bumped SEQUENCE on follow-up update", async () => {
  resetRateLimiter();

  const typingStates: boolean[] = [];
  let readCount = 0;
  let sentCalendar: CompiledCalendar | undefined;
  let lastAssistantText = "";

  const photon: PhotonAdapter = {
    async markRead() {
      readCount++;
    },
    async setTyping(_target, active) {
      typingStates.push(active);
    },
    async downloadImages() {
      return [];
    },
    async fetchRecentHistory() {
      if (!lastAssistantText) return { turns: [], priorRefs: [] };
      const turns = [
        { role: "user" as const, text: "Coffee with Felix tomorrow at 3pm" },
        { role: "assistant" as const, text: lastAssistantText },
      ];
      return { turns, priorRefs: extractPriorRefs(turns) };
    },
    async sendError() {},
    async sendReply(_target, text, calendar) {
      sentCalendar = calendar;
      lastAssistantText = calendar ? `${text}\n\n${formatRefFooter(calendar.events)}` : text;
    },
  };

  // Turn 1: create
  const out1 = await handleInboundMessage(sampleInbound(), {
    photon,
    now: () => new Date("2026-12-14T18:00:00Z"),
    extract: async () => ({
      action: "create",
      reply: "Got it — Coffee with Felix on Tue Dec 15, 3:00–4:00 PM PST at Blue Bottle.",
      events: [
        {
          uid: null,
          title: "Coffee with Felix",
          allDay: false,
          startDate: "2026-12-15",
          endDate: null,
          startTime: "2026-12-15T15:00",
          endTime: "2026-12-15T16:00",
          timezone: "America/Los_Angeles",
          location: "Blue Bottle",
          description: null,
          url: null,
          reminderMinutes: 15,
          rrule: null,
        },
      ],
    }),
  });

  assert.equal(readCount, 1);
  assert.deepEqual(typingStates, [true, false]);
  assert.equal(out1?.action, "create");
  assert.ok(sentCalendar);
  const createdUid = sentCalendar.events[0]!.uid;
  assert.equal(sentCalendar.events[0]!.sequence, 0);
  assert.ok(lastAssistantText.includes(`Ref: ${createdUid} (v1)`));

  // Turn 2: follow-up edit ("move it to 4pm")
  let seenRefUid: string | undefined;
  const out2 = await handleInboundMessage(
    sampleInbound({ messageId: "pho_msg_101", text: "Actually move it to 4pm" }),
    {
      photon,
      now: () => new Date("2026-12-14T18:05:00Z"),
      extract: async (input) => {
        seenRefUid = input.priorRefs[0]?.uid;
        return {
          action: "update",
          reply: "Updated to 4:00–5:00 PM PST. Tap the card to update your calendar.",
          events: [
            {
              uid: seenRefUid ?? null,
              title: "Coffee with Felix",
              allDay: false,
              startDate: "2026-12-15",
              endDate: null,
              startTime: "2026-12-15T16:00",
              endTime: "2026-12-15T17:00",
              timezone: "America/Los_Angeles",
              location: "Blue Bottle",
              description: null,
              url: null,
              reminderMinutes: 15,
              rrule: null,
            },
          ],
        };
      },
    },
  );

  assert.equal(seenRefUid, createdUid);
  assert.equal(out2?.action, "update");
  assert.equal(sentCalendar?.events[0]!.uid, createdUid);
  assert.equal(sentCalendar?.events[0]!.sequence, 1);
  assert.ok(sentCalendar?.ics.includes("SEQUENCE:1\r\n"));
});

test("sends clarifying question without .ics when date or time is missing", async () => {
  resetRateLimiter();
  let sentCalendar: CompiledCalendar | undefined = undefined;
  let sentText = "";

  const photon: PhotonAdapter = {
    async markRead() {},
    async setTyping() {},
    async downloadImages() {
      return [];
    },
    async fetchRecentHistory() {
      return { turns: [], priorRefs: [] };
    },
    async sendReply(_target, text, calendar) {
      sentText = text;
      sentCalendar = calendar;
    },
    async sendError() {},
  };

  const out = await handleInboundMessage(
    sampleInbound({ spaceId: "pho_spc_200", text: "Set up a meeting with Felix tomorrow" }),
    {
      photon,
      extract: async () => ({
        action: "clarify",
        events: [],
        reply: "What time tomorrow should I schedule the meeting with Felix?",
      }),
    },
  );

  assert.equal(out?.action, "clarify");
  assert.equal(sentCalendar, undefined);
  assert.ok(sentText.includes("What time tomorrow"));
});

test("returns helpful reply without calling LLM when only an unsupported attachment is sent", async () => {
  resetRateLimiter();
  let llmCalled = false;
  let sentText = "";

  const photon: PhotonAdapter = {
    async markRead() {},
    async setTyping() {},
    async downloadImages() {
      return [];
    },
    async fetchRecentHistory() {
      return { turns: [], priorRefs: [] };
    },
    async sendReply(_target, text) {
      sentText = text;
    },
    async sendError() {},
  };

  await handleInboundMessage(
    sampleInbound({
      spaceId: "pho_spc_300",
      text: "",
      attachmentIds: ["pho_att_pdf_1"],
    }),
    {
      photon,
      extract: async () => {
        llmCalled = true;
        return { action: "chat", events: [], reply: "unused" };
      },
    },
  );

  assert.equal(llmCalled, false);
  assert.ok(sentText.includes("photo or screenshot"));
});

function recordingPhoton(record: { replies: string[]; errors: string[]; calendars: CompiledCalendar[] }, priorText = ""): PhotonAdapter {
  return {
    async markRead() {},
    async setTyping() {},
    async downloadImages() {
      return [];
    },
    async fetchRecentHistory() {
      if (!priorText) return { turns: [], priorRefs: [] };
      const turns = [{ role: "assistant" as const, text: priorText }];
      return { turns, priorRefs: extractPriorRefs(turns) };
    },
    async sendReply(_target, text, calendar) {
      record.replies.push(text);
      if (calendar) record.calendars.push(calendar);
    },
    async sendError(_target, text) {
      record.errors.push(text);
    },
  };
}

function sampleEvent(overrides: Record<string, unknown> = {}) {
  return {
    uid: null,
    title: "Coffee with Felix",
    allDay: false,
    startDate: "2026-12-15",
    endDate: null,
    startTime: "2026-12-15T15:00",
    endTime: "2026-12-15T16:00",
    timezone: "America/Los_Angeles",
    location: null,
    description: null,
    url: null,
    reminderMinutes: 15,
    rrule: null,
    ...overrides,
  };
}

test("tells the person when handling fails, through sendError rather than the reply", async () => {
  resetRateLimiter();
  const record = { replies: [] as string[], errors: [] as string[], calendars: [] as CompiledCalendar[] };

  await handleInboundMessage(sampleInbound({ spaceId: "pho_spc_400" }), {
    photon: recordingPhoton(record),
    extract: async () => {
      throw new Error("model unavailable");
    },
  });

  assert.deepEqual(record.replies, []);
  assert.equal(record.errors.length, 1);
  assert.ok(record.errors[0]!.startsWith("Sorry"));
});

test("changes only events CalDrop sent recently, and for any other says so and sends no .ics", async () => {
  resetRateLimiter();
  const record = { replies: [] as string[], errors: [] as string[], calendars: [] as CompiledCalendar[] };
  const photon = recordingPhoton(record, "Added.\n\nRef: caldrop-a1b2c3d4 (v2) - Coffee with Felix");

  await handleInboundMessage(sampleInbound({ spaceId: "pho_spc_500", text: "cancel it" }), {
    photon,
    extract: async () => ({
      action: "cancel",
      reply: "Cancelled.",
      events: [sampleEvent({ uid: "caldrop-a1b2c3d4" })],
    }),
  });
  assert.equal(record.calendars.length, 1);
  assert.deepEqual(record.calendars[0]!.events, [
    { uid: "caldrop-a1b2c3d4", sequence: 2, title: "Coffee with Felix" },
  ]);
  assert.ok(record.calendars[0]!.ics.includes("STATUS:CANCELLED\r\n"));

  await handleInboundMessage(
    sampleInbound({ messageId: "pho_msg_501", spaceId: "pho_spc_500", text: "cancel the dentist" }),
    {
      photon,
      extract: async () => ({
        action: "cancel",
        reply: "I couldn't find that event.",
        events: [sampleEvent({ uid: "caldrop-ffffffff", title: "Dentist" })],
      }),
    },
  );
  assert.equal(record.calendars.length, 1);
  assert.match(record.replies.at(-1)!, /last 20 messages/);

  const out = await handleInboundMessage(
    sampleInbound({ messageId: "pho_msg_502", spaceId: "pho_spc_500", text: "move the dentist to 4pm" }),
    {
      photon,
      extract: async () => ({
        action: "update",
        reply: "Moved to 4pm.",
        events: [sampleEvent({ title: "Dentist" })],
      }),
    },
  );
  assert.equal(out?.action, "chat");
  assert.equal(record.calendars.length, 1);
  assert.match(record.replies.at(-1)!, /last 20 messages/);
});

test("model time zones resolve to IANA zones, and unknown ones to the default zone, not UTC", async () => {
  resetRateLimiter();
  const record = { replies: [] as string[], errors: [] as string[], calendars: [] as CompiledCalendar[] };

  await handleInboundMessage(sampleInbound({ spaceId: "pho_spc_600" }), {
    photon: recordingPhoton(record),
    defaultTimezone: "Asia/Shanghai",
    extract: async () => ({
      action: "create",
      reply: "Added.",
      events: [
        sampleEvent({ timezone: "Pacific Time" }),
        sampleEvent({ timezone: "JST", rrule: "FREQ=WEEKLY;BYDAY=TU" }),
      ],
    }),
  });

  const { ics } = record.calendars[0]!;
  // 15:00 in Asia/Shanghai (UTC+8) is 07:00Z.
  assert.ok(ics.includes("DTSTART:20261215T070000Z\r\n"));
  assert.ok(ics.includes("DTSTART;TZID=Asia/Tokyo:20261215T150000\r\n"));
  assert.ok(ics.includes("BEGIN:VTIMEZONE\r\nTZID:Asia/Tokyo\r\n"));
});
