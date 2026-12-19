import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

export const ATIF_SCHEMA_VERSION = "ATIF-v1.8";

const isRecord = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
const own = (record, key) => (Object.hasOwn(record, key) ? record[key] : undefined);
const wholeInt = (value) => Number.isSafeInteger(value) && value >= 0;
const finiteNonNeg = (value) => typeof value === "number" && Number.isFinite(value) && value >= 0;
const nonEmptyString = (value) =>
  typeof value === "string" && value.trim().length > 0 ? value : undefined;

// Keep Omega's content-part shapes out of Harbor's stricter multimodal schema.
// Text stays readable; other parts retain their data as JSON text.
function messageText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return content === undefined ? "" : JSON.stringify(content);
  return content
    .map((part) =>
      isRecord(part) && own(part, "type") === "text" && typeof own(part, "text") === "string"
        ? own(part, "text")
        : JSON.stringify(part),
    )
    .join("\n");
}

function validReasoningEffort(value) {
  if (typeof value === "string" && value.trim().length > 0) return value;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  return undefined;
}

function extractStepMetrics(usage, explicitCostUsd) {
  const rec = isRecord(usage) ? usage : undefined;
  const promptTokens = rec
    ? (own(rec, "inputTokens") ?? own(rec, "prompt_tokens") ?? own(rec, "promptTokens"))
    : undefined;
  const rawOutput = rec
    ? (own(rec, "outputTokens") ?? own(rec, "completion_tokens") ?? own(rec, "completionTokens"))
    : undefined;
  const reasoningTokens = rec
    ? (own(rec, "reasoningTokens") ?? own(rec, "reasoning_tokens"))
    : undefined;
  const cachedTokens = rec
    ? (own(rec, "cacheReadInputTokens") ??
      own(rec, "cached_tokens") ??
      own(rec, "cachedTokens") ??
      own(rec, "cache_read_input_tokens"))
    : undefined;
  const usageCost = rec
    ? (own(rec, "costUsd") ?? own(rec, "cost_usd") ?? own(rec, "providerReportedCost"))
    : undefined;
  const costUsd = finiteNonNeg(explicitCostUsd)
    ? explicitCostUsd
    : finiteNonNeg(usageCost)
      ? usageCost
      : undefined;

  const metrics = {};
  if (wholeInt(promptTokens)) metrics.prompt_tokens = promptTokens;
  if (wholeInt(rawOutput)) {
    metrics.completion_tokens = wholeInt(reasoningTokens) ? rawOutput + reasoningTokens : rawOutput;
  } else if (wholeInt(reasoningTokens)) {
    metrics.completion_tokens = reasoningTokens;
  }
  if (wholeInt(cachedTokens)) metrics.cached_tokens = cachedTokens;
  if (costUsd !== undefined) metrics.cost_usd = costUsd;
  return Object.keys(metrics).length > 0 ? metrics : undefined;
}

function computeFinalMetrics(steps, options = {}) {
  let promptSum = 0;
  let hasPrompt = false;
  let completionSum = 0;
  let hasCompletion = false;
  let cachedSum = 0;
  let hasCached = false;
  let costSum = 0;
  let hasCost = false;

  for (const step of steps) {
    const metrics = own(step, "metrics");
    if (!isRecord(metrics)) continue;
    const prompt = own(metrics, "prompt_tokens");
    if (wholeInt(prompt)) {
      promptSum += prompt;
      hasPrompt = true;
    }
    const completion = own(metrics, "completion_tokens");
    if (wholeInt(completion)) {
      completionSum += completion;
      hasCompletion = true;
    }
    const cached = own(metrics, "cached_tokens");
    if (wholeInt(cached)) {
      cachedSum += cached;
      hasCached = true;
    }
    const cost = own(metrics, "cost_usd");
    if (finiteNonNeg(cost)) {
      costSum += cost;
      hasCost = true;
    }
  }

  const totalCostOverride = own(options, "totalCostUsd");
  if (!hasCost && finiteNonNeg(totalCostOverride)) {
    costSum = totalCostOverride;
    hasCost = true;
  }

  const hasAnyMetric = hasPrompt || hasCompletion || hasCached || hasCost;
  if (!hasAnyMetric && own(options, "includeEmptyFinalMetrics") !== true) {
    return undefined;
  }

  return {
    ...(hasPrompt ? { total_prompt_tokens: promptSum } : {}),
    ...(hasCompletion ? { total_completion_tokens: completionSum } : {}),
    ...(hasCached ? { total_cached_tokens: cachedSum } : {}),
    ...(hasCost ? { total_cost_usd: Number(costSum.toFixed(10)) } : {}),
    total_steps: steps.length,
  };
}

