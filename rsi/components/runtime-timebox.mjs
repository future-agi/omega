import { fileURLToPath } from "node:url";
import { HEAVY_RUNTIME_MIN_MS, heavyRuntimeMs, isHeavyRuntimeBenchmark } from "./heavy-runtime-policy.mjs";

const HEAVY_NESTED_AGENT_MS = HEAVY_RUNTIME_MIN_MS;

export async function withOperationTimeout(label, ms, fn, onTimeout) {
  let timer = null;
  const inner = Promise.resolve().then(fn);
  inner.catch(() => {});
  try {
    return await Promise.race([
      inner,
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          try { if (typeof onTimeout === "function") onTimeout(); } catch {}
          reject(new Error(String(label || "operation") + " timeout"));
        }, Math.max(1, Number(ms) || 1));
        try { timer.unref && timer.unref(); } catch {}
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function withAbortableOperationTimeout(label, ms, fn, onTimeout) {
  const ac = new AbortController();
  let timer = null;
  const timeoutMs = Math.max(1, Number(ms) || 1);
  const timeoutError = new Error(String(label || "operation") + " timeout");
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      try { ac.abort(timeoutError); } catch {}
      try { if (typeof onTimeout === "function") onTimeout(timeoutError); } catch {}
      reject(timeoutError);
    }, timeoutMs);
    try { timer.unref && timer.unref(); } catch {}
  });
  const inner = Promise.resolve().then(() => fn(ac.signal));
  inner.catch(() => {});
  try {
    return await Promise.race([inner, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
    try { ac.abort(); } catch {}
  }
}

function toolNameOf(toolDef) {
  return String(
    (toolDef && (toolDef.name || toolDef.id)) ||
    (toolDef && toolDef.spec && (toolDef.spec.name || toolDef.spec.id)) ||
    "tool"
  );
}

function staleToolResult(name, label) {
  return {
    ok: false,
    blocked: true,
    aborted: true,
    tool: String(name || "tool"),
    reason: String(label || "agent") + " aborted; refusing stale tool call",
  };
}

function abortedError(label) {
  return new Error(String(label || "agent") + " aborted");
}

function abortReason(signal, label) {
  if (signal && signal.reason instanceof Error) return signal.reason;
  return abortedError(label);
}

export function promiseWithAbort(promise, signal, label = "agent") {
  if (!signal) return Promise.resolve(promise);
  if (signal.aborted) return Promise.reject(abortReason(signal, label));
  const p = Promise.resolve(promise);
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(abortReason(signal, label));
    try { signal.addEventListener("abort", onAbort, { once: true }); } catch {}
    p.then(
      (value) => {
        try { signal.removeEventListener("abort", onAbort); } catch {}
        resolve(value);
      },
      (error) => {
        try { signal.removeEventListener("abort", onAbort); } catch {}
        reject(error);
      },
    );
  });
}

function streamIdleTimeoutError(label, ms) {
  const err = new Error(String(label || "agent") + " stream idle timeout after " + Math.max(1, Number(ms) || 1) + "ms");
  err.omegaTimeout = true;
  return err;
}

