import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { FileMemoryStore, InMemoryMemoryStore } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { forgetUserFactsReport } from "./chat/memory-operator.js";
import { createChatMemoryTools } from "./chat/memory-tools.js";
import { backupCopiesLeft } from "./memory-backup-copies.js";
import { memoryCommand, type MemoryCommandIo } from "./memory-command.js";
import { ensureOmegaUserDataMigrated } from "./user-data-migration.js";

const TEXT = 'Mia keeps the "blue" notebook in the zebra drawer';
let home: string, file: string;

beforeEach(async () => {
  home = await mkdtemp(path.join(tmpdir(), "omega-backup-copies-"));
  file = path.join(home, "work", "memory.json");
  await mkdir(path.dirname(file));
  vi.stubEnv("OMEGA_HOME", path.join(home, ".omega"));
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(home, { recursive: true, force: true });
});

const mine = { scope: "user", ownerId: "mia", workspaceId: "ws1" } as const;
const record = (content: string) => ({
  ...mine,
  kind: "semantic" as const,
  content,
  tags: [],
  importance: 0.5,
});

/** A plain memory file that an upgrade has encrypted: the store, a memory from before it, and the copy the upgrade kept. */
async function upgraded() {
  const before = new FileMemoryStore(file, { encryption: false });
  const old = await before.put(record(TEXT));
  const { items } = await ensureOmegaUserDataMigrated({ extraMemoryStorePaths: [file] });
  const copy = items.find(({ kind }) => kind === "memory-seal")!.backupPath;
  expect(await readFile(copy, "utf8")).toContain("zebra drawer");
  return { store: new FileMemoryStore(file), id: old.id, copy };
}

async function run(...args: string[]) {
  const out: string[] = [],
    err: string[] = [];
  const io: MemoryCommandIo = {
    stdout: { write: (chunk: string) => out.push(chunk) },
    stderr: { write: (chunk: string) => err.push(chunk) },
    stdin: (async function* () {})(),
  };
  const code = await memoryCommand([...args, "--store", file], io);
  return { code, out: out.join(""), err: err.join("") };
}

