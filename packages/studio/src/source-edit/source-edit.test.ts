// A node's own code over /studio/v1 on a live server (routes.ts, guard.ts, write.ts): read, a save that only lands on
// the hash it was read with, written atomically (no temporary file left, the mode kept), undo only while the file is
// still Studio's write, and every refusal: no worker (not omega dev), an allowed foreign origin, no Studio key, another
// machine's address, a file outside the project (named by its file name only, never where it is on this machine), a
// symbolic link (a folder or the file itself) out of it or back into it, a hard link, a dependency folder, a file that
// is not code, an unknown step. Imports written without an extension or naming a folder resolve as the loaders resolve
// them, an import of a file that is not code falls back to the step, and two saves read at one hash are one save. A
// file-system failure (the module gone, a name with NUL, a folder that cannot be written) is said in words that name
// the file in the project, never where it is on this machine, and a read-only file is never written over; a CRLF file
// keeps CRLF when the page sends LF line breaks. A save that
// does not parse keeps the node's own code in view (before and after omega dev reloads with the entry no longer
// loading), a fix saved then lands, and Undo takes the save back with no graph; a place is known only for the exact
// bytes Studio saw.
// Nothing here runs a step: the project's entries carry declarations only, as omega dev's parent process holds them.
import { chmodSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { InMemoryWorkflowRunStore, type AgentWorkflow } from "@omega/core";
import { STUDIO_RECEIPT_HEADER, withStudioToken, type StudioNodeSource, type StudioSourceSaved } from "@omega/studio-protocol";
import { startStudioServer, type StudioServerHandle } from "../server.js";
import type { StudioProject, StudioProjectEntry } from "../project/types.js";
import type { StudioDevControl } from "../worker/dev-control.js";
import type { StudioRouteContext } from "../routes/route.js";
import { guardStudioSource } from "./guard.js";
import { assertStudioSourceRequest } from "./routes.js";
import { studioSourceHash } from "./write.js";

const TOKEN = "studio_source_edit_test_token_0000000000000";
const BASE = realpathSync(mkdtempSync(path.join(tmpdir(), "studio-source-edit-")));
const ROOT = path.join(BASE, "project");
const OUTSIDE = path.join(BASE, "outside");
afterAll(() => rmSync(BASE, { recursive: true, force: true }));

const TOOLS = [
  'import { tool } from "@omega/core";',
  "",
  "export const shout = tool({",
  '  name: "shout",',
  '  description: "Says it louder.",',
  '  inputSchema: { type: "object" },',
  "  execute: async (args: { text?: string }) => ({ said: String(args.text ?? \"\").toUpperCase() })",
  "});",
  ""
].join("\n");

function write(file: string, text: string): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
}
write(path.join(ROOT, "entries", "tools.ts"), TOOLS);
chmodSync(path.join(ROOT, "entries", "tools.ts"), 0o640);
const flow = (imports: string, nodes: string) => `${imports}\nexport const workflow = defineWorkflow({ id: "w", steps: [inputStep("input"), ${nodes}] });\n`;
write(path.join(ROOT, "entries", "flow.ts"), flow('import { shout } from "./tools.ts";', 'toolStep("shout", shout), outputStep("final")'));
write(path.join(OUTSIDE, "secret.ts"), "export const secret = tool({ name: \"secret\" });\n");
write(path.join(ROOT, "entries", "escape.ts"), flow('import { secret } from "../../outside/secret.ts";', 'toolStep("leak", secret)'));
symlinkSync(OUTSIDE, path.join(ROOT, "entries", "linked-out"), "dir");
write(path.join(ROOT, "entries", "linked.ts"), flow('import { secret } from "./linked-out/secret.ts";', 'toolStep("linked", secret)'));
symlinkSync(path.join(ROOT, "entries"), path.join(ROOT, "loop"), "dir");
write(path.join(ROOT, "entries", "looped.ts"), flow('import { shout } from "../loop/tools.ts";', 'toolStep("looped", shout)'));
write(path.join(ROOT, "node_modules", "pkg", "index.ts"), "export const dep = tool({ name: \"dep\" });\n");
write(path.join(ROOT, "entries", "dep.ts"), flow('import { dep } from "../node_modules/pkg/index.ts";', 'toolStep("dep", dep)'));
write(path.join(ROOT, "entries", "data.json"), "{}\n");
// A file that is itself a link: one to a file outside, and an entry module linked to a file inside.
symlinkSync(path.join(OUTSIDE, "secret.ts"), path.join(ROOT, "entries", "secret-link.ts"), "file");
write(path.join(ROOT, "entries", "file-link.ts"), flow('import { secret } from "./secret-link.ts";', 'toolStep("filelink", secret)'));
symlinkSync(path.join(ROOT, "entries", "flow.ts"), path.join(ROOT, "entries", "module-link.ts"), "file");
// Imports as tsx loads them: no extension (./tools is tools.ts), a folder (./lib is lib/index.ts), and a file that is not code.
write(path.join(ROOT, "entries", "extless.ts"), flow('import { shout } from "./tools";', 'toolStep("shout", shout)'));
write(path.join(ROOT, "entries", "lib", "index.ts"), TOOLS.replace(/shout/g, "loud"));
write(path.join(ROOT, "entries", "dirindex.ts"), flow('import { loud } from "./lib";', 'toolStep("loud", loud)'));
write(path.join(ROOT, "entries", "json-import.ts"), flow('import { cfg } from "./data.json";', 'toolStep("cfg", cfg)'));
// A hard link: the same file as one outside the project, under a name inside it.
write(path.join(OUTSIDE, "hard-secret.ts"), "export const hard = tool({ name: \"hard\" });\n");
linkSync(path.join(OUTSIDE, "hard-secret.ts"), path.join(ROOT, "entries", "hard.ts"));
write(path.join(ROOT, "entries", "hard-flow.ts"), flow('import { hard } from "./hard.ts";', 'toolStep("hard", hard)'));
// Two saves at once: a file of its own, so the other tests' tools.ts is never raced.
write(path.join(ROOT, "entries", "race-tools.ts"), TOOLS);
write(path.join(ROOT, "entries", "race.ts"), flow('import { shout } from "./race-tools.ts";', 'toolStep("shout", shout)'));
// File-system failures: an entry whose module is gone, an import name with a NUL, and a folder a save cannot write in.
write(path.join(ROOT, "entries", "nul.ts"), flow('import { shout } from "./tools\u0000.ts";', 'toolStep("shout", shout)'));
write(path.join(ROOT, "entries", "locked", "locked-tools.ts"), TOOLS);
write(path.join(ROOT, "entries", "locked", "locked.ts"), flow('import { shout } from "./locked-tools.ts";', 'toolStep("shout", shout)'));

