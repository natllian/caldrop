import { ApiError, Photon, type SendContent } from "@photon-ai/api";
import { heifToJpeg } from "heif2jpeg";
import { photonSettings } from "./env.js";
import type { CompiledCalendar } from "./ics.js";
import type { SupportedPlatform } from "./webhook.js";

const PHOTON_VERSION = "2026-07-01";
const MAX_IMAGE_BYTES = 10 * 1024 * 1024; // 10 MiB safety cap
/**
 * CalDrop's whole memory is the chat's last few messages: the model reads them, and the
 * events it can update or cancel are the ones it sent among them.
 */
export const HISTORY_MESSAGES = 20;
const MAX_TURN_CHARS = 1_000;

// Image types vision models read as they are.
const MODEL_IMAGE_TYPES = new Set(["image/jpeg", "image/png", "image/webp", "image/gif"]);
// iPhone camera photos arrive as HEIC, which models don't read, so they are converted to JPEG.
const HEIF_IMAGE_TYPES = new Set(["image/heic", "image/heif"]);

export interface ConversationTarget {
  platform: SupportedPlatform;
  spaceId: string;
  agentId: string;
  replyToMessageId: string;
}

export interface DownloadedImage {
  bytes: Uint8Array;
  mediaType: string;
  filename?: string;
}

export interface HistoryTurn {
  role: "user" | "assistant";
  text: string;
}

export interface PriorEventRef {
  uid: string;
  sequence: number;
  title?: string;
}

export interface PhotonAdapter {
  markRead(target: ConversationTarget): Promise<void>;
  setTyping(target: ConversationTarget, active: boolean): Promise<void>;
  downloadImages(attachmentIds: readonly string[]): Promise<DownloadedImage[]>;
  fetchRecentHistory(
    target: ConversationTarget,
  ): Promise<{ turns: HistoryTurn[]; priorRefs: PriorEventRef[] }>;
  /** Sends the reply, with the .ics when there is one, as {@link planReply} lays it out. */
  sendReply(
    target: ConversationTarget,
    text: string,
    calendar?: CompiledCalendar,
  ): Promise<void>;
  /** Tells the person their message failed, under its own idempotency key so a reply attempt can't swallow it. */
  sendError(target: ConversationTarget, text: string): Promise<void>;
}

const REF_LINE_RE = /\bRef:\s*(caldrop-[a-z0-9]{4,32})\s*\(v(\d+)\)(?:\s*[-–—]\s*(.+))?/gi;

export function formatRefFooter(events: CompiledCalendar["events"]): string {
  return events
    .map((ev) => `Ref: ${ev.uid} (v${ev.sequence + 1}) - ${ev.title}`)
    .join("\n");
}

export interface PlannedSend {
  content: SendContent;
  idempotencyKey: string;
}

function plainText(text: string): SendContent {
  return { type: "text", format: "plain", text: text.trim() };
}

/**
 * The messages a reply goes out as. Email and SMS carry the summary and the .ics in one
 * message; an iMessage or Telegram group holds only attachments, so there the summary
 * goes first and the .ics follows under its own idempotency key.
 */
export function planReply(
  target: ConversationTarget,
  text: string,
  ics?: { attachmentId: string; events: CompiledCalendar["events"] },
): PlannedSend[] {
  const replyKey = `reply:${target.replyToMessageId}`;
  if (!ics) return [{ content: plainText(text), idempotencyKey: replyKey }];

  const summary = `${text.trim()}\n\n${formatRefFooter(ics.events)}`;
  if (target.platform === "email" || target.platform === "sms") {
    return [
      {
        content: {
          type: "group",
          parts: [
            { type: "text", format: "plain", text: summary },
            { type: "attachment", attachmentId: ics.attachmentId },
          ],
        },
        idempotencyKey: replyKey,
      },
    ];
  }
  return [
    { content: plainText(summary), idempotencyKey: replyKey },
    {
      content: { type: "attachment", attachmentId: ics.attachmentId },
      idempotencyKey: `reply-ics:${target.replyToMessageId}`,
    },
  ];
}

/** The fields of a listed Message that history needs; one of a platform this SDK doesn't know has none. */
export type HistoryMessage =
  | { platform: "UNKNOWN" }
  | { id: string; platform: string; sentBy: { platform: string; kind?: string }; content: unknown };

