// openai-rsi-provider - OpenAI Responses provider for omega-org RSI runs.
//
// Kept separate from omega-org.mjs so the society runner can switch brains
// without embedding provider-specific plumbing in the orchestrator.
import { appendFileSync, renameSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { resolveRuntimeLayout } from "../components/runtime-paths.mjs";

const DEFAULT_BASE_URL = "https://api.openai.com/v1";
const DEFAULT_MODEL_SPEC = "openai:gpt-5.5";
const DEFAULT_REASONING_EFFORT = "xhigh";
const DEFAULT_TIMEOUT_MS = 600000;
const LLMLOG = process.env.OMEGA_LLM_LOG || resolve(resolveRuntimeLayout().stateRoot, "llm-calls.jsonl");
const LLMLOG_MAX_BYTES = Math.max(16, Number(process.env.OMEGA_LLM_LOG_MAX_MB || 256)) * 1024 * 1024;
const LLMLOG_PROMPT_CHARS = Math.max(0, Number(process.env.OMEGA_LLM_LOG_PROMPT_CHARS || 800));
const LLMLOG_RESPONSE_CHARS = Math.max(0, Number(process.env.OMEGA_LLM_LOG_RESPONSE_CHARS || 1200));
let llmLogCount = 0;

function positiveInteger(value) {
  if (value === undefined || value === null || String(value).trim() === "") return undefined;
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : undefined;
}

export function loadOpenAiApiKey(env = process.env) {
  if (env.OPENAI_API_KEY) return { key: env.OPENAI_API_KEY, source: "env:OPENAI_API_KEY" };
  if (env.OMEGA_OPENAI_API_KEY) return { key: env.OMEGA_OPENAI_API_KEY, source: "env:OMEGA_OPENAI_API_KEY" };
  return { key: "", source: "" };
}

export function openAiWireModel(modelSpec = DEFAULT_MODEL_SPEC) {
  return String(modelSpec || DEFAULT_MODEL_SPEC).replace(/^openai:/i, "");
}

export function withResponsesMaxOutputTokens(fetchImpl = fetch, maxOutputTokens = 0) {
  const maxOut = positiveInteger(maxOutputTokens);
  if (!maxOut) return fetchImpl;
  return async function responsesMaxOutputFetch(input, init = {}) {
    try {
      const url = typeof input === "string" ? input : String(input && input.url || input);
      if (url.includes("/responses") && init && init.body !== undefined) {
        const body = JSON.parse(String(init.body));
        if (body && typeof body === "object" && body.max_output_tokens === undefined) {
          return fetchImpl(input, { ...init, body: JSON.stringify({ ...body, max_output_tokens: maxOut }) });
        }
      }
    } catch {}
    return fetchImpl(input, init);
  };
}

function flatMessages(req) {
  try {
    const m = req && (req.messages || req.input || req);
    if (Array.isArray(m)) {
      return m.map((x) => "[" + (x.role || "?") + "] " + (typeof x.content === "string" ? x.content : JSON.stringify(x.content))).join("\n");
    }
    return JSON.stringify(m);
  } catch {
    return "";
  }
}

function chunkText(chunk) {
  try {
    return chunk && (chunk.delta && chunk.delta.content || chunk.content || chunk.text || (chunk.response && chunk.response.content) || "");
  } catch {
    return "";
  }
}

function rotateLog() {
  try {
    if (statSync(LLMLOG).size > LLMLOG_MAX_BYTES) renameSync(LLMLOG, LLMLOG + "." + Date.now() + ".bak");
  } catch {}
}

function logCall(rec) {
  try {
    if ((++llmLogCount % 25) === 0) rotateLog();
    appendFileSync(LLMLOG, JSON.stringify({
      n: llmLogCount,
      ts: new Date().toISOString(),
      model: rec.model,
      transport: rec.transport,
      kind: rec.kind,
      promptChars: String(rec.prompt || "").length,
      respChars: String(rec.response || "").length,
      prompt: String(rec.prompt || "").slice(0, LLMLOG_PROMPT_CHARS),
      response: String(rec.response || "").slice(0, LLMLOG_RESPONSE_CHARS),
      ...(rec.error ? { error: rec.error } : {}),
    }) + "\n");
  } catch {}
}

export function createOpenAiRsiProvider({
  core,
  modelSpec = DEFAULT_MODEL_SPEC,
  baseUrl = process.env.OMEGA_OPENAI_BASE_URL || DEFAULT_BASE_URL,
  reasoningEffort = process.env.OMEGA_ORG_REASONING_EFFORT || process.env.OMEGA_OPENAI_REASONING_EFFORT || DEFAULT_REASONING_EFFORT,
  timeoutMs = Math.max(0, Number(process.env.OMEGA_OPENAI_REQ_TIMEOUT_MS || process.env.OMEGA_ORG_MODEL_REQ_TIMEOUT_MS || DEFAULT_TIMEOUT_MS)),
  maxOutputTokens,
  env = process.env,
} = {}) {
  if (!core || typeof core.StructuredResponsesProvider !== "function") {
    throw new Error("StructuredResponsesProvider is not available in the loaded omega core build");
  }
  const keyInfo = loadOpenAiApiKey(env);
  if (!keyInfo.key) throw new Error("OPENAI_API_KEY not found for OpenAI RSI provider");
  const model = openAiWireModel(modelSpec);
  const maxOut = positiveInteger(maxOutputTokens ?? env.OMEGA_ORG_MAX_OUTPUT_TOKENS ?? env.OMEGA_OPENAI_MAX_OUTPUT_TOKENS ?? env.OMEGA_MODEL_MAX_OUTPUT_TOKENS);
  const inner = new core.StructuredResponsesProvider({
    id: modelSpec,
    model,
    baseUrl,
    apiKey: keyInfo.key,
    reasoningEffort,
    timeoutMs,
    store: false,
    fetch: withResponsesMaxOutputTokens(fetch, maxOut),
  });
  return {
    id: modelSpec,
    supports: inner.supports,
    omegaProvider: "openai-responses",
    omegaModel: model,
    omegaReasoningEffort: reasoningEffort,
    omegaMaxOutputTokens: maxOut || null,
    omegaCredentialSource: keyInfo.source,
    async generate(req) {
      const prompt = flatMessages(req);
      try {
        const res = await inner.generate(req);
        logCall({ model, transport: "openai-responses(reasoning:" + reasoningEffort + (maxOut ? ",max_output:" + maxOut : "") + ")", kind: "generate", prompt, response: res && res.content });
        return res;
      } catch (e) {
        logCall({ model, transport: "openai-responses(reasoning:" + reasoningEffort + (maxOut ? ",max_output:" + maxOut : "") + ")", kind: "generate", prompt, error: String(e && e.message || e).slice(0, 240) });
        throw e;
      }
    },
    async *stream(req) {
      const prompt = flatMessages(req);
      let acc = "";
      try {
        for await (const chunk of inner.stream(req)) {
          acc += chunkText(chunk);
          yield chunk;
        }
        logCall({ model, transport: "openai-responses-stream(reasoning:" + reasoningEffort + (maxOut ? ",max_output:" + maxOut : "") + ")", kind: "stream", prompt, response: acc });
      } catch (e) {
        logCall({ model, transport: "openai-responses-stream(reasoning:" + reasoningEffort + (maxOut ? ",max_output:" + maxOut : "") + ")", kind: "stream", prompt, response: acc, error: String(e && e.message || e).slice(0, 240) });
        throw e;
      }
    },
  };
}
