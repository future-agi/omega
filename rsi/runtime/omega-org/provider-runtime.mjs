import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const VERTEX_CREDENTIAL_ENV_KEYS = Object.freeze([
  "OMEGA_VERTEX_CREDS",
  "OMEGA_VERTEX_SA",
  "GOOGLE_APPLICATION_CREDENTIALS",
]);

export function resolveVertexCredentials({ env = process.env, readFile = readFileSync } = {}) {
  let source = "";
  let credentialsFile = "";
  for (const key of VERTEX_CREDENTIAL_ENV_KEYS) {
    const value = String((env && env[key]) || "").trim();
    if (!value) continue;
    source = key;
    credentialsFile = value;
    break;
  }
  if (!credentialsFile) {
    const error = new Error("Vertex credentials are required for live omega-org runs. Set OMEGA_VERTEX_CREDS, OMEGA_VERTEX_SA, or GOOGLE_APPLICATION_CREDENTIALS.");
    error.code = "OMEGA_VERTEX_CREDENTIALS_MISSING";
    throw error;
  }
  try {
    const serviceAccount = JSON.parse(readFile(credentialsFile, "utf8"));
    if (!serviceAccount || typeof serviceAccount !== "object" || Array.isArray(serviceAccount)) {
      throw new TypeError("service-account JSON must be an object");
    }
    return { serviceAccount, credentialsFile, source };
  } catch (cause) {
    const error = new Error("Vertex credentials from " + source + " could not be loaded as a service-account JSON.");
    error.code = "OMEGA_VERTEX_CREDENTIALS_INVALID";
    error.cause = cause;
    throw error;
  }
}

export function resolveVertexProject({ env = process.env, serviceAccount = null } = {}) {
  const project = String(
    (env && (env.OMEGA_VERTEX_PROJECT || env.GOOGLE_CLOUD_PROJECT || env.GCLOUD_PROJECT)) ||
    (serviceAccount && serviceAccount.project_id) ||
    "",
  ).trim();
  if (project) return project;
  const error = new Error("A Vertex project is required. Set OMEGA_VERTEX_PROJECT or GOOGLE_CLOUD_PROJECT, or use a service-account JSON with project_id.");
  error.code = "OMEGA_VERTEX_PROJECT_MISSING";
  throw error;
}

export function adaptiveStreamIdleTimeoutMs(env = process.env) {
  const raw = env.OMEGA_GEM_ADAPTIVE_STREAM_IDLE_MS ?? env.OMEGA_GEM_REQ_TIMEOUT_MS ?? 360000;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? Math.max(1, Math.floor(value)) : 0;
}

export function wrapProviderWithAdaptiveBudget(base, gem, {
  env = process.env,
  collectAsyncIterableWithAbort,
  composeAbortSignal,
} = {}) {
  if (!base || typeof gem !== "function") return base;
  if (typeof collectAsyncIterableWithAbort !== "function" || typeof composeAbortSignal !== "function") {
    throw new TypeError("adaptive streaming requires abort-aware collection helpers");
  }
  const wrapped = { ...base };
  if (typeof base.generate === "function") wrapped.generate = async (request) => gem(() => base.generate(request));
  if (typeof base.generateArtifact === "function") wrapped.generateArtifact = async (request) => gem(() => base.generateArtifact(request));
  if (typeof base.generatePlain === "function") wrapped.generatePlain = async (request) => gem(() => base.generatePlain(request));
  if (typeof base.fastGenerate === "function") wrapped.fastGenerate = async (request) => gem(() => base.fastGenerate(request));

  const streamWithAdaptiveSlot = async function* (methodName, request) {
    const idleMs = adaptiveStreamIdleTimeoutMs(env);
    const controller = idleMs > 0 ? new AbortController() : null;
    const signal = controller ? composeAbortSignal(request && request.signal, controller.signal) : (request && request.signal);
    const boundedRequest = controller ? { ...(request || {}), signal } : request;
    const chunks = await gem(() => collectAsyncIterableWithAbort(
      base[methodName](boundedRequest),
      signal,
      "adaptive-budget:" + methodName,
      idleMs > 0 ? { idleMs, onTimeout: (error) => { try { controller.abort(error); } catch {} } } : {},
    ));
    for (const chunk of chunks) yield chunk;
  };
  for (const methodName of ["stream", "streamArtifact", "streamPlain"]) {
    if (typeof base[methodName] === "function") {
      wrapped[methodName] = async function* (request) {
        yield* streamWithAdaptiveSlot(methodName, request);
      };
    }
  }
  return wrapped;
}

