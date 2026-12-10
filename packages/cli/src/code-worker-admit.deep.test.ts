import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { readStoreJsonSync } from "../../../scripts/lib/store-text.mjs";

import { delegatedWork } from "./index.js";

/**
 * `omega delegated-work code-worker-admit` refusals, with a real stand-in worker process: every way an
 * admission is refused before anything is written, and a worker that runs but fails is not admitted.
 */

const dirs: string[] = [];
afterAll(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });

function workspace() {
  const tmp = mkdtempSync(path.join(tmpdir(), "omega-admit-deep-"));
  dirs.push(tmp);
  const stores = ["--mailbox-store", path.join(tmp, "mb.json"), "--store", path.join(tmp, "dw.sqlite"), "--subagent-session-store", path.join(tmp, "ss.json"), "--adapter-store", path.join(tmp, "ad.json"), "--json"];
  const manifest = (extra: Record<string, unknown> = {}, name = "m.json") => {
    const file = path.join(tmp, name);
    writeFileSync(file, JSON.stringify({
      adapterId: "code-worker:deep-admit", createdAt: "2026-06-01T12:29:00.000Z", name: "Deep admit",
      command: process.execPath, args: ["-e", "process.exit(3)"], taskDelivery: "stdin", ...extra
    }));
    return file;
  };
  /** Files the admit command created (anything but the manifests we wrote). */
  const created = () => readdirSync(tmp).filter((name) => !name.endsWith(".json") || ["mb.json", "ss.json", "ad.json"].includes(name));
  return { tmp, stores, manifest, created };
}

async function admit(args: string[]): Promise<{ code: number; json?: any; threw?: string }> {
  const chunks: string[] = [];
  const write = process.stdout.write;
  const errWrite = process.stderr.write;
  process.stdout.write = ((chunk: string | Uint8Array) => { chunks.push(String(chunk)); return true; }) as typeof process.stdout.write;
  process.stderr.write = (() => true) as typeof process.stderr.write;
  try {
    const code = await delegatedWork(["code-worker-admit", ...args]);
    const text = chunks.join("");
    return { code, json: text.trim().startsWith("{") ? JSON.parse(text) : undefined };
  } catch (error) {
    return { code: -1, threw: (error as Error).message };
  } finally {
    process.stdout.write = write;
    process.stderr.write = errWrite;
  }
}

describe("code-worker-admit refuses before it writes anything", () => {
  it("needs a task", async () => {
    const w = workspace();
    const result = await admit([w.manifest(), ...w.stores]);
    expect(result.threw).toMatch(/Usage: omega delegated-work code-worker-admit/);
    expect(w.created()).toEqual([]);
  });

  it("needs a manifest or an adapter id", async () => {
    const w = workspace();
    const result = await admit(["--task", "t", ...w.stores]);
    expect(result.threw).toMatch(/Usage: omega delegated-work code-worker-admit/);
    expect(w.created()).toEqual([]);
  });

  it("an unknown adapter id is named, and a missing manifest file is an error", async () => {
    const w = workspace();
    expect((await admit(["--adapter-id", "nope", "--task", "t", ...w.stores])).threw).toBe("Delegated worker adapter record not found: nope");
    expect((await admit([path.join(w.tmp, "missing.json"), "--task", "t", ...w.stores])).threw).toMatch(/ENOENT/);
  });

  it("a manifest that carries a literal credential in its arguments is refused and nothing is stored", async () => {
    const w = workspace();
    const result = await admit([w.manifest({ args: ["--api-key", "sk-live-0123456789abcdef0123456789abcdef"] }), "--task", "t", ...w.stores]);
    expect(result.threw ?? "").toMatch(/secret|credential|literal/i);
    expect(result.threw ?? "").not.toContain("sk-live-0123456789abcdef0123456789abcdef");
    expect(w.created()).toEqual([]);
  });

  it("a manifest that carries a value named --redaction-secret is refused without repeating the value", async () => {
    const w = workspace();
    const result = await admit([w.manifest({ name: "uses hunter2-secret-name" }), "--task", "t", "--redaction-secret", "hunter2-secret-name", ...w.stores]);
    expect(result.threw ?? "").toMatch(/redaction secret/);
    expect(result.threw ?? "").not.toContain("hunter2-secret-name");
    expect(w.created()).toEqual([]);
  });
});

describe("a worker that runs but fails is not admitted", () => {
  it("exits non-zero, reports the failed worker session, and never says ready", async () => {
    const w = workspace();
    const result = await admit([w.manifest(), "--task", "do it", "--session-id", "s-fail", "--delivery-id", "d-fail", "--worker", "agent:w", ...w.stores]);
    expect(result.code).not.toBe(0);
    const text = JSON.stringify(result.json ?? {});
    expect(text).not.toMatch(/"ready":\s*true/);
    expect(text).toMatch(/failed/);
  });

  it("a worker that exits 0 and reads its task on stdin is the only kind that exits 0", async () => {
    const w = workspace();
    const ok = w.manifest({ args: ["-e", "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{process.stdout.write('saw:'+s);})"] }, "ok.json");
    const result = await admit([ok, "--task", "Admit this.", "--session-id", "s-ok", "--delivery-id", "d-ok", "--worker", "agent:w", ...w.stores]);
    expect(result.code, JSON.stringify(result.json ?? result.threw).slice(0, 400)).toBe(0);
    // ss.json is a subagent session store, encrypted at rest with the setup's OMEGA_STORE_KEY: read it through the store reader.
    const sessions = readStoreJsonSync(path.join(w.tmp, "ss.json")) as { sessions: Array<{ status: string; result?: { stdout: string } }> };
    expect(sessions.sessions.map((session) => session.status)).toEqual(["succeeded"]);
    expect(sessions.sessions[0]!.result?.stdout).toContain("Admit this.");
  });
});