/**
 * Reads the {@link HISTORY_MESSAGES} messages before the current one, newest first as
 * Photon lists them. Every CalDrop reply among them counts for its event refs, even when
 * the model sees it shortened.
 */
export function readHistory(
  messages: readonly HistoryMessage[],
  currentMessageId: string,
): { turns: HistoryTurn[]; priorRefs: PriorEventRef[] } {
  const turns: HistoryTurn[] = [];
  const recent = messages.filter((m) => !("id" in m) || m.id !== currentMessageId).slice(0, HISTORY_MESSAGES);
  for (const msg of recent) {
    if (!("content" in msg)) continue;
    const text = extractMessageText(msg.content);
    if (!text) continue;
    const role = msg.sentBy.platform !== "UNKNOWN" && msg.sentBy.kind === "agent" ? "assistant" : "user";
    turns.push({ role, text });
  }
  turns.reverse();
  return {
    turns: turns.map((turn) =>
      turn.text.length > MAX_TURN_CHARS ? { ...turn, text: `${turn.text.slice(0, MAX_TURN_CHARS)}…` } : turn,
    ),
    priorRefs: extractPriorRefs(turns),
  };
}

export function extractPriorRefs(turns: readonly HistoryTurn[]): PriorEventRef[] {
  const byUid = new Map<string, PriorEventRef>();
  for (const turn of turns) {
    if (turn.role !== "assistant") continue;
    for (const match of turn.text.matchAll(REF_LINE_RE)) {
      const uid = match[1]!;
      const version = Number(match[2]);
      const sequence = Number.isFinite(version) && version >= 1 ? version - 1 : 0;
      const title = match[3]?.trim() || undefined;
      const existing = byUid.get(uid);
      if (!existing || sequence >= existing.sequence) {
        byUid.set(uid, { uid, sequence, title });
      }
    }
  }
  return [...byUid.values()];
}

function mediaTypeOf(contentType: string): string {
  const base = contentType.split(";")[0]?.trim().toLowerCase() ?? "";
  return base === "image/jpg" ? "image/jpeg" : base;
}

function isReadableImage(contentType: string): boolean {
  const type = mediaTypeOf(contentType);
  return MODEL_IMAGE_TYPES.has(type) || HEIF_IMAGE_TYPES.has(type);
}

/** The image as a model reads it: HEIC and HEIF become JPEG, other readable types pass through. */
export async function toModelImage(
  bytes: Uint8Array,
  contentType: string,
): Promise<{ bytes: Uint8Array; mediaType: string } | undefined> {
  const type = mediaTypeOf(contentType);
  if (MODEL_IMAGE_TYPES.has(type)) return { bytes, mediaType: type };
  if (HEIF_IMAGE_TYPES.has(type)) return { bytes: await heifToJpeg(bytes), mediaType: "image/jpeg" };
  return undefined;
}

let cached: { apiKey: string; apiUrl: string; photon: Photon } | undefined;

function connect(): { photon: Photon; projectId: string } {
  const { projectId, apiKey, apiUrl } = photonSettings();
  if (cached?.apiKey !== apiKey || cached.apiUrl !== apiUrl) {
    cached = {
      apiKey,
      apiUrl,
      photon: new Photon({
        baseUrl: apiUrl,
        userAgent: "caldrop",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Photon-Version": PHOTON_VERSION,
        },
      }),
    };
  }
  return { photon: cached.photon, projectId };
}

