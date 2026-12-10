// Where a node's code is (locate.ts over scan.ts), on the samples as shipped and on the forms a project writes: a tool
// step's tool and an agent step's agent in the same file or imported by a relative path, a step whose tool is inline,
// a plain node object, brackets inside strings, templates, regular expressions and comments, and nothing found.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { importCandidates, locateNodeSource } from "./locate.js";
import { tokenize } from "./scan.js";

const SAMPLES = fileURLToPath(new URL("../../samples/support-desk/entries/", import.meta.url));
const FIXTURE = fileURLToPath(new URL("../../fixtures/studio-fixture/entries/", import.meta.url));

/** A read over a map of files (absolute paths), as the guard's read would answer: a file there that is not code is refused. */
function reader(files: Record<string, string>) {
  return async (file: string) => {
    if (files[file] !== undefined && !/\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/.test(file)) {
      throw Object.assign(new Error(`not code: ${file}`), { code: "source_not_editable", status: 422 });
    }
    if (files[file] !== undefined) return files[file]!;
    throw Object.assign(new Error(`ENOENT: ${file}`), { code: "ENOENT" });
  };
}
const diskRead = async (file: string) => readFileSync(file, "utf8");

describe("locateNodeSource on the samples as shipped", () => {
  it("finds the Order router's check step's tool, check_order, whole", async () => {
    const module = path.join(SAMPLES, "order-router.ts");
    const found = await locateNodeSource({ module, nodeId: "check", nodeKind: "tool", read: diskRead });
    expect(found).toMatchObject({ file: module, kind: "tool", symbol: "checkOrder" });
    const code = found.content.slice(found.range!.start, found.range!.end);
    expect(code.startsWith("export const checkOrder = tool({")).toBe(true);
    expect(code.endsWith("});")).toBe(true);
    expect(code).toContain("lane: laneFor(amount, limit)");
    expect(found.content.split("\n")[found.range!.startLine - 1]).toContain("export const checkOrder");
    expect(found.content.split("\n")[found.range!.endLine - 1]).toBe("});");
  });

  it("follows Support's lookup step to the tool imported from support-tools.ts, and finds its agents in support.ts", async () => {
    const module = path.join(SAMPLES, "support.ts");
    const lookup = await locateNodeSource({ module, nodeId: "lookup", nodeKind: "tool", read: diskRead });
    expect(lookup).toMatchObject({ file: path.join(SAMPLES, "support-tools.ts"), kind: "tool", symbol: "lookupOrder" });
    expect(lookup.content.slice(lookup.range!.start, lookup.range!.end)).toMatch(/^export const lookupOrder = tool\(\{[\s\S]*\}\);$/);
    const draft = await locateNodeSource({ module, nodeId: "draft", nodeKind: "agent", read: diskRead });
    expect(draft).toMatchObject({ file: module, kind: "agent", symbol: "draftReply" });
    expect(draft.content.slice(draft.range!.start, draft.range!.end)).toMatch(/^export const draftReply = agent\(\{[\s\S]*tools: \[\]\n\}\);$/);
  });

  it("gives a decision or output step its own call, and the fixture's checkout tool", async () => {
    const lane = await locateNodeSource({ module: path.join(SAMPLES, "order-router.ts"), nodeId: "lane", nodeKind: "decision", read: diskRead });
    expect(lane).toMatchObject({ kind: "step", symbol: null });
    expect(lane.content.slice(lane.range!.start, lane.range!.end)).toBe('decisionStep("lane", { label: "Which lane?" })');
    const charge = await locateNodeSource({ module: path.join(FIXTURE, "checkout.ts"), nodeId: "charge", nodeKind: "tool", read: diskRead });
    expect(charge).toMatchObject({ kind: "tool", symbol: "chargeCard" });
    expect(charge.content.slice(charge.range!.start, charge.range!.end)).toContain('customer: args.customer?.name ?? ""');
  });
});

