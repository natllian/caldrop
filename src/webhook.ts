import { verifyWebhook, WebhookVerificationError, type Message } from "@photon-ai/api";

// Channels whose replies can carry the .ics attachment. WhatsApp Business only sends text.
export type SupportedPlatform = "imessage" | "telegram" | "sms" | "email";

const SUPPORTED_PLATFORMS = new Set<string>(["imessage", "telegram", "sms", "email"]);

const MAX_ATTACHMENTS_PER_MESSAGE = 4;

const EMAIL_AUTOREPLY_RE =
  /^(?:auto(?:matic)?[\s-]*reply|out of office|ooo:|vacation reply|delivery status notification|undeliverable|mailer-daemon|\u81ea\u52a8\u56de\u590d)/i;

const NOREPLY_SENDER_RE = /^(?:no-?reply|do-?not-?reply|mailer-daemon|postmaster|bounce)@/i;

export interface InboundMessage {
  messageId: string;
  platform: SupportedPlatform;
  spaceId: string;
  agentId: string;
  senderHandle: string;
  text: string;
  emailSubject?: string;
  attachmentIds: string[];
  receivedAt: string;
}

export type WebhookResult =
  | { status: "rejected" }
  | { status: "ignored" }
  | { status: "accepted"; inbound: InboundMessage };

interface WebhookEnvelope {
  type?: unknown;
  data?: { object?: unknown };
}

export function normalizeHandle(handle: string): string {
  const trimmed = handle.trim().toLowerCase();
  if (trimmed.includes("@")) return trimmed;
  return trimmed.replace(/[^\d+]/g, "");
}

export function isAllowedSender(handle: string, allowed: readonly string[]): boolean {
  if (allowed.length === 0) return true;
  const candidate = normalizeHandle(handle);
  if (!candidate) return false;
  return allowed.some((entry) => normalizeHandle(entry) === candidate);
}

export function readWebhook(
  rawBody: string,
  headers: Headers,
  secret: string,
  allowed: readonly string[],
): WebhookResult {
  try {
    verifyWebhook(rawBody, headers, { secret });
  } catch (error) {
    if (error instanceof WebhookVerificationError) {
      return { status: "rejected" };
    }
    throw error;
  }

  let envelope: WebhookEnvelope;
  try {
    envelope = JSON.parse(rawBody) as WebhookEnvelope;
  } catch {
    return { status: "rejected" };
  }

  if (envelope.type !== "message.received") {
    return { status: "ignored" };
  }

  const inbound = parseInboundMessage(envelope.data?.object as Message | undefined);
  if (!inbound) {
    return { status: "ignored" };
  }

  // Enforce sender allowlist before any inbound side effects (read receipts, downloads, LLM).
  if (!isAllowedSender(inbound.senderHandle, allowed)) {
    return { status: "ignored" };
  }

  return { status: "accepted", inbound };
}

export function parseInboundMessage(message: Message | undefined): InboundMessage | undefined {
  if (!message || message.platform === "UNKNOWN" || !SUPPORTED_PLATFORMS.has(message.platform)) {
    return undefined;
  }
  if (message.status !== "received") {
    return undefined;
  }

  const platform = message.platform as SupportedPlatform;
  const { sentBy, receivedBy, space } = message;

  if (sentBy.platform === "UNKNOWN" || space.platform === "UNKNOWN") {
    return undefined;
  }
  if (sentBy.kind !== "human") {
    return undefined;
  }
  // Answer only a person texting this agent one-to-one, never a group chat.
  if (
    !receivedBy ||
    receivedBy.platform === "UNKNOWN" ||
    receivedBy.kind !== "agent" ||
    receivedBy.id === sentBy.id ||
    space.participantIds.length !== 2
  ) {
    return undefined;
  }

  const extracted = extractContentParts(message.content);

  // Guard against email autoresponders and mailer-daemon loops (email sentBy.kind is always "human").
  if (platform === "email") {
    if (NOREPLY_SENDER_RE.test(sentBy.handle.trim())) {
      return undefined;
    }
    if (extracted.emailSubject && EMAIL_AUTOREPLY_RE.test(extracted.emailSubject.trim())) {
      return undefined;
    }
  }

  if (!extracted.text && !extracted.emailSubject && extracted.attachmentIds.length === 0) {
    return undefined;
  }

  return {
    messageId: message.id,
    platform,
    spaceId: space.id,
    agentId: receivedBy.id,
    senderHandle: sentBy.handle,
    text: extracted.text,
    emailSubject: extracted.emailSubject,
    attachmentIds: extracted.attachmentIds.slice(0, MAX_ATTACHMENTS_PER_MESSAGE),
    receivedAt: message.timestamps.receivedAt,
  };
}

interface ExtractedParts {
  text: string;
  emailSubject?: string;
  attachmentIds: string[];
}

function extractContentParts(content: unknown): ExtractedParts {
  const texts: string[] = [];
  const attachmentIds: string[] = [];
  let emailSubject: string | undefined;

  const visit = (part: unknown): void => {
    if (!part || typeof part !== "object") return;
    const obj = part as Record<string, unknown>;
    const metadata = obj.metadata as Record<string, unknown> | undefined;
    const emailMeta = metadata?.email as Record<string, unknown> | undefined;
    if (!emailSubject && typeof emailMeta?.subject === "string" && emailMeta.subject.trim()) {
      emailSubject = emailMeta.subject.trim();
    }

    switch (obj.type) {
      case "text": {
        if (typeof obj.text === "string" && obj.text.trim()) {
          texts.push(obj.text.trim());
        }
        break;
      }
      case "attachment": {
        if (typeof obj.attachmentId === "string" && obj.attachmentId) {
          attachmentIds.push(obj.attachmentId);
        }
        break;
      }
      case "voice": {
        const voiceMeta = metadata?.voice as Record<string, unknown> | undefined;
        if (typeof voiceMeta?.transcript === "string" && voiceMeta.transcript.trim()) {
          texts.push(voiceMeta.transcript.trim());
        }
        break;
      }
      case "group": {
        if (Array.isArray(obj.parts)) {
          for (const child of obj.parts) {
            visit(child);
          }
        }
        break;
      }
      default:
        break;
    }
  };

  visit(content);
  return {
    text: texts.join("\n\n").trim(),
    emailSubject,
    attachmentIds,
  };
}
