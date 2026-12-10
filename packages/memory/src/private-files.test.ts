import { mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { FileMemoryStore } from "./stores/memory.js";
import { JsonlContentCache } from "./eval/content-cache.js";

const dirs: string[] = [];
async function temp(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-private-"));
  dirs.push(dir);
  return dir;
}
afterAll(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
});
const mode = async (p: string) => (await stat(p)).mode & 0o777;

describe("files that may hold user content are owner-only", () => {
  it("chat-memory.json is 0600 and the directory it created is 0700", async () => {
    {
      const root = await temp();
      const file = path.join(root, ".omega", "chat-memory.json");
      const store = new FileMemoryStore(file);
      await store.put({ scope: "workspace", workspaceId: "w", content: "remember: the vault code is 4821", tags: [], importance: 0.5 });
      expect(await mode(file)).toBe(0o600);
      expect(await mode(path.dirname(file))).toBe(0o700);
      for (const name of await readdir(path.dirname(file))) {
        expect((await mode(path.join(path.dirname(file), name))) & 0o077).toBe(0);
      }
    }
  });

  it("tightens an existing 0644 store on the next write", async () => {
    const root = await temp();
    const file = path.join(root, "m", "chat-memory.json");
    const store = new FileMemoryStore(file);
    await store.put({ scope: "workspace", workspaceId: "w", content: "one", tags: [], importance: 0.5 });
    const { chmod } = await import("node:fs/promises");
    await chmod(file, 0o644);
    await store.put({ scope: "workspace", workspaceId: "w", content: "two", tags: [], importance: 0.5 });
    expect(await mode(file)).toBe(0o600);
  });

  it("the content cache sidecar is 0600", async () => {
    const root = await temp();
    const file = path.join(root, "c", "cache.jsonl");
    await JsonlContentCache.open(file);
    expect(await mode(file)).toBe(0o600);
  });
});
