/** A sealed document authenticates with a full 16-byte GCM tag: a truncated tag in the envelope is refused. */
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FileMemoryStore } from "./stores/memory.js";

const dirs: string[] = [];
afterEach(async () => {
  while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
});
async function tmp(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-file-gcm-"));
  dirs.push(dir);
  return dir;
}
const base = { kind: "note" as const, scope: "workspace" as const, workspaceId: "ws", tags: [], importance: 0.5 };
const key = Buffer.alloc(32, 7).toString("base64");

async function sealedStore(): Promise<{ file: string; envelope: Record<string, string> }> {
  const file = path.join(await tmp(), "memory.json");
  await new FileMemoryStore(file, { encryption: { key } }).put({ ...base, content: "x" });
  return { file, envelope: JSON.parse(await readFile(file, "utf8")) as Record<string, string> };
}

describe("the GCM tag length is pinned", () => {
  it("writes a 16-byte tag and a 12-byte iv", async () => {
    const { envelope } = await sealedStore();
    expect(Buffer.from(envelope.tag!, "base64")).toHaveLength(16);
    expect(Buffer.from(envelope.iv!, "base64")).toHaveLength(12);
  });

  it.each([4, 8, 12, 15])("refuses an envelope whose tag is the first %i bytes of the real tag", async (length) => {
    const { file, envelope } = await sealedStore();
    envelope.tag = Buffer.from(envelope.tag!, "base64").subarray(0, length).toString("base64");
    await writeFile(file, `${JSON.stringify(envelope)}\n`);
    await expect(new FileMemoryStore(file, { encryption: { key } }).list()).rejects.toMatchObject({ name: "MemoryFileKeyError", code: "sealed_damaged" });
  });

  it("refuses an envelope whose iv is not 12 bytes", async () => {
    const { file, envelope } = await sealedStore();
    envelope.iv = Buffer.alloc(16, 1).toString("base64");
    await writeFile(file, `${JSON.stringify(envelope)}\n`);
    await expect(new FileMemoryStore(file, { encryption: { key } }).list()).rejects.toMatchObject({ code: "sealed_damaged" });
  });

  it("still opens an untouched envelope", async () => {
    const { file } = await sealedStore();
    expect(await new FileMemoryStore(file, { encryption: { key } }).list()).toHaveLength(1);
  });
});
