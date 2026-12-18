const DEFAULT_API_URL = "https://api.photon.codes";
const DEFAULT_MODEL = "openai/gpt-5-mini";

export interface PhotonSettings {
  projectId: string;
  apiKey: string;
  apiUrl: string;
  webhookSecret: string;
}

export interface ModelSettings {
  model: string;
  openRouterApiKey?: string;
  aiGatewayApiKey?: string;
}

function requiredEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value;
}

export function photonSettings(): PhotonSettings {
  const apiUrl = (process.env.PHOTON_API_URL?.trim() || DEFAULT_API_URL).replace(/\/+$/, "");
  return {
    projectId: requiredEnv("PHOTON_PROJECT_ID"),
    apiKey: requiredEnv("PHOTON_API_KEY"),
    apiUrl,
    webhookSecret: requiredEnv("PHOTON_WEBHOOK_SECRET"),
  };
}

export function webhookSecret(): string {
  return requiredEnv("PHOTON_WEBHOOK_SECRET");
}

/** The zone's canonical IANA name as Intl resolves it (PST → America/Los_Angeles), or undefined if unknown. */
export function canonicalTimezone(tz: string | undefined): string | undefined {
  const trimmed = tz?.trim();
  if (!trimmed) return undefined;
  try {
    return new Intl.DateTimeFormat("en-US", { timeZone: trimmed }).resolvedOptions().timeZone;
  } catch {
    return undefined;
  }
}

export function resolveTimezone(candidate?: string): string {
  return canonicalTimezone(candidate) ?? canonicalTimezone(process.env.DEFAULT_TIMEZONE) ?? "UTC";
}

export function modelSettings(): ModelSettings {
  return {
    model: process.env.MODEL?.trim() || DEFAULT_MODEL,
    openRouterApiKey: process.env.OPENROUTER_API_KEY?.trim() || undefined,
    aiGatewayApiKey: process.env.AI_GATEWAY_API_KEY?.trim() || undefined,
  };
}

export function railwaySetupHint(): string | undefined {
  if (!process.env.RAILWAY_PROJECT_ID || process.env.VERCEL || process.env.VERCEL_OIDC_TOKEN?.trim()) return;
  const { openRouterApiKey, aiGatewayApiKey } = modelSettings();
  if (openRouterApiKey || aiGatewayApiKey) return;
  return "CalDrop needs a model key. Set OPENROUTER_API_KEY or AI_GATEWAY_API_KEY in Railway service variables, then redeploy.";
}

export function parseHandleList(raw: string | undefined): string[] {
  const trimmed = raw?.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith("[")) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        return parsed
          .filter((item): item is string => typeof item === "string")
          .map((item) => item.trim())
          .filter(Boolean);
      }
    } catch {
      // Fall back to CSV splitting if malformed JSON.
    }
  }
  return trimmed
    .split(/[,\n]/)
    .map((item) => item.trim())
    .filter(Boolean);
}

export function allowedHandles(): string[] {
  const owners = parseHandleList(process.env.PHOTON_ALLOWED_USERS);
  const extras = parseHandleList(process.env.ALLOWED_SENDERS);
  return [...new Set([...owners, ...extras])];
}
