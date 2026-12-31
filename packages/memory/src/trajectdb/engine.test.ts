import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, open, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { brotliDecompressSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { withTrajectDbEngine } from "./engine.js";
import { TRAJECTDB_WASM } from "./engine-bytes.generated.js";
import type { TrajectDbRow } from "./engine-worker.js";
import { writerOf } from "./file.test-support.js";

const run = promisify(execFile);
const KEY = randomBytes(32);
const START = Buffer.from("the start of a file");

let folder: string;
let file: string;
beforeAll(async () => {
  folder = await mkdtemp(path.join(tmpdir(), "omega-trajectdb-engine-"));
  file = path.join(folder, "database");
});
afterAll(() => rm(folder, { recursive: true, force: true }));

async function save(rows: readonly TrajectDbRow[]): Promise<number> {
  const handle = await open(file, "w", 0o600);
  try {
    return await withTrajectDbEngine(async (ask) => {
      await ask("remember", rows);
      return await ask("write", { fd: handle.fd, key: KEY, start: START });
    });
  } finally {
    await handle.close();
  }
}

/** The rows in the file, or false when the engine's thread says that it is not as it was written. */
async function read(key = KEY, start = START): Promise<TrajectDbRow[] | false> {
  const handle = await open(file, "r");
  try {
    return await withTrajectDbEngine(async (ask) => {
      if (!(await ask("read", { fd: handle.fd, key, start }))) return false;
      const rows: TrajectDbRow[] = [];
      for (let part = await ask("next"); part.length > 0; part = await ask("next"))
        rows.push(...part);
      return rows;
    });
  } finally {
    await handle.close();
  }
}

describe("TrajectDB's engine", () => {
  it("is the WebAssembly file of the release named in its header", async () => {
    const source = await readFile(new URL("./engine-bytes.generated.ts", import.meta.url), "utf8");
    const wasm = brotliDecompressSync(Buffer.from(TRAJECTDB_WASM, "base64"));
    const sha256 = "9deeed0310103baabe7749304b936fbc9ae8aa5f48ccd607dd173435994a67ad";
    expect(createHash("sha256").update(wasm).digest("hex")).toBe(sha256);
    expect(source.slice(0, 1_000)).toContain(sha256);
    expect(source.slice(0, 1_000)).toContain("v1.12.0");
    expect(WebAssembly.Module.imports(new WebAssembly.Module(wasm))).toEqual([]);
  });

  it("gives back every text as it was", async () => {
    const texts = new Map([
      ["plain", "The build uses pnpm."],
      ["empty", ""],
      ["quote'\"\\", '\'; DROP TABLE memories; -- "x" \\'],
      ["漢字 🧠", "Müller 漢字 👩‍👩‍👧 \u202e\u0000\u0001\n\t end"],
      ["long", "0123456789abcdef".repeat(70_000)],
      ...Array.from({ length: 3_000 }, (_, n): TrajectDbRow => [`row ${n}`, `text ${n}`]),
    ]);
    const size = await save([["plain", "an earlier text"], ...texts]);
    expect((await readFile(file)).length).toBe(size);
    const rows = (await read()) as TrajectDbRow[];
    expect(new Map(rows)).toEqual(texts);
    expect(rows).toHaveLength(texts.size);
  });

  it("writes sealed files, and opens none that was changed or has another key", async () => {
    await save([["a", "a text to look for"]]);
    const whole = await readFile(file);
    for (const text of ["a text to look for", "TREDGE", "TRAJ"])
      expect(whole.includes(text)).toBe(false);
    expect(await read()).toEqual([["a", "a text to look for"]]);
    expect(await read(randomBytes(32))).toBe(false);
    expect(await read(KEY, Buffer.from("the start of a filE"))).toBe(false);
    for (const at of [0, START.length, START.length + 12, START.length + 28, whole.length - 1]) {
      const changed = Buffer.from(whole);
      changed[at]! ^= 1;
      await writeFile(file, changed);
      expect(await read()).toBe(false);
    }
    await writeFile(file, whole.subarray(0, -1));
    expect(await read()).toBe(false);
  });

  it("passes on what goes wrong, and ends its thread", async () => {
    await expect(withTrajectDbEngine((ask) => ask("remember", [["", "no id"]]))).rejects.toThrow(
      /^TrajectDB: /,
    );
    const closed = { fd: 9_999, key: KEY, start: START };
    await expect(withTrajectDbEngine((ask) => ask("read", closed))).rejects.toMatchObject({
      code: "EBADF",
    });
  });

  it.each([
    ["has no WebAssembly", ["--jitless"], /--jitless.*Start Node\.js without that option/],
    [
      "may not start a thread",
      ["--permission", "--allow-fs-read=*", "--allow-fs-write=*"],
      /--permission.*Start Node\.js with --allow-worker/,
    ],
  ])("says what to do where Node.js %s", async (_what, options, message) => {
    writerOf(folder); // the current source as one file
    const module = JSON.stringify(path.join(folder, "file.mjs"));
    const code = `const { TrajectDbFile } = require(${module});
TrajectDbFile.open(${JSON.stringify(path.join(folder, "memory.tedge"))}).then((memory) => memory.put([["a", "b"]]))
  .catch((error) => console.log(error.code, error.message));`;
    const { stdout } = await run(process.execPath, [...options, "-e", code]);
    expect(stdout).toMatch(/^TRAJECTDB_UNAVAILABLE /);
    expect(stdout).toMatch(message);
  });
});
