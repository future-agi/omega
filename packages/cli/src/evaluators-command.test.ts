import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { EvalJudgeSpec } from "@omega/core";
import { evaluatorsCommand } from "./evaluators-command.js";

const dirs: string[] = [];
const judge: EvalJudgeSpec = { kind: "output.contains", params: { text: "hello", description: "Checks a greeting" } };
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});
async function fixture() {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-evaluators-"));
  dirs.push(dir);
  const store = path.join(dir, "store");
  const file = path.join(dir, "judge.json");
  await writeFile(file, JSON.stringify(judge));
  const run = async (...args: string[]) => {
    let text = "";
    const code = await evaluatorsCommand([...args, "--store", store], { stdout: (chunk) => { text += chunk; } });
    return { code, text };
  };
  return { dir, store, file, run };
}

describe("omega evaluators offline registry", () => {
  it("stores a judge that compares with a dataset's expected answers, and keeps it out of a suite file", async () => {
    const { dir, file, run } = await fixture();
    const add = async (value: unknown) => { await writeFile(file, JSON.stringify(value)); return run("add", file, "--name", "matches", "--force"); };
    expect(await add({ kind: "output.contains", usesReference: true })).toEqual({ code: 0, text: "Added matches.\n" });
    expect(JSON.parse((await run("show", "matches")).text)).toEqual({ kind: "output.contains", usesReference: true });
    const suite = path.join(dir, "suite.json"), out = path.join(dir, "out.json");
    await writeFile(suite, JSON.stringify({ id: "s", cases: [{ id: "a", input: "Hi" }] }));
    expect(await run("apply", suite, "--evaluator", "matches", "--out", out)).toEqual({
      code: 2, text: "error: matches has usesReference: it compares with the expected answers of a dataset, and a suite has none. Push it and use it with omega experiment start --evaluator, or give the case its own text.\n"
    });
    expect(await readdir(dir)).not.toContain("out.json");
    for (const [value, message] of [
      [{ kind: "output.exact", usesReference: "yes" }, "Invalid evaluator usesReference: true or false."],
      [{ kind: "output.regex", usesReference: true }, "Only output.exact and output.contains take usesReference."],
      [{ kind: "output.exact", usesReference: true, params: { text: "Hi" } }, "usesReference compares with each row's expected answer. Leave text out of params."]
    ] as const) expect(await add(value)).toEqual({ code: 2, text: `error: ${message}\n` });
  });
  it("adds, lists, shows and removes a private evaluator", async () => {
    const { store, file, run } = await fixture();
    expect((await run("list", "--json")).text).toBe("[]\n");
    expect((await run("add", file, "--name", "greeting")).code).toBe(0);
    expect((await stat(path.join(store, "greeting.json"))).mode & 0o777).toBe(0o600);
    expect(JSON.parse((await run("list", "--json")).text)).toEqual([
      { name: "greeting", kind: judge.kind, description: "Checks a greeting" }
    ]);
    expect((await run("list")).text).toContain("greeting  output.contains  Checks a greeting");
    expect(JSON.parse((await run("show", "greeting", "--json")).text)).toEqual(judge);
    expect((await run("show", "greeting")).text).toContain("output.contains");
    expect((await run("remove", "greeting")).code).toBe(0);
    expect(await readdir(store)).toEqual([]);
  });

  const invalidSpecs: [string, unknown][] = [
    ["bad kind", { kind: "script.execute" }],
    ["unknown key", { kind: "output.exact", script: "not executable" }],
    ["top-level description is not EvalJudgeSpec", { kind: "output.exact", description: "no" }],
    ["array", []], ["null", null], ["missing kind", {}],
    ["id", { kind: "output.exact", id: 1 }],
    ["weight", { kind: "output.exact", weight: "1" }],
    ["threshold", { kind: "output.exact", threshold: null }],
    ["required", { kind: "output.exact", required: 1 }],
    ["params array", { kind: "output.exact", params: [] }],
    ["params null", { kind: "output.exact", params: null }]
  ];
  it.each(invalidSpecs)("refuses %s before creating the store", async (_label, spec) => {
    const { file, store, run } = await fixture();
    await writeFile(file, JSON.stringify(spec));
    expect((await run("add", file, "--name", "invalid")).code).toBe(2);
    await expect(stat(store)).rejects.toMatchObject({ code: "ENOENT" });
  });

  const names: [string][] = [["../escape"], ["A"], ["a_b"], ["0abc"], [""], ["a".repeat(41)], ["a/b"], ["a\n"], ["a\r"], ["a "], ["a "]];
  it.each(names)("rejects the invalid name %j", async (name) => {
    const { file, store, run } = await fixture();
    expect((await run("add", file, "--name", name)).code).toBe(2);
    await expect(stat(store)).rejects.toMatchObject({ code: "ENOENT" });
    expect((await run("show", name)).code).toBe(2);
    expect((await run("remove", name)).code).toBe(2);
  });
  it("accepts the forty-character name boundary", async () => {
    const { file, run } = await fixture();
    expect((await run("add", file, "--name", `a${"-".repeat(39)}`)).code).toBe(0);
  });

  it("requires force for replacement and validates before replacing", async () => {
    const { file, store, run } = await fixture();
    expect((await run("add", file, "--name", "greeting")).code).toBe(0);
    const replacement: EvalJudgeSpec = { kind: "output.exact", params: { text: "bye" } };
    await writeFile(file, JSON.stringify(replacement));
    expect((await run("add", file, "--name", "greeting")).code).toBe(2);
    expect(JSON.parse((await run("show", "greeting", "--json")).text)).toEqual(judge);
    expect((await run("add", file, "--name", "greeting", "--force")).code).toBe(0);
    expect(JSON.parse((await run("show", "greeting", "--json")).text)).toEqual(replacement);
    expect((await stat(path.join(store, "greeting.json"))).mode & 0o777).toBe(0o600);
    await writeFile(file, '{"kind":"bad"}');
    expect((await run("add", file, "--name", "greeting", "--force")).code).toBe(2);
    expect(JSON.parse((await run("show", "greeting", "--json")).text)).toEqual(replacement);
  });

  it("appends named judges once, preserves the input and skips structural duplicates", async () => {
    const { dir, file, run } = await fixture();
    await run("add", file, "--name", "greeting");
    const suite = path.join(dir, "suite.json");
    const out = path.join(dir, "new.json");
    const again = path.join(dir, "again.json");
    const original = JSON.stringify({ id: "demo", cases: [{ id: "one", input: "hi" }], judges: [] }, null, 2);
    await writeFile(suite, original);
    expect((await run("add", file, "--name", "alias")).code).toBe(0);
    expect((await run("apply", suite, "--evaluator", "greeting,greeting,alias", "--out", out)).code).toBe(0);
    const applied = JSON.parse(await readFile(out, "utf8")) as { judges: EvalJudgeSpec[] };
    expect(applied.judges).toEqual([{ ...judge, id: "greeting" }]);
    expect(await readFile(suite, "utf8")).toBe(original);
    expect((await run("apply", out, "--evaluator", "greeting", "--out", again)).code).toBe(0);
    expect(JSON.parse(await readFile(again, "utf8"))).toEqual(JSON.parse(await readFile(out, "utf8")));
    const identical = path.join(dir, "identical.json");
    await writeFile(suite, JSON.stringify({ id: "demo", cases: [{ id: "one", input: "hi" }], judges: [
      { params: { description: "Checks a greeting", text: "hello" }, kind: "output.contains" }
    ] }));
    expect((await run("apply", suite, "--evaluator", "greeting", "--out", identical)).code).toBe(0);
    expect((JSON.parse(await readFile(identical, "utf8")) as { judges: unknown[] }).judges).toHaveLength(1);
  });

  it("does not confuse nested objects with arrays when deduplicating", async () => {
    const { dir, file, run } = await fixture();
    await writeFile(file, JSON.stringify({ kind: "model.route", params: { custom: {} } }));
    await run("add", file, "--name", "objects");
    const suite = path.join(dir, "suite.json"), out = path.join(dir, "out.json");
    await writeFile(suite, JSON.stringify({ id: "demo", cases: [{ id: "one", input: "hi" }], judges: [{ kind: "model.route", params: { custom: [] } }] }));
    expect((await run("apply", suite, "--evaluator", "objects", "--out", out)).code).toBe(0);
    expect((JSON.parse(await readFile(out, "utf8")) as { judges: unknown[] }).judges).toHaveLength(2);
  });

  it("preserves explicit judge ids and skips an existing id", async () => {
    const { dir, file, run } = await fixture();
    await writeFile(file, JSON.stringify({ ...judge, id: "shared" }));
    await run("add", file, "--name", "greeting");
    const suite = path.join(dir, "suite.json"), out = path.join(dir, "out.json");
    await writeFile(suite, JSON.stringify({ id: "demo", cases: [{ id: "one", input: "hi" }], judges: [{ kind: "output.exact", id: "shared" }] }));
    expect((await run("apply", suite, "--evaluator", "greeting", "--out", out)).code).toBe(0);
    expect((JSON.parse(await readFile(out, "utf8")) as { judges: unknown[] }).judges).toHaveLength(1);
  });

  it("refuses an existing output without modifying either file", async () => {
    const { dir, file, run } = await fixture();
    await run("add", file, "--name", "greeting");
    const suite = path.join(dir, "suite.json"), out = path.join(dir, "out.json");
    const original = JSON.stringify({ id: "demo", cases: [{ id: "one", input: "hi" }] });
    await writeFile(suite, original);
    await writeFile(out, "keep me");
    expect((await run("apply", suite, "--evaluator", "greeting", "--out", out)).code).toBe(2);
    expect(await readFile(out, "utf8")).toBe("keep me");
    expect((await run("apply", suite, "--evaluator", "greeting", "--out", suite)).code).toBe(2);
    expect(await readFile(suite, "utf8")).toBe(original);
  });

  it("returns one for unknown evaluators and writes nothing on a partially resolved apply", async () => {
    const { dir, file, run } = await fixture();
    expect((await run("show", "missing")).code).toBe(1);
    expect((await run("remove", "missing")).code).toBe(1);
    await run("add", file, "--name", "greeting");
    const suite = path.join(dir, "suite.json"), out = path.join(dir, "out.json");
    await writeFile(suite, JSON.stringify({ id: "demo", cases: [{ id: "one", input: "hi" }] }));
    expect((await run("apply", suite, "--evaluator", "greeting,missing", "--out", out)).code).toBe(1);
    await expect(stat(out)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("enforces the 64 KiB byte boundary without creating a store for oversized data", async () => {
    const { file, store, run } = await fixture();
    const minimal = JSON.stringify({ kind: "model.route" });
    await writeFile(file, minimal.padEnd(65537, " "));
    expect((await run("add", file, "--name", "large")).code).toBe(2);
    await expect(stat(store)).rejects.toMatchObject({ code: "ENOENT" });
    await writeFile(file, minimal.padEnd(65536, " "));
    expect((await run("add", file, "--name", "boundary")).code).toBe(0);
    const shell = JSON.stringify({ kind: "output.exact", params: { text: "" } });
    await writeFile(file, JSON.stringify({ kind: "output.exact", params: { text: "x".repeat(65536 - Buffer.byteLength(shell)) } }));
    expect((await run("add", file, "--name", "full")).code).toBe(0);
    expect((await run("show", "full", "--json")).code).toBe(0);
    await writeFile(file, JSON.stringify({ kind: "output.exact", params: { text: "é".repeat(40000) } }));
    expect((await run("add", file, "--name", "unicode")).code).toBe(2);
  });

  it("rejects invalid JSON and non-finite numbers", async () => {
    const { file, run } = await fixture();
    for (const text of ["{", '{"kind":"output.exact","weight":1e999}', '{"kind":"output.exact","params":{"n":1e999}}']) {
      await writeFile(file, text);
      expect((await run("add", file, "--name", "bad")).code).toBe(2);
    }
  });

  const badArgs: [string[]][] = [
    [["add"]], [["show"]], [["remove"]], [["unknown"]],
    [["list", "--force"]], [["list", "extra"]], [["list", "--json", "--json"]],
    [["show", "ok", "--name", "other"]], [["apply", "suite.json", "--evaluator", "ok"]]
  ];
  it.each(badArgs)("returns usage error for %j", async (args) => {
    const { run } = await fixture();
    expect((await run(...args)).code).toBe(2);
  });

  it("rejects malformed suite judges before writing output", async () => {
    const { dir, file, run } = await fixture();
    await run("add", file, "--name", "greeting");
    const suite = path.join(dir, "suite.json"), out = path.join(dir, "out.json");
    for (const value of [null, [], { id: "demo", cases: [], judges: {} }, { id: "demo", cases: [{}], judges: [null] }]) {
      await writeFile(suite, JSON.stringify(value));
      expect((await run("apply", suite, "--evaluator", "greeting", "--out", out)).code).toBe(2);
      await expect(stat(out)).rejects.toMatchObject({ code: "ENOENT" });
    }
  });
});

describe("omega evaluators review fixes", () => {
  it("skips an alias applied in a later run to a suite that already has the same judge", async () => {
    const { dir, file, run } = await fixture();
    const suite = path.join(dir, "suite.json"), first = path.join(dir, "first.json"), second = path.join(dir, "second.json");
    await writeFile(suite, JSON.stringify({ id: "s", cases: [{ id: "c", input: "hi" }] }));
    expect((await run("add", file, "--name", "greeting")).code).toBe(0);
    expect((await run("add", file, "--name", "alias")).code).toBe(0);
    expect((await run("apply", suite, "--evaluator", "greeting", "--out", first)).code).toBe(0);
    expect((await run("apply", first, "--evaluator", "alias", "--out", second)).code).toBe(0);
    expect((JSON.parse(await readFile(second, "utf8")) as { judges: unknown[] }).judges).toHaveLength(1);
  });
  it("prints no raw control characters from a description in the human list", async () => {
    const { dir, run } = await fixture();
    const evil = path.join(dir, "evil.json");
    await writeFile(evil, JSON.stringify({ kind: "output.contains", params: { text: "x", description: "a\u001b]52;c;Zm9v\u0007b\nc" } }));
    expect((await run("add", evil, "--name", "evil")).code).toBe(0);
    const text = (await run("list")).text;
    expect(text).not.toContain("\u001b"); expect(text).not.toContain("\u0007"); expect(text.trimEnd().split("\n")).toHaveLength(1);
  });
  it("replaces with --force and keeps the stored evaluator readable", async () => {
    const { dir, file, run } = await fixture();
    expect((await run("add", file, "--name", "greeting")).code).toBe(0);
    const other = path.join(dir, "other.json");
    await writeFile(other, JSON.stringify({ kind: "output.contains", params: { text: "bye" } }));
    expect((await run("add", other, "--name", "greeting", "--force")).code).toBe(0);
    expect(JSON.parse((await run("show", "greeting", "--json")).text)).toEqual({ kind: "output.contains", params: { text: "bye" } });
  });
});
