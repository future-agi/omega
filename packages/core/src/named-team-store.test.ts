import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { NamedTeamDefinition, NamedTeamStore } from "./named-team-store.js";

const modulePath = "./named-team-store.js";
const api = (): Promise<Record<string, unknown>> => import(/* @vite-ignore */ modulePath).catch(() => ({}));

const SCOPE = { orgId: "org-a", workspaceId: "ws-a" };
const OTHER_SCOPE = { orgId: "org-a", workspaceId: "ws-b" };
const MEMBERS = [
  { id: "planner-1", name: "Planner", capabilities: "plan decompose" },
  { id: "writer-1", name: "Writer", capabilities: "write draft" },
  { id: "checker-1", name: "Checker", capabilities: "review check" },
];
function definition(id = "team-a", overrides: Partial<NamedTeamDefinition> = {}): NamedTeamDefinition {
  return { id, name: `Team ${id}`, members: MEMBERS, ...overrides };
}

const dirs: string[] = [];
afterEach(async () => {
  while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
});

async function filePath(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-named-team-"));
  dirs.push(dir);
  return path.join(dir, "teams.json");
}

type Make = () => Promise<NamedTeamStore>;
async function expectFunction(name: string): Promise<void> {
  expect(typeof (await api())[name], name).toBe("function");
}
const makers: ReadonlyArray<readonly [string, Make]> = [
  ["InMemoryNamedTeamStore", async () => {
    await expectFunction("InMemoryNamedTeamStore");
    const { InMemoryNamedTeamStore } = await api() as { InMemoryNamedTeamStore: new () => NamedTeamStore };
    return new InMemoryNamedTeamStore();
  }],
  ["FileNamedTeamStore", async () => {
    await expectFunction("FileNamedTeamStore");
    const { FileNamedTeamStore } = await api() as { FileNamedTeamStore: new (file: string) => NamedTeamStore };
    return new FileNamedTeamStore(await filePath());
  }],
];

