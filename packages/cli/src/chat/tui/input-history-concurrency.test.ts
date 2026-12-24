/**
 * The input history file is shared by every `omega chat` under one Omega home. Compaction used to be
 * read → trim → writeFileSync with no lock, so a line another process appended between the read and
 * the rewrite was silently dropped. Only separate OS processes can race the synchronous store API,
 * so this spawns real writers released together at a barrier.
 */
import { spawn } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PACKAGE_ROOT = path.resolve(HERE, "..", "..", "..");
const STORE_MODULE = pathToFileURL(path.join(HERE, "input-history-store.ts")).href;

const WRITERS = 6;
const APPENDS_PER_WRITER = 120;
/** Small cap so compaction (cap + 64 slack lines) runs many times while the writers overlap. */
const CAP = 40;
/** Padding widens each compaction's read → rewrite window, so overlapping writers hit it reliably. */
const PAD = 4096;

/**
 * One writer process: import the store (seconds under tsx), report ready, wait for the shared go
 * file so every writer appends in the same moment, then append back to back.
 */
const WRITER_SCRIPT = `
import { existsSync, writeFileSync } from "node:fs";
const { fileTuiInputHistoryStore } = await import(process.env.HIST_STORE_MODULE);
const store = fileTuiInputHistoryStore(process.env.HIST_FILE, Number(process.env.HIST_CAP));
store.load();
writeFileSync(process.env.HIST_READY, "");
const cell = new Int32Array(new SharedArrayBuffer(4));
while (!existsSync(process.env.HIST_GO)) Atomics.wait(cell, 0, 0, 5);
const pad = "x".repeat(Number(process.env.HIST_PAD));
for (let i = 0; i < Number(process.env.HIST_APPENDS); i += 1) {
  store.append("w" + process.env.HIST_WRITER + " " + i + " " + pad);
}
`;

const scratch: string[] = [];
afterEach(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function runWriter(
  script: string,
  env: Record<string, string>,
): Promise<{ code: number | null; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", "tsx", script], {
      cwd: PACKAGE_ROOT,
      env: { ...process.env, ...env },
      stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stderr }));
  });
}

describe("input history store under concurrent chat sessions", () => {
  it(`${WRITERS} processes × ${APPENDS_PER_WRITER} appends with compaction lose no entry inside the kept range`, async () => {
    const home = mkdtempSync(path.join(tmpdir(), "omega-hist-concurrency-home-"));
    const work = mkdtempSync(path.join(tmpdir(), "omega-hist-concurrency-script-"));
    scratch.push(home, work);
    const file = path.join(home, "chat-input-history.jsonl");
    const script = path.join(work, "writer.mjs");
    writeFileSync(script, WRITER_SCRIPT);
    const go = path.join(work, "go");
    const ready = (writer: number): string => path.join(work, `ready-${writer}`);

    const running = Promise.all(
      Array.from({ length: WRITERS }, (_, writer) =>
        runWriter(script, {
          HIST_STORE_MODULE: STORE_MODULE,
          HIST_FILE: file,
          HIST_CAP: String(CAP),
          HIST_READY: ready(writer),
          HIST_GO: go,
          HIST_PAD: String(PAD),
          HIST_WRITER: String(writer),
          HIST_APPENDS: String(APPENDS_PER_WRITER),
        }),
      ),
    );
    const deadline = Date.now() + 90_000;
    while (
      Date.now() < deadline &&
      !Array.from({ length: WRITERS }, (_, w) => existsSync(ready(w))).every(Boolean)
    ) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    writeFileSync(go, "");
    const results = await running;
    expect(results.filter((r) => r.code !== 0).map((r) => r.stderr.slice(0, 400))).toEqual([]);

    const texts = readFileSync(file, "utf8")
      .split("\n")
      .filter((l) => l.trim().length > 0)
      .map((l) => (JSON.parse(l) as { text: string }).text);
    const byWriter = new Map<string, number[]>();
    for (const text of texts) {
      const [writer, index] = text.split(" ");
      byWriter.set(writer as string, [...(byWriter.get(writer as string) ?? []), Number(index)]);
    }
    // Compaction keeps the newest entries, so each writer's surviving lines must be one gapless run
    // ending at its last append. A gap is a line another process's rewrite dropped.
    const gaps: string[] = [];
    for (const [writer, indexes] of byWriter) {
      const kept = new Set(indexes);
      for (let i = Math.min(...indexes); i < APPENDS_PER_WRITER; i += 1) {
        if (!kept.has(i)) gaps.push(`${writer} ${i}`);
      }
    }
    expect(gaps).toEqual([]);
    expect(texts.length).toBeGreaterThanOrEqual(CAP);

    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readdirSync(home).filter((name) => name !== "chat-input-history.jsonl")).toEqual([]);
  }, 120_000);
});
