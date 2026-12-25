// omega deploy's check of the project before it uploads anything: a root langgraph.json that Omega cannot run is named with
// the reason and the one fix (the table `omega serve` and Studio use), never as "nothing to deploy"; a key the control plane
// accepts (env, node_version, image_distro) is not refused here; the control plane's own refusal and its build notices reach the user.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { deployCommand } from "./deploy-command.js";

const roots: string[] = [];
afterEach(() => { vi.restoreAllMocks(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

const GRAPH = { graphs: { agent: "./agent.mjs:graph" } };

function project(config: unknown | undefined, files: readonly string[] = ["agent.mjs"]) {
  const root = mkdtempSync(path.join(tmpdir(), "omega-deploy-precheck-"));
  roots.push(root);
  const dir = path.join(root, "project");
  mkdirSync(dir);
  writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "walk", private: true, type: "module" }));
  if (config !== undefined) writeFileSync(path.join(dir, "langgraph.json"), JSON.stringify(config));
  for (const file of files) {
    mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    writeFileSync(path.join(dir, file), "export const graph = {};\n");
  }
  const tokenFile = path.join(root, "management");
  writeFileSync(tokenFile, "m".repeat(43), { mode: 0o600 });
  return { dir, tokenFile };
}

interface Plane { posts: number; logs: number }
/** A control plane stand-in: accepts the upload (or refuses it with `refusal`) and serves a build log. */
function plane(options: { refusal?: string; buildLog?: readonly string[] } = {}): Plane {
  const seen: Plane = { posts: 0, logs: 0 };
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = String(input);
    if (url.includes("/logs")) {
      seen.logs += 1;
      const lines = options.buildLog ?? [];
      const body = lines.map((line, index) => `id: ${index + 1}\nevent: log\ndata: ${JSON.stringify({ seq: index + 1, at: "2026-11-22T00:00:00Z", line, source: "build", revision: 1 })}\n\n`).join("")
        + `event: end\ndata: ${JSON.stringify({ reason: "complete" })}\n\n`;
      return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
    }
    if (init?.method === "POST") {
      seen.posts += 1;
      if (options.refusal !== undefined) return new Response(JSON.stringify({ error: { code: "bundle_invalid", message: options.refusal } }), { status: 400 });
    }
    return new Response(JSON.stringify({ id: "dep_1", name: "walk", revision: 1, status: "live", url: "https://served.example", studioUrl: null, message: null }), { status: 200 });
  });
  return seen;
}