// A save that does not parse: the tool in the entry's own module (as the fixture's checkout.ts), and one imported from
// another file. A read-only file (0444) a save must not write over.
const CHECKOUT = [
  'import { defineWorkflow, inputStep, outputStep, tool, toolStep } from "@omega/core";',
  "",
  "export const chargeCard = tool({",
  '  name: "charge_card",',
  "  execute: async (args: { name?: string }) => {",
  '    return { charged: true, customer: args.name ?? "" };',
  "  }",
  "});",
  "",
  'export const workflow = defineWorkflow({ id: "checkout", steps: [inputStep("input"), toolStep("charge", chargeCard), outputStep("final")] });',
  ""
].join("\n");
write(path.join(ROOT, "entries", "broken", "checkout.ts"), CHECKOUT);
write(path.join(ROOT, "entries", "broken", "split-tools.ts"), TOOLS);
write(path.join(ROOT, "entries", "broken", "split.ts"), flow('import { shout } from "./split-tools.ts";', 'toolStep("shout", shout)'));
write(path.join(ROOT, "entries", "broken", "never.ts"), CHECKOUT);
write(path.join(ROOT, "entries", "ro", "ro-tools.ts"), TOOLS);
write(path.join(ROOT, "entries", "ro", "ro.ts"), flow('import { shout } from "./ro-tools.ts";', 'toolStep("shout", shout)'));
chmodSync(path.join(ROOT, "entries", "ro", "ro-tools.ts"), 0o444);
// A file written with CRLF line endings (Windows, git's autocrlf).
write(path.join(ROOT, "entries", "crlf", "crlf-tools.ts"), TOOLS.replace(/\n/g, "\r\n"));
write(path.join(ROOT, "entries", "crlf", "crlf.ts"), flow('import { shout } from "./crlf-tools.ts";', 'toolStep("shout", shout)'));

const workflowOf = (nodes: ReadonlyArray<{ id: string; kind: string }>): AgentWorkflow => ({
  id: "w", name: "W", entryNodeIds: ["input"], outputNodeId: nodes.at(-1)!.id,
  nodes: nodes as AgentWorkflow["nodes"], edges: nodes.slice(1).map((node, index) => ({ id: `e${index}`, source: nodes[index]!.id, target: node.id }))
});
const entry = (id: string, module: string, nodes: ReadonlyArray<{ id: string; kind: string }>): StudioProjectEntry => ({
  id, kind: "workflow", label: id, source: { module, export: "workflow" }, body: { workflow: workflowOf(nodes), agents: [], tools: [] }
});
const project: StudioProject = {
  name: "source-edit", root: ROOT, source: "manifest", secretValues: [],
  entries: [
    entry("flow", "./entries/flow.ts", [{ id: "input", kind: "input" }, { id: "shout", kind: "tool" }, { id: "final", kind: "output" }]),
    entry("escape", "./entries/escape.ts", [{ id: "input", kind: "input" }, { id: "leak", kind: "tool" }]),
    entry("linked", "./entries/linked.ts", [{ id: "input", kind: "input" }, { id: "linked", kind: "tool" }]),
    entry("looped", "./entries/looped.ts", [{ id: "input", kind: "input" }, { id: "looped", kind: "tool" }]),
    entry("dep", "./entries/dep.ts", [{ id: "input", kind: "input" }, { id: "dep", kind: "tool" }]),
    entry("data", "./entries/data.json", [{ id: "input", kind: "input" }, { id: "x", kind: "tool" }]),
    entry("filelink", "./entries/file-link.ts", [{ id: "input", kind: "input" }, { id: "filelink", kind: "tool" }]),
    entry("modulelink", "./entries/module-link.ts", [{ id: "input", kind: "input" }, { id: "shout", kind: "tool" }, { id: "final", kind: "output" }]),
    entry("extless", "./entries/extless.ts", [{ id: "input", kind: "input" }, { id: "shout", kind: "tool" }]),
    entry("dirindex", "./entries/dirindex.ts", [{ id: "input", kind: "input" }, { id: "loud", kind: "tool" }]),
    entry("jsonimport", "./entries/json-import.ts", [{ id: "input", kind: "input" }, { id: "cfg", kind: "tool" }]),
    entry("hardlink", "./entries/hard-flow.ts", [{ id: "input", kind: "input" }, { id: "hard", kind: "tool" }]),
    entry("race", "./entries/race.ts", [{ id: "input", kind: "input" }, { id: "shout", kind: "tool" }]),
    entry("gone", "./entries/gone.ts", [{ id: "input", kind: "input" }, { id: "shout", kind: "tool" }]),
    entry("nul", "./entries/nul.ts", [{ id: "input", kind: "input" }, { id: "shout", kind: "tool" }]),
    entry("locked", "./entries/locked/locked.ts", [{ id: "input", kind: "input" }, { id: "shout", kind: "tool" }]),
    entry("checkout", "./entries/broken/checkout.ts", [{ id: "input", kind: "input" }, { id: "charge", kind: "tool" }, { id: "final", kind: "output" }]),
    entry("split", "./entries/broken/split.ts", [{ id: "input", kind: "input" }, { id: "shout", kind: "tool" }]),
    entry("never", "./entries/broken/never.ts", [{ id: "input", kind: "input" }, { id: "charge", kind: "tool" }]),
    entry("ro", "./entries/ro/ro.ts", [{ id: "input", kind: "input" }, { id: "shout", kind: "tool" }]),
    entry("crlf", "./entries/crlf/crlf.ts", [{ id: "input", kind: "input" }, { id: "shout", kind: "tool" }])
  ]
};