describe.each(makers)("%s", (_name, make) => {
  it("create returns revision 1 and refuses a taken id", async () => {
    const store = await make();
    const record = await store.create(SCOPE, definition());
    expect(record.revision).toBe(1);
    expect(record.id).toBe("team-a");
    expect(record.members.map((member) => member.id)).toEqual(["planner-1", "writer-1", "checker-1"]);
    const { NamedTeamConflictError } = await api() as { NamedTeamConflictError: new () => Error };
    await expect(store.create(SCOPE, definition())).rejects.toBeInstanceOf(NamedTeamConflictError);
    await expect(store.create(SCOPE, definition())).rejects.toMatchObject({ code: "named_team_exists" });
  });

  it("update with a stale expectedRevision throws the conflict error and writes nothing", async () => {
    const store = await make();
    await store.create(SCOPE, definition());
    const second = await store.update(SCOPE, "team-a", definition("team-a", { name: "Second" }), { expectedRevision: 1 });
    expect(second.revision).toBe(2);
    const { NamedTeamRevisionConflictError } = await api() as { NamedTeamRevisionConflictError: new (a: number, b: number) => Error };
    const failure = await store.update(SCOPE, "team-a", definition("team-a", { name: "Stale" }), { expectedRevision: 1 }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(NamedTeamRevisionConflictError);
    expect(failure).toMatchObject({ code: "named_team_revision_conflict", expectedRevision: 1, actualRevision: 2 });
    expect(await store.revisions(SCOPE, "team-a")).toHaveLength(2);
    expect((await store.get(SCOPE, "team-a"))?.name).toBe("Second");
  });

  it("get with a pinned revision returns that revision after later updates", async () => {
    const store = await make();
    const created = await store.create(SCOPE, definition("team-a", { name: "First" }));
    await store.update(SCOPE, "team-a", definition("team-a", { name: "Second" }), { expectedRevision: 1 });
    await store.update(SCOPE, "team-a", definition("team-a", { name: "Third" }), { expectedRevision: 2 });
    expect((await store.get(SCOPE, "team-a", { revision: 1 }))?.name).toBe("First");
    expect((await store.get(SCOPE, "team-a", { revision: 2 }))?.name).toBe("Second");
    expect((await store.get(SCOPE, "team-a"))?.revision).toBe(3);
    expect(await store.get(SCOPE, "team-a", { revision: 9 })).toBeUndefined();
    const history = await store.revisions(SCOPE, "team-a");
    expect(history.map((record) => record.revision)).toEqual([1, 2, 3]);
    expect(history[2]?.createdAt).toBe(created.createdAt);
  });

  it("delete removes the team and its revisions", async () => {
    const store = await make();
    await store.create(SCOPE, definition());
    await store.update(SCOPE, "team-a", definition("team-a", { name: "Second" }), { expectedRevision: 1 });
    const { NamedTeamNotFoundError, NamedTeamRevisionConflictError } = await api() as {
      NamedTeamNotFoundError: new () => Error; NamedTeamRevisionConflictError: new (a: number, b: number) => Error;
    };
    await expect(store.delete(SCOPE, "team-a", { expectedRevision: 1 })).rejects.toBeInstanceOf(NamedTeamRevisionConflictError);
    await store.delete(SCOPE, "team-a", { expectedRevision: 2 });
    expect(await store.get(SCOPE, "team-a")).toBeUndefined();
    expect(await store.get(SCOPE, "team-a", { revision: 1 })).toBeUndefined();
    expect(await store.revisions(SCOPE, "team-a")).toEqual([]);
    await expect(store.delete(SCOPE, "team-a")).rejects.toBeInstanceOf(NamedTeamNotFoundError);
    await expect(store.update(SCOPE, "team-a", definition(), { expectedRevision: 1 })).rejects.toMatchObject({ code: "named_team_not_found" });
  });

  it("a team re-created after a delete continues the revision numbers and refuses an old expectedRevision", async () => {
    const store = await make();
    await store.create(SCOPE, definition("team-a", { name: "Old" }));
    await store.update(SCOPE, "team-a", definition("team-a", { name: "Old two" }), { expectedRevision: 1 });
    await store.delete(SCOPE, "team-a", { expectedRevision: 2 });
    const recreated = await store.create(SCOPE, definition("team-a", { name: "New" }));
    expect(recreated.revision).toBe(3);
    expect(await store.get(SCOPE, "team-a", { revision: 1 })).toBeUndefined();
    expect(await store.get(SCOPE, "team-a", { revision: 2 })).toBeUndefined();
    await expect(store.update(SCOPE, "team-a", definition("team-a", { name: "Stale" }), { expectedRevision: 1 }))
      .rejects.toMatchObject({ code: "named_team_revision_conflict", expectedRevision: 1, actualRevision: 3 });
    expect((await store.revisions(SCOPE, "team-a")).map((record) => [record.revision, record.name])).toEqual([[3, "New"]]);
    expect((await store.list(SCOPE)).map((record) => [record.id, record.revision])).toEqual([["team-a", 3]]);
  });

  it("the same team id in two workspaces stays separate", async () => {
    const store = await make();
    await store.create(SCOPE, definition("team-a", { name: "In A" }));
    await store.create(OTHER_SCOPE, definition("team-a", { name: "In B" }));
    expect((await store.get(SCOPE, "team-a"))?.name).toBe("In A");
    expect((await store.get(OTHER_SCOPE, "team-a"))?.name).toBe("In B");
    await store.delete(SCOPE, "team-a");
    expect(await store.get(SCOPE, "team-a")).toBeUndefined();
    expect((await store.get(OTHER_SCOPE, "team-a"))?.name).toBe("In B");
    expect((await store.list(OTHER_SCOPE)).map((record) => record.id)).toEqual(["team-a"]);
    expect(await store.list(SCOPE)).toEqual([]);
  });

  it("list pages by id with a limit of 1..100", async () => {
    const store = await make();
    for (const id of ["team-c", "team-a", "team-b"]) await store.create(SCOPE, definition(id));
    await store.update(SCOPE, "team-b", definition("team-b", { name: "Newer" }), { expectedRevision: 1 });
    const first = await store.list(SCOPE, { limit: 2 });
    expect(first.map((record) => record.id)).toEqual(["team-a", "team-b"]);
    expect(first[1]?.revision).toBe(2);
    const second = await store.list(SCOPE, { limit: 2, after: "team-b" });
    expect(second.map((record) => record.id)).toEqual(["team-c"]);
    expect((await store.list(SCOPE)).map((record) => record.id)).toEqual(["team-a", "team-b", "team-c"]);
    await expect(store.list(SCOPE, { limit: 0 })).rejects.toThrow(RangeError);
    await expect(store.list(SCOPE, { limit: 101 })).rejects.toThrow("limit must be an integer from 1 to 100.");
    await expect(store.list(SCOPE, { limit: 1.5 })).rejects.toThrow(RangeError);
  });

  it("rejects blank scope ids, duplicate member ids and an empty roster", async () => {
    const store = await make();
    const scopeMessage = "A named team scope needs a nonblank orgId and workspaceId.";
    await expect(store.create({ orgId: " ", workspaceId: "ws-a" }, definition())).rejects.toThrow(scopeMessage);
    await expect(store.create({ orgId: "org-a", workspaceId: "" }, definition())).rejects.toThrow(TypeError);
    await expect(store.get({ orgId: "org-a" } as never, "team-a")).rejects.toThrow(scopeMessage);
    const duplicate = [MEMBERS[0]!, { ...MEMBERS[1]!, id: "planner-1" }];
    await expect(store.create(SCOPE, definition("team-a", { members: duplicate }))).rejects.toThrow(TypeError);
    await expect(store.create(SCOPE, definition("team-a", { members: [] }))).rejects.toThrow(TypeError);
    await expect(store.create(SCOPE, definition(" "))).rejects.toThrow(TypeError);
    expect(await store.list(SCOPE)).toEqual([]);
  });
});

describe("FileNamedTeamStore", () => {
  it("two File stores on one path both keep their creates", async () => {
    await expectFunction("FileNamedTeamStore");
    const { FileNamedTeamStore } = await api() as { FileNamedTeamStore: new (file: string) => NamedTeamStore };
    const file = await filePath();
    const one = new FileNamedTeamStore(file), two = new FileNamedTeamStore(file);
    await Promise.all([one.create(SCOPE, definition("team-a")), two.create(SCOPE, definition("team-b"))]);
    const third = new FileNamedTeamStore(file);
    expect((await third.list(SCOPE)).map((record) => record.id)).toEqual(["team-a", "team-b"]);
    expect((await one.get(SCOPE, "team-b"))?.revision).toBe(1);
  });
});
