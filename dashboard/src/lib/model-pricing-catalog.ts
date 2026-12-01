import { prisma } from "@/lib/db";
import { logger } from "@/lib/logger";
import { PRIORITY_PROVIDERS } from "@/lib/config-generators/opencode";
import { type ModelPrice } from "@/lib/model-pricing";
import { processSingleton } from "@/lib/process-singleton";

const MODELS_DEV_URL = "https://models.dev/api.json";
const OPENROUTER_MODELS_URL = "https://openrouter.ai/api/v1/models";
const SYSTEM_SETTING_KEY = "live_model_pricing_cache";
const CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const FAILURE_BACKOFF_MS = 60 * 1000;
const FETCH_TIMEOUT_MS = 10_000;
const COLD_START_WAIT_MS = 120;
const EMPTY_PRICING_CATALOG: Record<string, ModelPrice> = {};

/**
 * First-party provider order for `models.dev` and OpenRouter bare-ID selection.
 * Reuses `PRIORITY_PROVIDERS` and appends additional first-party vendors so
 * canonical provider entries always beat resellers (e.g. `google` over
 * `google-vertex`, `anthropic` over `amazon-bedrock`).
 */
const FIRST_PARTY_PROVIDERS: readonly string[] = [
  ...PRIORITY_PROVIDERS.filter((p) => p !== "google-vertex" && p !== "amazon-bedrock"),
  "perplexity",
  "zhipuai",
  "moonshotai",
  "alibaba",
  "minimax",
  "google-vertex",
  "amazon-bedrock",
];

const FIRST_PARTY_PROVIDER_SET = new Set(FIRST_PARTY_PROVIDERS);

const catalog = processSingleton("model-pricing-catalog", () => ({
  cached: null as Record<string, ModelPrice> | null,
  nextRefreshAt: 0,
  inflight: null as Promise<Record<string, ModelPrice>> | null,
}));

interface ModelsDevResponse {
  [providerKey: string]: {
    name?: string;
    models?: Record<string, {
      name?: string;
      cost?: {
        input?: number;
        output?: number;
        cache_read?: number;
      };
    }>;
  };
}

interface OpenRouterModelsResponse {
  data?: Array<{
    id?: string;
    name?: string;
    pricing?: {
      prompt?: string;
      completion?: string;
      input_cache_read?: string;
    };
  }>;
}

/**
 * Returns true when outbound live-pricing fetches are disabled via
 * `LIVE_MODEL_PRICING` (`"off"`, `"false"`, or `"0"`, case-insensitive).
 */
export function isLivePricingDisabled(): boolean {
  const raw = process.env.LIVE_MODEL_PRICING?.trim().toLowerCase();
  return raw === "off" || raw === "false" || raw === "0";
}