describe("a copy that an upgrade made and that still holds an erased memory", () => {
  it("keeps delete --verify unverified and is named, until it is removed", async () => {
    const { store, id, copy } = await upgraded();
    const first = await run("delete", id, "--verify", "--json");
    expect(first.code).toBe(3);
    expect(first.err).toContain(`remove ${copy} to complete it`);
    expect(first.err.trim().split("\n")).toHaveLength(1);
    expect(JSON.parse(first.out).receipt).toMatchObject({
      recordId: id,
      deleted: true,
      verified: false,
      backupCopies: [{ file: copy, recordIds: [id], erased: false, reason: "holds the text" }],
    });
    expect(await store.list()).toEqual([]);
    // The id is gone and its text is not known any more: the copy is still found, by the id.
    const again = await run("delete", id, "--verify");
    expect(again.code).toBe(3);
    expect(again.err).toContain(copy);
    expect(await readFile(copy, "utf8")).toContain("zebra drawer"); // Omega does not delete it by itself
    await rm(copy);
    expect(await run("delete", id, "--verify")).toMatchObject({ code: 0, err: "" });
  });

  it("is named by a plain delete, which exits 3", async () => {
    const { store, id, copy } = await upgraded();
    const later = await store.put(record("Something else"));
    const other = await run("delete", later.id, "--json");
    expect(other).toMatchObject({ code: 0, err: "" });
    expect(JSON.parse(other.out)).toEqual({
      ...{ store: file, id: later.id, deleted: true },
      receipt: expect.objectContaining({ recordId: later.id, verified: true }),
    });
    const plain = await run("delete", id, "--json");
    expect(plain.code).toBe(3);
    expect(plain.err).toContain(copy);
    expect(JSON.parse(plain.out)).toMatchObject({ deleted: true, backupCopies: [{ file: copy }] });
  });

  it("is named by delete --all-tenants", async () => {
    const { id, copy } = await upgraded();
    const answer = await run("delete", id, "--all-tenants", "--requested-by", "ops", "--json");
    expect(answer).toMatchObject({ code: 3, err: expect.stringContaining(copy) });
    expect(JSON.parse(answer.out)).toMatchObject({ backupCopies: [{ file: copy }] });
  });

  it("keeps the receipts of memory erase unverified", async () => {
    const { store, id, copy } = await upgraded();
    const later = await store.put(record("Something else"));
    const receipts = path.join(home, "receipts");
    const answer = await run("erase", "--user-id", "mia", "--receipt-dir", receipts, "--json");
    expect(answer.code).toBe(3);
    expect(answer.err).toContain(copy);
    const body = JSON.parse(answer.out);
    expect(body).toMatchObject({ erased: 2, verified: 1, backupCopies: [{ recordIds: [id] }] });
    const of = (wanted: string) =>
      body.receipts.find(({ recordId }: { recordId: string }) => recordId === wanted);
    expect(of(id)).toMatchObject({ verified: false, backupCopies: [{ file: copy }] });
    expect(of(later.id)).toMatchObject({ verified: true });
    expect(of(later.id)).not.toHaveProperty("backupCopies");
    // The way out that the notes name: remove the copy, then renew the receipt of each memory it held.
    const check = () => run("erase", "--verify-receipts", "--receipt-dir", receipts);
    expect((await check()).code).toBe(3);
    await rm(copy);
    const renewed = path.join(receipts, `${id}.json`);
    expect((await run("delete", id, "--erase", "--receipt-out", renewed)).code).toBe(0);
    expect(JSON.parse(await readFile(renewed, "utf8"))).toMatchObject({
      recordId: id,
      verified: true,
    });
    expect((await check()).code).toBe(0);
  });

  it("keeps omega_forget unverified; the answer has no path, the error output does", async () => {
    const { id, copy } = await upgraded();
    const request = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "omega_forget", arguments: { recordId: id, tenant: mine } },
    });
    const { out, err } = await run("mcp", "--request", request);
    const answer = JSON.parse(JSON.parse(out).result.content[0].text);
    expect(answer).toMatchObject({
      erased: true,
      verified: false,
      reason: expect.stringContaining("before an upgrade"),
    });
    expect(out).not.toContain(home);
    expect(err).toContain(copy);
  });

  it("tells an omega_forget caller nothing about another person's memory in the copy", async () => {
    const { store, copy } = await upgraded();
    const other = await store.put({ ...record(TEXT), ownerId: "noa" });
    const request = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "omega_forget",
        arguments: { recordId: other.id, tenant: { ...mine, ownerId: "noa" } },
      },
    });
    const { out, err } = await run("mcp", "--request", request);
    const answer = JSON.parse(JSON.parse(out).result.content[0].text);
    expect(answer).toMatchObject({ erased: true });
    expect(JSON.stringify(answer)).not.toMatch(/upgrade/u);
    expect(err).toContain(copy); // whoever runs the server still learns of it
  });

  it("names a damaged copy on the error output when omega_forget says that it does", async () => {
    const { store, copy } = await upgraded();
    const { id } = await store.put(record("Something else"));
    await writeFile(copy, '{"records":[');
    const request = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "omega_forget", arguments: { recordId: id, tenant: mine } },
    });
    const { out, err } = await run("mcp", "--request", request);
    expect(JSON.parse(JSON.parse(out).result.content[0].text)).toMatchObject({
      erased: true,
      verified: false,
      reason: expect.stringContaining("names the file"),
    });
    expect(err).toContain(`cannot be read (DAMAGED); remove ${copy}`);
  });

  it("names a damaged copy that holds the id in one line", async () => {
    const { store, copy } = await upgraded();
    const { id } = await store.put(record("Something else"));
    await writeFile(copy, `{"records":[{"id":"${id}",`);
    const request = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "omega_forget", arguments: { recordId: id, tenant: mine } },
    });
    const { out, err } = await run("mcp", "--request", request);
    expect(JSON.parse(JSON.parse(out).result.content[0].text)).toMatchObject({ verified: false });
    expect(err.split("\n").filter((line) => line.includes(copy))).toHaveLength(1);
    const again = await run("delete", id, "--verify");
    expect(again.code).toBe(3);
    expect(again.err).toContain(copy);
  });

  it("keeps /forget and the forget tool unverified and is named", async () => {
    const { copy } = await upgraded();
    const place = { projectId: "p", agentId: "omega-chat", sessionId: "s" };
    const memory = new InMemoryMemoryStore(),
      tools = createChatMemoryTools({ memory, workspaceId: "p", agentId: "omega-chat" });
    const tool = (name: string) => tools.find((entry) => entry.name === name)!;
    await tool("remember").execute({ fact: TEXT }, {} as never);
    const report = await forgetUserFactsReport(memory, TEXT, place);
    expect(report.erased).toMatchObject([{ verified: false }]);
    expect(report.fileLines?.join("\n")).toContain(copy);
    await tool("remember").execute({ fact: TEXT }, {} as never);
    const answer = (await tool("forget").execute({ query: TEXT }, {} as never)) as {
      proof: unknown;
      note: string;
    };
    expect(answer.proof).toMatchObject([{ verified: false }]);
    expect(answer.note).toContain("NOT verified absent: upgrade backup kept");
    expect(answer.note).toContain(copy);
  });
});