function smokeReply(request) {
  const text = JSON.stringify(request?.messages ?? request ?? "").toLowerCase();
  if (text.includes("single or society")) {
    return '```json\n{"mode":"society","rationale":"analyze the transform, then synthesize+verify the program","subtasks":[' +
      '{"id":"n1","goal":"analyze the ARC train pairs and state the transformation rule","role":"explore","dependsOn":[],"verify":"a precise transformation hypothesis is stated"},' +
      '{"id":"n2","goal":"write def solve(grid) implementing the rule","role":"implement","dependsOn":["n1"],"verify":"def solve(grid) reproduces every train output when executed"}]}\n```';
  }
  if (text.includes("your subtask") || text.includes("propose_solution")) {
    return "I will propose a candidate.\n```python\ndef solve(grid):\n    return [row[:] for row in grid]\n```";
  }
  if (text.includes("decompos") || text.includes("sub-goal") || text.includes("subtask")) {
    return '```json\n{"subtasks":[{"id":"analyze","objective":"analyze the ARC transformation"},{"id":"synthesize","objective":"write def solve(grid)"}]}\n```';
  }
  return "Acknowledged. Proceeding with the mission.";
}

export async function createOrgProvider({
  smoke = false,
  candidate = false,
  chatCompletionsProvider = null,
  model = "vertex:gemini-3.5-flash",
  runtimeDir,
  env = process.env,
  collectAsyncIterableWithAbort,
  composeAbortSignal,
  log = console.log,
} = {}) {
  if (smoke) {
    log("[omega-org] SMOKE MODE - stub provider (no Gemini spend); proving plumbing only.");
    return {
      provider: {
        id: model,
        supports: ["text"],
        async generate(request) {
          return { content: smokeReply(request), toolCalls: [] };
        },
      },
      budget: null,
    };
  }
  if (candidate) {
    // The gate's candidate mode (runner-agent-loads.mjs): the sandboxed child holds no credential and reaches no network. Its one model route is the
    // harness's unix socket (CANARY_MODEL_SOCKET, reached through the launch preload), spoken to as a plain-http chat-completions endpoint; the
    // host name below is never resolved. Without the socket nothing can run, so the runner stops here rather than falling back to live credentials.
    if (typeof chatCompletionsProvider !== "function") throw new TypeError("candidate mode needs the chat-completions provider class");
    if (!env.CANARY_MODEL_SOCKET) throw new Error("candidate mode: CANARY_MODEL_SOCKET is unset, so there is no model route");
    log("[omega-org] CANDIDATE MODE - model route is the harness socket (no credentials, no network).");
    const base = new chatCompletionsProvider({ id: model, apiKey: "sandbox-model-route", baseUrl: "http://canary-model.invalid/v1", model: "gemini-3.5-flash" });
    // A plain object with an own `id`: the runner spreads and re-wraps providers, which drops a class getter such as `id`.
    const provider = {
      id: model,
      get supports() { return base.supports; },
      get toolResultMedia() { return base.toolResultMedia; },
      honorsMaxOutputTokens: base.honorsMaxOutputTokens, billing: base.billing, billingSource: base.billingSource, hardBudget: base.hardBudget,
      ...(base.limits === undefined ? {} : { limits: base.limits }), requestModel: base.requestModel,
      generate: (request) => base.generate(request),
      ...(typeof base.stream === "function" ? { stream: (request) => base.stream(request) } : {}),
    };
    return { provider, budget: null };
  }
  if (!runtimeDir) throw new TypeError("runtimeDir is required for live provider setup");
  const credentials = resolveVertexCredentials({ env });
  const serviceAccount = credentials.serviceAccount;
  const project = resolveVertexProject({ env, serviceAccount });
  const { createHAGeminiProvider } = await import(runtimeDir + "/ha-gemini-provider.mjs");
  const baseProvider = createHAGeminiProvider({
    serviceAccount,
    project,
    location: "global",
    model: "gemini-3.5-flash",
  });
  const { makeAdaptiveGem } = await import(runtimeDir + "/adaptive-budget.mjs");
  const budget = makeAdaptiveGem();
  let provider = wrapProviderWithAdaptiveBudget(baseProvider, budget.gem, {
    env,
    collectAsyncIterableWithAbort,
    composeAbortSignal,
  });
  if (env.OMEGA_ORG_NO_STREAM === "1" && provider && typeof provider.stream === "function") {
    provider = { ...provider, stream: undefined };
    log("[omega-org] NO_STREAM - provider stream disabled; runtime uses non-streaming generate().");
  }
  log("[omega-org] LIVE Gemini-3.5-Flash (Vertex + OpenRouter fallback, credentials=" + credentials.source + ", adaptive cap " + budget.cap() + ", process cap " + budget.effCap() + ").");

  if (env.OMEGA_ORG_GEM_PROBE === "1") {
    const startedAt = Date.now();
    try {
      const result = await Promise.race([
        provider.generate({ messages: [{ role: "user", content: "probe: reply OK" }] }),
        new Promise((_, reject) => setTimeout(() => reject(new Error("PROBE_HUNG_25s")), 25000)),
      ]);
      log("[omega-org] GEM-PROBE-EARLY OK " + (Date.now() - startedAt) + "ms content=" + JSON.stringify(String((result && result.content) || "").slice(0, 20)));
    } catch (error) {
      log("[omega-org] GEM-PROBE-EARLY " + String(error && error.message).slice(0, 60) + " " + (Date.now() - startedAt) + "ms");
    }
  }
  return { provider, budget, serviceAccount, project, credentialsSource: credentials.source };
}