/** The project as omega dev holds it after a reload in which these entries did not load (no graph, a load error). */
const unloaded = (...ids: string[]): StudioProject => ({
  ...project,
  entries: project.entries.map((item) => ids.includes(item.id)
    ? { id: item.id, kind: item.kind, label: item.label, source: item.source, loadError: { code: "module_failed", message: `${item.source.module} has a syntax error`, hint: null } }
    : item)
});

/** omega dev's worker host, reduced to what the server reads: the project the worker loaded. */
const dev: StudioDevControl = {
  project,
  info: () => ({ pid: 1, generation: 1, state: "ready", startedAt: null, typescript: "strip-types", inspector: null, reload: "auto", problem: null, failure: null }) as never,
  tracing: () => "off", recentEvents: () => [], subscribe: () => () => undefined, onProject: () => () => undefined,
  onRunStarted: () => () => undefined, onSecretValues: () => () => undefined
};

/** omega dev whose worker reloads: `reload` hands the server the project a new worker loaded, as the worker host does. */
function reloadingDev(): { readonly dev: StudioDevControl; readonly reload: (next: StudioProject) => void } {
  const listeners = new Set<(next: StudioProject) => void>();
  return {
    dev: { ...dev, onProject: (listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; } },
    reload: (next) => { for (const listener of listeners) listener(next); }
  };
}

const servers: StudioServerHandle[] = [];
afterEach(async () => { await Promise.all(servers.splice(0).map((server) => server.close())); });
async function start(options: Partial<Parameters<typeof startStudioServer>[0]> = { dev }): Promise<StudioServerHandle> {
  const server = await startStudioServer({ token: TOKEN, store: new InMemoryWorkflowRunStore(), ...options });
  servers.push(server);
  return server;
}
async function call(server: StudioServerHandle, method: string, route: string, body?: unknown, headers: Record<string, string> = {}) {
  const response = await fetch(server.url + route, withStudioToken(TOKEN, {
    method, headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  }));
  return { status: response.status, body: await response.json() as any, headers: response.headers };
}
const source = (entryId: string, nodeId: string) => `/studio/v1/entries/${entryId}/nodes/${nodeId}/source`;
const toolsFile = path.join(ROOT, "entries", "tools.ts");
const tempLeft = () => readdirSync(path.join(ROOT, "entries")).filter((name) => name.endsWith(".tmp"));

