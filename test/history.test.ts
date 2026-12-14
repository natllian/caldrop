import assert from "node:assert/strict";
import test from "node:test";
import { HISTORY_MESSAGES, readHistory, type HistoryMessage } from "../src/photon.js";

function text(id: string, from: "user" | "agent", body: string): HistoryMessage {
  return {
    id,
    platform: "imessage",
    sentBy: { platform: "imessage", kind: from === "agent" ? "agent" : "human" },
    content: { type: "text", format: "plain", text: body },
  };
}

function icsFile(id: string): HistoryMessage {
  return {
    id,
    platform: "imessage",
    sentBy: { platform: "imessage", kind: "agent" },
    content: { type: "attachment", attachmentId: "pho_att_1" },
  };
}

test("an event CalDrop sent in the last 20 messages can change, and one sent before them can't", () => {
  // Newest first, as Photon lists them; .ics files and photos count as messages too.
  const messages = [
    text("pho_msg_now", "user", "cancel the coffee"),
    ...Array.from({ length: HISTORY_MESSAGES - 1 }, (_, i) => icsFile(`pho_msg_f${i}`)),
    text("pho_msg_in", "agent", "Added.\n\nRef: caldrop-aaaa1111 (v2) - Coffee with Felix"),
    text("pho_msg_out", "agent", "Added.\n\nRef: caldrop-bbbb2222 (v1) - Dentist"),
  ];

  const { turns, priorRefs } = readHistory(messages, "pho_msg_now");

  assert.deepEqual(priorRefs, [{ uid: "caldrop-aaaa1111", sequence: 1, title: "Coffee with Felix" }]);
  assert.deepEqual(turns.map((turn) => turn.role), ["assistant"]);
});

test("a long reply is shortened for the model, and its events still count", () => {
  const long = `${"x".repeat(1_500)}\n\nRef: caldrop-cccc3333 (v1) - Team offsite`;
  const { turns, priorRefs } = readHistory(
    [
      text("pho_msg_now", "user", "move the offsite to Friday"),
      { platform: "UNKNOWN" },
      text("pho_msg_2", "agent", long),
      text("pho_msg_1", "user", "Team offsite next Thursday"),
    ],
    "pho_msg_now",
  );

  assert.deepEqual(turns.map((turn) => turn.role), ["user", "assistant"]);
  assert.ok(turns[1]!.text.length <= 1_001);
  assert.ok(!turns[1]!.text.includes("Ref:"));
  assert.deepEqual(priorRefs.map((ref) => ref.uid), ["caldrop-cccc3333"]);
});