function extractReasoningText(eventData, detailResponse, buffered) {
  const candidates = [
    isRecord(detailResponse) ? own(detailResponse, "reasoningContent") : undefined,
    isRecord(detailResponse) ? own(detailResponse, "reasoning_content") : undefined,
    isRecord(detailResponse) ? own(detailResponse, "reasoning") : undefined,
    isRecord(eventData) ? own(eventData, "reasoningContent") : undefined,
    isRecord(eventData) ? own(eventData, "reasoning_content") : undefined,
    buffered,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.length > 0) return candidate;
  }
  return undefined;
}

function extractStepModelName(eventData, detailResponse) {
  const candidates = [
    isRecord(eventData) ? own(eventData, "responseModel") : undefined,
    isRecord(detailResponse) ? own(detailResponse, "model") : undefined,
    isRecord(eventData) ? own(eventData, "model") : undefined,
  ];
  for (const candidate of candidates) {
    const valid = nonEmptyString(candidate);
    if (valid !== undefined) return valid;
  }
  return undefined;
}

/**
 * Collect one harness task as Harbor ATIF-v1.8. Inject the two core detail
 * functions so this module also works beside a deployed or npm-installed
 * harness package. The caller supplies the installed agent version and closes
 * after the run.
 */
export function createAtifRecorder({
  agentName = "omega",
  agentVersion,
  modelName,
  reasoningEffort,
  core,
}) {
  if (typeof agentName !== "string" || typeof agentVersion !== "string") {
    throw new TypeError("ATIF requires an agent name and version");
  }
  const releaseDetail = core.registerTraceEventDetailConsumer();
  const steps = [];
  const calls = new Map();
  const pendingReasoning = new Map();
  const defaultEffort = validReasoningEffort(reasoningEffort);
  let sessionId;
  let closed = false;
  const callKey = (event, callId) => JSON.stringify([event.runId, callId]);

  function addStep(event, source, message) {
    sessionId ??= event.runId;
    const step = {
      step_id: steps.length + 1,
      ...(typeof event.timestamp === "string" ? { timestamp: event.timestamp } : {}),
      source,
      message,
    };
    steps.push(step);
    return step;
  }

  function addCall(event, step, id, name, args) {
    const call = {
      tool_call_id: id,
      function_name: name,
      arguments: structuredClone(isRecord(args) ? args : {}),
    };
    (step.tool_calls ??= []).push(call);
    const entry = { step, call };
    calls.set(callKey(event, id), entry);
    return entry;
  }

  /** @type {import("@omega/core").TraceSink} */
  const sink = {
    record(event) {
      if (closed) return;
      // Read using the original event identity, before any other sink releases
      // its WeakMap entry. Copy mutable arguments; render content immediately.
      const detail = core.traceEventDetail(event);
      const data = isRecord(event.data) ? event.data : {};
      switch (event.kind) {
        case "run.started": {
          const dataSession = nonEmptyString(own(data, "sessionId"));
          if (sessionId === undefined && dataSession !== undefined) {
            sessionId = dataSession;
          }
          if (isRecord(detail) && typeof own(detail, "systemPrompt") === "string") {
            addStep(event, "system", own(detail, "systemPrompt"));
          }
          if (isRecord(detail) && own(detail, "input") !== undefined) {
            addStep(event, "user", messageText(own(detail, "input")));
          }
          break;
        }
        case "model.stream.reasoning": {
          const chunk =
            (isRecord(detail) && typeof own(detail, "content") === "string"
              ? own(detail, "content")
              : undefined) ??
            (typeof own(data, "content") === "string" ? own(data, "content") : undefined);
          if (chunk) {
            const key = String(event.runId ?? "");
            pendingReasoning.set(key, (pendingReasoning.get(key) ?? "") + chunk);
          }
          break;
        }
        case "model.responded": {
          const response = isRecord(detail) ? own(detail, "response") : undefined;
          if (!isRecord(response)) break;
          const runKey = String(event.runId ?? "");
          const buffered = pendingReasoning.get(runKey);
          pendingReasoning.delete(runKey);
          const step = addStep(event, "agent", messageText(own(response, "content")));
          const stepModel = extractStepModelName(data, response);
          if (stepModel !== undefined) step.model_name = stepModel;
          const stepEffort = validReasoningEffort(own(data, "reasoningEffort")) ?? defaultEffort;
          if (stepEffort !== undefined) step.reasoning_effort = stepEffort;
          const reasoning = extractReasoningText(data, response, buffered);
          if (reasoning !== undefined) step.reasoning_content = reasoning;
          const stepMetrics = extractStepMetrics(
            own(data, "usage") ?? own(response, "usage"),
            own(data, "providerReportedCost") ?? own(data, "costUsd"),
          );
          if (stepMetrics !== undefined) step.metrics = stepMetrics;
          for (const call of own(response, "toolCalls") ?? []) {
            addCall(event, step, call.id, call.name, call.arguments);
          }
          break;
        }
        case "tool.started": {
          const callId = own(data, "callId");
          const name = own(data, "name");
          if (typeof callId !== "string" || typeof name !== "string") break;
          const entry = calls.get(callKey(event, callId));
          const detailArgs = isRecord(detail) ? own(detail, "arguments") : undefined;
          if (entry) {
            // An approval or middleware may have changed what actually ran.
            if (detailArgs !== undefined) {
              entry.call.arguments = structuredClone(isRecord(detailArgs) ? detailArgs : {});
            }
          } else {
            // Resumed execution can start a tool without a model response.
            addCall(event, addStep(event, "agent", ""), callId, name, detailArgs);
          }
          break;
        }
        case "tool.finished": {
          const entry = calls.get(callKey(event, own(data, "callId")));
          if (!entry) break; // Never emit a dangling Harbor source_call_id.
          const detailErr = isRecord(detail) ? own(detail, "error") : undefined;
          const detailRes = isRecord(detail) ? own(detail, "result") : undefined;
          const value = detailErr ?? (detailRes === undefined ? own(data, "error") : detailRes);
          const result = { source_call_id: entry.call.tool_call_id };
          if (value !== undefined) {
            result.content = typeof value === "string" ? value : JSON.stringify(value);
          }
          (entry.step.observation ??= { results: [] }).results.push(result);
          break;
        }
        // Requests repeat conversation history; run.finished repeats the final
        // response. Neither is a new step, nor are unrelated telemetry events.
        default:
          break;
      }
    },
  };

  return {
    sink,
    toTrajectory(options = {}) {
      if (steps.length === 0) return null;
      const finalMetrics = computeFinalMetrics(steps, options);
      return structuredClone({
        schema_version: ATIF_SCHEMA_VERSION,
        ...(sessionId !== undefined ? { session_id: sessionId } : {}),
        agent: {
          name: agentName,
          version: agentVersion,
          ...(modelName === undefined ? {} : { model_name: modelName }),
        },
        steps,
        ...(finalMetrics !== undefined ? { final_metrics: finalMetrics } : {}),
      });
    },
    close() {
      if (closed) return;
      closed = true;
      releaseDetail();
    },
  };
}