function isAlreadySent(error: unknown): boolean {
  if (!(error instanceof ApiError) || error.status !== 422) return false;
  const body = error.body as { code?: unknown } | undefined;
  return body?.code === "IDEMPOTENCY_KEY_REUSED";
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function extractMessageText(content: unknown): string {
  if (!content || typeof content !== "object") return "";
  const obj = content as Record<string, unknown>;
  if (obj.type === "text" && typeof obj.text === "string") {
    return obj.text.trim();
  }
  if (obj.type === "voice") {
    const voiceMeta = (obj.metadata as Record<string, unknown> | undefined)?.voice as
      | Record<string, unknown>
      | undefined;
    if (typeof voiceMeta?.transcript === "string") {
      return voiceMeta.transcript.trim();
    }
  }
  if (obj.type === "group" && Array.isArray(obj.parts)) {
    return obj.parts.map(extractMessageText).filter(Boolean).join("\n").trim();
  }
  return "";
}

async function send(
  target: ConversationTarget,
  content: SendContent,
  idempotencyKey: string,
): Promise<void> {
  const { photon, projectId } = connect();
  try {
    await photon.projects.sendMessage({
      path: { id: projectId },
      headers: { idempotencyKey },
      body: {
        spaceId: target.spaceId,
        senderId: target.agentId,
        content,
        // Email replies thread under the message they answer.
        ...(target.platform === "email" ? { parentMessageId: target.replyToMessageId } : {}),
      },
    });
  } catch (error) {
    if (!isAlreadySent(error)) throw error;
  }
}

export function createPhotonAdapter(): PhotonAdapter {
  return {
    async markRead(target) {
      if (target.platform !== "imessage") return;
      const { photon, projectId } = connect();
      await photon.projects
        .markSpaceRead({
          path: { id: projectId, spaceId: target.spaceId },
          query: { actorId: target.agentId },
          headers: { idempotencyKey: `read:${target.replyToMessageId}` },
        })
        .catch(() => undefined);
    },

    async setTyping(target, active) {
      if (target.platform !== "imessage" && target.platform !== "telegram") return;
      const { photon, projectId } = connect();
      await photon.projects
        .sendMessage({
          path: { id: projectId },
          body: {
            spaceId: target.spaceId,
            senderId: target.agentId,
            content: { type: "typing", active },
          },
        })
        .catch(() => undefined);
    },

    async downloadImages(attachmentIds) {
      if (attachmentIds.length === 0) return [];
      const { photon, projectId } = connect();
      const images: DownloadedImage[] = [];

      for (const attachmentId of attachmentIds) {
        try {
          const meta = await photon.projects.getAttachment({
            path: { id: projectId, attachmentId },
          });
          if (!isReadableImage(meta.contentType) || meta.sizeBytes > MAX_IMAGE_BYTES) {
            continue;
          }

          let blob: Blob | undefined;
          for (let attempt = 0; attempt < 3; attempt++) {
            try {
              blob = await photon.projects.downloadAttachment({
                path: { id: projectId, attachmentId },
              });
              break;
            } catch (error) {
              if (error instanceof ApiError && error.status === 409 && attempt < 2) {
                await sleep(1_500);
                continue;
              }
              throw error;
            }
          }
          if (!blob) continue;
          const bytes = new Uint8Array(await blob.arrayBuffer());
          if (bytes.byteLength > MAX_IMAGE_BYTES) continue;
          const image = await toModelImage(bytes, meta.contentType);
          if (image) images.push({ ...image, filename: meta.filename });
        } catch {
          // Skip unreadable or non-image attachments without aborting the message.
        }
      }
      return images;
    },

    async fetchRecentHistory(target) {
      const { photon, projectId } = connect();
      try {
        const page = await photon.projects.listMessages({
          path: { id: projectId },
          query: {
            spaceId: target.spaceId,
            perspectiveUserId: target.agentId,
            // One more than the window, as the page usually includes the message being answered.
            pageSize: HISTORY_MESSAGES + 1,
            order: "desc",
            includeDeleted: false,
          },
        });
        return readHistory(page.items, target.replyToMessageId);
      } catch {
        return { turns: [], priorRefs: [] };
      }
    },

    async sendReply(target, text, calendar) {
      let ics: Parameters<typeof planReply>[2];
      if (calendar) {
        const { photon, projectId } = connect();
        const attachment = await photon.projects.uploadAttachment({
          path: { id: projectId },
          body: new File([calendar.ics], calendar.filename, { type: "text/calendar" }),
        });
        ics = { attachmentId: attachment.id, events: calendar.events };
      }
      for (const { content, idempotencyKey } of planReply(target, text, ics)) {
        await send(target, content, idempotencyKey);
      }
    },

    async sendError(target, text) {
      await send(target, plainText(text), `error:${target.replyToMessageId}`);
    },
  };
}