async function nextWithAbortAndIdleTimeout(iterator, signal, label, options = {}) {
  const idleMs = Math.max(0, Number(options.idleMs || options.timeoutMs || 0));
  const nextPromise = promiseWithAbort(iterator.next(), signal, label);
  if (!(idleMs > 0)) return await nextPromise;
  let timer = null;
  try {
    return await Promise.race([
      nextPromise,
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          const err = streamIdleTimeoutError(label, idleMs);
          try { if (typeof options.onTimeout === "function") options.onTimeout(err); } catch {}
          reject(err);
        }, idleMs);
        try { timer.unref && timer.unref(); } catch {}
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function* iterateWithAbort(iterable, signal, label = "agent", options = {}) {
  if (!iterable || typeof iterable[Symbol.asyncIterator] !== "function") {
    throw new Error(String(label || "agent") + " stream backend is not async iterable");
  }
  const iterator = iterable[Symbol.asyncIterator]();
  let shouldClose = false;
  try {
    while (true) {
      let step;
      try {
        step = await nextWithAbortAndIdleTimeout(iterator, signal, label, options);
      } catch (err) {
        shouldClose = true;
        throw err;
      }
      if (!step || step.done) break;
      if (signal && signal.aborted) throw abortReason(signal, label);
      yield step.value;
    }
  } finally {
    if ((shouldClose || (signal && signal.aborted)) && iterator && typeof iterator.return === "function") {
      try { Promise.resolve(iterator.return()).catch(() => {}); } catch {}
    }
  }
}

export async function collectAsyncIterableWithAbort(iterable, signal, label = "agent", options = {}) {
  const out = [];
  for await (const chunk of iterateWithAbort(iterable, signal, label, options)) out.push(chunk);
  return out;
}

function composeAbortSignal(parent, child) {
  if (!parent) return child;
  if (!child) return parent;
  try { if (AbortSignal.any) return AbortSignal.any([parent, child]); } catch {}
  return child;
}

const TIMEOUT_ARG_TOOL_NAMES = new Set([
  "run_command",
  "terminal_exec",
  "run_task_smoke",
  "run_bash",
]);

function toolHasTimeoutArg(toolDef, name) {
  if (TIMEOUT_ARG_TOOL_NAMES.has(String(name || ""))) return true;
  const schema = (toolDef && (toolDef.inputSchema || toolDef.input_schema || toolDef.parameters)) ||
    (toolDef && toolDef.spec && (toolDef.spec.inputSchema || toolDef.spec.input_schema || toolDef.spec.parameters));
  if (!schema || typeof schema !== "object") return false;
  if (Object.prototype.hasOwnProperty.call(schema, "timeoutMs")) return true;
  const props = schema.properties;
  return !!(props && typeof props === "object" && Object.prototype.hasOwnProperty.call(props, "timeoutMs"));
}

function remainingBudgetMs(deadlineMs) {
  const deadline = Number(deadlineMs);
  if (!Number.isFinite(deadline) || deadline <= 0) return null;
  return Math.floor(deadline - Date.now());
}

function capTimeoutArg(args, remainingMs) {
  if (!Array.isArray(args) || !args.length) return args;
  const first = args[0];
  if (!first || typeof first !== "object" || Array.isArray(first)) return args;
  const requested = Number(first.timeoutMs);
  const cap = Math.max(1, Math.floor(Number(remainingMs) || 1));
  const nextTimeout = Number.isFinite(requested) && requested > 0 ? Math.min(requested, cap) : cap;
  return [{ ...first, timeoutMs: Math.max(1, Math.floor(nextTimeout)) }, ...args.slice(1)];
}

function wrapExecuteWithAbort(fn, signal, name, label, options = {}) {
  if (typeof fn !== "function") return fn;
  return async function abortableToolExecute(...args) {
    if (signal && signal.aborted) return staleToolResult(name, label);
    let nextArgs = args;
    if (options.capTimeoutArgs) {
      const remaining = remainingBudgetMs(options.deadlineMs);
      if (remaining !== null) {
        if (remaining <= 0) return staleToolResult(name, label);
        nextArgs = capTimeoutArg(args, remaining);
      }
    }
    return await fn.apply(this, nextArgs);
  };
}

export function wrapToolWithAbort(toolDef, signal, { label = "agent", deadlineMs = null } = {}) {
  if (!toolDef || typeof toolDef !== "object") return toolDef;
  const name = toolNameOf(toolDef);
  const capTimeoutArgs = toolHasTimeoutArg(toolDef, name);
  const wrapOptions = { deadlineMs, capTimeoutArgs };
  let out = toolDef;
  if (typeof toolDef.execute === "function") {
    out = { ...out, execute: wrapExecuteWithAbort(toolDef.execute, signal, name, label, wrapOptions) };
  }
  if (toolDef.spec && typeof toolDef.spec === "object" && typeof toolDef.spec.execute === "function") {
    out = { ...out, spec: { ...toolDef.spec, execute: wrapExecuteWithAbort(toolDef.spec.execute, signal, name, label, wrapOptions) } };
  }
  return out;
}

export function wrapToolsetWithAbort(tools, signal, { label = "agent", deadlineMs = null } = {}) {
  return Array.isArray(tools) ? tools.map((t) => wrapToolWithAbort(t, signal, { label, deadlineMs })) : tools;
}

export function wrapProviderWithAbort(provider, signal, { label = "agent" } = {}) {
  if (!provider || typeof provider !== "object") return provider;
  const out = { ...provider };
  const wrapPromiseMethod = (name) => {
    if (typeof provider[name] !== "function") return;
    out[name] = async function abortableProviderPromiseMethod(request = {}) {
      const combinedSignal = composeAbortSignal(request && request.signal, signal);
      if (combinedSignal && combinedSignal.aborted) throw abortReason(combinedSignal, label);
      return await promiseWithAbort(
        provider[name].call(this, { ...(request || {}), signal: combinedSignal }),
        combinedSignal,
        label,
      );
    };
  };
  const wrapStreamMethod = (name) => {
    if (typeof provider[name] !== "function") return;
    out[name] = async function* abortableProviderStreamMethod(request = {}) {
      const combinedSignal = composeAbortSignal(request && request.signal, signal);
      if (combinedSignal && combinedSignal.aborted) throw abortReason(combinedSignal, label);
      const stream = provider[name].call(this, { ...(request || {}), signal: combinedSignal });
      yield* iterateWithAbort(stream, combinedSignal, label);
    };
  };
  for (const name of ["generate", "generateArtifact", "generatePlain", "fastGenerate"]) wrapPromiseMethod(name);
  for (const name of ["stream", "streamArtifact", "streamPlain"]) wrapStreamMethod(name);
  return out;
}

export function wrapProvidersWithAbort(providers, signal, { label = "agent" } = {}) {
  return Array.isArray(providers) ? providers.map((p) => wrapProviderWithAbort(p, signal, { label })) : providers;
}

function wrapAgentSpecToolsWithAbort(spec, signal, label, options = {}) {
  if (!spec || typeof spec !== "object") return spec;
  if (!Array.isArray(spec.tools)) return spec;
  return { ...spec, tools: wrapToolsetWithAbort(spec.tools, signal, { label, deadlineMs: options.deadlineMs }) };
}

export function makeRunAgentBounded(runAgent) {
  if (typeof runAgent !== "function") throw new TypeError("makeRunAgentBounded requires runAgent");
  return async function runAgentBounded(label, ms, spec, prompt, options = {}) {
    const opts = options && typeof options === "object" ? options : {};
    const timeoutMessage = String(opts.timeoutMessage || (String(label || "agent") + " timeout"));
    const { timeoutMessage: _omitTimeoutMessage, ...agentOptions } = opts;
    const ac = new AbortController();
    const parent = agentOptions && agentOptions.signal;
    const abortFromParent = () => {
      try { ac.abort(parent && parent.reason ? parent.reason : new Error(String(label || "agent") + " parent aborted")); } catch {}
    };
    if (parent) {
      if (parent.aborted) abortFromParent();
      else try { parent.addEventListener("abort", abortFromParent, { once: true }); } catch {}
    }
    let timer = null;
    const timeoutMs = Math.max(1, Number(ms) || 1);
    const deadlineMs = Date.now() + timeoutMs;
    const boundedSpec = wrapAgentSpecToolsWithAbort(spec, ac.signal, label, { deadlineMs });
    const boundedOptions = { ...agentOptions, signal: ac.signal };
    if (Array.isArray(boundedOptions.tools)) boundedOptions.tools = wrapToolsetWithAbort(boundedOptions.tools, ac.signal, { label, deadlineMs });
    if (Array.isArray(boundedOptions.providers)) boundedOptions.providers = wrapProvidersWithAbort(boundedOptions.providers, ac.signal, { label });
    const p = runAgent(boundedSpec, prompt, boundedOptions);
    p.catch(() => {});
    try {
      return await Promise.race([
        p,
        new Promise((_, reject) => {
          timer = setTimeout(() => {
            try { ac.abort(new Error(timeoutMessage)); } catch {}
            reject(new Error(timeoutMessage));
          }, Math.max(1, Number(ms) || 1));
          try { timer.unref && timer.unref(); } catch {}
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
      if (parent) try { parent.removeEventListener("abort", abortFromParent); } catch {}
      try { ac.abort(); } catch {}
    }
  };
}

export function nestedAgentMs(bench, lightDefault = 120000, heavyDefault = HEAVY_NESTED_AGENT_MS, env = process.env) {
  const heavy = isHeavyRuntimeBenchmark(bench);
  const envKey = heavy ? "OMEGA_ORG_HEAVY_NESTED_AGENT_MS" : "OMEGA_ORG_NESTED_AGENT_MS";
  const fallback = heavy ? Math.max(Number(heavyDefault) || 0, Number((env || {}).OMEGA_ORG_HEAVY_WALL_MS || HEAVY_NESTED_AGENT_MS)) : lightDefault;
  const raw = Number((env || {})[envKey] || fallback);
  return heavy ? heavyRuntimeMs(raw, { benchmark: bench, env, fallback }) : Math.max(10000, raw);
}

async function runSelftest() {
  let pass = 0;
  let fail = 0;
  const check = async (name, fn) => {
    try {
      await fn();
      pass++;
    } catch (e) {
      fail++;
      console.error("[runtime-timebox] FAIL " + name + ": " + String(e && e.message ? e.message : e));
    }
  };
  await check("withOperationTimeout resolves", async () => {
    const got = await withOperationTimeout("ok", 100, () => "done");
    if (got !== "done") throw new Error("unexpected result");
  });
  await check("withOperationTimeout times out", async () => {
    let called = false;
    try {
      await withOperationTimeout("slow", 5, () => new Promise((resolve) => setTimeout(resolve, 50)), () => { called = true; });
      throw new Error("expected timeout");
    } catch (e) {
      if (!/slow timeout/.test(String(e && e.message))) throw e;
      if (!called) throw new Error("onTimeout was not called");
    }
  });
  await check("withAbortableOperationTimeout aborts on timeout", async () => {
    let aborted = false;
    try {
      await withAbortableOperationTimeout("abortable", 5, (signal) => new Promise(() => {
        signal.addEventListener("abort", () => { aborted = true; }, { once: true });
      }));
      throw new Error("expected timeout");
    } catch (e) {
      if (!/abortable timeout/.test(String(e && e.message))) throw e;
      if (!aborted) throw new Error("signal was not aborted");
    }
  });
  await check("collectAsyncIterableWithAbort idle timeout closes hung stream", async () => {
    let closed = false;
    let timeoutObserved = false;
    const iterable = {
      [Symbol.asyncIterator]() {
        return {
          next: () => new Promise(() => {}),
          return: () => {
            closed = true;
            return { done: true };
          },
        };
      },
    };
    try {
      await collectAsyncIterableWithAbort(iterable, null, "idle-stream", {
        idleMs: 5,
        onTimeout: (err) => {
          timeoutObserved = /idle-stream stream idle timeout/.test(String(err && err.message));
        },
      });
      throw new Error("expected idle timeout");
    } catch (e) {
      if (!/idle-stream stream idle timeout/.test(String(e && e.message))) throw e;
      if (!timeoutObserved) throw new Error("onTimeout did not observe timeout");
      if (!closed) throw new Error("stream iterator was not closed");
    }
  });
  await check("nestedAgentMs defaults and floors", async () => {
    if (nestedAgentMs("arc", 1, 2, {}) !== 10000) throw new Error("light floor failed");
    if (nestedAgentMs("tb2", 1, 20000, {}) !== HEAVY_NESTED_AGENT_MS) throw new Error("heavy default failed");
    if (nestedAgentMs("arc", 1, 2, { OMEGA_ORG_NESTED_AGENT_MS: "15000" }) !== 15000) throw new Error("env override failed");
    if (nestedAgentMs("swe", 1, 20000, { OMEGA_ORG_HEAVY_NESTED_AGENT_MS: "120000" }) !== HEAVY_NESTED_AGENT_MS) throw new Error("heavy env floor failed");
    if (nestedAgentMs("swe", 1, 20000, { OMEGA_ORG_ALLOW_SMALL_HEAVY_WALLS: "1", OMEGA_ORG_HEAVY_NESTED_AGENT_MS: "120000" }) !== 900000) throw new Error("heavy smoke override failed");
    if (nestedAgentMs("swe", 1, 20000, { OMEGA_ORG_HARD_PROBE: "1", OMEGA_ORG_HEAVY_NESTED_AGENT_MS: "30000" }) !== 30000) throw new Error("hard probe nested override failed");
  });
  await check("runAgentBounded forwards result", async () => {
    const bounded = makeRunAgentBounded(async (_spec, prompt, options) => ({ prompt, hasSignal: !!options.signal }));
    const got = await bounded("agent", 100, {}, "hello");
    if (got.prompt !== "hello" || !got.hasSignal) throw new Error("bad runAgent result");
  });
  await check("runAgentBounded aborts on timeout", async () => {
    let aborted = false;
    const bounded = makeRunAgentBounded((_spec, _prompt, options) => new Promise(() => {
      options.signal.addEventListener("abort", () => { aborted = true; }, { once: true });
    }));
    try {
      await bounded("stuck", 5, {}, "");
      throw new Error("expected timeout");
    } catch (e) {
      if (!/stuck timeout/.test(String(e && e.message))) throw e;
      if (!aborted) throw new Error("agent signal was not aborted");
    }
  });
  await check("runAgentBounded revokes stale tool calls after timeout", async () => {
    let capturedTool = null;
    let originalExecuted = 0;
    const bounded = makeRunAgentBounded(async (spec, _prompt, _options) => {
      capturedTool = spec && spec.tools && spec.tools[0];
      return new Promise(() => {});
    });
    try {
      await bounded("stale-agent", 5, { tools: [{ name: "mutate_state", execute: async () => { originalExecuted++; return { ok: true }; } }] }, "");
      throw new Error("expected timeout");
    } catch (e) {
      if (!/stale-agent timeout/.test(String(e && e.message))) throw e;
    }
    if (!capturedTool || typeof capturedTool.execute !== "function") throw new Error("wrapped tool not captured");
    const got = await capturedTool.execute({});
    if (originalExecuted) throw new Error("stale tool executed after timeout");
    if (!got || got.ok !== false || got.blocked !== true || got.aborted !== true) throw new Error("stale tool was not blocked");
  });
  await check("runAgentBounded caps timeoutMs tool calls by remaining wall", async () => {
    const bounded = makeRunAgentBounded(async (spec) => {
      const got = await spec.tools[0].execute({ command: "slow", timeoutMs: 999999 });
      return got;
    });
    const got = await bounded("budgeted-agent", 200, {
      tools: [{
        name: "run_command",
        inputSchema: { command: "string", timeoutMs: "number" },
        execute: async (input) => ({ timeoutMs: input.timeoutMs }),
      }],
    }, "");
    if (!got || !(got.timeoutMs > 0) || got.timeoutMs > 200) throw new Error("timeoutMs was not capped: " + JSON.stringify(got));
  });
  await check("wrapToolsetWithAbort supports nested spec.execute tools", async () => {
    const ac = new AbortController();
    let originalExecuted = 0;
    const [wrapped] = wrapToolsetWithAbort([{ spec: { name: "nested_tool", execute: () => { originalExecuted++; return { ok: true }; } } }], ac.signal, { label: "nested-agent" });
    ac.abort(new Error("done"));
    const got = await wrapped.spec.execute({});
    if (originalExecuted) throw new Error("nested stale tool executed");
    if (!got || got.tool !== "nested_tool" || got.aborted !== true) throw new Error("nested stale tool was not blocked");
  });
  await check("runAgentBounded revokes stale provider calls after timeout", async () => {
    let capturedProvider = null;
    let originalGenerated = 0;
    const bounded = makeRunAgentBounded(async (_spec, _prompt, options) => {
      capturedProvider = options && options.providers && options.providers[0];
      return new Promise(() => {});
    });
    try {
      await bounded("stale-provider", 5, {}, "", { providers: [{ generate: async () => { originalGenerated++; return { content: "late" }; } }] });
      throw new Error("expected timeout");
    } catch (e) {
      if (!/stale-provider timeout/.test(String(e && e.message))) throw e;
    }
    if (!capturedProvider || typeof capturedProvider.generate !== "function") throw new Error("wrapped provider not captured");
    try {
      await capturedProvider.generate({});
      throw new Error("expected stale provider abort");
    } catch (e) {
      if (!/(stale-provider aborted|stale-provider timeout)/.test(String(e && e.message))) throw e;
    }
    if (originalGenerated) throw new Error("stale provider executed after timeout");
  });
  await check("runAgentBounded preempts in-flight provider generate after timeout", async () => {
    let started = false;
    const bounded = makeRunAgentBounded(async (_spec, _prompt, options) => {
      return await options.providers[0].generate({});
    });
    try {
      await bounded("hanging-generate", 5, {}, "", { providers: [{ generate: async () => { started = true; return await new Promise((resolve) => setTimeout(() => resolve({ content: "late" }), 50)); } }] });
      throw new Error("expected timeout");
    } catch (e) {
      if (!/hanging-generate timeout/.test(String(e && e.message))) throw e;
      if (!started) throw new Error("provider was not called");
    }
  });
  await check("runAgentBounded preempts in-flight provider stream after timeout", async () => {
    let started = false;
    const bounded = makeRunAgentBounded(async (_spec, _prompt, options) => {
      for await (const _chunk of options.providers[0].stream({})) {}
      return { ok: true };
    });
    try {
      await bounded("hanging-stream", 5, {}, "", { providers: [{ async *stream() { started = true; await new Promise((resolve) => setTimeout(resolve, 50)); yield { content: "late" }; } }] });
      throw new Error("expected timeout");
    } catch (e) {
      if (!/hanging-stream timeout/.test(String(e && e.message))) throw e;
      if (!started) throw new Error("stream was not called");
    }
  });
  await check("runAgentBounded supports caller timeout message", async () => {
    const bounded = makeRunAgentBounded(async () => new Promise(() => {}));
    try {
      await bounded("member", 5, {}, "", { timeoutMessage: "member wall 123ms" });
      throw new Error("expected timeout");
    } catch (e) {
      if (String(e && e.message) !== "member wall 123ms") throw e;
    }
  });
  console.log("[runtime-timebox] selftest: " + pass + " pass / " + fail + " fail");
  if (fail) process.exitCode = 1;
}

if (process.argv[1] === fileURLToPath(import.meta.url) && process.argv.includes("--selftest")) {
  await runSelftest();
}
