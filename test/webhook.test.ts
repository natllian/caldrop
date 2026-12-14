import assert from "node:assert/strict";
import crypto from "node:crypto";
import test from "node:test";
import { createApp } from "../src/index.js";
import type { PhotonAdapter } from "../src/photon.js";

const TEST_SECRET = `whsec_${Buffer.from("caldrop-test-signing-key-32bytes").toString("base64")}`;

function signWebhook(body: string, secret = TEST_SECRET, id = "msg_test_1"): Record<string, string> {
  const timestamp = String(Math.floor(Date.now() / 1000));
  const rawKey = Buffer.from(secret.replace(/^whsec_/, ""), "base64");
  const sig = crypto
    .createHmac("sha256", rawKey)
    .update(`${id}.${timestamp}.${body}`)
    .digest("base64");
  return {
    "content-type": "application/json",
    "webhook-id": id,
    "webhook-timestamp": timestamp,
    "webhook-signature": `v1,${sig}`,
  };
}

function makeMessageEvent(overrides: Record<string, unknown> = {}) {
  return {
    id: "evt_1",
    type: "message.received",
    data: {
      object: {
        id: "pho_msg_1",
        platform: "imessage",
        projectId: "pho_prj_1",
        status: "received",
        createdAt: "2026-12-14T00:00:00Z",
        updatedAt: "2026-12-14T00:00:00Z",
        deletedAt: null,
        metadata: {},
        timestamps: { receivedAt: "2026-12-14T00:00:00Z" },
        sentBy: {
          id: "pho_usr_human",
          platform: "imessage",
          kind: "human",
          handle: "+14155550100",
          projectId: "pho_prj_1",
          details: {},
          metadata: {},
        },
        receivedBy: {
          id: "pho_usr_agent",
          platform: "imessage",
          kind: "agent",
          handle: "+14155550199",
          projectId: "pho_prj_1",
          details: {},
          metadata: {},
        },
        space: {
          id: "pho_spc_1",
          platform: "imessage",
          kind: "direct",
          name: null,
          participantIds: ["pho_usr_human", "pho_usr_agent"],
          projectId: "pho_prj_1",
          avatar: null,
          background: null,
          details: {},
          metadata: {},
          reads: [],
          createdAt: "2026-12-14T00:00:00Z",
          updatedAt: "2026-12-14T00:00:00Z",
        },
        content: {
          type: "group",
          parts: [
            { type: "text", format: "plain", text: "Add this flyer please" },
            { type: "attachment", attachmentId: "pho_att_flyer_1" },
          ],
        },
        ...overrides,
      },
    },
  };
}

function noopPhoton(): PhotonAdapter {
  return {
    async markRead() {},
    async setTyping() {},
    async downloadImages() {
      return [];
    },
    async fetchRecentHistory() {
      return { turns: [], priorRefs: [] };
    },
    async sendReply() {},
    async sendError() {},
  };
}

test("rejects unsigned webhook with 401 and accepts signed webhook.ping with 204", async () => {
  let scheduled = 0;
  const app = createApp({
    getSecret: () => TEST_SECRET,
    getAllowed: () => [],
    photon: noopPhoton(),
    extract: async () => ({ action: "chat", events: [], reply: "hi" }),
    scheduleBackground: () => {
      scheduled++;
    },
  });

  const unsigned = await app.request("/photon/webhook", {
    method: "POST",
    body: JSON.stringify({ type: "webhook.ping" }),
  });
  assert.equal(unsigned.status, 401);

  const pingBody = JSON.stringify({ type: "webhook.ping", data: {} });
  const pingRes = await app.request("/photon/webhook", {
    method: "POST",
    headers: signWebhook(pingBody),
    body: pingBody,
  });
  assert.equal(pingRes.status, 204);
  assert.equal(scheduled, 0);
});