describe("looking at the copies", () => {
  const upgrade = () => path.join(home, ".omega", "backups", "upgrade-v1.9.0-x");
  async function copy(name: string, content: string): Promise<string> {
    await mkdir(upgrade(), { recursive: true });
    await writeFile(path.join(upgrade(), name), content);
    return path.join(upgrade(), name);
  }

  it("finds a text in a damaged copy and in the home of a profile, and leaves settings and credentials out", async () => {
    const damaged = await copy("01-memory.json", `{"records":[{"content":${JSON.stringify(TEXT)}`);
    await copy("02-connect.json", TEXT);
    await copy("03-chat.config.json", TEXT);
    const profile = path.join(home, ".omega", "profiles", "work", "backups", "upgrade-v1.9.0-y");
    await mkdir(profile, { recursive: true });
    await writeFile(
      path.join(profile, "01-memory.json"),
      JSON.stringify({ records: [{ id: "a", content: TEXT }] }),
    );
    const left = backupCopiesLeft([{ id: "mem_1", content: TEXT }]);
    expect(left.files.map((entry) => entry.file)).toEqual([
      damaged,
      path.join(profile, "01-memory.json"),
    ]);
    expect([...left.kept]).toEqual(["mem_1"]);
  });

  it.each(["config.json", "connect.json", "chat.config.json", "team-config.json"])(
    "knows the copy of a memory file named %s by its records",
    async (name) => {
      file = path.join(home, "work", name);
      const { id, copy: kept } = await upgraded();
      expect(kept).toMatch(new RegExp(`-${name.replaceAll(".", "\\.")}$`, "u"));
      const { code, err } = await run("delete", id, "--verify");
      expect(code).toBe(3);
      expect(err).toContain(kept);
    },
  );

  it("follows a link to the home of a profile and to a folder of copies, and names each copy once", async () => {
    const elsewhere = path.join(home, "elsewhere");
    await mkdir(elsewhere, { recursive: true });
    await mkdir(path.join(home, ".omega", "profiles"), { recursive: true });
    const folder = process.platform === "win32" ? "junction" : "dir";
    await symlink(elsewhere, path.join(home, ".omega", "profiles", "work"), folder);
    await symlink(elsewhere, path.join(home, ".omega", "profiles", "same"), folder);
    vi.stubEnv("OMEGA_PROFILE", "work");
    const { id } = await upgraded();
    const { code, err } = await run("delete", id, "--verify");
    expect(code).toBe(3);
    expect(err.trim().split("\n")).toHaveLength(1);

    const backups = path.join(elsewhere, "backups");
    await rename(backups, path.join(home, "moved"));
    expect(backupCopiesLeft([{ id }]).files).toEqual([]);
    await mkdir(backups);
    await symlink(path.join(home, "moved"), path.join(backups, "upgrade-none"), folder);
    expect(backupCopiesLeft([{ id }]).files).toEqual([]);
    const [made] = await readdir(path.join(home, "moved"));
    await symlink(path.join(home, "moved", made!), path.join(backups, made!), folder);
    expect(backupCopiesLeft([{ id }]).files).toHaveLength(1);
  });

  it("names a copy once when links lead to it in a circle, and once what no link can reach", async () => {
    const base = path.join(home, ".omega"),
      folder = process.platform === "win32" ? "junction" : "dir";
    const kept = await copy(
      "01-memory.json",
      JSON.stringify({ records: [{ id: "a", content: TEXT }] }),
    );
    await mkdir(path.join(base, "profiles"));
    await symlink(base, path.join(base, "profiles", "me"), folder);
    await symlink(path.join(base, "backups"), path.join(base, "backups", "upgrade-same"), folder);
    if (process.platform !== "win32") await symlink(kept, path.join(upgrade(), "00-memory.json"));
    const files = () => backupCopiesLeft([{ id: "a", content: TEXT }]).files;
    expect(files()).toMatchObject([{ file: await realpath(kept), reason: "holds the text" }]);

    await rm(path.join(base, "backups"), { recursive: true });
    await symlink(path.join(base, "backups"), path.join(base, "backups"), folder);
    const [file, ...more] = files();
    expect([file?.file, more]).toEqual([path.join(base, "backups"), []]);
    expect(file?.reason).toMatch(/^cannot be read/u);
  });

  it("looks at a folder in each of its uses: as a home, as the backups and as a folder of copies", async () => {
    const base = path.join(home, ".omega"),
      work = path.join(base, "profiles", "work"),
      folder = process.platform === "win32" ? "junction" : "dir";
    const put = async (...at: string[]) => {
      await mkdir(path.join(...at), { recursive: true });
      const file = path.join(...at, "01-memory.json");
      await writeFile(file, JSON.stringify({ records: [{ id: "a", content: TEXT }] }));
      return file;
    };
    const own = await put(work, "backups", "upgrade-own");
    const beside = await put(work, "upgrade-beside");
    await symlink(work, path.join(base, "backups"), folder);
    await symlink(work, path.join(work, "backups", "upgrade-home"), folder);
    const inside = await put(work);
    const real = await Promise.all([own, beside, inside].map((file) => realpath(file)));
    const { files } = backupCopiesLeft([{ id: "a", content: TEXT }]);
    const named = await Promise.all(files.map(({ file }) => realpath(file as string)));
    expect(named.sort()).toEqual(real.sort());
  });

  it.each([
    ["the backups lead to the home itself", ["."], [["backups", "."]], ["upgrade-v1-x"]],
    [
      "a profile and the backups of another lead to one folder",
      ["disk", "profiles/b"],
      [
        ["profiles/a", "disk"],
        ["profiles/b/backups", "disk"],
      ],
      ["disk", "upgrade-v1-x"],
    ],
    [
      "a profile leads to the backups of another",
      ["profiles/work/backups"],
      [["profiles/a", "profiles/work/backups"]],
      ["profiles", "work", "backups", "upgrade-v1-x"],
    ],
  ])("finds the copy when %s", async (_name, folders, links, at) => {
    const base = path.join(home, ".omega");
    for (const folder of folders) await mkdir(path.join(base, folder), { recursive: true });
    for (const [link, to] of links)
      await symlink(
        path.join(base, to as string),
        path.join(base, link as string),
        process.platform === "win32" ? "junction" : "dir",
      );
    const file = path.join(base, ...at, "01-memory.json");
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, JSON.stringify({ records: [{ id: "a", content: TEXT }] }));
    const { files } = backupCopiesLeft([{ id: "a", content: TEXT }]);
    expect(await Promise.all(files.map((left) => realpath(left.file as string)))).toEqual([
      await realpath(file),
    ]);
  });

  it("leaves out settings that hold no records, whole or damaged, and says of a closed linked folder that it was not looked at", async () => {
    await copy("02-connect.json", JSON.stringify({ apiKey: TEXT }));
    await copy("03-config.json", `{"note":${JSON.stringify(TEXT)}`);
    const look = () => backupCopiesLeft([{ id: "mem_1", content: TEXT }]).files;
    expect(look()).toEqual([]);
    expect(backupCopiesLeft([{ id: "mem_1" }], process.env, { ownerId: "mia" }).files).toEqual([]);

    const elsewhere = path.join(home, "elsewhere", "backups"),
      link = path.join(home, ".omega", "profiles", "work");
    await mkdir(elsewhere, { recursive: true });
    await mkdir(path.dirname(link));
    await symlink(path.dirname(elsewhere), link, process.platform === "win32" ? "junction" : "dir");
    await chmod(elsewhere, 0);
    // Windows, and root on Linux, list it in spite of its mode.
    const lists = await readdir(elsewhere).then(
      () => true,
      () => false,
    );
    const files = look();
    await chmod(elsewhere, 0o700);
    expect(files).toMatchObject(lists ? [] : [{ file: path.join(link, "backups") }]);
  });

  it("says nothing about a copy that names the id without a text, or that holds other memories only", async () => {
    await copy(
      "01-memory.json",
      JSON.stringify({
        records: [{ id: "mem_2", content: "Something else" }],
        erasedIds: ["mem_1"],
        operations: [{ id: "op", memoryId: "mem_1" }],
      }),
    );
    expect(backupCopiesLeft([{ id: "mem_1", content: TEXT }]).files).toEqual([]);
    expect(backupCopiesLeft([{ id: "mem_1", content: "" }]).files).toEqual([]);
    expect(backupCopiesLeft([{ id: "mem_2" }]).files).toHaveLength(1);
  });

  it("counts one it cannot read as not checked", async () => {
    const closed = await copy("01-memory.json", "{}");
    await chmod(closed, 0);
    // Windows, and root on Linux, read it in spite of its mode: then it holds nothing.
    const reads = await readFile(closed).then(
      () => true,
      () => false,
    );
    const left = backupCopiesLeft([{ id: "mem_1", content: TEXT }]);
    if (reads) return expect(left.files).toEqual([]);
    expect(left).toMatchObject({
      files: [
        { file: closed, recordIds: ["mem_1"], erased: false, reason: "cannot be read (EACCES)" },
      ],
      lines: [expect.stringContaining("could not be confirmed")],
    });
    await chmod(upgrade(), 0);
    expect(backupCopiesLeft([{ id: "mem_1" }]).files).toMatchObject([{ file: upgrade() }]);
    await chmod(upgrade(), 0o700);
  });

  it("looks for a text only in the memories of an owner when one is given, and cannot check a damaged copy for them", async () => {
    const memory = (id: string, ownerId: string, content: string) => ({ id, ownerId, content });
    await copy(
      "01-memory.json",
      JSON.stringify({
        records: [memory("a", "mia", `Note: ${TEXT}`), memory("b", "noa", "Else")],
      }),
    );
    const held = (ownerId: string) =>
      backupCopiesLeft([{ id: "mem_1", content: TEXT }], process.env, { ownerId }).files.length;
    expect([held("mia"), held("noa")]).toEqual([1, 0]);
    expect(backupCopiesLeft([{ id: "b" }], process.env, { ownerId: "noa" }).files).toHaveLength(1);
    await copy("01-memory.json", '{"records":[');
    expect([held("mia"), held("noa")]).toEqual([1, 1]);
  });
});
