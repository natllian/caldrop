import { canonicalTimezone, railwaySetupHint, resolveTimezone } from "./env.js";
import { compileCalendar, newEventUid, type CompiledCalendar, type CompiledEvent } from "./ics.js";
import type { EventExtractor } from "./extract.js";
import { HISTORY_MESSAGES, type ConversationTarget, type PhotonAdapter, type PriorEventRef } from "./photon.js";
import type { ExtractionResult } from "./schema.js";
import type { InboundMessage } from "./webhook.js";

export interface HandleDependencies {
  photon: PhotonAdapter;
  extract: EventExtractor;
  now?: () => Date;
  defaultTimezone?: string;
}

export interface HandleOutcome {
  action: ExtractionResult["action"];
  reply: string;
  calendar?: CompiledCalendar;
}

/**
 * Simple per-space sliding window limiter to prevent runaway email/webhook loops.
 * Stateless on cold serverless instances; still protects warm instances and Railway processes.
 */
const SPACE_WINDOW_MS = 60_000;
const MAX_EVENTS_PER_MINUTE = 10;
const recentSpaceHits = new Map<string, number[]>();

export function isRateLimited(spaceId: string, nowMs: number): boolean {
  const hits = (recentSpaceHits.get(spaceId) ?? []).filter((t) => nowMs - t < SPACE_WINDOW_MS);
  if (hits.length >= MAX_EVENTS_PER_MINUTE) {
    recentSpaceHits.set(spaceId, hits);
    return true;
  }
  hits.push(nowMs);
  recentSpaceHits.set(spaceId, hits);
  if (recentSpaceHits.size > 1_000) {
    for (const [key, timestamps] of recentSpaceHits) {
      if (timestamps.every((t) => nowMs - t >= SPACE_WINDOW_MS)) {
        recentSpaceHits.delete(key);
      }
    }
  }
  return false;
}

export function resetRateLimiter(): void {
  recentSpaceHits.clear();
}

const OUT_OF_RANGE_REPLY = `I can only change or cancel events I sent in the last ${HISTORY_MESSAGES} messages of this chat. For an older one, edit it in your calendar app.`;

export function buildCompiledCalendar(
  extraction: ExtractionResult,
  priorRefs: readonly PriorEventRef[],
  now: Date,
  defaultTimezone: string,
): CompiledCalendar | undefined {
  const { action } = extraction;
  if (action !== "create" && action !== "update" && action !== "cancel") {
    return undefined;
  }

  const refMap = new Map(priorRefs.map((ref) => [ref.uid, ref]));
  const compiled: CompiledEvent[] = [];

  for (const extracted of extraction.events) {
    const event = {
      ...extracted,
      timezone: canonicalTimezone(extracted.timezone) ?? defaultTimezone,
    };
    if (action === "create") {
      compiled.push({ uid: newEventUid(), sequence: 0, status: "CONFIRMED", event });
      continue;
    }
    // Only events CalDrop sent in the recent messages can change; any other is dropped.
    const ref = extracted.uid ? refMap.get(extracted.uid) : undefined;
    if (ref) {
      compiled.push({
        uid: ref.uid,
        sequence: ref.sequence + 1,
        status: action === "cancel" ? "CANCELLED" : "CONFIRMED",
        event,
      });
    }
  }

  return compiled.length > 0 ? compileCalendar(compiled, now) : undefined;
}

export async function handleInboundMessage(
  inbound: InboundMessage,
  deps: HandleDependencies,
): Promise<HandleOutcome | undefined> {
  const now = (deps.now ?? (() => new Date()))();
  if (isRateLimited(inbound.spaceId, now.getTime())) {
    return undefined;
  }

  const target: ConversationTarget = {
    platform: inbound.platform,
    spaceId: inbound.spaceId,
    agentId: inbound.agentId,
    replyToMessageId: inbound.messageId,
  };
  const defaultTimezone = resolveTimezone(deps.defaultTimezone);

  const setupHint = railwaySetupHint();
  if (setupHint) {
    await deps.photon.sendReply(target, setupHint);
    return { action: "chat", reply: setupHint };
  }

  await deps.photon.markRead(target);
  await deps.photon.setTyping(target, true);

  try {
    const [images, { turns, priorRefs }] = await Promise.all([
      deps.photon.downloadImages(inbound.attachmentIds),
      deps.photon.fetchRecentHistory(target),
    ]);

    if (!inbound.text && !inbound.emailSubject && images.length === 0) {
      const reply =
        "I couldn't read that attachment as an image. Send a photo or screenshot, or type the event details, and I'll send back a .ics calendar card.";
      await deps.photon.sendReply(target, reply);
      return { action: "clarify", reply };
    }

    const extraction = await deps.extract({
      text: inbound.text,
      emailSubject: inbound.emailSubject,
      images,
      history: turns,
      priorRefs,
      now,
      defaultTimezone,
    });

    const calendar = buildCompiledCalendar(extraction, priorRefs, now, defaultTimezone);
    if (!calendar && (extraction.action === "update" || extraction.action === "cancel")) {
      await deps.photon.sendReply(target, OUT_OF_RANGE_REPLY);
      return { action: "chat", reply: OUT_OF_RANGE_REPLY };
    }
    await deps.photon.sendReply(target, extraction.reply, calendar);
    return { action: extraction.action, reply: extraction.reply, calendar };
  } catch (error) {
    console.error("[caldrop] failed to handle inbound message", {
      messageId: inbound.messageId,
      platform: inbound.platform,
      error: error instanceof Error ? error.message : String(error),
    });
    const reply =
      "Sorry, I couldn't turn that into a calendar event right now. Please try again in a moment.";
    await deps.photon.sendError(target, reply).catch(() => undefined);
    return { action: "clarify", reply };
  } finally {
    await deps.photon.setTyping(target, false);
  }
}
