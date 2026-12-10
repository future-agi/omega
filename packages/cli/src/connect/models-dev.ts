/**
 * Live models.dev catalog layer — the "common model database" that lets every Connect vendor show a
 * REAL model list (with rates) instead of just `[default + type-a-custom-id]`. Mirrors Hermes'
 * `agent/models_dev.py`: a 4-tier resolution that is offline-first and never blocks the picker.
 *
 *   tier 1  BUNDLED snapshot   — {@link MODELS_DEV_SNAPSHOT}, always available, sync (ships in-repo)
 *   tier 2  DISK cache         — a fresh `~/.omega/models-dev.json` (within {@link CATALOG_TTL_MS})
 *   tier 3  NETWORK fetch      — https://models.dev/api.json, then written to the disk cache
 *   tier 4  STALE disk cache   — an expired cache still beats nothing when the network is down
 *
 * HONESTY: bundled/cached ids are REAL ids captured at a known date (see `MODELS_DEV_SNAPSHOT_GENERATED_AT`),
 * not guesses — consistent with the catalog's "no stale guesses" rule. The picker consumes the SYNC
 * accessors ({@link catalogModelIdsForVendor} / {@link catalogRatesForVendor}), which read the bundled
 * snapshot merged with whatever the last async {@link loadModelsDevCatalog} refreshed into memory. So a
 * fresh install shows real lists immediately; a live refresh only widens/updates them.
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type { ConnectVendor } from "./store.js";
import { connectHomeDir } from "./store.js";
import { MODELS_DEV_SNAPSHOT, type BundledVendorCatalog } from "./models-dev-snapshot.js";

/** models.dev api endpoint (the community catalog of 100+ providers / 4000+ models). */
export const MODELS_DEV_URL = "https://models.dev/api.json";

/** Disk cache filename under the Connect home. */
const CACHE_FILE = "models-dev.json";

/** A disk cache younger than this is served without hitting the network (1 hour). */
export const CATALOG_TTL_MS = 60 * 60 * 1000;

/** Per-vendor list cap — keeps the picker + payload bounded (matches the snapshot generator). */
export const VENDOR_MODEL_CAP = 50;

/**
 * Omega Connect vendor id → models.dev provider id. `ollama` is intentionally absent: its models are
 * local tags the user pulls, so there is no remote catalog to map (the picker falls back to the
 * default + custom-id for it). Keep this in sync with `scripts/gen-models-dev-snapshot.mjs`.
 */
export const MODELS_DEV_VENDOR_MAP: Partial<Record<ConnectVendor, string>> = {
  anthropic: "anthropic",
  openai: "openai",
  google: "google",
  groq: "groq",
  openrouter: "openrouter",
  xai: "xai",
  deepseek: "deepseek",
  mistral: "mistral",
  qwen: "alibaba",
  moonshot: "moonshotai",
  zai: "zhipuai",
  nvidia: "nvidia",
  together: "togetherai",
  fireworks: "fireworks-ai",
  cerebras: "cerebras",
  perplexity: "perplexity",
  lmstudio: "lmstudio"
};

/** A per-vendor catalog: real model ids + `[inputPer1MUsd, outputPer1MUsd]` rates. */
export type VendorCatalog = BundledVendorCatalog;

/** The raw models.dev api.json shape (only the fields we read). */
interface ModelsDevApi {
  readonly [providerId: string]: {
    readonly models?: {
      readonly [modelId: string]: {
        readonly cost?: { readonly input?: number; readonly output?: number };
      };
    };
  };
}

/**
 * The freshest catalog a completed async load produced this process, per Omega vendor. Seeded empty;
 * the sync accessors merge it OVER the bundled snapshot so a refresh widens/updates the picker without
 * any caller having to thread the result through.
 */
let refreshedCatalog: Partial<Record<ConnectVendor, VendorCatalog>> = {};

function isConnectVendorKey(vendor: string): vendor is ConnectVendor {
  return vendor in MODELS_DEV_VENDOR_MAP || vendor === "ollama";
}

/** Fold a models.dev api payload into per-Omega-vendor catalogs (ids + rates), capped + deterministic. */
export function foldModelsDevApi(api: ModelsDevApi): Partial<Record<ConnectVendor, VendorCatalog>> {
  const out: Partial<Record<ConnectVendor, VendorCatalog>> = {};
  for (const [vendor, providerId] of Object.entries(MODELS_DEV_VENDOR_MAP)) {
    const models = api[providerId]?.models ?? {};
    const ids = Object.keys(models).sort().slice(0, VENDOR_MODEL_CAP);
    const rates: Record<string, readonly number[]> = {};
    for (const id of ids) {
      const cost = models[id]?.cost ?? {};
      if (typeof cost.input === "number" && typeof cost.output === "number" && (cost.input > 0 || cost.output > 0)) {
        rates[id] = [cost.input, cost.output];
      }
    }
    out[vendor as ConnectVendor] = { models: ids, rates };
  }
  return out;
}

/** The bundled (sync, always-available) catalog for a vendor, or undefined when it has none. */
export function bundledCatalogForVendor(vendor: string): VendorCatalog | undefined {
  return isConnectVendorKey(vendor) ? MODELS_DEV_SNAPSHOT[vendor] : undefined;
}

/**
 * SYNC: known model ids for a vendor — the freshest async refresh if one landed, else the bundled
 * snapshot, else `[]`. Deterministic order. This is what the model picker reads (no await).
 */
export function catalogModelIdsForVendor(vendor: string): readonly string[] {
  if (!isConnectVendorKey(vendor)) {
    return [];
  }
  const live = refreshedCatalog[vendor];
  if (live !== undefined && live.models.length > 0) {
    return live.models;
  }
  return MODELS_DEV_SNAPSHOT[vendor]?.models ?? [];
}

