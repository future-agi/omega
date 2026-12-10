import { fileURLToPath } from "node:url";

export const ARTIFACT_FINALIZER_PROTOCOL = "omega-artifact-finalizer/v0";

function artifactPartText(value) {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(artifactPartText).join("");
  if (value && typeof value === "object") {
    return artifactPartText(value.text ?? value.content ?? value.delta ?? value.output ?? value.result ?? "");
  }
  return "";
}

export function extractArtifactText(output) {
  if (typeof output === "string") return output;
  if (Array.isArray(output)) return output.map(artifactPartText).join("");
  const c = output && output.content;
  const fromContent = artifactPartText(c);
  if (fromContent) return fromContent;
  const choice = Array.isArray(output && output.choices) ? output.choices[0] : null;
  const fromChoice = artifactPartText(
    choice && (
      choice.message?.content ??
      choice.delta?.content ??
      choice.text ??
      choice.content
    )
  );
  if (fromChoice) return fromChoice;
  return artifactPartText(output && (output.text ?? output.message?.content ?? output.response?.content));
}

function directEnabled(benchmark, env = process.env) {
  if (env.OMEGA_ORG_ARTIFACT_FINALIZE_DIRECT === "0") return false;
  const b = String(benchmark || "").toLowerCase();
  if (b === "arc" && env.OMEGA_ORG_ARC_FINALIZE_DIRECT === "0") return false;
  return true;
}

function finalizerLabel(value) {
  return String(value || "artifact-finalize").replace(/[^a-zA-Z0-9:_-]+/g, "_");
}

export function selectProviderGenerateLanes(provider, env = process.env, options = {}) {
  if (!provider) return null;
  const preferReasoning = options.preferReasoning !== false;
  const fastOk = env.OMEGA_ORG_ARTIFACT_FINALIZE_FAST !== "0";
  let names;
  if (!fastOk) names = [["generate", "direct-provider"]];
  else if (preferReasoning) names = [["generateArtifact", "direct-artifact-provider"], ["generatePlain", "direct-plain-provider"], ["fastGenerate", "direct-fast-provider"], ["generate", "direct-provider"]];
  else names = [["generatePlain", "direct-plain-provider"], ["fastGenerate", "direct-fast-provider"], ["generateArtifact", "direct-artifact-provider"], ["generate", "direct-provider"]];
  const lanes = [];
  for (const [name, method] of names) {
    if (typeof provider[name] === "function") lanes.push({ fn: provider[name].bind(provider), method, name });
  }
  return lanes;
}

function selectProviderGenerate(provider, env = process.env) {
  const lanes = selectProviderGenerateLanes(provider, env);
  return lanes && lanes[0] ? lanes[0] : null;
}

function selectProviderStreamLanes(provider, env = process.env) {
  if (!provider || env.OMEGA_ORG_ARTIFACT_FINALIZE_STREAM === "0") return [];
  const fastOk = env.OMEGA_ORG_ARTIFACT_FINALIZE_FAST !== "0";
  const names = fastOk
    ? [["streamArtifact", "direct-artifact-stream-provider"], ["streamPlain", "direct-plain-stream-provider"]]
    : [];
  if (env.OMEGA_ORG_ARTIFACT_FINALIZE_STREAM_FULL === "1") names.push(["stream", "direct-stream-provider"]);
  const lanes = [];
  for (const [name, method] of names) {
    if (typeof provider[name] === "function") lanes.push({ fn: provider[name].bind(provider), method, name });
  }
  return lanes;
}

function selectProviderStream(provider, env = process.env) {
  const lanes = selectProviderStreamLanes(provider, env);
  return lanes && lanes[0] ? lanes[0] : null;
}

function partText(value) {
  return artifactPartText(value);
}

function rawDeltaText(raw) {
  try {
    const choice = Array.isArray(raw && raw.choices) ? raw.choices[0] : null;
    const delta = choice && choice.delta;
    if (typeof delta?.content === "string") return delta.content;
    if (typeof choice?.message?.content === "string") return choice.message.content;
    if (typeof raw?.delta === "string") return raw.delta;
    if (typeof raw?.text === "string") return raw.text;
    return "";
  } catch {
    return "";
  }
}

