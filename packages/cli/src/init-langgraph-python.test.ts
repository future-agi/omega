// `omega init --template langgraph-python`: a Python LangGraph starter that Studio runs as it is. The scaffold is
// checked against what Studio reads (the langgraph.json rules, the Python bridge route) and the fixture's pins; the
// run itself is packages/studio/src/project/langgraph-starter-python.integration.test.ts (real Python).
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { discoverStudioProject, readForeignSources } from "@omega/studio";
import { describe, expect, it } from "vitest";
import { initCommand } from "./init-command.js";

const repo = fileURLToPath(new URL("../../../", import.meta.url));
const SIX = [".env.example", ".gitignore", "README.md", "graph.py", "langgraph.json", "requirements.txt"];

interface Ran { readonly code: number; readonly out: string; readonly err: string }
async function run(args: readonly string[]): Promise<Ran> {
  let out = "", err = "";
  try {
    const code = await initCommand(args, { stdout: { write: (chunk) => { out += chunk; } }, stderr: { write: (chunk) => { err += chunk; } } });
    return { code, out, err };
  } catch (error) { return { code: 1, out, err: err + String((error as Error).message) }; }
}
async function listing(dir: string): Promise<string[]> {
  return (await readdir(dir, { recursive: true })).map(String).sort();
}
const sha = (text: string | Buffer) => createHash("sha256").update(text).digest("hex");
async function tmp<T>(body: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-init-lg-"));
  try { return await body(dir); } finally { await rm(dir, { recursive: true, force: true }); }
}

