import { randomInt } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createEventStream } from "./event-stream.js";

const small = "abcdefghijklmnopqrstuvwxyz";
const digit = "0123456789";
const letters = small + small.toUpperCase() + digit;
const web = `${letters}-_`;
const hex = `${digit}abcdef`;
const some = (from: string, length: number): string =>
  Array.from({ length }, () => from[randomInt(from.length)]).join("");

/** Keys as their services write them, each put together here from its beginning and its parts. */
const KEYS: Readonly<Record<string, () => string>> = {
  Anthropic: () => `sk-${"ant"}-api03-${some(web, 93)}AA`,
  LangSmith: () => `lsv2_${"pt"}_${some(hex, 32)}_${some(hex, 10)}`,
  GitHub: () => `gh${"p"}_${some(letters, 36)}`,
  "Google, a service account's sign-in": () => `ya${"29"}.c.b0${some(web, 200)}`,
  "Vault, root": () => `hv${"s"}.${some(letters, 24)}`,
};
const PLACES: Readonly<Record<string, (key: string) => string>> = {
  "in a sentence": (key) => `I use ${key} for the calls, and that is all.`,
  "behind a written line break": (key) =>
    `${JSON.stringify({ note: `my key:\n${key}\n` })} is the file.`,
};

/** What `omega chat --json --events` prints of an answer that comes in `pieces`. */
function printed(pieces: readonly string[]): string {
  const texts: string[] = [];
  const stream = createEventStream((line) => {
    const row = JSON.parse(line) as { type: string; text: string };
    if (row.type === "model.delta") texts.push(row.text);
  });
  stream.trace({
    id: "start",
    kind: "run.started",
    runId: "run-1",
    traceId: "trace-1",
    timestamp: "2026-01-01T00:00:00Z",
    data: {},
  });
  for (const content of pieces) stream.model({ kind: "model.stream.delta", content });
  stream.finish("completed");
  return texts.join("");
}

describe("a key that comes in two pieces of a stream", () => {
  let home: string;
  beforeEach(() => {
    home = mkdtempSync(path.join(tmpdir(), "omega-key-places-"));
    vi.stubEnv("HOME", home);
    vi.stubEnv("OMEGA_HOME", path.join(home, ".omega"));
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });

  it.each(Object.entries(PLACES))("%s", (_place, put) => {
    const open: string[] = [];
    for (const [service, make] of Object.entries(KEYS))
      for (let round = 0; round < 40; round += 1) {
        const key = make();
        const text = put(key);
        const cut = text.indexOf(key) + 1 + (round % (key.length - 1));
        const out = printed([text.slice(0, cut), text.slice(cut)]);
        if (out.includes(key.slice(-12)) || out.includes(key.slice(-24, -12)))
          open.push(`${service}, cut behind ${cut - text.indexOf(key)}`);
        expect(out.endsWith(text.slice(-6))).toBe(true);
      }
    expect(open).toEqual([]);
  });
});
