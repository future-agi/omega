import { afterEach, describe, expect, it } from "vitest";
import { createOmega } from "./framework.js";
import { ToolRegistry } from "./tools.js";
import type {
  JsonObject,
  Sandbox,
  SandboxBoundedDirectoryListing,
  SandboxCommandResult,
  SandboxRunCommand,
  ToolDefinition,
  ToolExecutionContext
} from "./types.js";

// The module is loaded inside each test, so a missing module fails each test by its own name.
const load = () => import("./code-interpreter-tool.js");

interface RunRecord {
  readonly command: string;
  readonly args: readonly string[] | undefined;
  readonly stdin: string | undefined;
  readonly cwd: string | undefined;
  readonly env: Record<string, string> | undefined;
  readonly timeoutMs: number | undefined;
  readonly maxOutputBytes: number | undefined;
  readonly signal: AbortSignal | undefined;
}

interface FakeOptions {
  readonly result?: Partial<SandboxCommandResult>;
  readonly onRun?: (command: SandboxRunCommand, files: Map<string, string | Uint8Array>) => void;
  readonly runError?: Error;
  readonly bytes?: boolean;
  readonly bounded?: boolean;
  /** Names listed as directories: the bounded listing reports kind "directory" and readFileBytes throws for them. */
  readonly directories?: readonly string[];
  /** Thrown by listFiles. */
  readonly listError?: Error;
  /** Called on each readFileBytes. */
  readonly onRead?: () => void;
}

/** An in-memory sandbox that records every `run` call and keeps files in a map keyed by path. */
function fakeSandbox(options: FakeOptions = {}): { sandbox: Sandbox; runs: RunRecord[]; files: Map<string, string | Uint8Array> } {
  const files = new Map<string, string | Uint8Array>();
  const runs: RunRecord[] = [];
  const children = (dir: string): string[] => {
    const prefix = dir.endsWith("/") ? dir : `${dir}/`;
    return [...files.keys()].filter((key) => key.startsWith(prefix) && !key.slice(prefix.length).includes("/")).map((key) => key.slice(prefix.length));
  };
  const sandbox: Sandbox = {
    mode: "local",
    async run(command) {
      runs.push({
        command: command.command, args: command.args, stdin: command.stdin, cwd: command.cwd, env: command.env,
        timeoutMs: command.timeoutMs, maxOutputBytes: command.maxOutputBytes, signal: command.signal
      });
      if (options.runError !== undefined) throw options.runError;
      options.onRun?.(command, files);
      return { exitCode: 0, stdout: "", stderr: "", timedOut: false, ...options.result };
    },
    async readFile(path) {
      const value = files.get(path);
      if (typeof value !== "string") throw new Error("missing");
      return value;
    },
    async writeFile(path, content) { files.set(path, content); },
    async listFiles(path) {
      if (options.listError !== undefined) throw options.listError;
      return children(path);
    },
    ...(options.bytes === true
      ? {
          async readFileBytes(path: string, maxBytes?: number) {
            options.onRead?.();
            if (options.directories?.includes(path.slice(path.lastIndexOf("/") + 1)) === true) throw new Error("EISDIR");
            const value = files.get(path);
            const bytes = typeof value === "string" ? new TextEncoder().encode(value) : (value ?? new Uint8Array());
            return maxBytes === undefined ? bytes : bytes.subarray(0, maxBytes);
          }
        }
      : {}),
    ...(options.bounded === true
      ? {
          async listEntriesBounded(path: string, listing: { maxEntries: number }): Promise<SandboxBoundedDirectoryListing> {
            const names = children(path).sort();
            const entries = names.slice(0, listing.maxEntries).map((name) => {
              const value = files.get(`${path}/${name}`);
              if (options.directories?.includes(name) === true) return { name, kind: "directory" as const };
              return { name, kind: "file" as const, size: typeof value === "string" ? value.length : (value?.length ?? 0) };
            });
            return { entries, complete: names.length <= listing.maxEntries, truncated: names.length > listing.maxEntries, enumeratedEntries: entries.length };
          }
        }
      : {})
  };
  return { sandbox, runs, files };
}

const context = (sandbox: Sandbox, signal?: AbortSignal): ToolExecutionContext =>
  ({ sandbox, ...(signal !== undefined ? { signal } : {}) }) as unknown as ToolExecutionContext;

