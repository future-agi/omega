/** An empty store file that has a keyfile looks like a truncated sealed store: warn once, with no path or key. */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FileMemoryStore } from "./stores/memory.js";

const dirs: string[] = [];
let warnings: Array<{ name: string; message: string; code?: string }> = [];
const onWarning = (warning: Error & { code?: string }): void => { warnings.push({ name: warning.name, message: warning.message, ...(warning.code === undefined ? {} : { code: warning.code }) }); };
beforeEach(() => { warnings = []; process.on("warning", onWarning); });
afterEach(async () => {
  process.off("warning", onWarning);
  while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
});
async function tmp(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-file-empty-warn-"));
  dirs.push(dir);
  return dir;
}
const base = { kind: "note" as const, scope: "workspace" as const, workspaceId: "ws", tags: [], importance: 0.5 };
const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 20));
const emptyStoreWarnings = () => warnings.filter((w) => /empty/i.test(w.message) && /omega/i.test(`${w.name}${w.code ?? ""}`));

describe("an empty sealed store file with a keyfile", () => {
  it("warns once per store object, naming no path and no key", async () => {
    const dir = await tmp();
    const file = path.join(dir, "memory.json");
    await new FileMemoryStore(file).put({ ...base, content: "x" });
    await writeFile(file, "");
    const store = new FileMemoryStore(file);
    expect(await store.list()).toEqual([]);
    expect(await store.list()).toEqual([]);
    await settle();
    const found = emptyStoreWarnings();
    expect(found).toHaveLength(1);
    expect(found[0]!.message).not.toContain(dir);
    expect(found[0]!.message).not.toContain("memory.json");
    expect(found[0]!.message).not.toContain(".key");
    expect(found[0]!.message).not.toMatch(/[A-Za-z0-9+/]{40,}/);
  });

  it("warns again for a second store object over the same file", async () => {
    const file = path.join(await tmp(), "memory.json");
    await new FileMemoryStore(file).put({ ...base, content: "x" });
    await writeFile(file, "");
    await new FileMemoryStore(file).list();
    await new FileMemoryStore(file).list();
    await settle();
    expect(emptyStoreWarnings()).toHaveLength(2);
  });

  it("does not warn for a new store that has no keyfile", async () => {
    const dir = await tmp();
    await new FileMemoryStore(path.join(dir, "absent.json")).list();
    await writeFile(path.join(dir, "empty.json"), "");
    await new FileMemoryStore(path.join(dir, "empty.json")).list();
    await settle();
    expect(emptyStoreWarnings()).toHaveLength(0);
  });

  it("does not warn for a clear-text store (encryption: false)", async () => {
    const dir = await tmp();
    await writeFile(path.join(dir, "empty.json"), "");
    await writeFile(path.join(dir, "empty.json.key"), "");
    await new FileMemoryStore(path.join(dir, "empty.json"), { encryption: false }).list();
    await settle();
    expect(emptyStoreWarnings()).toHaveLength(0);
  });
});
