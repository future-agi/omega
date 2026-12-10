import { isDeepStrictEqual } from "node:util";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { datasetsCommand } from "./datasets-command.js";
import { splitLiteral } from "./own-fields.js";

const protocol = "studio-datasets/1", name = "Sample_1";
const stem = "SyntheticDatasetFixture", token = `${stem}~+/=`, mask = "[redacted]";
// encodeURIComponent leaves the tilde literal. Also exercise explicitly escaped tildes,
// varying only the case of hex digits (the bearer itself remains case-sensitive).
const upper = `${stem}%7E%2B%2F%3D`, lower = `${stem}%7e%2b%2f%3d`;
const allBytes = [...Buffer.from(token)].map((byte) => `%${byte.toString(16)}`).join("");
const spellings = [token, encodeURIComponent(token), upper, lower, allBytes.toUpperCase(), allBytes];
function listing(key: string, values: readonly string[]) {
  return { protocol, location: null, datasets: [{ name, rows: values.length, updatedAt: null,
    entries: values.map((value) => `entry:${value}`), [`key:${key}`]: "kept" }] };
}
function row(id: string, input: unknown) { return { id, input, output: null, source: null, createdAt: null }; }
function dataset(rows: ReturnType<typeof row>[]) { return { protocol, name, location: null, rows }; }
function rows(key: string, values: readonly string[]) {
  return values.map((value, i) => row(`row-${i}`, { [`key:${key}`]: `value:${value}`, keep: i }));
}
const masked = spellings.map(() => mask);
let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "omega-dataset-output-"));
  await writeFile(join(dir, "token"), token, { mode: 0o600 });
});
afterEach(async () => {
  vi.unstubAllGlobals();
  await rm(dir, { recursive: true, force: true });
});
async function invoke(args: string[], reply: Response) {
  vi.stubGlobal("fetch", vi.fn(async () => reply));
  let text = "";
  const code = await datasetsCommand([...args, "--server", "https://studio.invalid", "--token-file", join(dir, "token")], {
    stdout: (chunk) => { text += chunk; },
  });
  // Compare without printing reflected fixture values on RED.
  expect(text.includes(stem)).toBe(false);
  return { code, text };
}

describe("datasets bearer-safe output", () => {
  it("preserves the list envelope and entries while redacting encoded keys and values", async () => {
    const { code, text } = await invoke(["list", "--json"], Response.json(listing(lower, spellings)));
    expect(code).toBe(0);
    expect(isDeepStrictEqual(JSON.parse(text), listing(mask, masked))).toBe(true);
  });

  it("preserves the get envelope and nested row data in JSON", async () => {
    const { code, text } = await invoke(["get", name, "--json"], Response.json(dataset(rows(lower, spellings))));
    expect(code).toBe(0);
    expect(isDeepStrictEqual(JSON.parse(text), dataset(rows(mask, masked)))).toBe(true);
  });

  it("redacts reflected row keys and values in text output", async () => {
    const { code, text } = await invoke(["get", name], Response.json(dataset(rows(lower, spellings))));
    expect(code).toBe(0);
    const [header, ...lines] = splitLiteral(text.trimEnd(), "\n");
    expect(header === `${name}: ${spellings.length} rows`).toBe(true);
    expect(isDeepStrictEqual(lines.map((line) => JSON.parse(line)), rows(mask, masked))).toBe(true);
  });

  it("exports one complete redacted JSON object per row, not the response envelope", async () => {
    const out = join(dir, "rows.jsonl");
    const { code, text } = await invoke(["export", name, "--out", out], Response.json(dataset(rows(lower, spellings))));
    expect(code).toBe(0);
    expect(text === `Exported ${spellings.length} rows.\n`).toBe(true);
    const contents = await readFile(out, "utf8");
    expect(contents.includes(stem)).toBe(false);
    const lines = splitLiteral(contents, "\n");
    expect(lines.pop() === "").toBe(true);
    expect(isDeepStrictEqual(lines.map((line) => JSON.parse(line)), rows(mask, masked))).toBe(true);
  });

  it.each(["list JSON", "get JSON", "get text", "export JSONL"])("refuses a key collision before publishing any %s output", async (mode) => {
    const out = join(dir, "rows.jsonl");
    const args = mode === "list JSON" ? ["list", "--json"] : mode === "export JSONL" ? ["export", name, "--out", out]
      : ["get", name, ...(mode === "get JSON" ? ["--json"] : [])];
    let diagnostic: string | undefined;
    for (const [prefix, otherKey] of [["first", upper], ["second", mask]] as const) {
      const collision = { [`${prefix}:${lower}`]: 1, [`${prefix}:${otherKey}`]: 2 };
      // The offending row comes last: neither a header nor an earlier row may escape.
      const body = mode === "list JSON" ? { ...listing(mask, []), metadata: collision }
        : dataset([row("already-valid", "keep"), row("collision", collision)]);
      const { code, text } = await invoke(args, Response.json(body));
      expect(code).toBe(1);
      expect(text.startsWith("error: ") && text.trimEnd().length > "error:".length).toBe(true);
      expect(splitLiteral(text.trimEnd(), "\n")).toHaveLength(1);
      expect(text.includes(prefix) || text.includes("already-valid")).toBe(false);
      if (diagnostic !== undefined) expect(text === diagnostic).toBe(true);
      diagnostic = text;
      expect(await readdir(dir)).toEqual(["token"]);
    }
  });

  it.each([404, 502])("reports HTTP %i even without a JSON error envelope", async (status) => {
    const body = status === 404 ? null : `not JSON: upstream diagnostic ${upper}`;
    const { code, text } = await invoke(["list"], new Response(body, { status }));
    expect(code).toBe(1);
    expect(text === `error: request_failed (HTTP ${status})\n`).toBe(true);
  });
});