async function deploy(dir: string, tokenFile: string) {
  const out: string[] = [], err: string[] = [];
  const code = await deployCommand(["--project", dir, "--control-plane", "https://deploy.example", "--token-file", tokenFile, "--name", "walk"],
    { env: {}, print: (line) => out.push(line), printError: (line) => err.push(line) });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

const HINT_SETTING = "remove it; Omega builds the image itself";
const REFUSED: ReadonlyArray<readonly [string, unknown, readonly string[], string, string]> = [
  // Several graphs and TypeScript modules run now (Studio's langgraph-json-multi-graphs and -typescript tests): they upload, below.
  ["a .cjs module", { graphs: { agent: "./agent.cjs:graph" } }, ["agent.cjs"],
    "./agent.cjs is not a file type Omega can run for LangGraph execution.", "point langgraph.json at a .js, .mjs, .ts, .mts or .cts file."],
  ["no export", { graphs: { agent: "./agent.mjs" } }, ["agent.mjs"],
    "LangGraph execution requires an explicit public export.", "name the export: ./agent.mjs:graph."],
  ["empty dependencies", { ...GRAPH, dependencies: [] }, ["agent.mjs"],
    "Unsupported LangGraph dependencies; only [\".\"] at the project root is supported.", "use [\".\"]."],
  ["dockerfile_lines", { ...GRAPH, dockerfile_lines: ["RUN echo do-not-echo"] }, ["agent.mjs"],
    "Unsupported LangGraph execution setting: dockerfile_lines.", `${HINT_SETTING}.`],
  ["an api_version langgraph-cli does not take", { ...GRAPH, api_version: 2 }, ["agent.mjs"],
    "Unsupported LangGraph execution setting: api_version.", `${HINT_SETTING}.`]
];

describe("omega deploy --control-plane checks a root langgraph.json before it uploads", () => {
  it.each(REFUSED)("names the reason and the fix, and does not send you to omega init: %s", async (_name, config, files, reason, fix) => {
    const f = project(config, files);
    const seen = plane();
    const result = await deploy(f.dir, f.tokenFile);
    expect(result.code).toBe(1);
    expect(result.err).toContain(`langgraph.json was not loaded: ${reason} Fix: ${fix}`);
    expect(result.err).not.toMatch(/nothing to deploy|omega init/);
    expect(result.err).not.toContain("do-not-echo");
    expect(seen.posts, "nothing is uploaded").toBe(0);
  });

  it("says which piece is wrong when langgraph.json is not valid JSON, not that there is nothing to deploy", async () => {
    const f = project(undefined);
    writeFileSync(path.join(f.dir, "langgraph.json"), "{ not json");
    plane();
    const result = await deploy(f.dir, f.tokenFile);
    expect(result.code).toBe(1);
    expect(result.err).toContain("langgraph.json was not loaded: langgraph.json is not valid JSON. Fix:");
    expect(result.err).not.toMatch(/nothing to deploy|omega init/);
  });

  it("keeps the nothing-to-deploy text for a folder with no langgraph.json and no omega files", async () => {
    const f = project(undefined, []);
    plane();
    const result = await deploy(f.dir, f.tokenFile);
    expect(result.code).toBe(1);
    expect(result.err).toMatch(/nothing to deploy\. Run `omega init` there/);
    expect(result.err).not.toContain("was not loaded");
  });

  it.each([
    ["one graph", GRAPH, ["agent.mjs"]],
    ["two graphs", { graphs: { a: "./agent.mjs:graph", b: "./other.mjs:graph" } }, ["agent.mjs", "other.mjs"]],
    ["a TypeScript module", { graphs: { agent: "./src/agent.ts:graph" } }, ["src/agent.ts"]]
  ] as const)("uploads a langgraph.json that runs: %s", async (_name, config, files) => {
    const f = project(config, files);
    const seen = plane();
    const result = await deploy(f.dir, f.tokenFile);
    expect(result.code).toBe(0);
    expect(seen.posts).toBe(1);
    expect(result.err).toBe("");
  });

  it("uploads root env and node settings and reports only the env names", async () => {
    const f = project({ ...GRAPH, env: { SYNTHETIC_PRECHECK: "synthetic-precheck-placeholder" }, node_version: "22" });
    const seen = plane();
    const result = await deploy(f.dir, f.tokenFile);
    expect(result.code).toBe(0);
    expect(seen.posts).toBe(1);
    expect(result.err).toBe("settings from langgraph.json: SYNTHETIC_PRECHECK");
    expect(result.out).not.toContain("synthetic-precheck-placeholder");
  });

  it("lets env, node_version and image_distro through the local check and prints the build notices the control plane reports", async () => {
    const f = project({ ...GRAPH, env: ".env", node_version: "22", image_distro: "wolfi" });
    // Provide synthetic values for the deploy-time secret upload.
    writeFileSync(path.join(f.dir, ".env"), "SYNTHETIC_PRECHECK=synthetic-precheck-1\n");
    const notices = [
      "[deploy] Notice: langgraph.json \"node_version\" is not in the image's copy of the file: the Omega runtime is Node 22.",
      "[deploy] Notice: langgraph.json \"env\" (a dotenv file name) is not in the image's copy of the file: its values come from deploy-time settings and secrets."
    ];
    const seen = plane({ buildLog: ["[deploy] Dependencies: none", ...notices, "[deploy] Revision 1 is live at https://served.example."] });
    const result = await deploy(f.dir, f.tokenFile);
    expect(result.code).toBe(0);
    expect(seen.posts, "the upload happens").toBe(1);
    expect(result.err).not.toContain("was not loaded");
    for (const notice of notices) expect(result.out).toContain(notice);
    expect(result.out).not.toContain("Dependencies: none");
  });

  it("prints the control plane's own refusal of a key it does not accept, not a local guess", async () => {
    const f = project({ ...GRAPH, env: ".env" });
    writeFileSync(path.join(f.dir, ".env"), "SYNTHETIC_PRECHECK=synthetic-precheck-1\n");
    const refusal = "langgraph.json graphs: LangGraph execution requires one graph. List a single graph in langgraph.json.";
    plane({ refusal });
    const result = await deploy(f.dir, f.tokenFile);
    expect(result.code).toBe(1);
    expect(result.err).toContain(refusal);
    expect(result.err).not.toContain("was not loaded");
  });
});

describe("omega deploy --local-docker keeps refusing what omega serve cannot run", () => {
  it("names dockerfile_lines as unsupported and gives the fix", async () => {
    const f = project({ ...GRAPH, dockerfile_lines: ["RUN true"] });
    const err: string[] = [];
    const code = await deployCommand(["--project", f.dir, "--local-docker", "--name", "walk"], { env: {}, print: () => undefined, printError: (line) => err.push(line) });
    expect(code).toBe(1);
    expect(err.join("\n")).toContain(`langgraph.json was not loaded: Unsupported LangGraph execution setting: dockerfile_lines. Fix: ${HINT_SETTING}.`);
    expect(err.join("\n")).not.toMatch(/nothing to deploy|omega init/);
  });
});
