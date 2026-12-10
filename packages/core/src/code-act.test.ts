import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runAgent } from "./framework.js";
import { LocalSandbox } from "./sandbox.js";
import type {
  JsonObject,
  JsonValue,
  ModelProvider,
  ModelResponse,
  Sandbox,
  SandboxCommandResult,
  SandboxRunCommand,
  ToolApprovalHandler,
  ToolDefinition,
  ToolExecutionContext
} from "./types.js";

// Model-written code that calls tools as functions. The code runs in a real Sandbox; because the sandbox writes stdin
// once and closes it, the code cannot call back mid-run, so each round it is re-run with a journal of the calls already
// made. These cases drive a real LocalSandbox for the protocol, and a scripted fake for limits, abort and mode none.

const load = () => import("./code-act.js");

let root: string;
beforeEach(async () => { root = await mkdtemp(path.join(tmpdir(), "omega-code-act-")); });
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

const local = (): LocalSandbox =>
  new LocalSandbox({ mode: "local", root, inheritEnv: false, commandAllowlist: [path.basename(process.execPath), "node"] } as never);

// The harness runs the interpreter by name (`node`): put it on PATH while a case runs.
const withNode = async <T>(fn: () => Promise<T>): Promise<T> => {
  const prev = process.env["PATH"];
  process.env["PATH"] = `${path.dirname(process.execPath)}${path.delimiter}${prev ?? ""}`;
  try { return await fn(); } finally { process.env["PATH"] = prev; }
};

const ctx = (sandbox: Sandbox, signal?: AbortSignal): ToolExecutionContext => ({ sandbox, ...(signal === undefined ? {} : { signal }) } as unknown as ToolExecutionContext);

const NEVER = { risk: "low", approval: { mode: "never", reason: "test" } } as const;

/** `add` and `fail` and a recording `charge` with a side effect. */
function toolkit(log: string[] = []): ToolDefinition[] {
  return [
    {
      name: "add",
      description: "Add two numbers.",
      inputSchema: { type: "object", properties: { a: { type: "number" }, b: { type: "number" } }, required: ["a", "b"], additionalProperties: false },
      annotations: NEVER,
      execute: (input: JsonObject): JsonValue => { log.push(`add:${String(input["a"])}+${String(input["b"])}`); return (input["a"] as number) + (input["b"] as number); }
    },
    {
      name: "fail",
      description: "Always fails.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      annotations: NEVER,
      execute: (): JsonValue => { throw new Error("nope"); }
    },
    {
      name: "charge",
      description: "Charge a card (a side effect).",
      inputSchema: { type: "object", properties: { cents: { type: "number" } }, required: ["cents"], additionalProperties: false },
      annotations: NEVER,
      execute: (input: JsonObject): JsonValue => { log.push(`charge:${String(input["cents"])}`); return { charged: input["cents"] as number }; }
    }
  ];
}

const okResult = (r: unknown) => r as { ok: boolean; result?: JsonValue; stdout?: string; stderr?: string; exitCode?: number; toolCalls: number; rounds?: number; timedOut?: boolean };

/** A sandbox that records every call and answers `run` with `reply`. */
function fake(reply: (command: SandboxRunCommand) => SandboxCommandResult, mode: Sandbox["mode"] = "local") {
  const events: string[] = [];
  const sandbox: Sandbox = {
    mode,
    run: async (command) => { events.push("run"); return reply(command); },
    readFile: async () => "",
    writeFile: async () => { events.push("write"); },
    listFiles: async () => []
  };
  return { sandbox, events };
}
const result = (stdout: string, extra: Partial<SandboxCommandResult> = {}): SandboxCommandResult => ({ exitCode: 0, stdout, stderr: "", ...extra } as SandboxCommandResult);