function isValidNonNegativeRate(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function inferCacheAccounting(provider: string, modelId: string): "included" | "separate" {
  const p = provider.toLowerCase();
  const id = modelId.toLowerCase();
  if (
    p.includes("anthropic") ||
    p.includes("google") ||
    id.startsWith("claude") ||
    id.startsWith("gemini")
  ) {
    return "separate";
  }
  if (
    p === "openai" ||
    p === "xai" ||
    p === "deepseek" ||
    p === "zhipu ai" ||
    p === "moonshot ai" ||
    id.startsWith("gpt-") ||
    /^o[134](?:-|$)/.test(id) ||
    id.startsWith("grok-")
  ) {
    return "included";
  }
  return "separate";
}

const PROVIDER_LABEL_ALIASES: Record<string, string> = {
  openai: "OpenAI",
  anthropic: "Anthropic",
  google: "Google",
  "google-vertex": "Google",
  gemini: "Google",
  xai: "xAI",
  "x-ai": "xAI",
  deepseek: "DeepSeek",
  zhipuai: "Zhipu AI",
  "z-ai": "Zhipu AI",
  zai: "Zhipu AI",
  moonshotai: "Moonshot AI",
  moonshot: "Moonshot AI",
  qwen: "Alibaba",
  alibaba: "Alibaba",
  minimax: "MiniMax",
  xiaomi: "Xiaomi",
  mimo: "Xiaomi",
  perplexity: "Perplexity",
};

function normalizeProviderLabel(raw: string): string {
  const trimmed = raw.trim();
  return PROVIDER_LABEL_ALIASES[trimmed.toLowerCase()] ?? (trimmed || "Unknown");
}

function addModelsDevProviderEntries(
  result: Record<string, ModelPrice>,
  providerKey: string,
  providerObj: ModelsDevResponse[string]
): void {
  if (!providerObj || typeof providerObj !== "object" || !providerObj.models) return;
  const provider = normalizeProviderLabel(providerObj.name ?? providerKey);
  for (const [modelId, modelInfo] of Object.entries(providerObj.models)) {
    const cost = modelInfo?.cost;
    if (!cost || !isValidNonNegativeRate(cost.input) || !isValidNonNegativeRate(cost.output)) continue;
    // Never treat $0 / free entries as authoritative API prices.
    if (cost.input === 0 && cost.output === 0) continue;

    const key = modelId.toLowerCase();
    if (!result[key]) {
      result[key] = {
        displayName: modelInfo.name?.trim() || modelId,
        inputPer1M: cost.input,
        outputPer1M: cost.output,
        ...(isValidNonNegativeRate(cost.cache_read) ? { cacheReadPer1M: cost.cache_read } : {}),
        cacheAccounting: inferCacheAccounting(provider, key),
        provider,
      };
    }
  }
}

async function fetchModelsDevCatalog(): Promise<Record<string, ModelPrice>> {
  const result: Record<string, ModelPrice> = {};
  const res = await fetch(MODELS_DEV_URL, {
    headers: { "User-Agent": "CLIProxyAPI-Dashboard/1.0", Accept: "application/json" },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!res.ok) {
    throw new Error(`models.dev returned ${res.status}`);
  }
  const data = (await res.json()) as ModelsDevResponse;

  for (const providerKey of FIRST_PARTY_PROVIDERS) {
    const providerObj = data[providerKey];
    if (providerObj) {
      addModelsDevProviderEntries(result, providerKey, providerObj);
    }
  }

  return result;
}

async function fetchOpenRouterCatalog(): Promise<Record<string, ModelPrice>> {
  const result: Record<string, ModelPrice> = {};
  const res = await fetch(OPENROUTER_MODELS_URL, {
    headers: { "User-Agent": "CLIProxyAPI-Dashboard/1.0", Accept: "application/json" },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!res.ok) {
    throw new Error(`openrouter returned ${res.status}`);
  }
  const json = (await res.json()) as OpenRouterModelsResponse;

  for (const item of json.data ?? []) {
    if (!item.id || !item.pricing) continue;
    const promptPerToken = Number(item.pricing.prompt);
    const completionPerToken = Number(item.pricing.completion);
    if (!Number.isFinite(promptPerToken) || !Number.isFinite(completionPerToken)) continue;
    if (promptPerToken < 0 || completionPerToken < 0) continue;
    // Never treat $0 / free entries as authoritative API prices.
    if (promptPerToken === 0 && completionPerToken === 0) continue;

    const inputPer1M = Number((promptPerToken * 1_000_000).toFixed(6));
    const outputPer1M = Number((completionPerToken * 1_000_000).toFixed(6));
    const cacheReadRaw =
      item.pricing.input_cache_read !== undefined ? Number(item.pricing.input_cache_read) : Number.NaN;
    const cacheReadPer1M =
      Number.isFinite(cacheReadRaw) && cacheReadRaw >= 0
        ? Number((cacheReadRaw * 1_000_000).toFixed(6))
        : undefined;

    const fullId = item.id.toLowerCase();
    const slashIdx = fullId.indexOf("/");
    const rawProvider = slashIdx > 0 ? fullId.slice(0, slashIdx) : "unknown";
    const provider = normalizeProviderLabel(rawProvider);
    const bareId = slashIdx > 0 ? fullId.slice(slashIdx + 1) : fullId;
    const entry: ModelPrice = {
      displayName: item.name?.trim() || item.id,
      inputPer1M,
      outputPer1M,
      ...(cacheReadPer1M !== undefined ? { cacheReadPer1M } : {}),
      cacheAccounting: inferCacheAccounting(provider, bareId),
      provider,
    };

    result[fullId] = entry;
    if (!result[bareId] || FIRST_PARTY_PROVIDER_SET.has(rawProvider)) {
      result[bareId] = entry;
    }
  }
  return result;
}

function isValidModelPrice(value: unknown): value is ModelPrice {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.displayName === "string" &&
    isValidNonNegativeRate(candidate.inputPer1M) &&
    isValidNonNegativeRate(candidate.outputPer1M) &&
    typeof candidate.provider === "string"
  );
}

async function readPersistedCatalog(): Promise<Record<string, ModelPrice> | null> {
  try {
    const setting = await prisma.systemSetting.findUnique({
      where: { key: SYSTEM_SETTING_KEY },
    });
    if (!setting?.value) return null;

    const parsed = JSON.parse(setting.value) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;

    const validated: Record<string, ModelPrice> = {};
    for (const [key, entry] of Object.entries(parsed as Record<string, unknown>)) {
      if (isValidModelPrice(entry)) {
        validated[key.toLowerCase()] = entry;
      }
    }
    return Object.keys(validated).length > 0 ? validated : null;
  } catch (err) {
    logger.debug({ err }, "Failed to read persisted live model pricing cache");
    return null;
  }
}

async function writePersistedCatalog(liveCatalog: Record<string, ModelPrice>): Promise<void> {
  if (Object.keys(liveCatalog).length === 0) return;
  try {
    await prisma.systemSetting.upsert({
      where: { key: SYSTEM_SETTING_KEY },
      update: { value: JSON.stringify(liveCatalog) },
      create: { key: SYSTEM_SETTING_KEY, value: JSON.stringify(liveCatalog) },
    });
  } catch (err) {
    logger.debug({ err }, "Failed to persist live model pricing cache");
  }
}

async function refreshPricingCatalog(): Promise<Record<string, ModelPrice>> {
  const [modelsDevResult, openRouterResult] = await Promise.allSettled([
    fetchModelsDevCatalog(),
    fetchOpenRouterCatalog(),
  ]);

  const liveCatalog: Record<string, ModelPrice> = {};
  const modelsDevOk = modelsDevResult.status === "fulfilled";
  const openRouterOk = openRouterResult.status === "fulfilled";

  if (modelsDevOk) {
    Object.assign(liveCatalog, modelsDevResult.value);
  } else {
    logger.warn({ err: modelsDevResult.reason }, "Failed to fetch models.dev pricing catalog");
  }

  if (openRouterOk) {
    for (const [key, value] of Object.entries(openRouterResult.value)) {
      if (!liveCatalog[key]) {
        liveCatalog[key] = value;
      }
    }
  } else {
    logger.warn({ err: openRouterResult.reason }, "Failed to fetch OpenRouter pricing catalog");
  }

  const hasEntries = Object.keys(liveCatalog).length > 0;
  if (modelsDevOk && openRouterOk && hasEntries) {
    catalog.cached = liveCatalog;
    catalog.nextRefreshAt = Date.now() + CACHE_TTL_MS;
    await writePersistedCatalog(liveCatalog);
    return liveCatalog;
  }

  // Partial or empty failure: never overwrite the last-known-good DB
  // SystemSetting and use a short backoff so upstream recovery is picked up
  // quickly instead of being stuck for 6 hours.
  const persisted = await readPersistedCatalog();
  const fallback = hasEntries ? { ...(persisted ?? {}), ...liveCatalog } : (persisted ?? {});
  catalog.cached = fallback;
  catalog.nextRefreshAt = Date.now() + FAILURE_BACKOFF_MS;
  return fallback;
}

/**
 * Returns the live upstream model pricing catalog (from `models.dev` and
 * OpenRouter), using an in-memory TTL cache with DB `SystemSetting` fallback on
 * cold start or upstream failure.
 *
 * Set `LIVE_MODEL_PRICING=off` (or `"false"` / `"0"`) to disable all outbound
 * fetches and return an empty catalog so only built-in and custom pricing apply.
 */
export async function getLiveModelPricing(): Promise<Record<string, ModelPrice>> {
  if (isLivePricingDisabled()) {
    return EMPTY_PRICING_CATALOG;
  }

  const now = Date.now();
  if (catalog.cached && now < catalog.nextRefreshAt) {
    return catalog.cached;
  }

  if (!catalog.inflight) {
    catalog.inflight = refreshPricingCatalog().finally(() => {
      catalog.inflight = null;
    });
  }

  if (catalog.cached) {
    return catalog.cached;
  }

  // Avoid blocking cold requests on external pricing endpoints: return DB cache or
  // empty catalog if upstream catalogs take more than 120ms, while warming in background.
  let timer: ReturnType<typeof setTimeout> | undefined;
  const fallback = new Promise<Record<string, ModelPrice>>((resolve) => {
    timer = setTimeout(() => {
      void readPersistedCatalog().then((persisted) => {
        resolve(persisted ?? EMPTY_PRICING_CATALOG);
      });
    }, COLD_START_WAIT_MS);
  });

  try {
    return await Promise.race([catalog.inflight, fallback]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