function streamEventText(event) {
  if (!event) return { text: "", terminal: "" };
  if (typeof event === "string") return { text: event, terminal: "" };
  if (event.kind === "model.stream.delta") return { text: partText(event.content), terminal: "" };
  if (event.kind === "model.stream.completed") return { text: "", terminal: extractArtifactText(event.response) };
  if (event.raw) return { text: "", raw: rawDeltaText(event.raw), terminal: "" };
  if (event.delta || event.text || event.content) return { text: partText(event.delta || event.text || event.content), terminal: "" };
  return { text: "", terminal: "" };
}

function hasLikelyCompleteArtifact(text) {
  const s = String(text || "");
  const fences = s.match(/```/g);
  if (fences && fences.length >= 2) return true;
  if (/FINAL ANSWER:\s*\S+/i.test(s)) return true;
  return false;
}

function artifactUsability(benchmark, content) {
  const s = String(content || "").trim();
  if (!s) return { ok: false, reason: "empty" };
  if (/‹[^›]{0,120}(?:exec_command|ddg_|terminal|tool_call|directories_list|function-call)/i.test(s)) return { ok: false, reason: "tool-chatter" };
  const b = String(benchmark || "general").toLowerCase();
  if (b === "arc") return /```python[\s\S]*def\s+solve\s*\(/i.test(s) || /def\s+solve\s*\(/.test(s)
    ? { ok: true, reason: "arc-solver" }
    : { ok: false, reason: "no-arc-solver" };
  if (b === "swe") return /```diff[\s\S]*```/i.test(s) || /^diff --git\s/m.test(s) || /^@@\s/m.test(s)
    ? { ok: true, reason: "swe-diff" }
    : { ok: false, reason: "no-diff" };
  if (b === "tb2") return /```(?:bash|sh|diff)[\s\S]*```/i.test(s) || /^diff --git\s/m.test(s)
    ? { ok: true, reason: "tb2-artifact" }
    : { ok: false, reason: "no-tb2-script-or-diff" };
  if (/\bFINAL ANSWER:\s*\S+/i.test(s)) return { ok: true, reason: "final-answer" };
  if (/```[\s\S]*```/.test(s)) return { ok: true, reason: "fenced-artifact" };
  return { ok: true, reason: "text-artifact" };
}

async function directProviderGenerate({ provider, selected, label, timeoutMs, instructions, prompt, env }) {
  selected = selected || selectProviderGenerate(provider, env);
  if (!selected) throw new Error(label + " has no provider generate backend");
  const ac = new AbortController();
  let timer = null;
  const ms = Math.max(1, Number(timeoutMs) || 1);
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const err = new Error(label + " timeout");
      try { ac.abort(err); } catch {}
      reject(err);
    }, ms);
  });
  try {
    const request = {
      messages: [{ role: "user", content: String(instructions || "").trim() + "\n\n" + String(prompt || "") }],
      tools: [],
      modalities: ["text"],
      temperature: 0,
      metadata: { maxOutputTokens: Math.max(128, Number(env.OMEGA_ORG_ARTIFACT_MAX_TOKENS || 1400)) },
      signal: ac.signal,
    };
    const out = await Promise.race([selected.fn(request), timeout]);
    return { protocol: ARTIFACT_FINALIZER_PROTOCOL, method: selected.method, content: extractArtifactText(out), raw: out };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function directProviderStream({ provider, selected, label, timeoutMs, instructions, prompt, env }) {
  selected = selected || selectProviderStream(provider, env);
  if (!selected) throw new Error(label + " has no provider stream backend");
  const ac = new AbortController();
  let timer = null;
  const ms = Math.max(1, Number(timeoutMs) || 1);
  let iterator = null;
  let deltaText = "";
  let rawText = "";
  let terminalText = "";
  const partialMinChars = Math.max(1, Number(env.OMEGA_ORG_ARTIFACT_PARTIAL_MIN_CHARS || 24));
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const err = new Error(label + " timeout");
      try { ac.abort(err); } catch {}
      reject(err);
    }, ms);
  });
  const request = {
    messages: [{ role: "user", content: String(instructions || "").trim() + "\n\n" + String(prompt || "") }],
    tools: [],
    modalities: ["text"],
    temperature: 0,
    metadata: { maxOutputTokens: Math.max(128, Number(env.OMEGA_ORG_ARTIFACT_MAX_TOKENS || 1400)) },
    signal: ac.signal,
  };
  const currentText = () => deltaText || rawText || terminalText;
  try {
    iterator = selected.fn(request)[Symbol.asyncIterator]();
    while (true) {
      const step = await Promise.race([iterator.next(), timeout]);
      if (!step || step.done) break;
      const piece = streamEventText(step.value);
      if (piece.text) deltaText += piece.text;
      else if (piece.raw && !deltaText) rawText += piece.raw;
      if (piece.terminal && !deltaText && !rawText) terminalText = piece.terminal;
      if (hasLikelyCompleteArtifact(currentText())) {
        try { Promise.resolve(iterator.return?.()).catch(() => {}); } catch {}
        break;
      }
    }
    return { protocol: ARTIFACT_FINALIZER_PROTOCOL, method: selected.method, content: currentText(), raw: null };
  } catch (e) {
    const partial = currentText();
    if (partial && partial.length >= partialMinChars) {
      return { protocol: ARTIFACT_FINALIZER_PROTOCOL, method: selected.method + "-partial", content: partial, partial: true, error: String(e && e.message ? e.message : e) };
    }
    throw e;
  } finally {
    if (timer) clearTimeout(timer);
    try { ac.abort(); } catch {}
    if (iterator) {
      try { Promise.resolve(iterator.return?.()).catch(() => {}); } catch {}
    }
  }
}

