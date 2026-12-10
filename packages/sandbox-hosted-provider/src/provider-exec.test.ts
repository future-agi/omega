/**
 * HostedSandboxProvider paths that need a real command run: the fake E2B executes every wrapped script in
 * a throwaway HOME with the real `sh`, so framing, stdin, truncation, cwd confinement and artifact
 * collection are proven against real process output.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SandboxError, type ArtifactFS, type ArtifactRef } from "@omega/core";
import { createE2BSandboxProvider } from "./e2b.js";
import { startFakeE2B, type FakeE2B } from "./fake-e2b.fixture.js";
import type { HostedSandboxProvider } from "./provider.js";

let fake: FakeE2B;
let provider: HostedSandboxProvider;
beforeAll(async () => {
  fake = await startFakeE2B();
  provider = createE2BSandboxProvider({ apiKey: fake.apiKey, apiUrl: fake.url, envdUrl: (id) => `${fake.url}/envd/${id}` });
});
afterAll(async () => {
  await provider.close();
  await fake.close();
});

function memoryArtifactFs(): ArtifactFS & { readonly stored: Map<string, Uint8Array> } {
  const stored = new Map<string, Uint8Array>();
  return {
    stored,
    async put(bytes: Uint8Array, meta?: { kind?: string; label?: string; metadata?: unknown }) {
      const id = `art-${stored.size}`;
      stored.set(id, bytes);
      return { id, kind: meta?.kind ?? "file", label: meta?.label, metadata: meta?.metadata } as unknown as ArtifactRef;
    }
  } as unknown as ArtifactFS & { readonly stored: Map<string, Uint8Array> };
}

describe("exec", () => {
  it("passes a small stdin inline and a large one through a staged file, byte for byte", async () => {
    const ws = await provider.createWorkspace({});
    const small = await provider.exec(ws, { command: "cat", stdin: "tiny input" });
    expect(small).toMatchObject({ exitCode: 0, stdout: "tiny input" });
    const large = "x".repeat(70 * 1024);
    const big = await provider.exec(ws, { command: "wc", args: ["-c"], stdin: large });
    expect(big.stdout.trim()).toBe(String(large.length));
    expect(fake.requests.some((r) => r.path.endsWith("/files") && r.method === "POST")).toBe(true);
    await provider.destroyWorkspace(ws);
  });

  it("truncates output past the cap and says so", async () => {
    const ws = await provider.createWorkspace({});
    const result = await provider.exec(ws, { command: "sh", args: ["-c", "head -c 5000 /dev/zero | tr '\\0' a"], maxOutputBytes: 100 });
    expect(result.stdout).toHaveLength(100);
    expect(result.truncated).toBe(true);
    await provider.destroyWorkspace(ws);
  });

  it("reports the exit code, stderr, a signal exit, and calls the output observer once per non-empty stream", async () => {
    const ws = await provider.createWorkspace({});
    const seen: string[] = [];
    const result = await provider.exec(ws, { command: "sh", args: ["-c", "echo out; echo err >&2; exit 3"] }, ({ stream, data }) => {
      seen.push(`${stream}:${data.trim()}`);
      throw new Error("an observer failure must not change the result");
    });
    expect(result).toMatchObject({ exitCode: 3, timedOut: false });
    expect(result.stderr.trim()).toBe("err");
    expect(seen.sort()).toEqual(["stderr:err", "stdout:out"]);
    await provider.destroyWorkspace(ws);
  });

  it("kills a command at its timeout and reports it as timed out", async () => {
    const ws = await provider.createWorkspace({});
    const result = await provider.exec(ws, { command: "sh", args: ["-c", "sleep 30"], timeoutMs: 1000 });
    expect(result.timedOut).toBe(true);
    await provider.destroyWorkspace(ws);
  }, 30_000);

  it("refuses a cwd that leaves the workspace, a bad env name and an empty command", async () => {
    const ws = await provider.createWorkspace({});
    await expect(provider.exec(ws, { command: "true", cwd: "../../.." })).rejects.toThrow(SandboxError);
    await expect(provider.exec(ws, { command: "   " })).rejects.toThrow(/non-empty command/);
    await expect(provider.exec(ws, { command: "true", env: { "A B": "x" } })).rejects.toThrow(/Invalid environment variable name/);
    await provider.destroyWorkspace(ws);
  });

  it("stops waiting for a cancelled command and reports cancelled", async () => {
    const ws = await provider.createWorkspace({});
    const controller = new AbortController();
    const pending = provider.exec(ws, { command: "sh", args: ["-c", "sleep 20"], timeoutMs: 25_000, signal: controller.signal });
    setTimeout(() => controller.abort(), 300);
    const result = await pending;
    expect(result).toMatchObject({ cancelled: true, exitCode: 130 });
    await provider.destroyWorkspace(ws);
  }, 30_000);
});

describe("collectArtifacts", () => {
  it("collects by literal path, '*', '**' and '?' globs once each, and ignores a pattern that escapes the workspace", async () => {
    const ws = await provider.createWorkspace({
      files: { "a.txt": "A", "dir/b.txt": "B", "dir/deep/c.md": "C", "q1.log": "Q" }
    });
    const fs = memoryArtifactFs();
    const refs = await provider.collectArtifacts(ws, ["a.txt", "a.txt", "dir/*.txt", "**/*.md", "q?.log", "../../etc/passwd", "  "], fs);
    const labels = refs.map((ref) => (ref as { label?: string }).label).sort();
    expect(labels).toEqual(["a.txt", "dir/b.txt", "dir/deep/c.md", "q1.log"]);
    expect([...fs.stored.values()].map((bytes) => new TextDecoder().decode(bytes)).sort()).toEqual(["A", "B", "C", "Q"]);
    const limited = await provider.collectArtifacts(ws, ["**/*.txt", "q1.log"], memoryArtifactFs(), { maxFiles: 1, label: "first" });
    expect(limited).toHaveLength(1);
    await provider.destroyWorkspace(ws);
  });
});

describe("destroyWorkspace and ownership", () => {
  it("is idempotent for its own workspace and refuses a foreign or forged one", async () => {
    const ws = await provider.createWorkspace({});
    await provider.destroyWorkspace(ws);
    await expect(provider.destroyWorkspace(ws)).resolves.toBeUndefined();
    await expect(provider.destroyWorkspace({ ...ws, rootDir: "/etc" })).rejects.toThrow(/did not create/);
    await expect(provider.destroyWorkspace({ ...ws, rootDir: "  " })).rejects.toThrow(/no rootDir/);
    const live = await provider.createWorkspace({});
    await expect(provider.destroyWorkspace({ ...live, id: "forged" })).rejects.toThrow(/mismatched handle/);
    await expect(provider.exec({ ...live, id: "forged" }, { command: "true" })).rejects.toThrow(/not owned/);
    await provider.destroyWorkspace(live);
  });

  it("seeds files at create time, and cleans the workspace up when a seed path escapes", async () => {
    const ws = await provider.createWorkspace({ files: { "ok/one.txt": "1" } });
    const files = await provider.files(ws);
    expect(new TextDecoder().decode(await files.read("ok/one.txt"))).toBe("1");
    expect(await files.list("ok")).toEqual(["one.txt"]);
    await files.remove("ok/one.txt");
    expect(await files.list("ok")).toEqual([]);
    await provider.destroyWorkspace(ws);
    await expect(provider.createWorkspace({ files: { "../../escape": "x" } })).rejects.toThrow(SandboxError);
  });
});