describe("locateNodeSource on the forms a project writes", () => {
  const dir = "/project/src";
  it("reads an aliased import with a .js specifier as its .ts file, and a function declaration", async () => {
    const files = {
      [`${dir}/flow.ts`]: [
        'import { shout as loud } from "./tools.js";',
        'export const flow = defineWorkflow({ steps: [toolStep("say", loud, { label: "Say" }), outputStep("final")] });'
      ].join("\n"),
      [`${dir}/tools.ts`]: [
        "// shout: says it louder { not a brace }",
        "export async function shout(args: { text: string }): Promise<string> {",
        "  const re = /[}{]/g; // a regex with braces",
        "  return `${args.text.toUpperCase()} ${'}'}`;",
        "}",
        "export const other = 1;"
      ].join("\n")
    };
    const found = await locateNodeSource({ module: `${dir}/flow.ts`, nodeId: "say", nodeKind: "tool", read: reader(files) });
    expect(found).toMatchObject({ file: `${dir}/tools.ts`, kind: "tool", symbol: "shout", range: { startLine: 2, endLine: 5 } });
    expect(found.content.slice(found.range!.start, found.range!.end).endsWith("`;\n}")).toBe(true);
  });

  it("reads an import with no extension as its .ts file, a folder as its index, and gives the step for a file that is not code", async () => {
    const tools = 'export const shout = tool({ name: "shout" });\n';
    const files = {
      [`${dir}/a.ts`]: 'import { shout } from "./tools";\nconst w = defineWorkflow({ steps: [toolStep("say", shout)] });',
      [`${dir}/tools.ts`]: tools,
      [`${dir}/b.ts`]: 'import { shout } from "./lib";\nconst w = defineWorkflow({ steps: [toolStep("say", shout)] });',
      [`${dir}/lib/index.ts`]: tools,
      [`${dir}/c.ts`]: 'import { shout } from "./data.json";\nconst w = defineWorkflow({ steps: [toolStep("say", shout)] });',
      [`${dir}/data.json`]: "{}",
      [`${dir}/d.ts`]: 'import { shout } from "./nowhere";\nconst w = defineWorkflow({ steps: [toolStep("say", shout)] });'
    };
    const at = async (module: string) => locateNodeSource({ module: `${dir}/${module}`, nodeId: "say", nodeKind: "tool", read: reader(files) });
    expect(await at("a.ts")).toMatchObject({ file: `${dir}/tools.ts`, kind: "tool", symbol: "shout", range: { startLine: 1 } });
    expect(await at("b.ts")).toMatchObject({ file: `${dir}/lib/index.ts`, kind: "tool", symbol: "shout" });
    expect(await at("c.ts")).toMatchObject({ file: `${dir}/c.ts`, kind: "step", symbol: null });
    expect(await at("d.ts")).toMatchObject({ file: `${dir}/d.ts`, kind: "step", symbol: null });
  });

  it("refuses the request when an import resolves to a file the guard refuses for where it is", async () => {
    const files: Record<string, string> = { [`${dir}/a.ts`]: 'import { shout } from "../../elsewhere/tools";\nconst w = defineWorkflow({ steps: [toolStep("say", shout)] });' };
    const read = async (file: string) => {
      if (file in files) return files[file]!;
      throw Object.assign(new Error("Studio does not open tools.ts: it is outside the project folder."), { code: "source_outside_project", status: 403 });
    };
    await expect(locateNodeSource({ module: `${dir}/a.ts`, nodeId: "say", nodeKind: "tool", read })).rejects.toMatchObject({ code: "source_outside_project" });
  });

  it("tries the names the loaders try, in their order", () => {
    expect(importCandidates("/p/tools.ts")).toEqual(["/p/tools.ts"]);
    expect(importCandidates("/p/tools.js").slice(0, 3)).toEqual(["/p/tools.js", "/p/tools.ts", "/p/tools.tsx"]);
    const bare = importCandidates("/p/tools");
    expect(bare[0]).toBe("/p/tools.ts");
    expect(bare).not.toContain("/p/tools");
    expect(bare.indexOf("/p/tools.js")).toBeLessThan(bare.indexOf("/p/tools/index.ts"));
    expect(importCandidates("/p/data.json")).not.toContain("/p/data.json");
    expect(importCandidates("/p/tools.config")[0]).toBe("/p/tools.config.ts");
  });

  it("keeps an inline tool inside its step, and finds a plain node object", async () => {
    const files = {
      [`${dir}/a.ts`]: 'const w = defineWorkflow({ steps: [toolStep("x", tool({ name: "x", execute: async () => ")" }))] });',
      [`${dir}/b.ts`]: 'export const graph = { nodes: [{ id: "input", kind: "input" }, { id: "go", kind: "tool", config: { tool: "go" } }] };'
    };
    const inline = await locateNodeSource({ module: `${dir}/a.ts`, nodeId: "x", nodeKind: "tool", read: reader(files) });
    expect(inline.kind).toBe("step");
    expect(inline.content.slice(inline.range!.start, inline.range!.end)).toBe('toolStep("x", tool({ name: "x", execute: async () => ")" }))');
    const plain = await locateNodeSource({ module: `${dir}/b.ts`, nodeId: "go", nodeKind: "tool", read: reader(files) });
    expect(plain.content.slice(plain.range!.start, plain.range!.end)).toBe('{ id: "go", kind: "tool", config: { tool: "go" } }');
  });

  it("says the whole module when the step is not written where Studio reads, and never follows a package import", async () => {
    const files = {
      [`${dir}/c.ts`]: 'import { tool1 } from "some-package";\nexport const flow = build(["a", "b"]);\nconst s = toolStep("t", tool1);'
    };
    const none = await locateNodeSource({ module: `${dir}/c.ts`, nodeId: "missing", nodeKind: "tool", read: reader(files) });
    expect(none).toMatchObject({ kind: "module", range: null, symbol: null });
    const pkg = await locateNodeSource({ module: `${dir}/c.ts`, nodeId: "t", nodeKind: "tool", read: reader(files) });
    expect(pkg).toMatchObject({ kind: "step", file: `${dir}/c.ts`, symbol: null });
  });
});

describe("tokenize", () => {
  it("keeps strings, templates with parts, regular expressions and comments whole", () => {
    const tokens = tokenize('a("{", `x${ {b: 1}.b }y`, /}/g) // }\n/* { */ c');
    expect(tokens.map((token) => `${token.kind}:${token.text}`)).toEqual([
      "name:a", "punct:(", "string:{", "punct:,", "template:`x${", "punct:{", "name:b", "punct::", "number:1", "punct:}", "punct:.", "name:b",
      "template:}y`", "punct:,", "regex:/}/g", "punct:)", "name:c"
    ]);
    expect(tokens.at(-1)!.lineStart).toBe(true);
  });
});
