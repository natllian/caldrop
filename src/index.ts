import { waitUntil } from "@vercel/functions";
import { Hono } from "hono";
import { allowedHandles, webhookSecret } from "./env.js";
import { extractCalendarEvents, type EventExtractor } from "./extract.js";
import { handleInboundMessage } from "./handler.js";
import { createPhotonAdapter, type PhotonAdapter } from "./photon.js";
import { readWebhook } from "./webhook.js";

export interface AppDependencies {
  getSecret?: () => string;
  getAllowed?: () => string[];
  photon?: PhotonAdapter;
  extract?: EventExtractor;
  scheduleBackground?: (task: Promise<unknown>) => void;
}

export function createApp(deps: AppDependencies = {}): Hono {
  const app = new Hono();
  const getSecret = deps.getSecret ?? webhookSecret;
  const getAllowed = deps.getAllowed ?? allowedHandles;
  const photon = deps.photon ?? createPhotonAdapter();
  const extract = deps.extract ?? extractCalendarEvents;
  const scheduleBackground =
    deps.scheduleBackground ??
    ((task: Promise<unknown>) => {
      waitUntil(task);
    });

  app.get("/", (c) => c.text("CalDrop is running."));
  app.get("/health", (c) => c.json({ ok: true, service: "caldrop" }));

  app.post("/photon/webhook", async (c) => {
    const rawBody = await c.req.text();
    const result = readWebhook(rawBody, c.req.raw.headers, getSecret(), getAllowed());

    if (result.status === "rejected") {
      return c.body(null, 401);
    }

    if (result.status === "accepted") {
      const task = handleInboundMessage(result.inbound, { photon, extract }).catch((error) => {
        console.error("[caldrop] unhandled background error", error);
      });
      scheduleBackground(task);
    }

    return c.body(null, 204);
  });

  return app;
}

const app = createApp();
export default app;