async function runDirectFinalizerLanes({ provider, benchmark, label, timeoutMs, instructions, prompt, env }) {
  const lanes = [
    ...selectProviderStreamLanes(provider, env).map((lane) => ({ type: "stream", lane })),
    ...selectProviderGenerateLanes(provider, env).map((lane) => ({ type: "generate", lane })),
  ];
  const totalMs = Math.max(1, Number(timeoutMs) || 1);
  const deadlineMs = Date.now() + totalMs;
  const configuredLaneMs = Math.floor(Number(env.OMEGA_ORG_ARTIFACT_FINALIZE_LANE_MS));
  const defaultLaneMs = Math.max(1000, Math.floor(totalMs / Math.max(1, Math.min(lanes.length || 1, 4))));
  const laneBudgetMs = Number.isFinite(configuredLaneMs) && configuredLaneMs > 0 ? configuredLaneMs : defaultLaneMs;
  const attempts = [];
  let bestInvalid = null;
  let lastError = null;
  for (const attempt of lanes) {
    const remainingMs = Math.floor(deadlineMs - Date.now());
    if (remainingMs <= 0) {
      attempts.push({ method: attempt.lane.method, ok: false, error: "finalizer global timeout exhausted" });
      break;
    }
    const attemptTimeoutMs = Math.max(1, Math.min(laneBudgetMs, remainingMs));
    try {
      const result = attempt.type === "stream"
        ? await directProviderStream({ provider, selected: attempt.lane, label, timeoutMs: attemptTimeoutMs, instructions, prompt, env })
        : await directProviderGenerate({ provider, selected: attempt.lane, label, timeoutMs: attemptTimeoutMs, instructions, prompt, env });
      const usability = artifactUsability(benchmark, result && result.content);
      attempts.push({ method: result.method, ok: usability.ok, reason: usability.reason, contentChars: String((result && result.content) || "").length });
      if (usability.ok) return { ...result, attempts };
      bestInvalid = { ...result, invalid: true, invalidReason: usability.reason, attempts };
    } catch (e) {
      lastError = e;
      attempts.push({ method: attempt.lane.method, ok: false, error: String(e && e.message ? e.message : e).slice(0, 180) });
    }
  }
  if (bestInvalid) return bestInvalid;
  if (lastError) {
    try { lastError.finalizerAttempts = attempts; } catch {}
    throw lastError;
  }
  return { protocol: ARTIFACT_FINALIZER_PROTOCOL, method: "direct-none", content: "", attempts };
}