/**
 * Parse newline-delimited JSON records from a recorded Omega session or trace
 * JSONL transcript. Blank lines are ignored; malformed lines raise SyntaxError.
 */
export function parseTranscriptJsonl(text) {
  if (typeof text !== "string") {
    throw new TypeError("Transcript JSONL input must be a string");
  }
  const records = [];
  const lines = text.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index].trim();
    if (line.length === 0) continue;
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch (error) {
      throw new SyntaxError(
        `Invalid JSON on transcript line ${index + 1}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (!isRecord(parsed)) {
      throw new SyntaxError(`Transcript line ${index + 1} must be a JSON object`);
    }
    records.push(parsed);
  }
  return records;
}

function normalizeCallArguments(rawArgs) {
  if (isRecord(rawArgs)) return structuredClone(rawArgs);
  if (typeof rawArgs === "string") {
    try {
      const parsed = JSON.parse(rawArgs);
      if (isRecord(parsed)) return parsed;
      return { raw: parsed };
    } catch {
      return { raw: rawArgs };
    }
  }
  return {};
}

function normalizeMessageToolCalls(record) {
  const rawCalls = own(record, "tool_calls") ?? own(record, "toolCalls");
  if (!Array.isArray(rawCalls)) return [];
  const out = [];
  for (const item of rawCalls) {
    if (!isRecord(item)) continue;
    const fn = isRecord(own(item, "function")) ? own(item, "function") : undefined;
    const id = own(item, "tool_call_id") ?? own(item, "id") ?? own(item, "callId");
    const name =
      own(item, "function_name") ?? own(item, "name") ?? (fn ? own(fn, "name") : undefined);
    if (typeof id !== "string" || typeof name !== "string") continue;
    const args = own(item, "arguments") ?? (fn ? own(fn, "arguments") : undefined);
    out.push({ tool_call_id: id, function_name: name, arguments: normalizeCallArguments(args) });
  }
  return out;
}

/**
 * Deterministically export an array of recorded Omega trace-event records
 * (`kind`-based) or session/conversation message records (`role`-based) into a
 * Harbor ATIF-v1.8 trajectory object.
 */
export function exportTranscriptToAtif(
  records,
  {
    agentName = "omega",
    agentVersion,
    modelName,
    sessionId,
    reasoningEffort,
    totalCostUsd,
    includeEmptyFinalMetrics = false,
  } = {},
) {
  if (!Array.isArray(records)) {
    throw new TypeError("records must be an array");
  }
  if (typeof agentName !== "string" || typeof agentVersion !== "string") {
    throw new TypeError("ATIF requires an agent name and version");
  }

  const hasTraceEvents = records.some(
    (item) => isRecord(item) && typeof own(item, "kind") === "string",
  );
  if (hasTraceEvents) {
    const details = new WeakMap();
    const core = {
      registerTraceEventDetailConsumer: () => () => {},
      traceEventDetail: (event) => details.get(event),
    };
    const recorder = createAtifRecorder({
      agentName,
      agentVersion,
      modelName,
      reasoningEffort,
      core,
    });
    try {
      for (const item of records) {
        if (!isRecord(item) || typeof own(item, "kind") !== "string") continue;
        const event = {
          id: own(item, "id"),
          traceId: own(item, "traceId"),
          runId: own(item, "runId") ?? sessionId ?? "omega-session",
          kind: own(item, "kind"),
          ...(typeof own(item, "timestamp") === "string" ? { timestamp: own(item, "timestamp") } : {}),
          data: isRecord(own(item, "data")) ? own(item, "data") : {},
        };
        const detail = own(item, "detail");
        if (isRecord(detail)) details.set(event, detail);
        recorder.sink.record(event);
      }
      const trajectory = recorder.toTrajectory({ totalCostUsd, includeEmptyFinalMetrics });
      if (trajectory && sessionId !== undefined) trajectory.session_id = sessionId;
      return trajectory;
    } finally {
      recorder.close();
    }
  }

  const steps = [];
  const callToStep = new Map();
  const defaultEffort = validReasoningEffort(reasoningEffort);
  let resolvedSessionId = nonEmptyString(sessionId);

  for (const record of records) {
    if (!isRecord(record)) continue;
    resolvedSessionId ??= nonEmptyString(own(record, "session_id") ?? own(record, "sessionId"));
    const role = own(record, "role");
    const timestamp =
      typeof own(record, "timestamp") === "string" ? own(record, "timestamp") : undefined;

    if (role === "system" || role === "user") {
      steps.push({
        step_id: steps.length + 1,
        ...(timestamp !== undefined ? { timestamp } : {}),
        source: role,
        message: messageText(own(record, "content") ?? own(record, "message") ?? ""),
      });
      continue;
    }

    if (role === "assistant" || role === "agent") {
      const step = {
        step_id: steps.length + 1,
        ...(timestamp !== undefined ? { timestamp } : {}),
        source: "agent",
        message: messageText(own(record, "content") ?? own(record, "message") ?? ""),
      };
      const stepModel = nonEmptyString(own(record, "model_name") ?? own(record, "model"));
      if (stepModel !== undefined) step.model_name = stepModel;
      const stepEffort =
        validReasoningEffort(own(record, "reasoning_effort") ?? own(record, "reasoningEffort")) ??
        defaultEffort;
      if (stepEffort !== undefined) step.reasoning_effort = stepEffort;
      const reasoning = extractReasoningText(record, record, undefined);
      if (reasoning !== undefined) step.reasoning_content = reasoning;
      const toolCalls = normalizeMessageToolCalls(record);
      if (toolCalls.length > 0) {
        step.tool_calls = toolCalls;
        for (const call of toolCalls) {
          callToStep.set(call.tool_call_id, step);
        }
      }
      const stepMetrics = extractStepMetrics(
        own(record, "metrics") ?? own(record, "usage"),
        own(record, "cost_usd") ?? own(record, "costUsd"),
      );
      if (stepMetrics !== undefined) step.metrics = stepMetrics;
      steps.push(step);
      continue;
    }

    if (role === "tool") {
      const callId =
        own(record, "tool_call_id") ?? own(record, "toolCallId") ?? own(record, "callId");
      if (typeof callId !== "string") continue;
      const originating = callToStep.get(callId);
      if (!originating) continue; // Never emit a dangling source_call_id.
      const errorVal = own(record, "error");
      const contentVal = errorVal ?? own(record, "content") ?? own(record, "result");
      const result = { source_call_id: callId };
      if (contentVal !== undefined) {
        result.content = typeof contentVal === "string" ? contentVal : JSON.stringify(contentVal);
      }
      (originating.observation ??= { results: [] }).results.push(result);
    }
  }

  if (steps.length === 0) return null;
  const finalMetrics = computeFinalMetrics(steps, { totalCostUsd, includeEmptyFinalMetrics });
  return structuredClone({
    schema_version: ATIF_SCHEMA_VERSION,
    ...(resolvedSessionId !== undefined ? { session_id: resolvedSessionId } : {}),
    agent: {
      name: agentName,
      version: agentVersion,
      ...(modelName === undefined ? {} : { model_name: modelName }),
    },
    steps,
    ...(finalMetrics !== undefined ? { final_metrics: finalMetrics } : {}),
  });
}

/** Write an ATIF trajectory JSON document atomically (tmp + rename). */
export function writeAtifTrajectory(filePath, trajectory) {
  if (typeof filePath !== "string" || filePath.length === 0) {
    throw new TypeError("filePath must be a non-empty string");
  }
  mkdirSync(dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tempPath, `${JSON.stringify(trajectory, null, 2)}\n`, "utf8");
  renameSync(tempPath, filePath);
}

function runCli(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      input: { type: "string" },
      output: { type: "string" },
      "agent-name": { type: "string" },
      "agent-version": { type: "string" },
      model: { type: "string" },
      effort: { type: "string" },
      "session-id": { type: "string" },
    },
  });
  if (!values.input || !values.output || !values["agent-version"]) {
    process.stderr.write(
      "Usage: node omega-atif.mjs --input <transcript.jsonl> --output <trajectory.json> --agent-version <ver> [--model <provider/model>] [--effort <level>] [--session-id <id>]\n",
    );
    return 2;
  }
  const records = parseTranscriptJsonl(readFileSync(values.input, "utf8"));
  const trajectory = exportTranscriptToAtif(records, {
    agentName: values["agent-name"] ?? "omega",
    agentVersion: values["agent-version"],
    modelName: values.model,
    reasoningEffort: values.effort,
    sessionId: values["session-id"],
  });
  if (trajectory === null) {
    process.stderr.write("omega-atif: transcript contained no exportable ATIF steps.\n");
    return 1;
  }
  writeAtifTrajectory(values.output, trajectory);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exit(runCli(process.argv.slice(2)));
}
