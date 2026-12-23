import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OWN_KEY_FILES } from "./connect/stored-secret-values.js";
import { maskKnownSecretValuesInJson } from "./environment-variable-name.js";
import { createEventStream } from "./event-stream.js";

const OWN_REST = "8aa09d0e2a148f44a61d73813150113b0dd080f4c4e968aa11bb22cc33dd445";
const SAVED_REST = "Fq7Zt2LxP9waB4cdFq8Zt3";
const timestamp = "2026-01-01T00:00:00Z";
let home: string;

beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), "omega-json-fields-"));
  vi.stubEnv("OMEGA_HOME", home);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

type Row = Record<string, unknown> & { readonly type: string };

function rows(drive: (stream: ReturnType<typeof createEventStream>) => void): Row[] {
  const seen: Row[] = [];
  const stream = createEventStream((line) => seen.push(JSON.parse(line) as Row));
  stream.trace({
    id: "s",
    kind: "run.started",
    traceId: "trace_1",
    runId: "run_0",
    timestamp,
    data: {},
  });
  drive(stream);
  return seen;
}

function finishedTool(callId: string, output: unknown): Row {
  const [row] = rows((stream) => {
    stream.trace({
      id: "t",
      kind: "tool.finished",
      traceId: "trace_1",
      runId: "run_0",
      timestamp,
      data: { callId, name: "shell", ok: true, durationMs: 5, error: JSON.stringify(output) },
    });
  }).filter((row) => row.type === "tool.finished");
  if (row === undefined) throw new Error("no tool.finished line");
  return row;
}

function answer(pieces: readonly string[]): string {
  return rows((stream) => {
    for (const content of pieces) stream.model({ kind: "model.stream.delta", content });
    stream.finish("completed");
  })
    .filter((row) => row.type === "model.delta")
    .map((row) => String(row.text))
    .join("");
}

const homes: readonly (readonly [string, string])[] = [
  ...["0", "1", "5", "a", "c"].map((first) => ["directory-trust.key", first + OWN_REST] as const),
  ...["0", "1", "5", "a", "c"].map((first) => ["groq.key", first + SAVED_REST] as const),
];

describe.each(homes)("a home with %s = %s", (name, key) => {
  const first = key.charAt(0);
  beforeEach(() => {
    writeFileSync(path.join(home, name), key, { mode: 0o600 });
  });

  it("keeps numbers, true, false, null, ids and short values", () => {
    for (const code of [0, 1, 5, 137]) {
      const fields = {
        exitCode: code,
        ms: 1230,
        ok: true,
        off: false,
        none: null,
        text: `exit ${code}`,
        flag: `cut -${first}`,
        word: first,
        list: [`plan ${first}`, code],
        [first]: "key",
        call_id: `call_${code}`,
      };
      expect(maskKnownSecretValuesInJson(fields)).toEqual(fields);
      expect(maskKnownSecretValuesInJson(fields, "refuse")).toEqual(fields);
      const row = finishedTool(`call_${code}`, fields);
      expect(row).toMatchObject({ call_id: `call_${code}`, ok: true, duration_ms: 5 });
      expect(JSON.parse(String(row.error))).toEqual(fields);
    }
    const [started] = rows(() => undefined);
    expect(started).toMatchObject({ run_id: "run_0", trace_id: "trace_1" });
  });

  it("keeps an id that ends as the key starts", () => {
    const callId = `call_${key.substring(0, 7)}`;
    expect(maskKnownSecretValuesInJson({ callId, ids: [callId] })).toEqual({
      callId,
      ids: [callId],
    });
    expect(finishedTool(callId, "").call_id).toBe(callId);
  });

  it("hides the whole key in every field and id", () => {
    const shown = JSON.stringify(
      maskKnownSecretValuesInJson({ text: `is ${key}`, id: `call_${key}`, [key]: [key] }),
    );
    expect(shown).not.toContain(key.substring(4, 12));
    expect(JSON.stringify(finishedTool(`call_${key}`, { text: key }))).not.toContain(
      key.substring(4, 12),
    );
    expect(answer(["it is ", key])).not.toContain(key.substring(4, 12));
  });

  it("hides the key in an answer at every cut", () => {
    for (let cut = 1; cut < key.length; cut += 1) {
      const text = answer([`it is ${key.substring(0, cut)}`, `${key.substring(cut)} and more`]);
      expect(text).toBe("it is [redacted] and more");
    }
  });
});