export async function runArtifactFinalizer({
  benchmark = "general",
  role = "member",
  model,
  provider,
  runAgentBounded,
  timeoutMs = 60000,
  spec = {},
  traceSink,
  env = process.env,
} = {}) {
  const instructions = String(spec.instructions || "").trim();
  const prompt = String(spec.prompt || "").trim();
  if (!instructions || !prompt) return { protocol: ARTIFACT_FINALIZER_PROTOCOL, method: "empty", content: "" };
  const label = finalizerLabel("artifact-finalize:" + role);
  if (directEnabled(benchmark, env) && (selectProviderStream(provider, env) || selectProviderGenerate(provider, env))) {
    const direct = await runDirectFinalizerLanes({ provider, benchmark, label, timeoutMs, instructions, prompt, env });
    if (!direct.invalid || env.OMEGA_ORG_ARTIFACT_FINALIZE_AGENT_REPAIR !== "1") return direct;
  }
  if (typeof runAgentBounded !== "function") {
    throw new Error(label + " has no finalizer backend");
  }
  const out = await runAgentBounded(
    label,
    timeoutMs,
    { name: role + "-artifact-finalize", instructions, model, tools: [] },
    prompt,
    { providers: provider ? [provider] : [], maxTurns: 1, ...(traceSink ? { trace: traceSink } : {}) }
  );
  return { protocol: ARTIFACT_FINALIZER_PROTOCOL, method: "run-agent", content: extractArtifactText(out), raw: out };
}

