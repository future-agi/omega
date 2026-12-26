import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:net";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { signInGuardInstalled, signInGuardNodeOption } from "../../../../scripts/lib/no-sign-in-guard.mjs";
import { STUDIO_MIN_REDACTED_LENGTH, type StudioServerHandle, type StudioWorkerInfo } from "@omega/studio";
import {
  DEV_FLAGS,
  loadStudioWorkflow,
  parseStudioDevArgs,
  startStudioDev,
  studioDevHelp,
  type StudioDevHandle
} from "./dev-command.js";
import { FUTURE_AGI_APP_ORIGIN, resolveStudioEmbedTrust } from "./dev-embed.js";
import { BROWSER_BLOCKED_PORTS, candidatePorts, DEFAULT_STUDIO_PORT } from "./dev-port.js";
import { printStudioDevStart, STUDIO_DEV_HEADER, STUDIO_DEV_TRACING_ON } from "./dev-print.js";

// Core's keyless setup installs the in-process sign-in guard AND appends its Node-child preload.
// These synthetic projects exercise the real protected worker, which must refuse every preload (L06).
// Remove ONLY that exact test-owned suffix for this file; keep the in-process guard/report hooks and
// every other startup option. Descendant preload coverage is intentionally absent for these fixtures.
// Restore the exact original environment after the file; no product code filters a forbidden option.
let guardedNodeOptions: string | undefined;
beforeAll(() => {
  guardedNodeOptions = process.env.NODE_OPTIONS;
  expect(signInGuardInstalled()).toBe(true);
  const guard: string = signInGuardNodeOption();
  if (guardedNodeOptions === guard) delete process.env.NODE_OPTIONS;
  else if (guardedNodeOptions?.endsWith(` ${guard}`)) process.env.NODE_OPTIONS = guardedNodeOptions.slice(0, -guard.length - 1);
  else throw new Error("SETUP_FAILURE: expected the exact test sign-in guard preload suffix");
});
afterAll(() => {
  if (guardedNodeOptions === undefined) delete process.env.NODE_OPTIONS;
  else process.env.NODE_OPTIONS = guardedNodeOptions;
});

const handles: StudioDevHandle[] = [];
const tempRoot = path.join(process.cwd(), ".omega", "studio-cli-tests-");

async function tempDirectory(): Promise<string> {
  await mkdir(path.dirname(tempRoot), { recursive: true });
  return mkdtemp(tempRoot);
}

/**
 * Starts omega dev on a --workflow module from the module's own directory, as `omega dev --workflow ./workflow.mjs` run
 * there. The worker's project root is the directory omega dev starts in (dev-start.ts), and Studio's G1 project-core
 * walk (@omega/studio module-scope.ts) then meets no node_modules. From this package's directory it would meet the pnpm
 * workspace link node_modules/@omega/core, which G1 admits only under a worker startup it parses (not under a runner's
 * NODE_OPTIONS, a vitest heap size say). The parsed args (store, legacy store, token file) are unchanged.
 * process.chdir needs this package's forks pool (vitest.config.ts).
 */
async function startInModuleDirectory(...start: Parameters<typeof startStudioDev>): Promise<StudioDevHandle> {
  const previous = process.cwd();
  process.chdir(path.dirname(start[0].workflowPath!));
  try { return await startStudioDev(...start); } finally { process.chdir(previous); }
}

afterEach(async () => {
  await Promise.all(handles.splice(0).map((handle) => handle.close()));
});