export function runProviderRuntimeSelftest() {
  let pass = 0;
  let fail = 0;
  const ok = (name, condition) => {
    if (condition) pass++;
    else {
      fail++;
      console.error("[provider-runtime-selftest] FAIL " + name);
    }
  };
  let missingCode = "";
  try {
    resolveVertexCredentials({ env: {}, readFile: () => "" });
  } catch (error) {
    missingCode = error && error.code;
  }
  ok("missing credentials fail closed", missingCode === "OMEGA_VERTEX_CREDENTIALS_MISSING");

  const reads = [];
  const readFile = (file) => {
    reads.push(file);
    return JSON.stringify({ type: "service_account", client_email: "omega@example.test" });
  };
  const primary = resolveVertexCredentials({
    env: {
      OMEGA_VERTEX_CREDS: "/secrets/primary.json",
      OMEGA_VERTEX_SA: "/secrets/alternate.json",
      GOOGLE_APPLICATION_CREDENTIALS: "/secrets/standard.json",
    },
    readFile,
  });
  ok("credential precedence starts with OMEGA_VERTEX_CREDS", primary.source === "OMEGA_VERTEX_CREDS" && reads[0] === "/secrets/primary.json");

  const alternate = resolveVertexCredentials({
    env: { OMEGA_VERTEX_SA: "/secrets/alternate.json", GOOGLE_APPLICATION_CREDENTIALS: "/secrets/standard.json" },
    readFile,
  });
  ok("OMEGA_VERTEX_SA is the explicit alternate", alternate.source === "OMEGA_VERTEX_SA");

  const standard = resolveVertexCredentials({
    env: { GOOGLE_APPLICATION_CREDENTIALS: "/secrets/standard.json" },
    readFile,
  });
  ok("standard Google credentials are supported", standard.source === "GOOGLE_APPLICATION_CREDENTIALS");
  ok("project defaults to service-account metadata", resolveVertexProject({ env: {}, serviceAccount: { project_id: "fixture-project" } }) === "fixture-project");
  ok("explicit project overrides service-account metadata", resolveVertexProject({ env: { OMEGA_VERTEX_PROJECT: "configured-project" }, serviceAccount: { project_id: "fixture-project" } }) === "configured-project");

  let invalidCode = "";
  try {
    resolveVertexCredentials({ env: { OMEGA_VERTEX_CREDS: "/secrets/invalid.json" }, readFile: () => "not-json" });
  } catch (error) {
    invalidCode = error && error.code;
  }
  ok("invalid explicit credentials fail clearly", invalidCode === "OMEGA_VERTEX_CREDENTIALS_INVALID");
  console.log("[provider-runtime-selftest] " + pass + " pass / " + fail + " fail");
  return fail === 0;
}

export function startRuntimeHeartbeat({ env = process.env, log = console.log } = {}) {
  if (env.OMEGA_ORG_HEARTBEAT !== "1") return null;
  let sequence = 0;
  let previous = Date.now();
  const timer = setInterval(() => {
    const current = Date.now();
    const gap = current - previous;
    previous = current;
    log("[omega-org] HEARTBEAT " + (++sequence) + " gap=" + gap + "ms @ " + new Date(current).toISOString().slice(11, 23));
  }, 1000);
  if (timer.unref) timer.unref();
  return timer;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1] && process.argv.includes("--selftest")) {
  process.exitCode = runProviderRuntimeSelftest() ? 0 : 1;
}
