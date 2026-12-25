// What a chat of a named user did can be in a playbook that names nobody (an earlier version made such ones). An erase of the user and
// a delete of the task take it along: nothing would say any more whose words it has. Temp files, synthetic text, no network.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { FileMemoryStore } from "@omega/core";
import {
  distillProceduralPlaybook,
  recordActionEpisode,
  saveProceduralPlaybook,
  type ActionEpisode,
} from "@omega/memory";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { memoryCommand } from "./memory-command.js";

let root: string;
let file: string;
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "omega-playbooks-of-users-"));
  orgId = undefined;
  file = path.join(root, "memory.json");
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

let orgId: string | undefined;
const place = (ownerId?: string) => ({
  ...{ scope: "workspace", workspaceId: "shop", agentId: "omega-chat", strict: false },
  ...(orgId !== undefined ? { orgId } : {}),
  ...(ownerId !== undefined ? { ownerId } : {}),
});
type Tenant = Parameters<typeof recordActionEpisode>[1];
const task = async (door: string, ownerId?: string): Promise<ActionEpisode> => {
  const actions = [{ tool: "shell", status: "ok" } as const];
  const what = { goal: `Paint the ${door} door`, actions, outcome: "success" } as const;
  const store = new FileMemoryStore(file);
  return (await recordActionEpisode(store, place(ownerId) as Tenant, what)).episode;
};
const playbook = async (tasks: readonly ActionEpisode[], ownerId?: string) => {
  const made = distillProceduralPlaybook(tasks)!;
  await saveProceduralPlaybook(new FileMemoryStore(file), place(ownerId) as Tenant, made);
};
/** The doors that are still named, and by what. */
const left = async (): Promise<string[]> =>
  (await new FileMemoryStore(file).list(undefined, { allTenants: true }))
    .map(({ content, tags, ownerId }) => {
      const kind = tags.includes("omega:procedural-playbook") ? "playbook" : "task";
      return `${kind} of ${ownerId ?? "nobody"}: ${/Paint the (\w+) door/u.exec(content)?.[1]}`;
    })
    .sort();

/** Tasks of dana, lee and nobody, each with a playbook that names nobody, and one of lee's own. */
async function shop(): Promise<{ dana: ActionEpisode; lee: ActionEpisode; nobody: ActionEpisode }> {
  const [dana, lee] = [await task("red", "dana"), await task("green", "lee")];
  const nobody = await task("blue");
  for (const one of [dana, lee, nobody]) await playbook([one]);
  await playbook([await task("white", "lee")], "lee");
  return { dana, lee, nobody };
}
const WITHOUT_DANA = [
  "playbook of lee: white",
  "playbook of nobody: blue",
  "playbook of nobody: green",
  "task of lee: green",
  "task of lee: white",
  "task of nobody: blue",
];

async function memory(...args: string[]): Promise<{ code: number; text: string }> {
  let text = "";
  const code = await memoryCommand([...args, "--store", file], {
    stdout: { write: (chunk: string) => (text += chunk) },
    stdin: (async function* () {})(),
  });
  return { code, text };
}

describe("a playbook that names nobody and is made of a named user's task", () => {
  it("goes with an erase of the user; those of others stay", async () => {
    await shop();
    const { code, text } = await memory(
      ...["erase", "--user", "dana", "--receipt-dir", path.join(root, "receipts"), "--json"],
    );
    expect(code).toBe(0);
    expect(JSON.parse(text)).toMatchObject({ matched: 2, erased: 2, verified: 2 });
    expect(await left()).toEqual(WITHOUT_DANA);
  });

  it.each([
    ["a delete", []],
    ["a delete with --erase", ["--erase"]],
    ["a delete across tenants", ["--all-tenants", "--requested-by", "admin"]],
  ])("goes with %s of the task, and the answer says so", async (_name, flags) => {
    const { dana } = await shop();
    const { code, text } = await memory("delete", dana.recordId!, ...flags);
    expect(code).toBe(0);
    expect(text).toContain("also deleted: 1 playbook that was made of it and named no user");
    expect(await left()).toEqual(WITHOUT_DANA);
  });

  const everywhere = ["--all-tenants", "--requested-by", "admin"];
  it.each([
    ["an erase of the user", undefined, []],
    ["a delete", undefined, ["--json"]],
    ["a delete with --erase", undefined, ["--erase"]],
    ["a delete across tenants", undefined, everywhere],
    ["one with tenant flags", undefined, [...everywhere, "--workspace-id", "shop"]],
    ["one in an organization", "acme", [...everywhere, "--workspace-id", "shop"]],
  ])("goes before the task with %s, so a stop in between leaves none", async (name, org, flags) => {
    orgId = org;
    const { dana } = await shop();
    const real = FileMemoryStore.prototype.delete;
    const asked: string[] = [];
    vi.spyOn(FileMemoryStore.prototype, "delete").mockImplementation(async function (
      this: FileMemoryStore,
      ...args
    ) {
      asked.push(args[0]);
      return await real.apply(this, args);
    });
    const receipts = path.join(root, "receipts");
    const { code } = name.startsWith("an erase")
      ? await memory("erase", "--user", "dana", "--receipt-dir", receipts)
      : await memory("delete", dana.recordId!, ...flags);
    expect(code).toBe(0);
    expect(asked.indexOf(dana.recordId!)).toBe(1);
    expect(await left()).toEqual(WITHOUT_DANA);
  });

  it("goes also when it is made of somebody else's task too, and their tasks stay", async () => {
    const [dana, lee] = [await task("red", "dana"), await task("green", "lee")];
    await playbook([dana, lee]);
    const { text } = await memory("delete", dana.recordId!, "--json");
    expect(JSON.parse(text)).toMatchObject({
      deleted: true,
      playbooksDeleted: [expect.any(String)],
    });
    expect(await left()).toEqual(["task of lee: green"]);
  });

  it("stays when the deleted task names nobody, as before, and when the delete is refused", async () => {
    const { nobody, dana } = await shop();
    const before = await left();
    const kept = await memory("delete", nobody.recordId!);
    expect(kept.text).not.toContain("also deleted");
    expect(await left()).toEqual(before.filter((one) => one !== "task of nobody: blue"));
    const lees = ["--owner-id", "lee"];
    for (const flags of [lees, [...lees, "--workspace-id", "shop", ...everywhere]]) {
      const refused = await memory("delete", dana.recordId!, ...flags);
      expect(refused.text).not.toContain("also deleted");
      expect(await left()).toContain("playbook of nobody: red");
      expect(await left()).toContain("task of dana: red");
    }
  });
});