describe("omega dev", () => {
  it("still refuses a caller preload after the test-only guard suffix is removed", async () => {
    const directory = await tempDirectory();
    const saved = process.env.NODE_OPTIONS;
    try {
      const modulePath = path.join(directory, "workflow.mjs");
      await writeFile(modulePath, "export const workflow = { id: 'preload-control', nodes: [{ id: 'input', kind: 'input' }], edges: [] };\n", "utf8");
      process.env.NODE_OPTIONS = `${saved === undefined ? "" : `${saved} `}--import=data:text/javascript,throw%20new%20Error(%22must-not-run%22)`;
      // No worker should start, even if a cleaner effective environment could otherwise win.
      await expect(startInModuleDirectory(parseStudioDevArgs(["--workflow", modulePath, "--port", "0", "--no-open"])))
        .rejects.toMatchObject({ code: "STARTUP_PRELOAD_FORBIDDEN", source: "process.NODE_OPTIONS", option: "--import" });
    } finally {
      if (saved === undefined) delete process.env.NODE_OPTIONS; else process.env.NODE_OPTIONS = saved;
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("validates the workflow module, port, routes and the project/workflow choice", () => {
    expect(() => parseStudioDevArgs(["--workflow", "missing.mjs"])).toThrow("was not found");
    expect(() => parseStudioDevArgs(["--workflow", "package.json", "--port", "70000"])).toThrow("0 to 65535");
    expect(() => parseStudioDevArgs(["--project", ".", "--workflow", "package.json"])).toThrow("not both");
    expect(() => parseStudioDevArgs(["--disable-routes", "api"])).toThrow("--disable-routes takes meta, ui");
    expect(() => parseStudioDevArgs(["--disable-routes", "legacy"])).toThrow("--disable-routes takes meta, ui");
    expect(() => parseStudioDevArgs(["--project", "no-such-dir"])).toThrow("Project was not found");
    expect(parseStudioDevArgs(["--disable-routes", "meta,ui"]).disabledRouteGroups).toEqual(["meta", "ui"]);
    expect(parseStudioDevArgs(["--allow-origin", "HTTPS://Tools.Example", "--allow-origin=http://localhost:5173/"]).allowOrigins)
      .toEqual(["https://tools.example", "http://localhost:5173"]);
    expect(() => parseStudioDevArgs(["--allow-origin", "*"])).toThrow("--allow-origin");
    expect(() => parseStudioDevArgs(["--allow-origin", "https://x.example/app"])).toThrow("not an origin");
    expect(parseStudioDevArgs(["--token-file", "t.key"]).tokenFile).toBe(path.resolve("t.key"));
    expect(parseStudioDevArgs([]).tokenFile).toBeUndefined();
    for (const flag of DEV_FLAGS) expect(studioDevHelp()).toContain(flag.names[0]);
    expect(parseStudioDevArgs([]).reload).toBe("restart");
    expect(parseStudioDevArgs(["--reload", "defer"]).reload).toBe("defer");
    expect(parseStudioDevArgs(["--reload=off"]).reload).toBe("off");
    expect(() => parseStudioDevArgs(["--reload", "sometimes"])).toThrow("--reload takes restart, defer, off");
    expect(parseStudioDevArgs([]).inspectPort).toBeUndefined();
    // A bare --inspect takes Node's default port and leaves the next argument alone.
    expect(parseStudioDevArgs(["--inspect", "--port", "0"])).toMatchObject({ inspectPort: 9229, port: 0 });
    expect(parseStudioDevArgs(["--inspect=0"]).inspectPort).toBe(0);
    expect(parseStudioDevArgs([]).contentLane).toBe("local");
    expect(parseStudioDevArgs(["--content-lane=off"]).contentLane).toBe("off");
    expect(parseStudioDevArgs(["--content-lane", "local"]).contentLane).toBe("local");
    expect(() => parseStudioDevArgs(["--content-lane", "cloud"])).toThrow("--content-lane takes local or off");
    expect(parseStudioDevArgs(["--inspect=127.0.0.1:9333"]).inspectPort).toBe(9333);
    expect(() => parseStudioDevArgs(["--inspect=0.0.0.0:9229"])).toThrow("127.0.0.1 only");
    expect(() => parseStudioDevArgs(["--inspect=70000"])).toThrow("0 to 65535");
    // Studio's own port (4191, else the next free one) unless --port names one; --port 0 is any free port.
    expect(parseStudioDevArgs([]).port).toBeUndefined();
    expect(parseStudioDevArgs(["--port", "0"]).port).toBe(0);
    expect(parseStudioDevArgs(["--port=4200"]).port).toBe(4200);
    // In a terminal Studio opens in the browser unless --no-open; the project's key is kept unless --new-key.
    expect([parseStudioDevArgs([]).open, parseStudioDevArgs(["--no-open"]).open]).toEqual([true, false]);
    expect([parseStudioDevArgs([]).newKey, parseStudioDevArgs(["--new-key"]).newKey]).toEqual([false, true]);
    expect(() => parseStudioDevArgs(["--no-open=yes"])).toThrow("--no-open takes no value");
    expect(studioDevHelp()).toContain("--no-open");
    expect(studioDevHelp()).toContain(".omega/studio.key");
    // Site claims gate AE (AE1): a link keeps working across starts only on the same host and port with the key unchanged.
    expect(studioDevHelp().replace(/\s+/g, " ")).toContain(
      "so a link carrying that key keeps working when omega dev starts again on the same host and port with the key unchanged; --new-key replaces it for the new server, which refuses older links; other instances still running keep their keys."
    );
    expect(studioDevHelp()).not.toContain("bookmarked Studio tab");
  });

  it("a folder given bare or with --dir is told about --project; another unknown option is not", () => {
    const says = (...args: string[]): string => {
      try { parseStudioDevArgs(args, process.cwd(), {}); return "accepted"; } catch (error) { return (error as Error).message; }
    };
    for (const args of [["my-agent"], ["--dir", "my-agent"], ["--dir=my-agent"]]) {
      expect(says(...args), args.join(" ")).toMatch(/^Unknown omega dev option .*\. To name the project folder: omega dev --project <folder>\. omega dev \[/u);
    }
    expect(says("--bogus")).toMatch(/^Unknown omega dev option "--bogus"\. omega dev \[/u);
  });

  it("distinguishes an interrupted run from a stuck workflow approval in help", () => {
    const help = studioDevHelp().replace(/\s+/g, " ");
    expect(help).toContain("Use Continue to resume an interrupted run from its last checkpoint.");
    expect(help).toContain('If retrying the approval returns HTTP 409 invalid_run with ' +
      '"Workflow run <runId> is already being resumed by another caller.", see "A worker exit can strand a workflow approval claim": ' +
      "https://docs.futureagi.com/docs/omega/help/known-issues#a-worker-exit-can-strand-a-workflow-approval-claim");
  });

  it("distinguishes omitted model content from error text in a local trace", () => {
    const help = studioDevHelp().replace(/\s+/g, " ");
    expect(help).toContain("The trace omits prompts and model text but can contain error text.");
    expect(help).not.toContain("no content");
  });

  it("says exactly which manifest env values a response body has replaced: those of the redaction floor or longer", () => {
    expect(studioDevHelp().replace(/\s+/g, " ")).toContain(
      `every response body has its values of ${STUDIO_MIN_REDACTED_LENGTH} or more characters replaced (shorter ones are left alone`
    );
    expect(studioDevHelp()).not.toContain("no response body contains its values");
  });

  it("prints the store line last, after the cut-off and retention lines, so a reader waiting for it has seen every start line", () => {
    const server = {
      url: "http://127.0.0.1:4100", pageUrl: "http://127.0.0.1:4100/#t=key", allowedOrigins: ["http://localhost:5173"], embedOrigins: [],
      project: { entries: [] }, retention: { deletedRunIds: ["ended-run"] }, recoveredRunIds: ["cut-run"]
    } as unknown as StudioServerHandle;
    const info = { pid: 42, typescript: "strip-types", reload: "restart", inspector: "ws://127.0.0.1:9229/x" } as StudioWorkerInfo;
    const lines: string[] = [];
    printStudioDevStart(server, "/project/.omega/studio/studio.sqlite", (line) => lines.push(line), "/project/studio.key",
      { info: () => info, tracing: () => "on" });
    expect(lines.at(-1)).toBe("Runs are kept in /project/.omega/studio/studio.sqlite (this machine only)");
    for (const start of ["1 run was cut off", "Retention removed 1 ended run, older than 30 days or beyond 2 GB. A chat goes only as a whole, by the age of its last message.", STUDIO_DEV_TRACING_ON, "Debugger:", "Entries: none (0 of 0 ready) · worker pid 42, reloads on save", "The key is also in"]) {
      expect(lines.slice(0, -1).some((line) => line.startsWith(start)), start).toBe(true);
    }
  });

  it("loads a named workflow export without scanning the directory", async () => {
    const directory = await tempDirectory();
    try {
      const modulePath = path.join(directory, "workflow.mjs");
      await writeFile(modulePath, "export const workflow = { id: 'cli-fixture', name: 'CLI fixture', nodes: [{ id: 'input', kind: 'input' }], edges: [] };\n", "utf8");
      const parsed = parseStudioDevArgs(["--workflow", modulePath, "--host", "127.0.0.1", "--port", "0"]);
      expect(parsed.storePath).toMatch(/\.omega[\\/]studio[\\/]studio\.sqlite$/);
      expect(parsed.legacyStorePath).toMatch(/\.omega[\\/]studio-runs\.json$/);
      const loaded = await loadStudioWorkflow(parsed.workflowPath!);
      expect(loaded.fixture.workflow.id).toBe("cli-fixture");
      expect(loaded.fixture.workflow.name).toBe("CLI fixture");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it.each([
    { nodes: [{ id: "input", kind: "input" }, { id: "input", kind: "output" }], edges: [], error: "Duplicate node ID" },
    { nodes: [{ id: "input", kind: "unknown" }], edges: [], error: "Unsupported workflow node kind" },
    { nodes: [{ id: "input", kind: "input" }], edges: [{ id: "broken", source: "input", target: "missing" }], error: 'Edge target "missing" does not exist' },
    { nodes: [{ id: "input", kind: "input", label: 4 }], edges: [], error: "valid node objects" },
    { nodes: [{ id: "input", kind: "input" }, { id: "output", kind: "output" }], edges: [{ id: "e", source: "input", target: "output", condition: { exists: "yes" } }], error: "graph edges must contain only valid edge objects" }
  ])("rejects invalid workflow graphs before serving: $error", async ({ nodes, edges, error }) => {
    const directory = await tempDirectory();
    try {
      const modulePath = path.join(directory, "invalid-workflow.mjs");
      await writeFile(modulePath, `export default ${JSON.stringify({ id: "invalid", name: "Invalid graph", nodes, edges })};\n`, "utf8");
      await expect(loadStudioWorkflow(modulePath)).rejects.toThrow(error);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("awaits delayed store cleanup once before settling close and wait", async () => {
    const directory = await tempDirectory();
    try {
      const marker = path.join(directory, "closed.txt");
      const modulePath = path.join(directory, "workflow.mjs");
      await writeFile(modulePath, `import { writeFile } from 'node:fs/promises';
export default { id: 'delayed-close', name: 'Delayed close', nodes: [{ id: 'input', kind: 'input' }], edges: [] };
let count = 0;
export const store = { save: async () => { throw new Error('unused'); }, get: async () => undefined, list: async () => [], close: async () => { await new Promise(resolve => setTimeout(resolve, 40)); await writeFile(${JSON.stringify(marker)}, String(++count)); } };\n`, "utf8");
      const handle = await startInModuleDirectory(parseStudioDevArgs(["--workflow", modulePath, "--port", "0"]));
      let waited = false;
      void handle.wait.then(() => { waited = true; });
      const close = handle.close();
      expect(handle.close()).toBe(close);
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(waited).toBe(false);
      await close; await handle.wait;
      expect(await readFile(marker, "utf8")).toBe("1");
    } finally { await rm(directory, { recursive: true, force: true }); }
  });

  it("observes asynchronous custom-store cleanup failures", async () => {
    const directory = await tempDirectory();
    try {
      const modulePath = path.join(directory, "workflow.mjs");
      await writeFile(modulePath, `export default { id: 'cli-fixture', name: 'CLI fixture', nodes: [{ id: 'input', kind: 'input' }], edges: [] };\nexport const store = { save: async () => { throw new Error('unused'); }, get: async () => undefined, list: async () => [], close: async () => { throw new Error('cleanup failed'); } };\n`, "utf8");
      const handle = await startInModuleDirectory(parseStudioDevArgs(["--workflow", modulePath, "--port", "0"]));
      await expect(handle.close()).rejects.toThrow("cleanup failed");
      await expect(handle.wait).rejects.toThrow("cleanup failed");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("starts the hardened server and closes cleanly", async () => {
    const directory = await tempDirectory();
    try {
      const modulePath = path.join(directory, "workflow.mjs");
      await writeFile(modulePath, "export default { id: 'cli-fixture', name: 'CLI fixture', nodes: [{ id: 'input', kind: 'input' }], edges: [] };\n", "utf8");
      const handle = await startInModuleDirectory(parseStudioDevArgs(["--workflow", modulePath, "--port", "0"]));
      handles.push(handle);
      expect((await fetch(`${handle.server.url}/studio/v1/info`)).status).toBe(401);
      expect((await fetch(`${handle.server.url}/studio/v1/info`, { headers: { authorization: `Bearer ${handle.server.token}` } })).status).toBe(200);
      const firstClose = handle.close();
      expect(handle.close()).toBe(firstClose);
      await expect(firstClose).resolves.toBeUndefined();
      await expect(handle.wait).resolves.toBeUndefined();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
  it("serves a project: every entry listed, a missing package named once, env kept out of every line it prints", async () => {
    const directory = await tempDirectory();
    const variable = `CLI_DEV_TEST_${randomUUID().replaceAll("-", "_")}`;
    const secret = `value-${randomUUID()}-kept-local`;
    try {
      await mkdir(path.join(directory, "entries"), { recursive: true });
      // The module reads the manifest env while it loads: its name says whether the worker had it by then.
      await writeFile(path.join(directory, "entries", "good.mjs"),
        `export const workflow = { id: 'good', name: process.env.${variable} === ${JSON.stringify(secret)} ? 'Good' : 'Env missing', ` +
        "nodes: [{ id: 'input', kind: 'input' }, { id: 'final', kind: 'output' }], edges: [{ id: 'e', source: 'input', target: 'final' }] };\n", "utf8");
      await writeFile(path.join(directory, "entries", "broken.mjs"), "import '@omega-fixture/not-installed';\nexport const workflow = {};\n", "utf8");
      await writeFile(path.join(directory, "omega.studio.json"), JSON.stringify({
        name: "cli-project",
        entries: [
          { id: "good", kind: "workflow", module: "./entries/good.mjs", export: "workflow", env: { [variable]: secret } },
          { id: "broken", kind: "workflow", module: "./entries/broken.mjs", export: "workflow" }
        ]
      }), "utf8");
      const parsed = parseStudioDevArgs(["--project", directory, "--port", "0"]);
      expect(parsed.storePath).toBe(path.join(directory, ".omega", "studio", "studio.sqlite"));
      const handle = await startStudioDev(parsed);
      handles.push(handle);
      // The env reaches the worker that runs the entry modules, never omega dev's own process.
      expect(process.env[variable]).toBeUndefined();
      const lines: string[] = [];
      printStudioDevStart(handle.server, parsed.storePath, (line) => lines.push(line));
      expect(lines[0]).toBe(STUDIO_DEV_HEADER);
      expect(lines.join("\n")).toContain('needs the package "@omega-fixture/not-installed"');
      expect(lines.join("\n")).not.toContain(secret);
      expect(lines).toContain("Entries: good (1 of 2 ready)");
      const authorization = `Bearer ${handle.server.token}`;
      const body = await (await fetch(`${handle.server.url}/studio/v1/entries`, { headers: { authorization } })).json() as {
        entries: Array<Record<string, unknown>>;
      };
      expect(body.entries.map((entry) => [entry.id, entry.status])).toEqual([["good", "ready"], ["broken", "error"]]);
      expect(body.entries[0]!.label).toBe("Good");
      expect((body.entries[1]!.loadError as { code: string }).code).toBe("missing_dependency");
      expect(JSON.stringify(body)).not.toContain(secret);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("says tracing is on exactly when the worker (which runs the project's code) traces: the project's env turns it on there", async () => {
    const directory = await tempDirectory();
    const keys = { FI_API_KEY: `fi-key-${randomUUID()}`, FI_SECRET_KEY: `fi-secret-${randomUUID()}` };
    const savedBaseUrl = process.env.FI_BASE_URL;
    try {
      process.env.FI_BASE_URL = "http://127.0.0.1:9";
      await mkdir(path.join(directory, "entries"), { recursive: true });
      await writeFile(path.join(directory, "entries", "plain.mjs"),
        "export const workflow = { id: 'plain', name: 'Plain', nodes: [{ id: 'input', kind: 'input' }], edges: [] };\n", "utf8");
      const manifest = (env?: Record<string, string>) => JSON.stringify({
        name: "tracing-project", ...(env === undefined ? {} : { env }),
        entries: [{ id: "plain", kind: "workflow", module: "./entries/plain.mjs", export: "workflow" }]
      });
      const tracingLines = async (): Promise<{ lines: string[]; futureAgi: unknown }> => {
        const parsed = parseStudioDevArgs(["--project", directory, "--port", "0"]);
        const handle = await startStudioDev(parsed);
        handles.push(handle);
        const lines: string[] = [];
        printStudioDevStart(handle.server, parsed.storePath, (line) => lines.push(line), undefined, handle.worker);
        const info = await (await fetch(`${handle.server.url}/studio/v1/info`, {
          headers: { authorization: `Bearer ${handle.server.token}` }
        })).json() as { tracing: { futureAgi: unknown } };
        await handle.close();
        handles.splice(handles.indexOf(handle), 1);
        return { lines, futureAgi: info.tracing.futureAgi };
      };
      // The keys are project-only; the host supplies the loopback trace destination.
      await writeFile(path.join(directory, "omega.studio.json"), manifest(keys), "utf8");
      const on = await tracingLines();
      expect(process.env.FI_API_KEY).toBeUndefined();
      expect(on.futureAgi).toBe("on");
      expect(on.lines.filter((line) => line.startsWith("Tracing to Future AGI is on"))).toHaveLength(1);
      for (const value of Object.values(keys)) expect(on.lines.join("\n")).not.toContain(value);
      await writeFile(path.join(directory, "omega.studio.json"), manifest(), "utf8");
      const off = await tracingLines();
      expect(off.futureAgi).toBe("off");
      expect(off.lines.join("\n")).not.toContain("Tracing to Future AGI");
    } finally {
      if (savedBaseUrl === undefined) delete process.env.FI_BASE_URL;
      else process.env.FI_BASE_URL = savedBaseUrl;
      await rm(directory, { recursive: true, force: true });
    }
  }, 10_000); // Two worker startups: the 16-worker suite load exhausted 5 s (up to 5,049 ms).

  it("prints the one link to open, with this start's key in its fragment, and writes the key to a file only when asked", async () => {
    const directory = await tempDirectory();
    try {
      const modulePath = path.join(directory, "workflow.mjs");
      await writeFile(modulePath, "export default { id: 'cli-fixture', name: 'CLI fixture', nodes: [{ id: 'input', kind: 'input' }], edges: [] };\n", "utf8");
      const tokenFile = path.join(directory, "studio.key");
      await writeFile(tokenFile, "an older key\n", { mode: 0o644 });
      const parsed = parseStudioDevArgs(["--workflow", modulePath, "--port", "0", "--token-file", tokenFile, "--allow-origin", "http://localhost:5173"]);
      const printed: string[] = [];
      const handle = await startInModuleDirectory(parsed, { print: (line) => printed.push(line) });
      handles.push(handle);
      const lines: string[] = [];
      printStudioDevStart(handle.server, parsed.storePath, (line) => lines.push(line), parsed.tokenFile);
      // Not a terminal: the link shows <key> in place of the key, and the key is in the --token-file export.
      expect(lines).toContain(`Open ${handle.server.url}/`);
      expect(lines.join("\n")).not.toContain(handle.server.token);
      expect(lines.join("\n")).toContain("Also answering browser pages on http://localhost:5173");
      expect((await readFile(tokenFile, "utf8")).trim()).toBe(handle.server.token);
      expect((await stat(tokenFile)).mode & 0o777).toBe(0o600);
      const headers = { authorization: `Bearer ${handle.server.token}`, origin: "http://localhost:5173" };
      expect((await fetch(`${handle.server.url}/studio/v1/info`, { headers })).status).toBe(200);
      expect(printed).toEqual(["Studio: first authenticated request from http://localhost:5173"]);
      await handle.close();
      await expect(readFile(tokenFile, "utf8")).rejects.toThrow();
    } finally { await rm(directory, { recursive: true, force: true }); }
  });
});

/** A TCP listener on 127.0.0.1 (port 0: any free one), so a test can hold a port busy. */
function holdPort(port: number): Promise<Server> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => resolve(server));
  });
}
const portOf = (server: Server) => (server.address() as { port: number }).port;
const release = (server: Server) => new Promise<void>((resolve) => server.close(() => resolve()));

describe("omega dev for the Future AGI Studio tab", () => {
  const KEYS = { FI_API_KEY: "fi-key", FI_SECRET_KEY: "fi-secret" };

  it("lets no page frame Studio by default; trusts --embed-origin, then FI_APP_URL, else app.futureagi.com only with both FI keys", () => {
    expect(resolveStudioEmbedTrust([], {})).toEqual({ embedOrigins: [], platformOrigin: undefined });
    expect(resolveStudioEmbedTrust([], { FI_API_KEY: "only-one" })).toEqual({ embedOrigins: [], platformOrigin: undefined });
    expect(resolveStudioEmbedTrust([], { ...KEYS, FI_SECRET_KEY: " " })).toEqual({ embedOrigins: [], platformOrigin: undefined });
    expect(resolveStudioEmbedTrust([], KEYS)).toEqual({ embedOrigins: [FUTURE_AGI_APP_ORIGIN], platformOrigin: FUTURE_AGI_APP_ORIGIN });
    // FI_APP_URL names the app this machine uses: it replaces app.futureagi.com (least trust), and its path is dropped.
    expect(resolveStudioEmbedTrust([], { ...KEYS, FI_APP_URL: "http://localhost:3031/dashboard" }))
      .toEqual({ embedOrigins: ["http://localhost:3031"], platformOrigin: "http://localhost:3031" });
    // An explicit --embed-origin is the link's origin unless FI_APP_URL names one.
    expect(resolveStudioEmbedTrust(["http://localhost:3031"], KEYS))
      .toEqual({ embedOrigins: ["http://localhost:3031", FUTURE_AGI_APP_ORIGIN], platformOrigin: "http://localhost:3031" });
    expect(resolveStudioEmbedTrust(["http://localhost:3031"], { FI_APP_URL: "https://fi.example.com" }))
      .toEqual({ embedOrigins: ["http://localhost:3031", "https://fi.example.com"], platformOrigin: "https://fi.example.com" });
    expect(() => resolveStudioEmbedTrust([], { FI_APP_URL: "app.futureagi.com" })).toThrow("FI_APP_URL");
  });

  it("parses --embed-origin, leaves the port to Studio's own choice (dev-port.ts) unless --port names one, and keeps that exact", () => {
    const parsed = parseStudioDevArgs(["--embed-origin", "HTTP://LocalHost:3031/", "--embed-origin=http://localhost:3031"], process.cwd(), {});
    expect(parsed).toMatchObject({ embedOrigins: ["http://localhost:3031"], platformOrigin: "http://localhost:3031", allowOrigins: [] });
    expect(parseStudioDevArgs([], process.cwd(), {})).toMatchObject({ embedOrigins: [] });
    expect(parseStudioDevArgs([], process.cwd(), {}).port).toBeUndefined();
    expect(parseStudioDevArgs([], process.cwd(), {}).platformOrigin).toBeUndefined();
    expect(parseStudioDevArgs(["--port", "0"], process.cwd(), {}).port).toBe(0);
    expect(parseStudioDevArgs(["--port", "4191"], process.cwd(), {}).port).toBe(4191);
    for (const bad of ["*", "null", "http://localhost:3031/dashboard", "localhost:3031"]) {
      expect(() => parseStudioDevArgs(["--embed-origin", bad], process.cwd(), {}), bad).toThrow("--embed-origin");
    }
    expect(studioDevHelp()).toContain("--embed-origin");
    expect(studioDevHelp()).toContain("the first free one from 4191 a browser opens");
    expect(studioDevHelp()).toContain("on port 4191, else the next free one that browsers");
  });

  it("defaults to a port browsers load: not on the Fetch standard's blocked-port list (4190 is)", async () => {
    // Node's fetch applies the same list as Firefox and Safari: a blocked port rejects with cause "bad port"
    // before any connection; any other port reaches the network (a refused connection is fine here).
    const causeOf = async (port: number) => {
      try { await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(3000) }); return "answered"; }
      catch (error) { return String((error as { cause?: { message?: string } }).cause?.message ?? error); }
    };
    expect(await causeOf(4190)).toBe("bad port");
    const [first] = candidatePorts({ kind: "default" });
    expect(first).toBe(4191);
    expect(await causeOf(first!)).not.toBe("bad port");
  });

  // Each case starts one real worker, rather than three sharing Vitest's 5 s budget under suite load.
  it.each([
    { name: "binds the default port when it is free", busy: false, explicit: false },
    { name: "takes another port when the default is busy", busy: true, explicit: false },
    { name: "never moves an explicit --port when it is busy", busy: true, explicit: true }
  ])("$name", async ({ busy, explicit }) => {
    const directory = await tempDirectory();
    const held: Server[] = [];
    try {
      const modulePath = path.join(directory, "workflow.mjs");
      await writeFile(modulePath, "export default { id: 'cli-fixture', name: 'CLI fixture', nodes: [{ id: 'input', kind: 'input' }], edges: [] };\n", "utf8");
      // A free port standing in for Studio's own (another omega dev on this host may hold the real ones).
      const probe = await holdPort(0);
      const free = portOf(probe);
      await release(probe);
      const base = parseStudioDevArgs(["--workflow", modulePath], process.cwd(), {});
      expect(base.port).toBeUndefined();
      // Default cases exercise the real 4191 walk, not a callback substitute or an injected exact port.
      // The integrated CLI shard owns 4191/4192; an occupied default in the free case must fail, not skip.
      const preferred = explicit ? free : DEFAULT_STUDIO_PORT;
      if (busy) held.push(await holdPort(preferred));
      const lines: string[] = [];
      const print = (line: string) => lines.push(line);
      if (explicit) {
        const exact = parseStudioDevArgs(["--workflow", modulePath, "--port", String(preferred)], process.cwd(), {});
        const start = startInModuleDirectory(exact, { print });
        await expect(start).rejects.toThrow(`Port ${preferred} is in use. Stop what holds it, or start omega dev without --port to take the next free one.`);
        await expect(start).rejects.toMatchObject({ code: "EADDRINUSE" });
        expect(lines).toEqual([]);
        return;
      }
      const handle = await startInModuleDirectory(base, { print });
      handles.push(handle);
      printStudioDevStart(handle.server, base.storePath, print);
      if (busy) {
        expect(handle.server.port).not.toBe(preferred);
        expect(handle.server.port).toBe(candidatePorts({ kind: "default" })[1]);
        expect(BROWSER_BLOCKED_PORTS.has(handle.server.port)).toBe(false);
        expect(lines.filter((line) => line.includes("is in use"))).toEqual([
          `Port ${preferred} is in use; Studio is on ${handle.server.port}`
        ]);
        expect(lines.some((line) => line.startsWith(`Open ${handle.server.url}/`))).toBe(true);
      } else {
        expect(handle.server.port).toBe(preferred);
        expect(lines.join("\n")).not.toContain("is in use");
      }
      await handle.close();
    } finally {
      await Promise.all(held.map(release));
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("prints the Open in Future AGI link only when a Future AGI origin may frame Studio, and serves the page framed by exactly it", async () => {
    const directory = await tempDirectory();
    try {
      const modulePath = path.join(directory, "workflow.mjs");
      await writeFile(modulePath, "export default { id: 'cli-fixture', name: 'CLI fixture', nodes: [{ id: 'input', kind: 'input' }], edges: [] };\n", "utf8");
      const parsed = parseStudioDevArgs(["--workflow", modulePath, "--port", "0", "--embed-origin", "http://localhost:3031"], process.cwd(), {});
      const handle = await startInModuleDirectory(parsed);
      handles.push(handle);
      const lines: string[] = [];
      printStudioDevStart(handle.server, parsed.storePath, (line) => lines.push(line), undefined, undefined, { platformOrigin: parsed.platformOrigin! });
      const { url, token } = handle.server;
      // A listing (not a terminal) while a page may frame Studio: no link carries the key, the Future AGI link included.
      expect(lines.join("\n")).not.toContain(token);
      expect(lines).toContain(`Open in Future AGI: http://localhost:3031/dashboard/studio#connect=${url}&t=<key>`);
      expect(lines.join("\n")).toContain("Pages on http://localhost:3031 may frame Studio");
      const page = await fetch(`${url}/?embed=1`);
      if (page.status === 200) {
        expect(page.headers.get("content-security-policy")).toContain("frame-ancestors http://localhost:3031");
        expect(page.headers.get("x-frame-options")).toBeNull();
      }
      await handle.close();

      const plain = parseStudioDevArgs(["--workflow", modulePath, "--port", "0"], process.cwd(), {});
      const unframed = await startInModuleDirectory(plain);
      handles.push(unframed);
      const quiet: string[] = [];
      printStudioDevStart(unframed.server, plain.storePath, (line) => quiet.push(line));
      expect(quiet.some((line) => line.startsWith("Open in Future AGI"))).toBe(false);
      expect(quiet).toContain(`Open ${unframed.server.url}/`);
      expect(quiet.join("\n")).not.toContain(unframed.server.token);
      expect(quiet.some((line) => line.includes("may frame Studio"))).toBe(false);
      expect((await fetch(`${unframed.server.url}/`)).headers.get("x-frame-options")).toBe("DENY");
    } finally { await rm(directory, { recursive: true, force: true }); }
  }, 10_000); // Two worker startups: measured 4,408 ms passing and a 5,002 ms timeout under suite load.
});
