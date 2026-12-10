import http from "node:http";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const omegaRoot = resolve(here, "../../../..");
const STOP_MARKERS = ["###STOP###", "###TRANSFER###", "###OUT-OF-SCOPE###"];

function textContent(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((part) => part?.type === "text" && typeof part.text === "string")
    .map((part) => part.text)
    .join("");
}

function terminationMarker(text) {
  return STOP_MARKERS.find((marker) => text.includes(marker));
}

function toolResultContent(result) {
  const value = result.ok === false
    ? { ok: false, error: result.error ?? result.result ?? "Tau2 user tool failed" }
    : result.result ?? null;
  return JSON.stringify(value);
}

export async function runTau2UserSimulatorTurn({
  state,
  input,
  provider,
  callTool,
  persist = async () => {},
  maxSteps = 32,
  reasoningEffort = "xhigh",
}) {
  if (state?.kind !== "tau2-user-simulator-state/v1") {
    throw new Error("unsupported Tau2 user simulator state");
  }
  const initial = input?.initial === true;
  const inbound = initial ? state.initialAgentMessage : input?.assistantOutput;
  if (typeof inbound !== "string" || inbound.trim().length === 0) {
    throw new Error(initial ? "Tau2 initial agent message is missing" : "assistantOutput is required for a Tau2 follow-up");
  }

  const messages = [...(Array.isArray(state.messages) ? state.messages : [])];
  messages.push({ role: "user", content: inbound });
  const turn = {
    kind: initial ? "initial" : "followup",
    assistantInput: inbound,
    userToolCalls: [],
  };
  let nextState = { ...state, messages, turns: [...(state.turns ?? [])] };
  await persist(nextState);

  const toolsByModelName = new Map(
    (state.tools ?? []).map((tool) => [tool.nativeName, tool]),
  );
  const modelTools = (state.tools ?? []).map((tool) => ({
    name: tool.nativeName,
    description: tool.description,
    inputSchema: tool.inputSchema,
  }));
  const model = state.model?.model ?? "gpt-5.5";
  const agent = {
    id: "tau2-user-simulator",
    name: "Tau2 User Simulator",
    instructions: state.systemPrompt,
    model,
    sandbox: { mode: "none" },
  };

  for (let step = 0; step < maxSteps; step += 1) {
    const response = await provider.generate({
      agent,
      messages: [{ role: "system", content: state.systemPrompt }, ...messages],
      tools: modelTools,
      modalities: ["text"],
      reasoningEffort,
    });
    const content = textContent(response.content).trim();
    const toolCalls = response.toolCalls ?? [];
    if (content.length > 0 && toolCalls.length > 0) {
      throw new Error("Tau2 user simulator returned text and tool calls in the same turn");
    }

    if (toolCalls.length > 0) {
      messages.push({ role: "assistant", content: "", toolCalls });
      for (const call of toolCalls) {
        const tool = toolsByModelName.get(call.name);
        if (tool === undefined) throw new Error(`Tau2 user simulator requested unknown tool ${call.name}`);
        const result = await callTool(tool, call.arguments ?? {});
        turn.userToolCalls.push({
          id: call.id,
          name: call.name,
          surfaceName: tool.name,
          arguments: call.arguments ?? {},
          ok: result.ok !== false,
        });
        messages.push({
          role: "tool",
          name: call.name,
          toolCallId: call.id,
          content: toolResultContent(result),
        });
        nextState = { ...nextState, messages: [...messages] };
        await persist(nextState);
      }
      continue;
    }

    if (content.length === 0) throw new Error("Tau2 user simulator returned an empty response");
    messages.push({ role: "assistant", content });
    const marker = terminationMarker(content);
    turn.userOutput = content;
    turn.done = marker !== undefined;
    if (marker !== undefined) turn.termination = marker;
    nextState = {
      ...nextState,
      messages: [...messages],
      turns: [...nextState.turns, turn],
    };
    await persist(nextState);
    return {
      state: nextState,
      done: marker !== undefined,
      ...(marker !== undefined ? { reason: marker } : { prompt: content }),
      userToolCalls: turn.userToolCalls,
    };
  }
  throw new Error(`Tau2 user simulator exceeded ${maxSteps} internal model/tool steps`);
}

function writeJsonAtomic(path, value) {
  const temporaryPath = `${path}.${process.pid}.tmp`;
  writeFileSync(temporaryPath, `${JSON.stringify(value, null, 2)}\n`);
  renameSync(temporaryPath, path);
}

function callPrivateTool(service, tool, argumentsValue) {
  return new Promise((resolveCall, reject) => {
    const body = JSON.stringify({ toolName: tool.name, arguments: argumentsValue });
    const target = new URL(service.url);
    const request = http.request({
      hostname: target.hostname,
      port: Number(target.port),
      path: "/call",
      method: "POST",
      headers: {
        authorization: `Bearer ${service.token}`,
        "content-type": "application/json",
        "content-length": Buffer.byteLength(body),
      },
    }, (response) => {
      let raw = "";
      response.setEncoding("utf8");
      response.on("data", (chunk) => { raw += chunk; });
      response.on("end", () => {
        let output;
        try { output = JSON.parse(raw); } catch { output = undefined; }
        if (response.statusCode !== 200 || output === undefined) {
          reject(new Error(`Tau2 private user tool failed with HTTP ${response.statusCode ?? "?"}`));
          return;
        }
        resolveCall(output);
      });
    });
    request.on("error", reject);
    request.end(body);
  });
}

async function resolveCodexProvider(state, env) {
  const backendUrl = pathToFileURL(resolve(omegaRoot, "packages/cli/dist/connect/backend.js")).href;
  const { resolveConnectBackend } = await import(backendUrl);
  const model = env.TUI_SIM_USER_MODEL?.trim() || state.model?.model || "gpt-5.5";
  const resolution = await resolveConnectBackend({ vendor: "openai", model, env });
  if (!resolution.ok) throw new Error(resolution.reason);
  if (resolution.authMode !== "oauth") {
    throw new Error("Tau2 live user simulation requires the stored Codex OAuth credential");
  }
  return { provider: resolution.provider, model: resolution.model, authMode: resolution.authMode, source: resolution.source };
}

async function main() {
  const statePath = process.argv[2];
  if (!statePath) throw new Error("usage: node tau2-user-simulator.mjs <private-state-path>");
  const resolvedStatePath = resolve(statePath);
  const state = JSON.parse(readFileSync(resolvedStatePath, "utf8"));
  const inputText = readFileSync(0, "utf8").trim();
  const input = inputText ? JSON.parse(inputText) : {};
  const resolved = await resolveCodexProvider(state, process.env);
  state.model = {
    vendor: "openai",
    model: resolved.model,
    authMode: resolved.authMode,
    source: resolved.source,
  };
  const result = await runTau2UserSimulatorTurn({
    state,
    input,
    provider: resolved.provider,
    callTool: (tool, argumentsValue) => callPrivateTool(state.service, tool, argumentsValue),
    persist: async (nextState) => writeJsonAtomic(resolvedStatePath, nextState),
    maxSteps: Number(process.env.TUI_SIM_USER_MAX_STEPS ?? 32),
    reasoningEffort: process.env.TUI_SIM_USER_EFFORT ?? process.env.TUI_SIM_EFFORT ?? "xhigh",
  });
  console.log(JSON.stringify({
    ok: true,
    done: result.done,
    ...(result.prompt !== undefined ? { prompt: result.prompt } : {}),
    ...(result.reason !== undefined ? { reason: result.reason } : {}),
    userToolCalls: result.userToolCalls,
    provider: state.model,
  }));
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