async function runSelftest() {
  let pass = 0;
  let fail = 0;
  const ok = async (name, fn) => {
    try {
      await fn();
      pass++;
    } catch (e) {
      fail++;
      console.error("[artifact-finalizer-selftest] FAIL " + name + ": " + String(e && e.message ? e.message : e));
    }
  };

  await ok("extract string content", async () => {
    if (extractArtifactText({ content: "x" }) !== "x") throw new Error("bad string extraction");
  });
  await ok("extract part content", async () => {
    if (extractArtifactText({ content: [{ text: "a" }, { content: "b" }] }) !== "ab") throw new Error("bad part extraction");
  });
  await ok("extract object text content", async () => {
    if (extractArtifactText({ content: { type: "text", text: "object-text" } }) !== "object-text") throw new Error("bad object content extraction");
  });
  await ok("extract raw chat choice content", async () => {
    const raw = { choices: [{ message: { content: "choice-text" } }] };
    if (extractArtifactText(raw) !== "choice-text") throw new Error("bad choice extraction");
  });
  await ok("direct provider gets prompt and signal", async () => {
    let seen = null;
    const provider = { async generate(req) { seen = req; return { content: "artifact" }; } };
    const got = await runArtifactFinalizer({ benchmark: "tb2", role: "builder", provider, timeoutMs: 50, spec: { instructions: "I", prompt: "P" } });
    if (got.method !== "direct-provider" || got.content !== "artifact") throw new Error("bad direct result");
    if (!seen || !seen.signal || !/I\s+P/.test(seen.messages[0].content)) throw new Error("request not shaped");
  });
  await ok("direct provider prefers artifact generate hook", async () => {
    let slowUsed = false;
    const provider = {
      async generateArtifact() { return { content: "fast-artifact" }; },
      async generate() { slowUsed = true; return { content: "slow" }; },
    };
    const got = await runArtifactFinalizer({ benchmark: "general", role: "writer", provider, timeoutMs: 50, spec: { instructions: "I", prompt: "P" } });
    if (got.method !== "direct-artifact-provider" || got.content !== "fast-artifact") throw new Error("artifact hook not selected");
    if (slowUsed) throw new Error("slow generate should not be used");
  });
  await ok("direct provider skips invalid artifact lane", async () => {
    let plainUsed = false;
    const provider = {
      async generateArtifact() { return { content: "‹exec_command: ls -la /app›" }; },
      async generatePlain() {
        plainUsed = true;
        return { content: "```bash\ncat > /app/filter.py <<'PY'\nprint('ok')\nPY\n```" };
      },
      async generate() { return { content: "slow" }; },
    };
    const got = await runArtifactFinalizer({ benchmark: "tb2", role: "builder", provider, timeoutMs: 50, spec: { instructions: "I", prompt: "P" } });
    if (!plainUsed || got.method !== "direct-plain-provider" || !/filter\.py/.test(got.content)) throw new Error("plain repair lane not used");
    if (!Array.isArray(got.attempts) || got.attempts.length < 2 || got.attempts[0].reason !== "tool-chatter") throw new Error("attempt audit missing invalid lane");
  });
  await ok("direct provider lanes share one finalizer budget", async () => {
    let plainUsed = false;
    const provider = {
      async *streamArtifact() { await new Promise(() => {}); },
      async generatePlain() {
        plainUsed = true;
        return { content: "```bash\ncat > /app/answer.sh <<'SH'\necho ok\nSH\n```" };
      },
    };
    const t0 = Date.now();
    const got = await runArtifactFinalizer({
      benchmark: "tb2",
      role: "builder",
      provider,
      timeoutMs: 60,
      spec: { instructions: "I", prompt: "P" },
      env: { OMEGA_ORG_ARTIFACT_FINALIZE_LANE_MS: "10" },
    });
    if (!plainUsed || got.method !== "direct-plain-provider") throw new Error("good lane not reached after hung lane");
    if (Date.now() - t0 > 250) throw new Error("hung lane consumed finalizer budget");
    if (!Array.isArray(got.attempts) || !/timeout/.test(String(got.attempts[0].error || ""))) throw new Error("hung lane timeout not audited");
  });
  await ok("stream artifact hook is preferred and can stop early", async () => {
    let slowUsed = false;
    const provider = {
      async *streamArtifact() {
        yield { kind: "model.stream.delta", content: "```python\n" };
        yield { kind: "model.stream.delta", content: "def solve(grid):\n    return grid\n```" };
        await new Promise(() => {});
      },
      async generateArtifact() { slowUsed = true; return { content: "slow" }; },
    };
    const got = await runArtifactFinalizer({ benchmark: "general", role: "writer", provider, timeoutMs: 1000, spec: { instructions: "I", prompt: "P" } });
    if (got.method !== "direct-artifact-stream-provider" || !/def solve/.test(got.content)) throw new Error("stream artifact not selected");
    if (slowUsed) throw new Error("generate should not be used");
  });
  await ok("stream timeout returns partial artifact text", async () => {
    const provider = {
      async *streamArtifact(req) {
        req.signal.addEventListener("abort", () => {}, { once: true });
        yield { kind: "model.stream.delta", content: "partial artifact text from stream" };
        await new Promise(() => {});
      },
    };
    const got = await runArtifactFinalizer({ benchmark: "general", role: "partial", provider, timeoutMs: 5, spec: { instructions: "I", prompt: "P" } });
    if (!got.partial || !/partial artifact/.test(got.content)) throw new Error("partial stream not returned");
  });
  await ok("direct provider aborts on timeout", async () => {
    let aborted = false;
    const provider = { generate(req) { req.signal.addEventListener("abort", () => { aborted = true; }, { once: true }); return new Promise(() => {}); } };
    try {
      await runArtifactFinalizer({ benchmark: "arc", role: "slow", provider, timeoutMs: 5, spec: { instructions: "I", prompt: "P" } });
      throw new Error("expected timeout");
    } catch (e) {
      if (!/artifact-finalize:slow timeout/.test(String(e && e.message))) throw e;
      if (!aborted) throw new Error("signal was not aborted");
    }
  });
  await ok("runAgent fallback", async () => {
    const got = await runArtifactFinalizer({
      benchmark: "arc",
      role: "fallback",
      timeoutMs: 50,
      spec: { instructions: "I", prompt: "P" },
      env: { OMEGA_ORG_ARTIFACT_FINALIZE_DIRECT: "0" },
      runAgentBounded: async (_label, _ms, _agent, prompt) => ({ content: "ran:" + prompt }),
    });
    if (got.method !== "run-agent" || got.content !== "ran:P") throw new Error("bad fallback result");
  });

  console.log("[artifact-finalizer-selftest] " + pass + " pass / " + fail + " fail");
  if (fail) process.exitCode = 1;
}

if (process.argv[1] === fileURLToPath(import.meta.url) && process.argv.includes("--selftest")) {
  await runSelftest();
}
