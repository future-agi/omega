/**
 * R6 P1-1, D3: an explicitly configured `encryption.keyFile` may be a symlink (a deployment secret mount, such as a Kubernetes secret volume, is one),
 * so the store follows it; the file it resolves to must be a regular file with one name. A configured keyfile with a second hard link is refused
 * (value-free StoreFileRefusedError, target_is_hardlinked, a read wording), as the default keyfile is.
 * Synthetic fixtures (Ana); canaries ERASURE_CANARY_<n>; no network.
 */
import { linkSync, mkdirSync, symlinkSync } from "node:fs";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { FileMemoryStore } from "./stores/memory.js";
import { StoreFileRefusedError } from "./store-file-write.js";

const dirs: string[] = [];
afterAll(async () => { await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))); });

const base = { scope: "workspace" as const, workspaceId: "w", kind: "semantic" as const, importance: 0.5, tags: ["Ana"], metadata: { omegaRetentionClass: "operational" } };
const open = (file: string, keyFile: string) => new FileMemoryStore(file, { embedder: null, selector: null, encryption: { keyFile } } as never);

async function fixture() {
  const top = await realpath(await mkdtemp(path.join(tmpdir(), "omega-r6-p1-1-hl-keyfile-")));
  dirs.push(top);
  const secrets = path.join(top, "secrets");
  mkdirSync(secrets, { mode: 0o700 });
  return { top, file: path.join(top, "memory.json"), keyFile: path.join(secrets, "memory.key") };
}

describe("R6 P1-1 D3: a configured keyFile", () => {
  it("with a second hard link is refused, value-free", async () => {
    const at = await fixture();
    await open(at.file, at.keyFile).put({ ...base, content: "Ana waters the ferns ERASURE_CANARY_6321" });
    linkSync(at.keyFile, path.join(at.top, "key-copy"));
    const failure = await open(at.file, at.keyFile).list().then(() => undefined, (error: unknown) => error);
    expect(failure, "the read of a hard-linked configured keyfile is refused").toBeInstanceOf(StoreFileRefusedError);
    expect((failure as StoreFileRefusedError).reason).toBe("target_is_hardlinked");
    expect((failure as StoreFileRefusedError).operation).toBe("read");
    expect(String((failure as Error).message), "the refusal names no path").not.toContain(at.top);
  });

  it("that is a symlink to a regular file with one name (a secret mount) opens the store", async () => {
    const at = await fixture();
    const ana = await open(at.file, at.keyFile).put({ ...base, content: "Ana waters the ferns ERASURE_CANARY_6322" });
    const mounted = path.join(at.top, "mounted.key");
    symlinkSync(at.keyFile, mounted);
    expect((await open(at.file, mounted).list()).map((record) => record.id), "the store opens with the key behind the symlink").toContain(ana.id);
  });
});