describe("a node's code, read and written by omega dev", () => {
  it("reads the tool a step calls from the file it imports, with its range and hash", async () => {
    const server = await start();
    const read = await call(server, "GET", source("flow", "shout"));
    expect(read.status).toBe(200);
    const view = read.body as StudioNodeSource;
    expect(view).toMatchObject({ entryId: "flow", nodeId: "shout", file: "entries/tools.ts", language: "typescript", kind: "tool", symbol: "shout", undo: null });
    expect(view.hash).toBe(studioSourceHash(readFileSync(toolsFile)));
    expect(view.content.slice(view.range!.start, view.range!.end)).toMatch(/^export const shout = tool\(\{[\s\S]*\}\);$/);
    expect(view.range).toMatchObject({ startLine: 3, endLine: 8 });
  });

  it("saves only on the hash it was read with, atomically, then undoes only its own write", async () => {
    const server = await start();
    const view = (await call(server, "GET", source("flow", "shout"))).body as StudioNodeSource;
    const edited = view.content.replace(".toUpperCase()", ".toLowerCase()");
    const stale = await call(server, "PUT", source("flow", "shout"), { baseHash: `sha256:${"0".repeat(64)}`, content: edited });
    expect(stale).toMatchObject({ status: 409, body: { error: { code: "source_changed", details: { file: "entries/tools.ts", hash: view.hash } } } });
    expect(readFileSync(toolsFile, "utf8")).toBe(TOOLS);

    const saved = await call(server, "PUT", source("flow", "shout"), { baseHash: view.hash, content: edited });
    expect(saved.status).toBe(200);
    const result = saved.body as StudioSourceSaved;
    expect(result).toMatchObject({ file: "entries/tools.ts", previousHash: view.hash, changes: { added: 1, removed: 1 } });
    expect(result.hash).toBe(studioSourceHash(edited));
    expect(result.undo).toMatchObject({ hash: result.hash });
    expect(saved.headers.get(STUDIO_RECEIPT_HEADER)).toBeTruthy();
    expect(readFileSync(toolsFile, "utf8")).toBe(edited);
    expect(statSync(toolsFile).mode & 0o777).toBe(0o640);
    expect(tempLeft()).toEqual([]);
    // The page reads it again: what undo would restore is named.
    expect(((await call(server, "GET", source("flow", "shout"))).body as StudioNodeSource).undo).toMatchObject({ hash: result.hash });

    // An edit made in your editor since Studio's write is never overwritten by undo.
    const mine = `${edited}// mine\n`;
    writeFileSync(toolsFile, mine);
    const refused = await call(server, "POST", `${source("flow", "shout")}/undo`, { hash: result.hash });
    expect(refused).toMatchObject({ status: 409, body: { error: { code: "source_changed" } } });
    expect(refused.body.error.message).toContain("changed since Studio wrote it");
    expect(readFileSync(toolsFile, "utf8")).toBe(mine);

    // Put it back as Studio wrote it: undo then restores what Studio replaced, byte for byte.
    writeFileSync(toolsFile, edited);
    const undone = await call(server, "POST", `${source("flow", "shout")}/undo`, { hash: result.hash });
    expect(undone.status).toBe(200);
    expect(undone.body).toMatchObject({ hash: view.hash, previousHash: result.hash, changes: { added: 1, removed: 1 }, undo: null });
    expect(readFileSync(toolsFile, "utf8")).toBe(TOOLS);
    expect(statSync(toolsFile).mode & 0o777).toBe(0o640);
    const again = await call(server, "POST", `${source("flow", "shout")}/undo`, { hash: view.hash });
    expect(again.status).toBe(409);
    expect(again.body.error.message).toMatch(/nothing to undo|changed since Studio wrote it/);
    expect(tempLeft()).toEqual([]);
  });

  it("follows an import written without an extension, or naming a folder, as tsx loads it; one of a file that is not code gives the step", async () => {
    const server = await start();
    const extless = await call(server, "GET", source("extless", "shout"));
    expect(extless.status, JSON.stringify(extless.body)).toBe(200);
    expect(extless.body).toMatchObject({ file: "entries/tools.ts", kind: "tool", symbol: "shout" });
    const dirindex = await call(server, "GET", source("dirindex", "loud"));
    expect(dirindex.status, JSON.stringify(dirindex.body)).toBe(200);
    expect(dirindex.body).toMatchObject({ file: "entries/lib/index.ts", kind: "tool", symbol: "loud" });
    expect(dirindex.body.content.slice(dirindex.body.range.start, dirindex.body.range.end)).toMatch(/^export const loud = tool\(\{/);
    // A save through the folder import lands in lib/index.ts.
    const edited = (dirindex.body.content as string).replace(".toUpperCase()", ".trim()");
    expect((await call(server, "PUT", source("dirindex", "loud"), { baseHash: dirindex.body.hash, content: edited })).status).toBe(200);
    expect(readFileSync(path.join(ROOT, "entries", "lib", "index.ts"), "utf8")).toBe(edited);
    // `./data.json` is not code: the step itself, in the entry's own module (what the locator promises), never a refusal.
    const json = await call(server, "GET", source("jsonimport", "cfg"));
    expect(json.status, JSON.stringify(json.body)).toBe(200);
    expect(json.body).toMatchObject({ file: "entries/json-import.ts", kind: "step", symbol: null });
    expect(json.body.content.slice(json.body.range.start, json.body.range.end)).toBe('toolStep("cfg", cfg)');
  });

  it("takes two saves read at one hash as one save and one refusal, never two successes (two tabs)", async () => {
    const server = await start();
    const raceFile = path.join(ROOT, "entries", "race-tools.ts");
    const view = (await call(server, "GET", source("race", "shout"))).body as StudioNodeSource;
    const first = view.content.replace(".toUpperCase()", ".toLowerCase()");
    const second = view.content.replace(".toUpperCase()", ".trim()");
    const answers = await Promise.all([
      call(server, "PUT", source("race", "shout"), { baseHash: view.hash, content: first }),
      call(server, "PUT", source("race", "shout"), { baseHash: view.hash, content: second })
    ]);
    expect(answers.map((answer) => answer.status).sort()).toEqual([200, 409]);
    const won = answers.findIndex((answer) => answer.status === 200);
    expect(answers[1 - won]!.body.error.code).toBe("source_changed");
    // The file holds exactly the save that was told it landed, and undo restores what that save replaced.
    expect(readFileSync(raceFile, "utf8")).toBe(won === 0 ? first : second);
    const undone = await call(server, "POST", `${source("race", "shout")}/undo`, { hash: answers[won]!.body.hash });
    expect(undone.status).toBe(200);
    expect(readFileSync(raceFile, "utf8")).toBe(TOOLS);
    expect(tempLeft()).toEqual([]);
  });

  it("keeps a CRLF file's line endings when the page sends its code with LF line breaks, as an editor gives them", async () => {
    const server = await start();
    const file = path.join(ROOT, "entries", "crlf", "crlf-tools.ts");
    const crlf = TOOLS.replace(/\n/g, "\r\n");
    try {
      const view = (await call(server, "GET", source("crlf", "shout"))).body as StudioNodeSource;
      const region = view.content.slice(view.range!.start, view.range!.end).replace(/\r\n/g, "\n").replace(".toUpperCase()", ".trim()");
      const content = view.content.slice(0, view.range!.start) + region + view.content.slice(view.range!.end);
      const saved = await call(server, "PUT", source("crlf", "shout"), { baseHash: view.hash, content });
      expect(saved).toMatchObject({ status: 200, body: { changes: { added: 1, removed: 1 } } });
      const disk = readFileSync(file, "utf8");
      expect(disk).toBe(crlf.replace(".toUpperCase()", ".trim()"));
      expect(/(^|[^\r])\n/.test(disk)).toBe(false);
      expect(saved.body.hash).toBe(studioSourceHash(disk));
      // The code's place follows the save, as in any file.
      const again = (await call(server, "GET", source("crlf", "shout"))).body as StudioNodeSource;
      expect(again.content.slice(again.range!.start, again.range!.end)).toBe(region.replace(/\n/g, "\r\n"));
    } finally { writeFileSync(file, crlf); }
  });

  it("writes nothing for a save that changes nothing", async () => {
    const server = await start();
    const view = (await call(server, "GET", source("flow", "shout"))).body as StudioNodeSource;
    const before = statSync(toolsFile).mtimeMs;
    const same = await call(server, "PUT", source("flow", "shout"), { baseHash: view.hash, content: view.content });
    expect(same).toMatchObject({ status: 200, body: { hash: view.hash, previousHash: view.hash, changes: { added: 0, removed: 0 } } });
    expect(statSync(toolsFile).mtimeMs).toBe(before);
  });
});

describe("what Studio refuses to open or write", () => {
  it("a file outside the project, a symbolic link out of it or back into it, and a dependency folder", async () => {
    const server = await start();
    const secretBefore = readFileSync(path.join(OUTSIDE, "secret.ts"), "utf8");
    for (const [entryId, nodeId, why] of [
      ["escape", "leak", "outside the project folder"], ["linked", "linked", "symbolic link"], ["looped", "looped", "symbolic link"],
      ["dep", "dep", "inside node_modules"]
    ] as const) {
      const read = await call(server, "GET", source(entryId, nodeId));
      expect(read.status, entryId).toBe(403);
      expect(read.body.error.code).toBe("source_outside_project");
      expect(read.body.error.message).toContain(why);
      const save = await call(server, "PUT", source(entryId, nodeId), { baseHash: studioSourceHash(secretBefore), content: "pwned" });
      expect(save.status, entryId).toBe(403);
    }
    expect(readFileSync(path.join(OUTSIDE, "secret.ts"), "utf8")).toBe(secretBefore);
    // A file outside is named by its file name only: where it is on this machine is never in the page's words.
    const escaped = await call(server, "GET", source("escape", "leak"));
    expect(escaped.body.error.message).toBe("Studio does not open secret.ts: it is outside the project folder.");
    expect(escaped.body.error.details).toEqual({ file: "secret.ts" });
    expect(JSON.stringify(escaped.body)).not.toContain(BASE);
  });

  it("a hard link to a file outside the project (the same file under a name inside it)", async () => {
    const server = await start();
    const outsideFile = path.join(OUTSIDE, "hard-secret.ts");
    const before = readFileSync(outsideFile, "utf8");
    expect(statSync(path.join(ROOT, "entries", "hard.ts")).nlink).toBe(2);
    const read = await call(server, "GET", source("hardlink", "hard"));
    expect(read).toMatchObject({ status: 403, body: { error: { code: "source_outside_project", details: { file: "entries/hard.ts" } } } });
    expect(read.body.error.message).toContain("hard link");
    expect(JSON.stringify(read.body)).not.toContain(before.trim());
    expect((await call(server, "PUT", source("hardlink", "hard"), { baseHash: studioSourceHash(before), content: "pwned" })).status).toBe(403);
    expect((await call(server, "POST", `${source("hardlink", "hard")}/undo`, { hash: studioSourceHash(before) })).status).toBe(403);
    expect(readFileSync(outsideFile, "utf8")).toBe(before);
  });

  it("a file that is not there is the file system's ENOENT whatever its name; one that is not code is refused in words", async () => {
    await expect(guardStudioSource(ROOT, "entries/missing.json")).rejects.toMatchObject({ code: "ENOENT" });
    await expect(guardStudioSource(ROOT, "entries/missing")).rejects.toMatchObject({ code: "ENOENT" });
    await expect(guardStudioSource(ROOT, "entries/data.json")).rejects.toMatchObject({ code: "source_not_editable", status: 422 });
    await expect(guardStudioSource(ROOT, "entries/lib")).rejects.toMatchObject({ code: "source_not_editable" });
    await expect(guardStudioSource(ROOT, "/etc/hosts")).rejects.toMatchObject({ code: "source_outside_project", details: { file: "hosts" } });
  });

  it("a file-system failure in words: a module gone, a name with NUL, a folder a save cannot write in; never this machine's path", async () => {
    const server = await start();
    const gone = await call(server, "GET", source("gone", "shout"));
    expect(gone).toMatchObject({ status: 404, body: { error: { code: "not_found", details: { file: "entries/gone.ts" } } } });
    expect(gone.body.error.message).toBe("entries/gone.ts is not there now; omega dev may be loading a change to it.");
    expect((await call(server, "PUT", source("gone", "shout"), { baseHash: studioSourceHash(TOOLS), content: "x" })).status).toBe(404);
    // No file has a name with NUL: the guard says so in words, and an import of one falls back to the step.
    await expect(guardStudioSource(ROOT, "entries/tools.ts\u0000.ts")).rejects.toMatchObject({ code: "source_not_editable", status: 422 });
    const nul = await call(server, "GET", source("nul", "shout"));
    expect(nul).toMatchObject({ status: 200, body: { file: "entries/nul.ts", kind: "step" } });
    const bodies = [JSON.stringify(gone.body)];
    // A folder a save cannot write in (not testable as root, who may write anywhere): refused, the file named in the project.
    if (process.getuid?.() !== 0) {
      const locked = path.join(ROOT, "entries", "locked");
      const view = (await call(server, "GET", source("locked", "shout"))).body as StudioNodeSource;
      chmodSync(locked, 0o555);
      try {
        const save = await call(server, "PUT", source("locked", "shout"), { baseHash: view.hash, content: `${TOOLS}// more\n` });
        expect(save).toMatchObject({ status: 422, body: { error: { code: "source_not_editable", details: { file: "entries/locked/locked-tools.ts" } } } });
        expect(save.body.error.message).toBe("Studio could not use entries/locked/locked-tools.ts: permission denied.");
        bodies.push(JSON.stringify(save.body));
      } finally { chmodSync(locked, 0o755); }
      expect(readFileSync(path.join(locked, "locked-tools.ts"), "utf8")).toBe(TOOLS);
      expect(readdirSync(locked).filter((name) => name.endsWith(".tmp"))).toEqual([]);
    }
    for (const body of bodies) { expect(body).not.toContain(BASE); expect(body).not.toContain(realpathSync(tmpdir())); }
  });

  it("a read-only file: read, never written over, by a save or an undo", async () => {
    const server = await start();
    const file = path.join(ROOT, "entries", "ro", "ro-tools.ts");
    const view = (await call(server, "GET", source("ro", "shout"))).body as StudioNodeSource;
    expect(view).toMatchObject({ file: "entries/ro/ro-tools.ts", kind: "tool", symbol: "shout" });
    const save = await call(server, "PUT", source("ro", "shout"), { baseHash: view.hash, content: `${TOOLS}// more\n` });
    expect(save).toMatchObject({ status: 422, body: { error: { code: "source_not_editable", details: { file: "entries/ro/ro-tools.ts" } } } });
    expect(save.body.error.message).toBe("entries/ro/ro-tools.ts is read-only on this machine, so Studio does not write over it; make it writable, then save again.");
    expect(readFileSync(file, "utf8")).toBe(TOOLS);
    expect(statSync(file).mode & 0o777).toBe(0o444);
    // A save made while it was writable is not undone over it once it is read-only again.
    chmodSync(file, 0o644);
    try {
      const saved = (await call(server, "PUT", source("ro", "shout"), { baseHash: view.hash, content: `${TOOLS}// more\n` })).body as StudioSourceSaved;
      chmodSync(file, 0o444);
      const undo = await call(server, "POST", `${source("ro", "shout")}/undo`, { hash: saved.hash });
      expect(undo).toMatchObject({ status: 422, body: { error: { code: "source_not_editable" } } });
      expect(readFileSync(file, "utf8")).toBe(`${TOOLS}// more\n`);
    } finally { chmodSync(file, 0o644); writeFileSync(file, TOOLS); chmodSync(file, 0o444); }
    expect(readdirSync(path.join(ROOT, "entries", "ro")).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });

  it("a file that is itself a link, out of the project or back into it", async () => {
    const server = await start();
    const secretBefore = readFileSync(path.join(OUTSIDE, "secret.ts"), "utf8");
    for (const [entryId, nodeId, link, hash] of [
      ["filelink", "filelink", "entries/secret-link.ts", studioSourceHash(secretBefore)],
      ["modulelink", "shout", "entries/module-link.ts", studioSourceHash(readFileSync(path.join(ROOT, "entries", "flow.ts")))]
    ] as const) {
      const read = await call(server, "GET", source(entryId, nodeId));
      expect(read, entryId).toMatchObject({ status: 403, body: { error: { code: "source_outside_project" } } });
      expect(read.body.error.message).toContain(`${link} is a symbolic link`);
      expect((await call(server, "PUT", source(entryId, nodeId), { baseHash: hash, content: "pwned" })).status, entryId).toBe(403);
      expect((await call(server, "POST", `${source(entryId, nodeId)}/undo`, { hash })).status, entryId).toBe(403);
    }
    expect(readFileSync(path.join(OUTSIDE, "secret.ts"), "utf8")).toBe(secretBefore);
    expect(readFileSync(path.join(ROOT, "entries", "flow.ts"), "utf8")).not.toContain("pwned");
  });

  it("a request without the Studio key, and one from another machine", async () => {
    const server = await start();
    const bare = (method: string, route: string, body?: unknown) => fetch(server.url + route, {
      method, ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) })
    });
    expect((await bare("GET", source("flow", "shout"))).status).toBe(401);
    expect((await bare("PUT", source("flow", "shout"), { baseHash: studioSourceHash(TOOLS), content: "pwned" })).status).toBe(401);
    expect((await bare("POST", `${source("flow", "shout")}/undo`, { hash: studioSourceHash(TOOLS) })).status).toBe(401);
    expect(readFileSync(toolsFile, "utf8")).toBe(TOOLS);
    // The key alone is not enough: a request that reaches the server from another address is refused before any read.
    const from = (remoteAddress: string | undefined) => ({ req: { socket: { remoteAddress }, headers: {} } }) as unknown as StudioRouteContext;
    for (const here of ["127.0.0.1", "127.8.9.10", "::1", "::ffff:127.0.0.1"]) expect(() => assertStudioSourceRequest(from(here)), here).not.toThrow();
    for (const away of ["10.0.0.5", "192.168.1.20", "::ffff:10.0.0.5", "fe80::1", "2001:db8::1", "", undefined]) {
      expect(() => assertStudioSourceRequest(from(away)), String(away)).toThrow(expect.objectContaining({ code: "host_forbidden", status: 403 }));
    }
  });

  it("a module that is not code, a step that is not there, and a body that names a path", async () => {
    const server = await start();
    expect((await call(server, "GET", source("data", "x"))).body.error.code).toBe("source_not_editable");
    expect((await call(server, "GET", source("flow", "nope"))).status).toBe(404);
    expect((await call(server, "GET", source("none", "shout"))).status).toBe(404);
    const view = (await call(server, "GET", source("flow", "shout"))).body as StudioNodeSource;
    const named = await call(server, "PUT", source("flow", "shout"), { baseHash: view.hash, content: "x", file: "/etc/hosts" });
    expect(named).toMatchObject({ status: 400, body: { error: { code: "invalid_request", details: { field: "file" } } } });
    expect(readFileSync(toolsFile, "utf8")).toBe(TOOLS);
  });

  it("a server that is not omega dev, and a page from another origin even when the server allows it", async () => {
    const plain = await start({ project });
    expect((await call(plain, "GET", source("flow", "shout"))).body.error.code).toBe("source_edit_unavailable");
    const allowing = await start({ dev, allowOrigins: ["http://allowed.test"] });
    const foreign = await call(allowing, "GET", source("flow", "shout"), undefined, { origin: "http://allowed.test" });
    expect(foreign).toMatchObject({ status: 403, body: { error: { code: "origin_forbidden" } } });
    const view = (await call(allowing, "GET", source("flow", "shout"))).body as StudioNodeSource;
    const write = await call(allowing, "PUT", source("flow", "shout"), { baseHash: view.hash, content: "x" }, { origin: "http://allowed.test" });
    expect(write.status).toBe(403);
    expect(readFileSync(toolsFile, "utf8")).toBe(TOOLS);
    // Its own page's origin is this server's.
    const own = await call(allowing, "GET", source("flow", "shout"), undefined, { origin: allowing.url });
    expect(own.status).toBe(200);
  });
});