test("enforces allowlist before scheduling background work and accepts multipart group messages", async () => {
  const pending: Promise<unknown>[] = [];
  let extractedText = "";
  let downloadedIds: readonly string[] = [];

  const photon: PhotonAdapter = {
    ...noopPhoton(),
    async downloadImages(ids) {
      downloadedIds = ids;
      return [{ bytes: new Uint8Array([1, 2, 3]), mediaType: "image/png" }];
    },
  };

  const app = createApp({
    getSecret: () => TEST_SECRET,
    getAllowed: () => ["+1 (415) 555-0100"],
    photon,
    extract: async (input) => {
      extractedText = input.text;
      return { action: "chat", events: [], reply: "ok" };
    },
    scheduleBackground: (task) => {
      pending.push(task);
    },
  });

  // Unauthorized sender must be ignored before any side effects.
  const blockedBody = JSON.stringify(
    makeMessageEvent({
      sentBy: {
        id: "pho_usr_other",
        platform: "imessage",
        kind: "human",
        handle: "+14155559999",
        projectId: "pho_prj_1",
        details: {},
        metadata: {},
      },
    }),
  );
  const blockedRes = await app.request("/photon/webhook", {
    method: "POST",
    headers: signWebhook(blockedBody, TEST_SECRET, "msg_blocked"),
    body: blockedBody,
  });
  assert.equal(blockedRes.status, 204);
  assert.equal(pending.length, 0);

  // Authorized sender with normalized phone match is accepted.
  const okBody = JSON.stringify(makeMessageEvent());
  const okRes = await app.request("/photon/webhook", {
    method: "POST",
    headers: signWebhook(okBody, TEST_SECRET, "msg_ok"),
    body: okBody,
  });
  assert.equal(okRes.status, 204);
  assert.equal(pending.length, 1);
  await Promise.all(pending);
  assert.equal(extractedText, "Add this flyer please");
  assert.deepEqual(downloadedIds, ["pho_att_flyer_1"]);
});

test("ignores agent echoes and email auto-replies", async () => {
  let scheduled = 0;
  const app = createApp({
    getSecret: () => TEST_SECRET,
    getAllowed: () => [],
    photon: noopPhoton(),
    extract: async () => ({ action: "chat", events: [], reply: "ok" }),
    scheduleBackground: () => {
      scheduled++;
    },
  });

  const agentEcho = JSON.stringify(
    makeMessageEvent({
      sentBy: {
        id: "pho_usr_agent",
        platform: "imessage",
        kind: "agent",
        handle: "+14155550199",
        projectId: "pho_prj_1",
        details: {},
        metadata: {},
      },
    }),
  );
  const r1 = await app.request("/photon/webhook", {
    method: "POST",
    headers: signWebhook(agentEcho, TEST_SECRET, "msg_echo"),
    body: agentEcho,
  });
  assert.equal(r1.status, 204);

  const emailAutoReply = JSON.stringify(
    makeMessageEvent({
      platform: "email",
      sentBy: {
        id: "pho_usr_em",
        platform: "email",
        kind: "human",
        handle: "alice@example.com",
        projectId: "pho_prj_1",
        details: {},
        metadata: {},
      },
      receivedBy: {
        id: "pho_usr_agent",
        platform: "email",
        kind: "agent",
        handle: "cal@photon.codes",
        projectId: "pho_prj_1",
        details: {},
        metadata: {},
      },
      space: {
        id: "pho_spc_em",
        platform: "email",
        kind: "direct",
        name: null,
        participantIds: ["pho_usr_em", "pho_usr_agent"],
        projectId: "pho_prj_1",
        avatar: null,
        background: null,
        details: {},
        metadata: {},
        reads: [],
        createdAt: "2026-12-14T00:00:00Z",
        updatedAt: "2026-12-14T00:00:00Z",
      },
      content: {
        type: "text",
        format: "plain",
        text: "I am away until Friday.",
        metadata: { email: { subject: "Out of Office: Team Sync" } },
      },
    }),
  );
  const r2 = await app.request("/photon/webhook", {
    method: "POST",
    headers: signWebhook(emailAutoReply, TEST_SECRET, "msg_ooo"),
    body: emailAutoReply,
  });
  assert.equal(r2.status, 204);
  assert.equal(scheduled, 0);
});

test("answers only one-to-one conversations addressed to the agent, on channels that take the .ics", async () => {
  let scheduled = 0;
  const app = createApp({
    getSecret: () => TEST_SECRET,
    getAllowed: () => [],
    photon: noopPhoton(),
    extract: async () => ({ action: "chat", events: [], reply: "ok" }),
    scheduleBackground: () => {
      scheduled++;
    },
  });
  const deliver = async (id: string, overrides: Record<string, unknown>) => {
    const event = makeMessageEvent(overrides);
    const body = JSON.stringify(event);
    const res = await app.request("/photon/webhook", {
      method: "POST",
      headers: signWebhook(body, TEST_SECRET, id),
      body,
    });
    assert.equal(res.status, 204);
  };
  const direct = makeMessageEvent().data.object;

  await deliver("msg_group", {
    space: { ...direct.space, kind: "group", participantIds: ["pho_usr_human", "pho_usr_agent", "pho_usr_friend"] },
  });
  await deliver("msg_no_receiver", { receivedBy: undefined });
  await deliver("msg_whatsapp", { platform: "whatsapp_business" });
  assert.equal(scheduled, 0);

  await deliver("msg_direct", {});
  assert.equal(scheduled, 1);
});