describe("omega init --template langgraph-python", () => {
  it("writes exactly the six starter files and says which template it used in its receipt", async () => tmp(async (dir) => {
    const target = path.join(dir, "starter");
    const result = await run([target, "--template", "langgraph-python", "--json"]);
    expect(result.code).toBe(0);
    expect(await listing(target)).toEqual(SIX);
    const receipt = JSON.parse(result.out) as { action: string; template: string; files: string[] };
    expect(receipt).toMatchObject({ action: "init", template: "langgraph-python" });
    expect([...receipt.files].sort()).toEqual(SIX);
  }));

  it("lists the template in omega init --help", async () => {
    const result = await run(["--help"]);
    expect(result.out).toContain("--template langgraph-python");
  });

  it("writes a langgraph.json Studio reads without a problem and routes to the Python bridge", async () => tmp(async (dir) => {
    const target = path.join(dir, "starter");
    expect((await run([target, "--template", "langgraph-python"])).code).toBe(0);
    const sources = readForeignSources(path.join(target, "langgraph.json"));
    expect(sources.graphs.map((graph) => graph.id)).toEqual(["agent"]);
    expect(sources.graphs[0]).toMatchObject({ language: "python", module: "./graph.py", export: "graph" });
    const project = discoverStudioProject(target);
    expect(project.bridges?.length ?? 0).toBe(1); // a runnable Python bridge, not an inspection-only candidate
    expect(JSON.parse(await readFile(path.join(target, "langgraph.json"), "utf8"))).toEqual({
      $schema: "https://langgra.ph/schema.json", graphs: { agent: "./graph.py:graph" }
    });
  }));

  it("pins what the tested runtime pins: requirements.txt carries every pin of the fixture's requirements", async () => tmp(async (dir) => {
    const target = path.join(dir, "starter");
    expect((await run([target, "--template", "langgraph-python"])).code).toBe(0);
    const pins = (text: string) => text.split("\n").map((line) => line.trim()).filter((line) => line !== "" && !line.startsWith("#"));
    const fixture = pins(await readFile(path.join(repo, "sdks/python/omega_bridge/fixtures/langgraph-python/requirements.txt"), "utf8"));
    const starter = pins(await readFile(path.join(target, "requirements.txt"), "utf8"));
    expect(fixture.length).toBeGreaterThan(3);
    for (const pin of fixture) expect(starter).toContain(pin);
  }));

  it("writes a graph that calls no model and needs no key, and an .env.example with no values", async () => tmp(async (dir) => {
    const target = path.join(dir, "starter");
    expect((await run([target, "--template", "langgraph-python"])).code).toBe(0);
    const graph = await readFile(path.join(target, "graph.py"), "utf8");
    expect(graph).toContain("StateGraph");
    expect(graph).toContain("graph = ");
    expect(graph).not.toMatch(/openai|anthropic|api_key|requests|urllib|httpx/iu);
    for (const line of (await readFile(path.join(target, ".env.example"), "utf8")).split("\n")) {
      expect(line === "" || line.startsWith("#")).toBe(true);
    }
    const ignore = (await readFile(path.join(target, ".gitignore"), "utf8")).split("\n");
    expect(ignore).toEqual(expect.arrayContaining([".env", ".venv/"]));
    expect(await listing(target)).not.toContain(".env");
  }));

  it("refuses an unknown template, and the options that configure the TypeScript agent, writing nothing", async () => tmp(async (dir) => {
    const target = path.join(dir, "starter");
    for (const args of [["--template", "nope"], ["--template", "langgraph-python", "--category", "personal"],
      ["--template", "langgraph-python", "--brief", "x"], ["--template", "langgraph-python", "--model", "echo"]]) {
      const result = await run([target, ...args]);
      expect(result.code, args.join(" ")).not.toBe(0);
      expect(result.err + result.out).toMatch(/template|--category|--brief|--model/u);
      await expect(readdir(target)).rejects.toThrow(); // not even the directory
    }
  }));

  it("refuses to overwrite a graph.py or langgraph.json without --force and leaves every byte as it was", async () => tmp(async (dir) => {
    const target = path.join(dir, "starter");
    await mkdir(target, { recursive: true });
    const mine = { "graph.py": "# my graph\n", "langgraph.json": "{\"graphs\":{}}\n", "notes.txt": "keep\n" };
    for (const [name, text] of Object.entries(mine)) await writeFile(path.join(target, name), text);
    const before = Object.fromEntries(await Promise.all(Object.keys(mine).map(async (name) => [name, sha(await readFile(path.join(target, name)))])));
    const refused = await run([target, "--template", "langgraph-python"]);
    expect(refused.code).not.toBe(0);
    expect(refused.err).toContain("--force");
    expect(await listing(target)).toEqual(["graph.py", "langgraph.json", "notes.txt"]);
    for (const name of Object.keys(mine)) expect(sha(await readFile(path.join(target, name)))).toBe(before[name]);
    const forced = await run([target, "--template", "langgraph-python", "--force"]);
    expect(forced.code).toBe(0);
    expect(await listing(target)).toEqual([...SIX, "notes.txt"].sort());
    expect(await readFile(path.join(target, "notes.txt"), "utf8")).toBe("keep\n");
  }));

  it("never creates or reads .env", async () => tmp(async (dir) => {
    const target = path.join(dir, "starter");
    await mkdir(target, { recursive: true });
    await writeFile(path.join(target, ".env"), "SECRET_FOR_TEST=1\n");
    const before = sha(await readFile(path.join(target, ".env")));
    const result = await run([target, "--template", "langgraph-python", "--force", "--json"]);
    expect(result.code).toBe(0);
    expect(result.out).not.toContain("SECRET_FOR_TEST");
    expect(sha(await readFile(path.join(target, ".env")))).toBe(before);
  }));

  it("leaves plain omega init as it was: no template flag, no starter files", async () => tmp(async (dir) => {
    const target = path.join(dir, "plain");
    const result = await run([target, "--json", "--model", "echo"]);
    expect(result.code).toBe(0);
    const files = await listing(target);
    expect(files).toContain("omega.agent.json");
    expect(files).not.toContain("graph.py");
    expect(files).not.toContain("langgraph.json");
  }));
});