describe("a save that leaves the code unable to load (the case the editor is for)", () => {
  const splice = (view: StudioNodeSource, code: string) => view.content.slice(0, view.range!.start) + code + view.content.slice(view.range!.end);
  const codeOf = (view: StudioNodeSource) => view.content.slice(view.range!.start, view.range!.end);

  it("keeps the broken tool in view before and after omega dev reloads, and Undo takes the save back with no graph", async () => {
    const { dev: reloading, reload } = reloadingDev();
    const server = await start({ dev: reloading });
    const file = path.join(ROOT, "entries", "broken", "checkout.ts");
    try {
      const read = (await call(server, "GET", source("checkout", "charge"))).body as StudioNodeSource;
      expect(read).toMatchObject({ file: "entries/broken/checkout.ts", kind: "tool", symbol: "chargeCard", range: { startLine: 3, endLine: 8 } });
      const brokenCode = codeOf(read).replace("charged: true,", "charged: true ((( broken,");
      const saved = await call(server, "PUT", source("checkout", "charge"), { baseHash: read.hash, content: splice(read, brokenCode) });
      expect(saved).toMatchObject({ status: 200, body: { changes: { added: 1, removed: 1 } } });
      // Before omega dev reloads: the scanner cannot match the broken brackets, yet the node's own code comes back exactly.
      const before = (await call(server, "GET", source("checkout", "charge"))).body as StudioNodeSource;
      expect(before).toMatchObject({ kind: "tool", symbol: "chargeCard", hash: saved.body.hash, undo: { hash: saved.body.hash }, range: { startLine: 3, endLine: 8 } });
      expect(codeOf(before)).toBe(brokenCode);
      // omega dev reloads and Checkout does not load (no graph): its code is still Studio's to show, and to take back.
      reload(unloaded("checkout"));
      const after = await call(server, "GET", source("checkout", "charge"));
      expect(after.status, JSON.stringify(after.body)).toBe(200);
      expect(after.body).toMatchObject({ file: "entries/broken/checkout.ts", kind: "tool", symbol: "chargeCard", range: before.range, undo: { hash: saved.body.hash } });
      const undone = await call(server, "POST", `${source("checkout", "charge")}/undo`, { hash: saved.body.hash });
      expect(undone).toMatchObject({ status: 200, body: { hash: read.hash, previousHash: saved.body.hash, changes: { added: 1, removed: 1 }, undo: null } });
      expect(readFileSync(file, "utf8")).toBe(CHECKOUT);
      expect(tempLeft()).toEqual([]);
      // The file parses again: the scanner finds the tool itself, even before the next reload.
      expect((await call(server, "GET", source("checkout", "charge"))).body).toMatchObject({ kind: "tool", symbol: "chargeCard", hash: read.hash, undo: null });
    } finally { writeFileSync(file, CHECKOUT); }
  });

  it("follows a broken tool in the file the step imports it from, takes a fix saved while the entry does not load, and undoes both", async () => {
    const { dev: reloading, reload } = reloadingDev();
    const server = await start({ dev: reloading });
    const file = path.join(ROOT, "entries", "broken", "split-tools.ts");
    try {
      const read = (await call(server, "GET", source("split", "shout"))).body as StudioNodeSource;
      expect(read).toMatchObject({ file: "entries/broken/split-tools.ts", kind: "tool", symbol: "shout" });
      const brokenCode = codeOf(read).replace(".toUpperCase()", ".toUpperCase(((");
      const broke = (await call(server, "PUT", source("split", "shout"), { baseHash: read.hash, content: splice(read, brokenCode) })).body as StudioSourceSaved;
      reload(unloaded("split"));
      const shown = (await call(server, "GET", source("split", "shout"))).body as StudioNodeSource;
      expect(shown).toMatchObject({ file: "entries/broken/split-tools.ts", kind: "tool", symbol: "shout", hash: broke.hash });
      expect(codeOf(shown)).toBe(brokenCode);
      // Fixed in Studio while the entry still does not load: the fix lands, and is found as the tool.
      const fixedCode = codeOf(read).replace(".toUpperCase()", ".trim()");
      const fixed = await call(server, "PUT", source("split", "shout"), { baseHash: shown.hash, content: splice(shown, fixedCode) });
      expect(fixed).toMatchObject({ status: 200, body: { previousHash: broke.hash, changes: { added: 1, removed: 1 } } });
      expect(readFileSync(file, "utf8")).toBe(splice(read, fixedCode));
      const now = (await call(server, "GET", source("split", "shout"))).body as StudioNodeSource;
      expect(now).toMatchObject({ kind: "tool", symbol: "shout", hash: fixed.body.hash });
      expect(codeOf(now)).toBe(fixedCode);
      // Undo walks back: the fix, then the broken save.
      expect((await call(server, "POST", `${source("split", "shout")}/undo`, { hash: fixed.body.hash })).status).toBe(200);
      expect(readFileSync(file, "utf8")).toBe(splice(read, brokenCode));
      expect((await call(server, "POST", `${source("split", "shout")}/undo`, { hash: broke.hash })).status).toBe(200);
      expect(readFileSync(file, "utf8")).toBe(TOOLS);
    } finally { writeFileSync(file, TOOLS); }
  });

  it("knows a place only for exactly the bytes it saw: an edit made since in your editor gives the scanner's answer, and Undo refuses", async () => {
    const { dev: reloading, reload } = reloadingDev();
    const server = await start({ dev: reloading });
    const file = path.join(ROOT, "entries", "broken", "checkout.ts");
    try {
      const read = (await call(server, "GET", source("checkout", "charge"))).body as StudioNodeSource;
      const saved = (await call(server, "PUT", source("checkout", "charge"), {
        baseHash: read.hash, content: splice(read, codeOf(read).replace("charged: true,", "charged: true ((("))
      })).body as StudioSourceSaved;
      reload(unloaded("checkout"));
      // Another broken version, written in your editor: Studio never saw these bytes, so it says what the scanner finds.
      writeFileSync(file, readFileSync(file, "utf8").replace("charged: true (((", "charged: true [[["));
      const shown = await call(server, "GET", source("checkout", "charge"));
      expect(shown.status).toBe(200);
      expect(shown.body.symbol).toBeNull();
      expect(["step", "module"]).toContain(shown.body.kind);
      const refused = await call(server, "POST", `${source("checkout", "charge")}/undo`, { hash: saved.hash });
      expect(refused).toMatchObject({ status: 409, body: { error: { code: "source_changed" } } });
      expect(readFileSync(file, "utf8")).toContain("[[[");
    } finally { writeFileSync(file, CHECKOUT); }
  });

  it("an entry that does not load and whose step Studio never saw is a 404 that says why", async () => {
    const { dev: reloading, reload } = reloadingDev();
    const server = await start({ dev: reloading });
    reload(unloaded("never"));
    const read = await call(server, "GET", source("never", "charge"));
    expect(read).toMatchObject({ status: 404, body: { error: { code: "not_found", details: { entryId: "never", nodeId: "charge" } } } });
    expect(read.body.error.message).toBe("never does not load now, so Studio cannot tell where step \"charge\"'s code is; fix the file in your editor and save.");
    expect((await call(server, "PUT", source("never", "charge"), { baseHash: studioSourceHash(CHECKOUT), content: "x" })).status).toBe(404);
    expect((await call(server, "POST", `${source("never", "charge")}/undo`, { hash: studioSourceHash(CHECKOUT) })).status).toBe(404);
    expect(readFileSync(path.join(ROOT, "entries", "broken", "never.ts"), "utf8")).toBe(CHECKOUT);
  });
});
