import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { evaluatorsCommand } from "./evaluators-command.js";

const stem = "SyntheticEvaluatorFixture";
const token = `${stem}~+/=`;
const spellings = {
  literal: token,
  component: encodeURIComponent(token), // Leaves tilde literal.
  upper: `${stem}%7E%2B%2F%3D`,
  lower: `${stem}%7e%2b%2f%3d`,
};
const judge = { kind: "output.contains", params: { text: "hello" } };
const record = { name: "greeting", version: 2, judge };
const original = '{ "kind": "output.exact", "params": { "text": "original" } }\n';
const actions = ["push", "pull"] as const;
type Action = typeof actions[number];
const dirs: string[] = [];

afterEach(async () => {
  vi.unstubAllGlobals();
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function fixture(action: Action) {
  const dir = await mkdtemp(join(tmpdir(), "omega-evaluator-output-"));
  dirs.push(dir);
  const store = join(dir, "store"), file = join(store, "greeting.json"), tokenFile = join(dir, "token");
  await mkdir(store);
  await writeFile(file, action === "push" ? JSON.stringify(judge) : original);
  await writeFile(tokenFile, token, { mode: 0o600 });
  const run = async (body: string, status: number, ...flags: string[]) => {
    vi.stubGlobal("fetch", async () => new Response(body, { status }));
    let text = "";
    const code = await evaluatorsCommand([action, "greeting", ...(action === "pull" ? ["--force"] : []), ...flags,
      "--server", "https://fixture.invalid", "--token-file", tokenFile, "--store", store], { stdout: (chunk) => { text += chunk; } });
    // Assert on a boolean rather than echo a reflected bearer in a failure diff.
    expect(text.includes(stem)).toBe(false);
    return { code, text };
  };
  const expectUnchanged = async () => {
    expect((await readFile(file, "utf8")) === original).toBe(true);
    expect(await readdir(store)).toEqual(["greeting.json"]);
  };
  return { run, file, expectUnchanged };
}

function reflectedRecord() {
  return { ...record, description: `literal:${spellings.literal}; component:${spellings.component}`,
    metadata: [{ [`key:${spellings.lower}`]: `upper:${spellings.upper}; lower:${spellings.lower}` }] };
}

describe("evaluators remote output", () => {
  it.each(actions)("%s JSON preserves the record and redacts bearer spellings in values and keys", async (action) => {
    const f = await fixture(action);
    const result = await f.run(JSON.stringify(reflectedRecord()), action === "push" ? 201 : 200, "--json");
    expect(result.code).toBe(0);
    expect(JSON.parse(result.text)).toEqual({ ...record, description: "literal:[redacted]; component:[redacted]",
      metadata: [{ "key:[redacted]": "upper:[redacted]; lower:[redacted]" }] });
    if (action === "pull") expect(JSON.parse(await readFile(f.file, "utf8"))).toEqual(judge);
  });

  it.each(actions)("%s text reports only the operation and version despite reflected metadata", async (action) => {
    const f = await fixture(action);
    const result = await f.run(JSON.stringify(reflectedRecord()), action === "push" ? 201 : 200);
    expect(result).toEqual({ code: 0, text: action === "push" ? "Pushed greeting as version 2\n" : "Pulled greeting version 2\n" });
  });

  for (const [label, spelling] of Object.entries(spellings)) {
    it.each(["value", "key"])(`pull refuses a judge with a ${label} bearer in a nested %s before replacing the file`, async (position) => {
      const f = await fixture("pull");
      const entry = position === "value" ? { text: `before:${spelling}:after` } : { [`key:${spelling}`]: "otherwise safe" };
      const body = { ...record, judge: { ...judge, params: { entries: [entry] } } };
      const result = await f.run(JSON.stringify(body), 200, "--json");
      expect(result).toEqual({ code: 1, text: "error: invalid_evaluator: The server evaluator contains this session's token; nothing was written.\n" });
      await f.expectUnchanged();
    });
  }

  it.each(actions)("%s JSON refuses colliding keys with a fixed diagnostic and no partial output", async (action) => {
    const f = await fixture(action);
    const diagnostics: string[] = [];
    for (const [left, right] of [[spellings.literal, spellings.lower], ["[redacted]", spellings.upper]] as const) {
      const marker = `reply-only-${diagnostics.length}`;
      const body = { ...record, description: marker, metadata: [{ [`${marker}:${left}`]: 1, [`${marker}:${right}`]: 2 }] };
      const result = await f.run(JSON.stringify(body), action === "push" ? 201 : 200, "--json");
      expect(result.code).toBe(1);
      expect(result.text.startsWith("error: ")).toBe(true);
      expect(result.text.trimEnd().includes("\n") || result.text.includes(marker)).toBe(false);
      diagnostics.push(result.text);
      if (action === "pull") await f.expectUnchanged();
    }
    expect(diagnostics[0]).toBe(diagnostics[1]);
  });

  it.each(["empty", "non-JSON"])("retains the HTTP status for a %s error body", async (kind) => {
    const f = await fixture("pull");
    const result = await f.run(kind === "empty" ? "" : `<html>${spellings.upper}</html>`, 502);
    expect(result).toEqual({ code: 1, text: "error: request_failed (HTTP 502)\n" });
    await f.expectUnchanged();
  });
});
