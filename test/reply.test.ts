import assert from "node:assert/strict";
import test from "node:test";
import { planReply, type ConversationTarget } from "../src/photon.js";

const target = (platform: ConversationTarget["platform"]): ConversationTarget => ({
  platform,
  spaceId: "pho_spc_1",
  agentId: "pho_usr_agent",
  replyToMessageId: "pho_msg_1",
});
const ics = {
  attachmentId: "pho_att_1",
  events: [{ uid: "caldrop-a1b2c3d4", sequence: 0, title: "Coffee with Felix" }],
};

test("iMessage and Telegram get the summary, then the .ics, since their groups hold only attachments", () => {
  for (const platform of ["imessage", "telegram"] as const) {
    assert.deepEqual(planReply(target(platform), "Added. ", ics), [
      {
        content: {
          type: "text",
          format: "plain",
          text: "Added.\n\nRef: caldrop-a1b2c3d4 (v1) - Coffee with Felix",
        },
        idempotencyKey: "reply:pho_msg_1",
      },
      {
        content: { type: "attachment", attachmentId: "pho_att_1" },
        idempotencyKey: "reply-ics:pho_msg_1",
      },
    ]);
  }
});

test("email and SMS carry the summary and the .ics in one message", () => {
  for (const platform of ["email", "sms"] as const) {
    assert.deepEqual(planReply(target(platform), "Added.", ics), [
      {
        content: {
          type: "group",
          parts: [
            {
              type: "text",
              format: "plain",
              text: "Added.\n\nRef: caldrop-a1b2c3d4 (v1) - Coffee with Felix",
            },
            { type: "attachment", attachmentId: "pho_att_1" },
          ],
        },
        idempotencyKey: "reply:pho_msg_1",
      },
    ]);
  }
});

test("a reply without an event is one text message", () => {
  assert.deepEqual(planReply(target("imessage"), " What time? "), [
    {
      content: { type: "text", format: "plain", text: "What time?" },
      idempotencyKey: "reply:pho_msg_1",
    },
  ]);
});