/**
 * SYNC: `modelId → [inputPer1MUsd, outputPer1MUsd]` for a vendor — freshest refresh else bundled. Used
 * to price the cost guard so the expensive-switch warning fires across all vendors, not just the two
 * hand-priced house models.
 */
export function catalogRatesForVendor(vendor: string): Readonly<Record<string, readonly number[]>> {
  if (!isConnectVendorKey(vendor)) {
    return {};
  }
  const live = refreshedCatalog[vendor];
  if (live !== undefined && Object.keys(live.rates).length > 0) {
    return live.rates;
  }
  return MODELS_DEV_SNAPSHOT[vendor]?.rates ?? {};
}

/** Options for {@link loadModelsDevCatalog} — every side effect is injectable for tests. */
export interface LoadModelsDevOptions {
  readonly env?: NodeJS.ProcessEnv;
  /** Injected fetch (defaults to global). A network failure falls through to the stale disk cache. */
  readonly fetch?: typeof fetch;
  /** Injected clock (ms epoch) for TTL math; defaults to Date.now. */
  readonly now?: () => number;
  /** Override the cache directory (defaults to the Connect home). */
  readonly cacheDir?: string;
  /** Force a network refresh even if the disk cache is fresh. */
  readonly force?: boolean;
}

interface DiskCache {
  readonly fetchedAt: number;
  readonly api: ModelsDevApi;
}

/**
 * Load the models.dev catalog with the 4-tier strategy, updating the in-memory refresh cache the sync
 * accessors read. Returns the per-vendor catalogs. NEVER throws — a total failure yields the bundled
 * snapshot folded into the same shape, so callers always get a usable map. Best-effort: intended to be
 * fired (and awaited or not) before opening the model picker.
 */
export async function loadModelsDevCatalog(
  options: LoadModelsDevOptions = {}
): Promise<Partial<Record<ConnectVendor, VendorCatalog>>> {
  const env = options.env ?? process.env;
  const now = options.now ?? (() => Date.now());
  const fetchImpl = options.fetch ?? fetch;
  const dir = options.cacheDir ?? connectHomeDir(options.env);
  const cachePath = path.join(dir, CACHE_FILE);

  // Only hit the real network from the DEFAULT global fetch outside tests/offline — a caller that
  // injects `options.fetch` (the tests) always exercises the network tier, so it stays deterministic
  // and hermetic. This is what keeps the fire-and-forget App-mount refresh from making a live request
  // under vitest (which would hang the sandbox) or when the operator opted out.
  const offline = env.OMEGA_OFFLINE === "1" || env.OMEGA_MODELS_DEV_REFRESH === "0";
  const allowNetwork = options.fetch !== undefined || (env.VITEST === undefined && !offline);

  // Tier 2: a fresh disk cache short-circuits the network.
  if (options.force !== true) {
    const cached = await readDiskCache(cachePath);
    if (cached !== undefined && now() - cached.fetchedAt < CATALOG_TTL_MS) {
      return adopt(foldModelsDevApi(cached.api));
    }
  }

  // Tier 3: network fetch (bounded by a timeout so a hung network never dangles), then persist.
  if (allowNetwork) {
    try {
      const res = await fetchImpl(MODELS_DEV_URL, networkInit());
      if (res.ok) {
        const api = (await res.json()) as ModelsDevApi;
        await writeDiskCache(cachePath, dir, { fetchedAt: now(), api });
        return adopt(foldModelsDevApi(api));
      }
    } catch {
      // fall through to stale cache / bundled
    }
  }

  // Tier 4: a stale disk cache still beats nothing.
  const stale = await readDiskCache(cachePath);
  if (stale !== undefined) {
    return adopt(foldModelsDevApi(stale.api));
  }

  // Tier 1: bundled snapshot (folded into the same shape).
  return adopt(bundledAsCatalog());
}

/** Reset the in-memory refresh cache (tests). */
export function resetModelsDevRefreshCache(): void {
  refreshedCatalog = {};
}

/** Bound the network fetch so a hung request never dangles (best-effort; older runtimes omit the signal). */
function networkInit(): RequestInit {
  try {
    return { signal: AbortSignal.timeout(8000) };
  } catch {
    return {};
  }
}

function adopt(catalog: Partial<Record<ConnectVendor, VendorCatalog>>): Partial<Record<ConnectVendor, VendorCatalog>> {
  refreshedCatalog = catalog;
  return catalog;
}

function bundledAsCatalog(): Partial<Record<ConnectVendor, VendorCatalog>> {
  const out: Partial<Record<ConnectVendor, VendorCatalog>> = {};
  for (const vendor of Object.keys(MODELS_DEV_VENDOR_MAP) as ConnectVendor[]) {
    const snap = MODELS_DEV_SNAPSHOT[vendor];
    if (snap !== undefined) {
      out[vendor] = snap;
    }
  }
  return out;
}

async function readDiskCache(cachePath: string): Promise<DiskCache | undefined> {
  try {
    const parsed = JSON.parse(await readFile(cachePath, "utf8")) as Partial<DiskCache>;
    if (typeof parsed.fetchedAt === "number" && parsed.api !== undefined && typeof parsed.api === "object") {
      return { fetchedAt: parsed.fetchedAt, api: parsed.api };
    }
  } catch {
    // missing / malformed cache → undefined
  }
  return undefined;
}

async function writeDiskCache(cachePath: string, dir: string, cache: DiskCache): Promise<void> {
  try {
    await mkdir(dir, { recursive: true });
    await writeFile(cachePath, JSON.stringify(cache), "utf8");
  } catch {
    // cache write is best-effort; the in-memory refresh already applies for this process
  }
}
