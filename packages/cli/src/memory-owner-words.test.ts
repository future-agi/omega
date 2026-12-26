import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { memoryCommand } from "./memory-command.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

async function run(store: string, isTTY: boolean, ...args: string[]) {
  let stdout = "";
  let stderr = "";
  const code = await memoryCommand([...args, "--store", store], {
    stdout: { write: (chunk) => (stdout += chunk), isTTY },
    stderr: { write: (chunk) => (stderr += chunk) },
    stdin: Readable.from([]),
  });
  expect(code).toBe(0);
  return { stdout, stderr };
}

async function storeWithTwoUsers(): Promise<string> {
  const root = mkdtempSync(path.join(tmpdir(), "omega-memory-owner-"));
  roots.push(root);
  const store = path.join(root, "memory.json");
  const put = (...args: string[]) =>
    run(store, false, "put", ...args, "--importance", "0.5", "--workspace-id", "acme");
  await put("--scope", "workspace", "--content", "Deploys go to staging first");
  await put("--scope", "user", "--owner-id", "ada", "--content", "Deploys wait for Ada");
  return store;
}

describe("the user a memory record belongs to", () => {
  it("a script reads the lines of 1.9.0 on stdout, and the count of records left out on stderr", async () => {
    const store = await storeWithTwoUsers();
    const list = await run(store, false, "list");
    expect(list.stdout).toMatch(/Deploys wait for Ada\n/u);
    expect(list.stdout + list.stderr).not.toContain("(user ada)");
    const search = await run(
      store,
      false,
      "search",
      "--query",
      "deploys",
      "--workspace-id",
      "acme",
    );
    expect(search.stdout).toContain("Deploys go to staging first");
    expect(search.stdout).not.toContain("named users");
    expect(search.stderr).toBe(
      "1 record of named users is not searched: add --user <id> to search one user's; omega memory list --json shows whose they are\n",
    );
    const json = await run(
      store,
      false,
      "search",
      "--query",
      "deploys",
      "--workspace-id",
      "acme",
      "--json",
    );
    expect(JSON.parse(json.stdout)).toMatchObject({ recordsOfNamedUsers: 1 });
    expect(json.stderr).toBe("");
  });

  it("a person at a terminal reads both beside the records", async () => {
    const store = await storeWithTwoUsers();
    expect((await run(store, true, "list")).stdout).toContain("Deploys wait for Ada (user ada)\n");
    const search = await run(store, true, "search", "--query", "deploys", "--workspace-id", "acme");
    expect(search.stdout).toContain(
      "1 record of named users is not searched: add --user <id> to search one user's; omega memory list shows whose they are\n",
    );
    expect(search.stderr).toBe("");
  });
});