describe("a start of a saved key", () => {
  const key = `5${SAVED_REST}`;
  beforeEach(() => {
    writeFileSync(path.join(home, "groq.key"), key, { mode: 0o600 });
  });

  it("is hidden at the end of a field from 4 characters on", () => {
    expect(maskKnownSecretValuesInJson({ text: `is ${key.substring(0, 3)}` })).toEqual({
      text: `is ${key.substring(0, 3)}`,
    });
    for (let length = 4; length < key.length; length += 1) {
      expect(maskKnownSecretValuesInJson({ text: `is ${key.substring(0, length)}` })).toEqual({
        text: "is [redacted]",
      });
    }
    for (let length = 8; length < key.length; length += 1) {
      expect(maskKnownSecretValuesInJson({ id: `call_${key.substring(0, length)}` })).toEqual({
        id: "call_[redacted]",
      });
    }
  });

  it("is hidden at the end of a streamed text at every length", () => {
    for (let length = 1; length < key.length; length += 1) {
      expect(answer(["it is ", key.substring(0, length)])).toBe("it is [redacted]");
    }
  });
});

describe("the end of an answer", () => {
  it.each([...OWN_KEY_FILES])("stays as it is when only %s starts so", (name) => {
    for (const key of [`5${OWN_REST}`, "Bq8vT2nLw5Rk9XbC4mHd7Yp3Zt6Gf1Js0Ka+Wn/Ue8E="]) {
      writeFileSync(path.join(home, name), key, { mode: 0o600 });
      expect(answer(["exit code ", "5"])).toBe("exit code 5");
      expect(answer(["Take Option ", "B"])).toBe("Take Option B");
      expect(answer([`see ${key.substring(0, 5)}`])).toBe(`see ${key.substring(0, 5)}`);
      expect(answer(["it is ", key.substring(0, 9), key.substring(9)])).toBe("it is [redacted]");
    }
  });

  it("a number that is a whole saved key becomes the quoted placeholder", () => {
    writeFileSync(path.join(home, "groq.key"), "1234567890123456", { mode: 0o600 });
    expect(maskKnownSecretValuesInJson({ n: 1234567890123456, m: 123456 })).toEqual({
      n: "[redacted]",
      m: 123456,
    });
  });
});

describe("the list of Omega's own key files", () => {
  /** Written like a file name, and not one: a message type, and an example in a comment. */
  const NOT_FILES: ReadonlySet<string> = new Set(["embed.key", "weird.key"]);

  it("has every key file name that the packages' source has, and no other", () => {
    const packages = fileURLToPath(new URL("../../", import.meta.url));
    const named = new Set<string>();
    for (const name of readdirSync(packages)) {
      const source = path.join(packages, name, "src");
      let files: string[];
      try {
        files = readdirSync(source, { recursive: true, encoding: "utf8" });
      } catch {
        continue; // a package without a src folder
      }
      for (const file of files) {
        if (!/\.tsx?$/u.test(file) || /\.test\b/u.test(file)) continue;
        if (file.endsWith("stored-secret-values.ts")) continue;
        const text = readFileSync(path.join(source, file), "utf8");
        for (const [, found = ""] of text.matchAll(/["']([a-z0-9][a-z0-9-]*\.key)["']/gu)) {
          if (!NOT_FILES.has(found)) named.add(found);
        }
      }
    }
    expect([...named].sort()).toEqual([...OWN_KEY_FILES].sort());
  });
});
