import { closeSync, copyFileSync, openSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { FileMemoryStore } from "@omega/core";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { memoryCommand } from "./memory-command.js";

// What `omega memory delete <id> --erase` and `omega memory erase` say when another program replaced the memory file meanwhile:
// what is known, and the next step once. The exit status and the `--json` fields stay. Synthetic data only.

const dirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
});
const held: number[] = [];
afterAll(async () => {
  held.forEach(closeSync);
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

const CAUSE =
  "another program replaced the memory file while this command ran. Close the other program, then";

async function scratch(folder = "store") {
  const dir = path.join(await mkdtemp(path.join(tmpdir(), "omega-file-replaced-words-")), folder);
  dirs.push(path.dirname(dir));
  const file = path.join(dir, "memory.json"),
    store = new FileMemoryStore(file);
  const put = async (content: string) =>
    (
      await store.put({
        scope: "user",
        orgId: "acme",
        ownerId: "ada",
        tags: [],
        importance: 0.5,
        content,
      })
    ).id;
  return { dir, file, put, receipts: path.join(dir, "receipts") };
}

async function run(args: readonly string[]) {
  const out: string[] = [];
  const code = await memoryCommand([...args], {
    stdout: { write: (chunk: string) => out.push(chunk) },
    stdin: (async function* () {})(),
  });
  return { code, stdout: out.join(""), lines: out.join("").split("\n") };
}

/** From now on another program saves `file` each time a command checks its erase. The file before it stays open, so that no later file gets its number. */
function anotherProgramSaves(file: string): void {
  const listOperations = FileMemoryStore.prototype.listOperations;
  vi.spyOn(FileMemoryStore.prototype, "listOperations").mockImplementation(async function (
    this: FileMemoryStore,
    ...args
  ) {
    held.push(openSync(file, "r"));
    copyFileSync(file, `${file}.other-program`);
    renameSync(`${file}.other-program`, file);
    return await listOperations.apply(this, args);
  });
}

describe("omega memory delete <id> --erase beside a program that saves the same file", {
  timeout: 120_000,
}, () => {
  it("says what is known and the next step, and the same command verifies when that program is closed", async () => {
    const { file, put } = await scratch();
    const id = await put("The kayak is red."),
      command = ["delete", id, "--erase", "--store", file];
    anotherProgramSaves(file);

    const first = await run(command);
    expect(first.code).toBe(3);
    expect(first.lines[0]).toContain(`memory ${id} erased · `);
    expect(first.lines[0]).toMatch(/VERIFY FAILED ✗$/u);
    expect(first.lines[1]).toBe(
      `Removed from this file, but not verified: ${CAUSE} run the same command again.`,
    );

    const second = await run(command);
    expect(second.code).toBe(1);
    expect(second.stdout).not.toContain("NOT erased");
    expect(second.lines[0]).toBe(
      `memory ${id} not in this file · links cascaded=0 · audit redacted=0 · FILE RESIDUAL ⚠ · VERIFY FAILED ✗`,
    );
    expect(second.lines[1]).toBe(
      `Not in this file, but not verified: ${CAUSE} run the same command again.`,
    );

    vi.restoreAllMocks();
    const third = await run(command);
    expect(third.code).toBe(0);
    expect(third.stdout).toContain(`memory ${id} not found (already absent)`);
  });

  it("sends a delete with tenant flags to the administrator, whose command verifies", async () => {
    const { file, put } = await scratch();
    const id = await put("The kayak is red."),
      asTenant = [
        "delete",
        id,
        "--erase",
        "--store",
        file,
        "--org-id",
        "acme",
        "--owner-id",
        "ada",
      ];
    anotherProgramSaves(file);
    const first = await run(asTenant);
    expect(first.code).toBe(3);
    expect(first.lines[1]).toBe(
      `Removed from this file, but not verified: ${CAUSE} run the same command again without the tenant flags and without --tenancy.`,
    );
    vi.restoreAllMocks();
    expect((await run(asTenant)).code, "the tenant may not ask about an id that is gone").toBe(1);
    expect((await run(["delete", id, "--erase", "--store", file])).code).toBe(0);
  });

  it("keeps the fields of --json", async () => {
    const { file, put } = await scratch();
    const command = async (content: string) =>
      JSON.parse(
        (await run(["delete", await put(content), "--erase", "--store", file, "--json"])).stdout,
      ) as { receipt: object };
    const verified = await command("The canoe is green.");
    anotherProgramSaves(file);
    const open = await command("The kayak is red.");
    expect(Object.keys(open)).toEqual(Object.keys(verified));
    expect(
      Object.keys(open.receipt)
        .filter((key) => !Object.hasOwn(verified.receipt, key))
        .sort(),
    ).toEqual(["physicalResidualReason", "physicalResidualReasons"]);
    expect(open.receipt).toMatchObject({
      deleted: true,
      verified: false,
      physicalResidualReasons: ["document_identity_changed"],
    });
  });

  it("names a temporary file of another save, in both commands", async () => {
    const { file, put, receipts } = await scratch();
    const temporary = `${file}.${process.ppid}.1.0a1b2c3d.tmp`; // named from a process that runs, so the store leaves it
    const id = await put("The kayak is red."),
      other = await put("The canoe is green."),
      command = ["delete", id, "--erase", "--store", file];
    writeFileSync(temporary, "{");
    const cause =
      "a temporary file of another save lies beside the memory file. Close the other program, then";
    expect((await run(command)).lines[1]).toBe(
      `Removed from this file, but not verified: ${cause} run the same command again.`,
    );
    const erase = await run(["erase", "--user", "ada", "--store", file, "--receipt-dir", receipts]);
    expect(erase.code).toBe(3);
    expect(erase.stdout).toContain(
      `1 receipt(s) read verified=false: removed from this file, but not verified: ${cause} run omega memory delete <id> --erase --store ${file} for each of these records`,
    );
    rmSync(temporary);
    for (const gone of [id, other])
      expect((await run(["delete", gone, "--erase", "--store", file])).code).toBe(0);
  });

  it("adds no line to a receipt that verifies", async () => {
    const { file, put } = await scratch();
    const verified = await run([
      "delete",
      await put("The kayak is red."),
      "--erase",
      "--store",
      file,
    ]);
    expect(verified.code).toBe(0);
    expect(verified.stdout.trim().split("\n")).toHaveLength(1);
  });
});

describe("omega memory erase beside a program that saves the same file", {
  timeout: 120_000,
}, () => {
  it.each(["store", "a store"])(
    "names the next step once for all open receipts, with the store to ask (folder %j)",
    async (folder) => {
      const { file, put, receipts } = await scratch(folder);
      const ids = [];
      for (const colour of ["red", "green", "blue", "white"])
        ids.push(await put(`The ${colour} kayak.`));
      anotherProgramSaves(file);
      const erase = await run([
        "erase",
        "--user",
        "ada",
        "--store",
        file,
        "--receipt-dir",
        receipts,
      ]);
      expect(erase.code).toBe(3);
      expect(erase.stdout).not.toContain("NOT erased");
      expect(erase.stdout).toContain("4 erased, 0 verified");
      const shownStore = folder === "store" ? file : `'${file}'`;
      expect(erase.lines.filter((line) => line.includes("another program"))).toEqual([
        `4 receipt(s) read verified=false: removed from this file, but not verified: ${CAUSE} run omega memory delete <id> --erase --store ${shownStore} for each of these records`,
      ]);
      expect(erase.stdout).not.toContain("each receipt names its cause; re-check");

      vi.restoreAllMocks();
      for (const id of ids)
        expect((await run(["delete", id, "--erase", "--store", file])).code).toBe(0);
    },
  );
});