/** Each call's output folder is `<outputDir>/run-<uuid>`; tests read it from the recorded run. */
const RUN_DIR_PATTERN = /^\.code-interpreter\/out\/run-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const runDir = (runs: readonly RunRecord[], index = 0): string => runs[index]?.env?.CODE_INTERPRETER_OUTPUT_DIR ?? "";

async function build(options: FakeOptions = {}, toolOptions: JsonObject = {}): Promise<{ tool: ToolDefinition; runs: RunRecord[]; files: Map<string, string | Uint8Array>; sandbox: Sandbox }> {
  const { createCodeInterpreterTool } = await load();
  const fake = fakeSandbox(options);
  const tool = createCodeInterpreterTool({ sandbox: fake.sandbox, ...toolOptions } as never);
  return { tool, ...fake };
}

describe("code_interpreter tool", () => {
  it("runs python code through stdin with python3 -I and never puts the code in argv", async () => {
    const { tool, runs, sandbox } = await build();
    const code = "print('plain-marker-one')";
    const result = (await tool.execute({ code }, context(sandbox))) as JsonObject;
    expect(tool.name).toBe("code_interpreter");
    expect(runs).toHaveLength(1);
    expect(runs[0]?.command).toBe("python3");
    expect(runs[0]?.args).toEqual(["-I", "-"]);
    expect(runs[0]?.stdin).toBe(code);
    expect(runs[0]?.cwd).toBe(".");
    expect(runs[0]?.timeoutMs).toBe(30_000);
    expect(JSON.stringify([runs[0]?.command, runs[0]?.args])).not.toContain("plain-marker-one");
    expect(result.language).toBe("python");

    const js = await build({}, { languages: ["python", "javascript"] });
    await js.tool.execute({ code: "console.log(1)", language: "javascript" }, context(js.sandbox));
    expect(js.runs[0]?.command).toBe("node");
    expect(js.runs[0]?.args).toEqual(["-"]);
    expect(js.runs[0]?.stdin).toBe("console.log(1)");
  });

  it("returns exit code, stdout and stderr for a failing script without throwing", async () => {
    const { tool, sandbox } = await build({ result: { exitCode: 2, stdout: "partial", stderr: "ValueError: bad input" } });
    const result = (await tool.execute({ code: "raise ValueError('bad input')" }, context(sandbox))) as JsonObject;
    expect(result).toMatchObject({ language: "python", exitCode: 2, stdout: "partial", stderr: "ValueError: bad input", timedOut: false, artifacts: [] });
  });

  it("caps stdout and stderr with a head and tail and says how many characters were cut", async () => {
    const text = "H".repeat(100) + "T".repeat(100);
    const { tool, sandbox } = await build({ result: { stdout: text, stderr: text } }, { maxOutputChars: 100 });
    const result = (await tool.execute({ code: "print(1)" }, context(sandbox))) as { stdout: string; stderr: string };
    for (const stream of [result.stdout, result.stderr]) {
      expect(stream.startsWith("H".repeat(80))).toBe(true);
      expect(stream.endsWith("T".repeat(20))).toBe(true);
      expect(stream).toContain("100 characters");
      expect(stream.length).toBeLessThan(text.length);
    }
  });

  it("reports files written to the output directory by path and size, never contents", async () => {
    const { tool, runs, sandbox } = await build({
      bytes: true,
      onRun: (command, files) => {
        const dir = command.env?.CODE_INTERPRETER_OUTPUT_DIR ?? "";
        files.set(`${dir}/report.csv`, "col-a,col-b\n1,2\n");
        files.set(`${dir}/chart.bin`, new Uint8Array([1, 2, 3, 4, 5]));
      }
    });
    const result = (await tool.execute({ code: "save()" }, context(sandbox))) as { artifacts: { path: string; bytes: number | null }[] };
    const dir = runDir(runs);
    expect(dir.startsWith(".code-interpreter/out/run-")).toBe(true);
    expect(result.artifacts).toEqual([
      { path: `${dir}/chart.bin`, bytes: 5 },
      { path: `${dir}/report.csv`, bytes: 16 }
    ]);
    expect(JSON.stringify(result)).not.toContain("col-a");
    expect(JSON.stringify(result)).not.toContain(".keep");
  });

  it("caps the artifact list and marks oversized artifacts", async () => {
    const { CODE_INTERPRETER_MAX_ARTIFACTS, CODE_INTERPRETER_MAX_ARTIFACT_BYTES } = await load();
    expect(CODE_INTERPRETER_MAX_ARTIFACTS).toBe(20);
    expect(CODE_INTERPRETER_MAX_ARTIFACT_BYTES).toBe(1_000_000);
    const many = await build({
      bytes: true,
      onRun: (command, files) => {
        const dir = command.env?.CODE_INTERPRETER_OUTPUT_DIR ?? "";
        for (let index = 0; index < 25; index += 1) files.set(`${dir}/f${String(index).padStart(2, "0")}.txt`, "x");
      }
    });
    const capped = (await many.tool.execute({ code: "save()" }, context(many.sandbox))) as { artifacts: { path: string }[]; artifactsTruncated?: boolean };
    expect(capped.artifacts).toHaveLength(20);
    expect(capped.artifacts[0]?.path).toBe(`${runDir(many.runs)}/f00.txt`);
    expect(capped.artifacts[19]?.path).toBe(`${runDir(many.runs)}/f19.txt`);
    expect(capped.artifactsTruncated).toBe(true);

    const big = await build({
      bytes: true,
      bounded: true,
      onRun: (command, files) => {
        const dir = command.env?.CODE_INTERPRETER_OUTPUT_DIR ?? "";
        files.set(`${dir}/big.bin`, new Uint8Array(CODE_INTERPRETER_MAX_ARTIFACT_BYTES + 1));
        files.set(`${dir}/small.bin`, new Uint8Array(3));
      }
    });
    const marked = (await big.tool.execute({ code: "save()" }, context(big.sandbox))) as { artifacts: JsonObject[]; artifactsTruncated?: boolean };
    expect(marked.artifacts).toEqual([
      { path: `${runDir(big.runs)}/big.bin`, bytes: null, tooLarge: true },
      { path: `${runDir(big.runs)}/small.bin`, bytes: 3 }
    ]);
    expect(marked.artifactsTruncated).toBeUndefined();
  });

  it("refuses empty code and code over the size cap with typed errors before running", async () => {
    const { CodeInterpreterError, CODE_INTERPRETER_MAX_CODE_CHARS } = await load();
    expect(CODE_INTERPRETER_MAX_CODE_CHARS).toBe(100_000);
    const { tool, runs, sandbox } = await build();
    const refusal = async (input: JsonObject) => {
      try {
        await tool.execute(input, context(sandbox));
      } catch (error) {
        return error;
      }
      return undefined;
    };
    const empty = await refusal({ code: "" });
    expect(empty).toBeInstanceOf(CodeInterpreterError);
    expect(empty).toMatchObject({ code: "invalid_input", field: "code" });
    const missing = await refusal({});
    expect(missing).toMatchObject({ code: "invalid_input", field: "code" });
    const huge = await refusal({ code: "a".repeat(CODE_INTERPRETER_MAX_CODE_CHARS + 1) });
    expect(huge).toBeInstanceOf(CodeInterpreterError);
    expect(huge).toMatchObject({ code: "code_too_large" });
    const unknown = await refusal({ code: "print(1)", shell: "true" });
    expect(unknown).toMatchObject({ code: "invalid_input" });
    expect(runs).toHaveLength(0);
  });

  it("runs for an agent, whose runtime adds the call's id to the arguments", async () => {
    const { tool, runs } = await build({ result: { stdout: "42\n" } });
    let turns = 0;
    const app = createOmega({
      providers: [{
        id: "coder",
        supports: ["text"],
        async generate() {
          turns += 1;
          return turns === 1 ? { content: "", toolCalls: [{ id: "call-1", name: "code_interpreter", arguments: { code: "print(6*7)" } }] } : { content: "It is 42." };
        }
      }],
      tools: [tool],
      agents: [{ id: "a", name: "a", instructions: "x", model: "coder", tools: ["code_interpreter"] }],
      defaultAgent: "a",
      approveTool: () => ({ approved: true })
    });

    const result = await app.run("What is 6 times 7?");

    expect(result.toolResults).toMatchObject([{ ok: true, content: { exitCode: 0, stdout: "42\n" } }]);
    expect(runs).toHaveLength(1);
    expect(result.content).toBe("It is 42.");
  });

  it("refuses a language that is not configured with unsupported_language", async () => {
    const { tool, runs, sandbox } = await build({}, { languages: ["python"] });
    await expect(tool.execute({ code: "console.log(1)", language: "javascript" }, context(sandbox))).rejects.toMatchObject({ code: "unsupported_language" });
    await expect(tool.execute({ code: "puts 1", language: "ruby" }, context(sandbox))).rejects.toMatchObject({ code: "unsupported_language" });
    expect(runs).toHaveLength(0);
    expect(tool.inputSchema).toMatchObject({ properties: { language: { enum: ["python"] } }, required: ["code"], additionalProperties: false });
  });

  it("an aborted signal stops before the run and a sandbox timeout returns timedOut", async () => {
    const { tool, runs, sandbox } = await build();
    const controller = new AbortController();
    controller.abort();
    await expect(tool.execute({ code: "print(1)" }, context(sandbox, controller.signal))).rejects.toMatchObject({ code: "cancelled" });
    expect(runs).toHaveLength(0);

    const slow = await build({ result: { exitCode: 1, timedOut: true } });
    const result = (await slow.tool.execute({ code: "while True: pass" }, context(slow.sandbox))) as JsonObject;
    expect(result.timedOut).toBe(true);

    const thrown = await build({ runError: Object.assign(new Error("command timed out"), { name: "TimeoutError" }) });
    await expect(thrown.tool.execute({ code: "print(1)" }, context(thrown.sandbox))).rejects.toMatchObject({ code: "timeout" });
  });

  it("is on by default with on-risk approval and registers nothing when enabled is false", async () => {
    const { createCodeInterpreterTool, registerCodeInterpreterTool } = await load();
    const { sandbox } = fakeSandbox();
    const tool = createCodeInterpreterTool({ sandbox });
    expect(tool.annotations?.approval).toEqual({ mode: "on-risk", reason: "Running code can change sandbox files and use compute." });
    expect(tool.annotations?.risk).toBe("high");
    expect(tool.annotations?.readOnly).not.toBe(true);

    const on = registerCodeInterpreterTool(new ToolRegistry(), { sandbox });
    expect(on.get("code_interpreter")).toBeDefined();
    const off = registerCodeInterpreterTool(new ToolRegistry(), { sandbox, enabled: false });
    expect(off.get("code_interpreter")).toBeUndefined();
    expect(off.list()).toHaveLength(0);
  });

  it("refuses a non-boolean enabled and an absolute or parent-escaping outputDir", async () => {
    const { createCodeInterpreterTool } = await load();
    const { sandbox } = fakeSandbox();
    const make = (extra: JsonObject) => () => createCodeInterpreterTool({ sandbox, ...extra } as never);
    expect(make({ enabled: "no-value-xyz" })).toThrow(TypeError);
    expect(make({ enabled: "no-value-xyz" })).toThrow(/enabled/u);
    expect(make({ enabled: "no-value-xyz" })).not.toThrow(/no-value-xyz/u);
    for (const outputDir of ["/tmp/out", "../out", "a/../../out"]) {
      expect(make({ outputDir })).toThrow(TypeError);
      expect(make({ outputDir })).toThrow(/outputDir/u);
    }
    expect(make({ timeoutMs: 0 })).toThrow(/timeoutMs/u);
    expect(make({ maxOutputChars: 1.5 })).toThrow(/maxOutputChars/u);
    expect(make({ languages: ["ruby"] })).toThrow(/languages/u);
    expect(() => createCodeInterpreterTool({} as never)).toThrow(/sandbox/u);
  });

  it("errors carry a code only, never the code text, output or environment", async () => {
    const { CodeInterpreterError } = await load();
    const secretCode = "print('code-marker-aaa')";
    const failing = await build({
      runError: new Error("boom stdout-marker-bbb stderr-marker-ccc env-marker-ddd"),
      result: { stdout: "stdout-marker-bbb", stderr: "stderr-marker-ccc" }
    });
    const controller = new AbortController();
    controller.abort();
    const errors: unknown[] = [];
    for (const attempt of [
      () => failing.tool.execute({ code: secretCode }, context(failing.sandbox)),
      () => failing.tool.execute({ code: secretCode, language: "code-marker-aaa" }, context(failing.sandbox)),
      () => failing.tool.execute({ code: secretCode, "code-marker-aaa": 1 }, context(failing.sandbox)),
      () => failing.tool.execute({ code: "a".repeat(100_001) }, context(failing.sandbox)),
      () => failing.tool.execute({ code: secretCode }, context(failing.sandbox, controller.signal))
    ]) {
      try {
        await attempt();
      } catch (error) {
        errors.push(error);
      }
    }
    expect(errors).toHaveLength(5);
    expect((errors[0] as { code: string }).code).toBe("sandbox_unavailable");
    for (const error of errors) {
      expect(error).toBeInstanceOf(CodeInterpreterError);
      const shown = `${(error as Error).message} ${JSON.stringify(error)} ${String((error as Error).stack ?? "").split("\n")[0]}`;
      for (const marker of ["code-marker-aaa", "stdout-marker-bbb", "stderr-marker-ccc", "env-marker-ddd"]) expect(shown).not.toContain(marker);
      expect(Object.keys(error as object).sort().every((key) => key === "code" || key === "field" || key === "name")).toBe(true);
    }
  });

  it("marks the artifact list truncated when directories fill the bounded listing", async () => {
    const directories = Array.from({ length: 22 }, (_, index) => `d${String(index).padStart(2, "0")}`);
    const { tool, sandbox } = await build({
      bounded: true,
      directories,
      onRun: (command, files) => {
        const dir = command.env?.CODE_INTERPRETER_OUTPUT_DIR ?? "";
        for (const name of directories) files.set(`${dir}/${name}`, "");
        files.set(`${dir}/z.txt`, "x");
      }
    });
    const result = (await tool.execute({ code: "save()" }, context(sandbox))) as { artifacts: JsonObject[]; artifactsTruncated?: boolean };
    expect(result.artifacts).toEqual([]);
    expect(result.artifactsTruncated).toBe(true);
  });

  it("keeps the other artifacts when one entry cannot be read and flags a listing that failed", async () => {
    const mixed = await build({
      bytes: true,
      directories: ["sub"],
      onRun: (command, files) => {
        const dir = command.env?.CODE_INTERPRETER_OUTPUT_DIR ?? "";
        files.set(`${dir}/a.txt`, "ab");
        files.set(`${dir}/sub`, "");
      }
    });
    const kept = (await mixed.tool.execute({ code: "save()" }, context(mixed.sandbox))) as { artifacts: JsonObject[]; artifactsUnavailable?: boolean };
    expect(kept.artifacts).toEqual([
      { path: `${runDir(mixed.runs)}/a.txt`, bytes: 2 },
      { path: `${runDir(mixed.runs)}/sub`, bytes: null }
    ]);
    expect(kept.artifactsUnavailable).toBeUndefined();

    const failing = await build({ listError: new Error("listing refused"), result: { stdout: "done" } });
    const flagged = (await failing.tool.execute({ code: "save()" }, context(failing.sandbox))) as JsonObject;
    expect(flagged).toMatchObject({ stdout: "done", artifacts: [], artifactsUnavailable: true });
  });

  it("gives each call a new output folder, also across tool instances on one sandbox", async () => {
    const { createCodeInterpreterTool } = await load();
    let save = true;
    const fake = fakeSandbox({
      onRun: (command, files) => {
        if (save) files.set(`${command.env?.CODE_INTERPRETER_OUTPUT_DIR ?? ""}/a.csv`, "1");
      }
    });
    const first = createCodeInterpreterTool({ sandbox: fake.sandbox });
    const earlier = (await first.execute({ code: "save()" }, context(fake.sandbox))) as { artifacts: JsonObject[] };
    expect(earlier.artifacts).toHaveLength(1);
    save = false;
    const second = createCodeInterpreterTool({ sandbox: fake.sandbox });
    const later = (await second.execute({ code: "print(1)" }, context(fake.sandbox))) as { artifacts: JsonObject[] };
    expect(later.artifacts).toEqual([]);
    expect(runDir(fake.runs, 1)).not.toBe(runDir(fake.runs, 0));
    expect(runDir(fake.runs, 1)).toMatch(RUN_DIR_PATTERN);
  });

  it("maps only a TimeoutError or ETIMEDOUT to timeout, not a message that mentions a timeout", async () => {
    const worded = await build({ runError: new Error("bad config: timeout option missing") });
    await expect(worded.tool.execute({ code: "print(1)" }, context(worded.sandbox))).rejects.toMatchObject({ code: "sandbox_unavailable" });
    const coded = await build({ runError: Object.assign(new Error("x"), { code: "ETIMEDOUT" }) });
    await expect(coded.tool.execute({ code: "print(1)" }, context(coded.sandbox))).rejects.toMatchObject({ code: "timeout" });
  });

  it("uses the size the bounded listing gives without reading the file", async () => {
    let reads = 0;
    const { tool, sandbox, runs } = await build({
      bytes: true,
      bounded: true,
      onRead: () => {
        reads += 1;
      },
      onRun: (command, files) => files.set(`${command.env?.CODE_INTERPRETER_OUTPUT_DIR ?? ""}/r.txt`, "abc")
    });
    const result = (await tool.execute({ code: "save()" }, context(sandbox))) as { artifacts: JsonObject[] };
    expect(result.artifacts).toEqual([{ path: `${runDir(runs)}/r.txt`, bytes: 3 }]);
    expect(reads).toBe(0);
  });

  it("a non-boolean enabled throws a TypeError that names the factory and the option only", async () => {
    const { createCodeInterpreterTool, registerCodeInterpreterTool } = await load();
    const { sandbox } = fakeSandbox();
    for (const enabled of ["false", 0, null, "no-value-xyz"]) {
      expect(() => createCodeInterpreterTool({ sandbox, enabled } as never)).toThrow(new TypeError("createCodeInterpreterTool: enabled must be true or false."));
      expect(() => registerCodeInterpreterTool(new ToolRegistry(), { sandbox, enabled } as never)).toThrow(
        new TypeError("registerCodeInterpreterTool: enabled must be true or false.")
      );
    }
    expect(registerCodeInterpreterTool(new ToolRegistry(), { sandbox, enabled: undefined } as never).get("code_interpreter")).toBeDefined();
    expect(registerCodeInterpreterTool(new ToolRegistry(), { sandbox, enabled: true }).get("code_interpreter")).toBeDefined();
  });

  it("offers python and javascript by default with python first, and a python-only list opts out of javascript", async () => {
    const { tool, runs, sandbox } = await build();
    expect(tool.inputSchema).toMatchObject({ properties: { language: { enum: ["python", "javascript"] } } });
    await tool.execute({ code: "print(1)" }, context(sandbox));
    await tool.execute({ code: "console.log(1)", language: "javascript" }, context(sandbox));
    expect(runs.map((run) => run.command)).toEqual(["python3", "node"]);
    const pythonOnly = await build({}, { languages: ["python"] });
    await expect(pythonOnly.tool.execute({ code: "console.log(1)", language: "javascript" }, context(pythonOnly.sandbox))).rejects.toMatchObject({
      code: "unsupported_language"
    });
  });

  afterEach(() => {
    for (const key of ["enabled", "timeoutMs", "outputDir", "cwd", "languages"]) delete (Object.prototype as Record<string, unknown>)[key];
  });

  {
    it("ignores options inherited from an Object.create base", async () => {
      const { createCodeInterpreterTool, registerCodeInterpreterTool } = await load();
      const { sandbox, runs } = fakeSandbox();
      // Only Object.prototype is polluted here; an own-property read never takes a field from it.
      for (const [key, value] of [["enabled", false], ["timeoutMs", 1], ["outputDir", "/abs"], ["cwd", "elsewhere"], ["languages", ["javascript"]]] as const) {
        Object.defineProperty(Object.prototype, key, { value, configurable: true, enumerable: false, writable: true });
      }
      const options = Object.create(null) as Record<string, unknown>;
      options.sandbox = sandbox;
      const tool = createCodeInterpreterTool(options as never);
      expect(registerCodeInterpreterTool(new ToolRegistry(), options as never).get("code_interpreter")).toBeDefined();
      await tool.execute({ code: "print(1)" }, context(sandbox));
      expect(runs[0]?.command).toBe("python3");
      expect(runs[0]?.timeoutMs).toBe(30_000);
      expect(runs[0]?.cwd).toBe(".");
      expect(runDir(runs).startsWith(".code-interpreter/out/run-")).toBe(true);
      const plain = createCodeInterpreterTool({ sandbox });
      await plain.execute({ code: "print(1)" }, context(sandbox));
      expect(runs[1]?.timeoutMs).toBe(30_000);
    });
  }

  it("does not pass the host environment to the sandbox command", async () => {
    process.env.CODE_INTERPRETER_HOST_PROBE = "host-probe-value";
    try {
      const { tool, runs, sandbox } = await build();
      await tool.execute({ code: "import os" }, context(sandbox));
      expect(Object.keys(runs[0]?.env ?? {})).toEqual(["CODE_INTERPRETER_OUTPUT_DIR"]);
      expect(JSON.stringify(runs[0])).not.toContain("host-probe-value");
    } finally {
      delete process.env.CODE_INTERPRETER_HOST_PROBE;
    }
  });
});