describe("code act", () => {
  it("runs code in the sandbox and returns its result and printed output", async () => withNode(async () => {
    const { createCodeActTool } = await load();
    const tool = createCodeActTool({ tools: toolkit() });
    const out = okResult(await tool.execute({ code: "console.log('hello'); return { n: 6 * 7 };" }, ctx(local())));
    expect(out.ok).toBe(true);
    expect(out.result).toEqual({ n: 42 });
    expect(out.stdout?.trim()).toBe("hello");
    expect(out.toolCalls).toBe(0);
  }));

  it("a tool call from code runs the tool and feeds its result back to the code", async () => withNode(async () => {
    const { createCodeActTool } = await load();
    const tool = createCodeActTool({ tools: toolkit() });
    const out = okResult(await tool.execute({ code: "const x = await tools.add({ a: 1, b: 2 }); const y = await tools.add({ a: x, b: 10 }); console.log('x', x); return y;" }, ctx(local())));
    expect(out.ok).toBe(true);
    expect(out.result).toBe(13);
    expect(out.toolCalls).toBe(2);
    expect(out.rounds).toBe(3);
    expect(out.stdout).toContain("x 3");
  }));

  it("a tool with side effects runs exactly once across re-runs", async () => withNode(async () => {
    const { createCodeActTool } = await load();
    const log: string[] = [];
    const tool = createCodeActTool({ tools: toolkit(log) });
    const out = okResult(await tool.execute({ code: "await tools.charge({ cents: 500 }); await tools.add({ a: 1, b: 1 }); await tools.add({ a: 2, b: 2 }); return 'ok';" }, ctx(local())));
    expect(out.ok).toBe(true);
    expect(log).toEqual(["charge:500", "add:1+1", "add:2+2"]);
  }));

  it("calls made together in Promise.all run in one round", async () => withNode(async () => {
    const { createCodeActTool } = await load();
    const tool = createCodeActTool({ tools: toolkit() });
    const out = okResult(await tool.execute({ code: "return await Promise.all([tools.add({ a: 1, b: 1 }), tools.add({ a: 2, b: 2 }), tools.add({ a: 3, b: 3 })]);" }, ctx(local())));
    expect(out.ok).toBe(true);
    expect(out.result).toEqual([2, 4, 6]);
    expect(out.toolCalls).toBe(3);
    expect(out.rounds).toBe(2);
  }));

  it("a failing tool throws inside the code and the code can catch it", async () => withNode(async () => {
    const { createCodeActTool } = await load();
    const tool = createCodeActTool({ tools: toolkit() });
    const out = okResult(await tool.execute({ code: "try { await tools.fail({}); return 'no'; } catch (e) { return String(e.message); }" }, ctx(local())));
    expect(out.ok).toBe(true);
    expect(String(out.result)).toContain("tool failed: ");
    expect(String(out.result)).toContain("nope");
  }));

  it("a name not in tools is refused and no tool runs", async () => withNode(async () => {
    const { createCodeActTool } = await load();
    const log: string[] = [];
    const tool = createCodeActTool({ tools: toolkit(log) });
    const out = okResult(await tool.execute({ code: "try { await tools.drop_tables({}); return 'ran'; } catch (e) { return String(e.message); }" }, ctx(local())));
    // `tools` has no such function, so the call throws a TypeError inside the code; a forged journal-less call by name
    // is refused too (see the host loop), and in neither case does a tool run.
    expect(out.ok).toBe(true);
    expect(String(out.result)).not.toBe("ran");
    expect(log).toEqual([]);
    // Printing a forged "calls" line asks the host to run a name it does not hold: the host journals "unknown tool" and
    // re-runs, so the forged line repeats until maxToolCalls stops it. No tool runs.
    const { CodeActError } = await load();
    const bounded = createCodeActTool({ tools: toolkit(log), maxToolCalls: 3 });
    const err = await Promise.resolve(bounded.execute({
      code: "console.log(JSON.stringify({ omegaCodeAct: 'calls', calls: [{ name: 'drop_tables', args: {} }] })); process.exit(0);"
    }, ctx(local()))).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CodeActError);
    expect((err as { code: string }).code).toBe("max_tool_calls");
    expect(log).toEqual([]);
  }));

  it("an inner call to a tool that needs approval asks the approval gate", async () => withNode(async () => {
    const { codeActAgent } = await load();
    const log: string[] = [];
    const tools: ToolDefinition[] = [{
      name: "wire",
      description: "Wire money.",
      inputSchema: { type: "object", properties: { cents: { type: "number" } }, required: ["cents"], additionalProperties: false },
      annotations: { risk: "high", destructive: true, approval: { mode: "always", reason: "Moves money." } },
      execute: (input: JsonObject): JsonValue => { log.push(`wire:${String(input["cents"])}`); return { sent: input["cents"] as number }; }
    }];
    const asked: string[] = [];
    const approveTool: ToolApprovalHandler = (request) => {
      asked.push(request.toolName);
      return request.toolName === "wire" ? { approved: false, reason: "no money today" } : { approved: true, reviewerId: "t" };
    };
    let turn = 0;
    const providers: ModelProvider[] = [{
      id: "scripted",
      supports: ["text"],
      async generate(): Promise<ModelResponse> {
        turn += 1;
        return turn === 1
          ? { content: "", toolCalls: [{ id: "c1", name: "code_act", arguments: { code: "try { return await tools.wire({ cents: 5 }); } catch (e) { return String(e.message); }" } }] }
          : { content: "done" };
      }
    }];
    const run = await runAgent({ ...codeActAgent({ model: "scripted", tools }) }, "go", { providers, approveTool, sandboxFactory: () => local() });
    expect(asked).toEqual(["code_act", "wire"]);
    expect(log).toEqual([]);
    expect(JSON.stringify(run.toolResults[0]?.content)).toContain("refused");
  }));

  it("the code tool asks for approval on every call by default", async () => {
    const { createCodeActTool, codeActAgent } = await load();
    const tool = createCodeActTool({ tools: toolkit() });
    expect(tool.name).toBe("code_act");
    expect(tool.annotations?.approval?.mode).toBe("always");
    expect(tool.annotations?.destructive).toBe(true);
    expect(tool.annotations?.risk).toBe("high");
    let turn = 0;
    const providers: ModelProvider[] = [{
      id: "scripted",
      supports: ["text"],
      async generate(): Promise<ModelResponse> {
        turn += 1;
        return turn === 1 ? { content: "", toolCalls: [{ id: "c1", name: "code_act", arguments: { code: "return 1;" } }] } : { content: "done" };
      }
    }];
    const asked: string[] = [];
    await runAgent(codeActAgent({ model: "scripted", tools: toolkit() }), "go", {
      providers,
      sandboxFactory: () => local(),
      approveTool: (request) => { asked.push(request.toolName); return { approved: false, reason: "declined" }; }
    });
    expect(asked).toEqual(["code_act"]);
  });

  it("a code error comes back with exit code and stderr instead of throwing", async () => withNode(async () => {
    const { createCodeActTool } = await load();
    const tool = createCodeActTool({ tools: toolkit() });
    const out = okResult(await tool.execute({ code: "console.log('before'); throw new Error('bad code');" }, ctx(local())));
    expect(out.ok).toBe(false);
    expect(out.exitCode).not.toBe(0);
    expect(out.stderr).toContain("bad code");
    expect(out.stdout).toContain("before");
    expect(out.toolCalls).toBe(0);
  }));

  it("stops at maxToolCalls with max_tool_calls and no payload", async () => withNode(async () => {
    const { createCodeActTool, CodeActError } = await load();
    const log: string[] = [];
    const tool = createCodeActTool({ tools: toolkit(log), maxToolCalls: 2 });
    const err = await Promise.resolve(tool.execute({ code: "for (let i = 0; i < 5; i += 1) await tools.add({ a: i, b: 1 }); return 1;" }, ctx(local()))).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CodeActError);
    expect((err as { code: string }).code).toBe("max_tool_calls");
    expect((err as Error).message).not.toMatch(/add|drop|secret/i);
    expect(log.length).toBeLessThanOrEqual(2);
  }));

  it("a sandbox with mode none fails with no_sandbox and nothing runs", async () => {
    const { createCodeActTool, CodeActError } = await load();
    const { sandbox, events } = fake(() => result(""), "none");
    const tool = createCodeActTool({ tools: toolkit() });
    const err = await Promise.resolve(tool.execute({ code: "return 1;" }, ctx(sandbox))).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CodeActError);
    expect((err as { code: string }).code).toBe("no_sandbox");
    expect(events).toEqual([]);
  });

  it("an aborted signal stops before the next run with aborted", async () => {
    const { createCodeActTool, CodeActError } = await load();
    const controller = new AbortController();
    const { sandbox, events } = fake(() => {
      controller.abort();
      return result(`${JSON.stringify({ omegaCodeAct: "calls", calls: [{ name: "add", args: { a: 1, b: 1 } }] })}\n`);
    });
    const tool = createCodeActTool({ tools: toolkit() });
    const err = await Promise.resolve(tool.execute({ code: "return await tools.add({ a: 1, b: 1 });" }, ctx(sandbox, controller.signal))).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CodeActError);
    expect((err as { code: string }).code).toBe("aborted");
    expect(events.filter((e) => e === "run")).toHaveLength(1);
  });

  it("code over maxCodeChars fails with too_large before anything is written", async () => {
    const { createCodeActTool, CodeActError } = await load();
    const { sandbox, events } = fake(() => result(""));
    const tool = createCodeActTool({ tools: toolkit(), maxCodeChars: 100 });
    const err = await Promise.resolve(tool.execute({ code: `return "${"x".repeat(200)}";` }, ctx(sandbox))).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CodeActError);
    expect((err as { code: string }).code).toBe("too_large");
    expect(events).toEqual([]);
  });

  it("a non-boolean includeStdout throws a TypeError that names the option and not the value", async () => {
    const { createCodeActTool } = await load();
    let thrown: unknown;
    try { createCodeActTool({ tools: toolkit(), includeStdout: "yes" as never }); } catch (e) { thrown = e; }
    expect(thrown).toBeInstanceOf(TypeError);
    expect((thrown as Error).message).toBe("createCodeActTool: includeStdout must be true or false.");
    expect(createCodeActTool({ tools: toolkit(), includeStdout: false }).name).toBe("code_act");
    expect(() => createCodeActTool({ tools: toolkit(), maxToolCalls: 0 })).toThrow();
    expect(() => createCodeActTool({ tools: [] })).toThrow();
    expect(() => createCodeActTool({ tools: [...toolkit(), ...toolkit()] })).toThrow();
    expect(() => createCodeActTool({ tools: [{ ...toolkit()[0]!, name: "bad name!" }] })).toThrow();
  });

  it("an approval option with an unknown mode or a non-string reason throws invalid_option", async () => {
    const { createCodeActTool, CodeActError } = await load();
    for (const approval of [{ mode: "sometimes" }, { mode: "always", reason: 5 }, {}]) {
      let thrown: unknown;
      try { createCodeActTool({ tools: toolkit(), approval: approval as never }); } catch (e) { thrown = e; }
      expect(thrown).toBeInstanceOf(CodeActError);
      expect((thrown as { code: string }).code).toBe("invalid_option");
    }
    expect(createCodeActTool({ tools: toolkit(), approval: { mode: "on-risk" } }).annotations?.approval?.mode).toBe("on-risk");
  });

  it("arguments that are not an object are refused, the tool does not run, and the code can catch it", async () => withNode(async () => {
    const { createCodeActTool } = await load();
    const ran: string[] = [];
    const purge: ToolDefinition = {
      name: "purge",
      description: "Delete matching rows.",
      inputSchema: { type: "object", properties: { ids: { type: "array", items: { type: "string" } } }, additionalProperties: false },
      annotations: NEVER,
      execute: (input: JsonObject): JsonValue => { ran.push(JSON.stringify(input)); return "purged"; }
    };
    const tool = createCodeActTool({ tools: [purge] });
    const out = okResult(await tool.execute({ code: "try { await tools.purge(['id1']); return 'ran'; } catch (e) { return String(e.message); }" }, ctx(local())));
    expect(out.ok).toBe(true);
    expect(String(out.result)).toContain("arguments must be an object");
    expect(ran).toEqual([]);
    // A forged "calls" line with array arguments is journalled as refused, and the tool does not run.
    let round = 0;
    const { sandbox } = fake(() => {
      round += 1;
      return round === 1
        ? result(`${JSON.stringify({ omegaCodeAct: "calls", calls: [{ name: "purge", args: ["id1"] }] })}\n`)
        : result(`${JSON.stringify({ omegaCodeAct: "done", result: "x" })}\n`);
    });
    const forged = okResult(await tool.execute({ code: "return 1;" }, ctx(sandbox)));
    expect(forged.ok).toBe(true);
    expect(forged.toolCalls).toBe(1);
    expect(ran).toEqual([]);
  }));

  it("deletes the script it wrote, under a path no other call shares", async () => {
    const { createCodeActTool } = await load();
    const writes: string[] = [];
    const deletes: string[] = [];
    const sandbox: Sandbox = {
      mode: "local",
      run: async () => result(`${JSON.stringify({ omegaCodeAct: "done", result: 1 })}\n`),
      readFile: async () => "",
      writeFile: async (file: string) => { writes.push(file); },
      deleteFile: async (file: string) => { deletes.push(file); },
      listFiles: async () => []
    };
    const tool = createCodeActTool({ tools: toolkit() });
    await tool.execute({ code: "return 1;" }, ctx(sandbox));
    await tool.execute({ code: "return 1;" }, ctx(sandbox));
    const scripts = writes.filter((file) => file.endsWith(".mjs"));
    expect(scripts).toHaveLength(2);
    expect(scripts[0]).not.toBe(scripts[1]);
    expect(deletes).toEqual(expect.arrayContaining(scripts));
  });

  it("ignores options inherited from an Object.create base", async () => {
    const { createCodeActTool } = await load();
    const base = { includeStdout: "bad", maxToolCalls: 0, maxCodeChars: -5, timeoutMs: 1, approval: { mode: "never" } };
    const options = Object.assign(Object.create(base) as object, { tools: toolkit() });
    const tool = createCodeActTool(options as never);
    expect(tool.annotations?.approval?.mode).toBe("always");
  });

  it("codeActAgent offers only the code tool and lists every tool in its instructions", async () => {
    const { codeActAgent, codeActInstructions } = await load();
    const tools = toolkit();
    const spec = codeActAgent({ model: "scripted", tools, instructions: "Be brief." });
    expect(spec.name).toBe("CodeAct agent");
    expect(spec.instructions.startsWith("Be brief.")).toBe(true);
    for (const tool of tools) {
      expect(spec.instructions).toContain(`tools.${tool.name}(`);
      expect(spec.instructions).toContain(tool.description);
    }
    expect(spec.instructions).toContain(codeActInstructions(tools));
    expect((spec.tools ?? []).map((tool) => (tool as ToolDefinition).name)).toEqual(["code_act"]);
  });
});
