// The kept version of an artifact: it is saved whole or not at all, never replaced by a worse one, given back when the
// working file got worse or is gone, and never given back damaged.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  OMEGA_VERIFIED_CANDIDATE_PROTOCOL,
  VerifiedCandidateCheckpoint,
  type VerifiedCandidateCheckpointOptions,
  type VerifiedCandidateVerification,
} from "./verified-candidate-checkpoint.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function workspace() {
  const root = mkdtempSync(path.join(tmpdir(), "omega-candidate-"));
  roots.push(root);
  const stateDir = path.join(root, "state");
  const open = (options: Partial<VerifiedCandidateCheckpointOptions> = {}) =>
    new VerifiedCandidateCheckpoint({ stateDir, ...options });
  return { root, stateDir, open, file: path.join(root, "solution.txt") };
}
const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");
const passed = (score?: number): VerifiedCandidateVerification => ({
  passed: true,
  check: "unit tests",
  ...(score === undefined ? {} : { score }),
});
const artifacts = (checkpoint: VerifiedCandidateCheckpoint): string[] =>
  readdirSync(checkpoint.directory)
    .filter((name) => name.endsWith(".bin"))
    .sort();

describe("saving", () => {
  it("keeps a copy with its SHA-256, size, mode, time and the result of its check", async () => {
    const { open, file, stateDir } = workspace();
    writeFileSync(file, "v1\n");
    chmodSync(file, 0o755);
    const checkpoint = open({ now: () => 1_700_000_000_000 });
    const saved = await checkpoint.save(
      { path: file },
      { passed: true, check: "npm test", score: 0.5, details: { tests: 12 } },
    );
    const record = {
      protocol: OMEGA_VERIFIED_CANDIDATE_PROTOCOL,
      name: "candidate",
      sequence: 1,
      sha256: sha256("v1\n"),
      bytes: 3,
      mode: 0o755,
      verifiedAtMs: 1_700_000_000_000,
      verification: { check: "npm test", score: 0.5, details: { tests: 12 } },
    };
    expect(saved).toEqual({ saved: true, record });
    expect(checkpoint.directory).toBe(path.join(stateDir, "verified-candidates", "candidate"));
    // Another process, later: only what is on disk counts.
    expect(await open().load()).toEqual({ status: "ok", record, content: Buffer.from("v1\n") });
  });

  it("does not follow the working file: a later edit leaves the copy alone", async () => {
    const { open, file } = workspace();
    writeFileSync(file, "good");
    await open().save({ path: file }, passed());
    writeFileSync(file, "broken");
    expect(await open().load()).toMatchObject({ status: "ok", content: Buffer.from("good") });
  });

  it("takes content from memory, text or bytes, and an empty artifact", async () => {
    const { open } = workspace();
    await open({ name: "text" }).save({ content: "é" }, passed());
    await open({ name: "bytes" }).save({ content: new Uint8Array([0, 255]) }, passed());
    await open({ name: "empty" }).save({ content: "" }, passed());
    expect(await open({ name: "text" }).load()).toMatchObject({
      content: Buffer.from("é", "utf8"),
      record: { bytes: 2 },
    });
    expect(await open({ name: "bytes" }).load()).toMatchObject({ content: Buffer.from([0, 255]) });
    expect(await open({ name: "empty" }).load()).toMatchObject({
      status: "ok",
      record: { bytes: 0 },
    });
    expect((await open({ name: "text" }).record())?.mode).toBeUndefined();
  });

  it("does not keep a candidate whose check did not pass, and writes nothing for it", async () => {
    const { open, stateDir } = workspace();
    expect(await open().save({ content: "x" }, { passed: false, check: "unit tests" })).toEqual({
      saved: false,
      reason: "not_verified",
    });
    expect(existsSync(stateDir)).toBe(false);
  });

  it("leaves no other file behind than the two last artifacts and their records", async () => {
    const { open } = workspace();
    const checkpoint = open();
    for (const content of ["a", "b", "c", "d"]) await checkpoint.save({ content }, passed());
    expect(artifacts(checkpoint)).toEqual(
      [sha256("c"), sha256("d")].map((name) => `${name}.bin`).sort(),
    );
    expect(
      readdirSync(checkpoint.directory)
        .filter((name) => !name.endsWith(".bin"))
        .sort(),
    ).toEqual(["current.json", "previous.json"]);
  });

  it("refuses what is not a regular file, is too large or is missing, and keeps what it had", async () => {
    const { open, root } = workspace();
    const checkpoint = open({ maxBytes: 4 });
    await checkpoint.save({ content: "kept" }, passed());
    writeFileSync(path.join(root, "big"), "12345");
    await expect(checkpoint.save({ path: path.join(root, "big") }, passed())).rejects.toThrow(
      RangeError,
    );
    await expect(checkpoint.save({ content: "12345" }, passed())).rejects.toThrow(RangeError);
    await expect(checkpoint.save({ path: root }, passed())).rejects.toThrow();
    await expect(checkpoint.save({ path: path.join(root, "missing") }, passed())).rejects.toThrow(
      /ENOENT/u,
    );
    await expect(
      checkpoint.save({ content: "x" }, { ...passed(), score: Number.NaN }),
    ).rejects.toThrow(RangeError);
    await expect(
      checkpoint.save({ content: "x" }, { ...passed(), details: { log: "y".repeat(300_000) } }),
    ).rejects.toThrow(RangeError);
    expect(await checkpoint.load()).toMatchObject({
      status: "ok",
      content: Buffer.from("kept"),
      record: { sequence: 1 },
    });
  });

  it.each(["", "../up", "a/b", ".hidden", "a\0b"])("refuses the name %j", (name) => {
    expect(() => workspace().open({ name })).toThrow(TypeError);
  });

  it("refuses an empty state directory and a bad size limit", () => {
    expect(() => new VerifiedCandidateCheckpoint({ stateDir: "" })).toThrow(TypeError);
    expect(() => workspace().open({ maxBytes: 0 })).toThrow(TypeError);
  });
});

describe("never backwards", () => {
  it("does not replace a better candidate with a worse one", async () => {
    const { open } = workspace();
    const checkpoint = open();
    await checkpoint.save({ content: "best" }, passed(0.9));
    const worse = await checkpoint.save({ content: "worse" }, passed(0.4));
    expect(worse).toMatchObject({
      saved: false,
      reason: "not_better",
      record: { sequence: 1, verification: { score: 0.9 } },
    });
    // One without a score cannot be compared with one that has it.
    expect(await checkpoint.save({ content: "unknown" }, passed())).toMatchObject({
      saved: false,
      reason: "not_better",
    });
    expect(await checkpoint.load()).toMatchObject({ content: Buffer.from("best") });
  });

  it("replaces it with a better one, and with a newer one that is as good", async () => {
    const { open } = workspace();
    const checkpoint = open();
    for (const [content, score] of [
      ["a", undefined],
      ["b", undefined],
      ["c", 1],
      ["d", 1],
      ["e", 2],
    ] as const) {
      expect(await checkpoint.save({ content }, passed(score))).toMatchObject({ saved: true });
    }
    expect(await checkpoint.load()).toMatchObject({
      content: Buffer.from("e"),
      record: { sequence: 5 },
    });
  });

  it("lets the caller say what better means", async () => {
    const { open } = workspace();
    const checkpoint = open({
      isBetter: (next, kept) => (next.score ?? 0) < (kept.verification.score ?? 0),
    });
    await checkpoint.save({ content: "slow" }, passed(30));
    expect(await checkpoint.save({ content: "slower" }, passed(40))).toMatchObject({
      saved: false,
    });
    expect(await checkpoint.save({ content: "fast" }, passed(10))).toMatchObject({
      saved: true,
      record: { sequence: 2 },
    });
  });

  it("counts on and keeps the later time when the clock goes back", async () => {
    const { open } = workspace();
    const times = [5_000, 3_000, 9_000];
    const checkpoint = open({ now: () => times.shift()! });
    const records = [];
    for (const content of ["a", "b", "c"]) {
      await checkpoint.save({ content }, passed());
      records.push(await checkpoint.record());
    }
    expect(records.map((record) => [record?.sequence, record?.verifiedAtMs])).toEqual([
      [1, 5_000],
      [2, 5_000],
      [3, 9_000],
    ]);
  });

  it("counts on after the newest record's artifact was damaged", async () => {
    const { open } = workspace();
    const checkpoint = open();
    for (const content of ["a", "b"]) await checkpoint.save({ content }, passed());
    writeFileSync(path.join(checkpoint.directory, `${sha256("b")}.bin`), "damaged");
    expect(await checkpoint.save({ content: "c" }, passed())).toMatchObject({
      saved: true,
      record: { sequence: 3 },
    });
  });
});

describe("restoring", () => {
  it("puts the kept version back after a later edit made the file worse", async () => {
    const { open, file } = workspace();
    const checkpoint = open();
    writeFileSync(file, "works");
    chmodSync(file, 0o750);
    await checkpoint.save({ path: file }, passed(1));
    writeFileSync(file, "regressed");
    chmodSync(file, 0o600);
    expect(await checkpoint.matches(file)).toBe(false);
    expect(await checkpoint.restore(file)).toMatchObject({
      restored: true,
      status: "ok",
      record: { sequence: 1 },
    });
    expect(readFileSync(file, "utf8")).toBe("works");
    if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o750);
    expect(await checkpoint.matches(file)).toBe(true);
  });

  it("brings back a file that is gone, also into a folder that is gone", async () => {
    const { open, root } = workspace();
    await open().save({ content: "answer" }, passed());
    const target = path.join(root, "out", "answer.txt");
    expect(await open().restore(target)).toMatchObject({ restored: true });
    expect(readFileSync(target, "utf8")).toBe("answer");
  });

  it.skipIf(process.platform === "win32")(
    "keeps the mode of the file it replaces for a candidate saved from memory",
    async () => {
      const { open, root, file } = workspace();
      await open().save({ content: "kept" }, passed());
      writeFileSync(file, "worse");
      chmodSync(file, 0o711);
      await open().restore(file);
      expect(statSync(file).mode & 0o777).toBe(0o711);
      const fresh = path.join(root, "fresh.txt");
      await open().restore(fresh);
      expect(statSync(fresh).mode & 0o777).toBe(0o644);
    },
  );

  it("does not touch a file that already holds the kept version", async () => {
    const { open, file } = workspace();
    writeFileSync(file, "same");
    await open().save({ path: file }, passed());
    const before = statSync(file);
    expect(await open().restore(file)).toMatchObject({ restored: false, status: "unchanged" });
    expect(statSync(file).ino).toBe(before.ino);
  });

  it.skipIf(process.platform === "win32")(
    "replaces the file a link points to, and keeps the link",
    async () => {
      const { open, root, file } = workspace();
      await open().save({ content: "kept" }, passed());
      writeFileSync(file, "worse");
      const link = path.join(root, "link");
      symlinkSync(file, link);
      await open().restore(link);
      expect(readFileSync(file, "utf8")).toBe("kept");
      expect(readFileSync(link, "utf8")).toBe("kept");
    },
  );

  it("does nothing when nothing was saved", async () => {
    const { open, file } = workspace();
    writeFileSync(file, "mine");
    expect(await open().load()).toEqual({ status: "missing" });
    expect(await open().record()).toBeUndefined();
    expect(await open().matches(file)).toBe(false);
    expect(await open().restore(file)).toEqual({ restored: false, status: "missing" });
    expect(readFileSync(file, "utf8")).toBe("mine");
  });

  it("forgets everything after clear", async () => {
    const { open } = workspace();
    await open().save({ content: "x" }, passed());
    await open().clear();
    expect(await open().load()).toEqual({ status: "missing" });
  });
});

describe("damaged files", () => {
  /** Two kept candidates, `first` and `second`, and the paths of what holds them. */
  async function two() {
    const place = workspace();
    const checkpoint = place.open();
    await checkpoint.save({ content: "first" }, passed());
    await checkpoint.save({ content: "second" }, passed());
    const at = (name: string): string => path.join(checkpoint.directory, name);
    return {
      ...place,
      checkpoint,
      at,
      newest: at(`${sha256("second")}.bin`),
      older: at(`${sha256("first")}.bin`),
    };
  }

  it.each([
    [
      "an artifact with other bytes",
      (kept: { newest: string }) => writeFileSync(kept.newest, "sEcond"),
      /SHA-256/u,
    ],
    [
      "an artifact that was cut",
      (kept: { newest: string }) => writeFileSync(kept.newest, "sec"),
      /SHA-256/u,
    ],
    [
      "an artifact that grew",
      (kept: { newest: string }) => writeFileSync(kept.newest, "second and more"),
      /size/u,
    ],
    ["a missing artifact", (kept: { newest: string }) => rmSync(kept.newest), /missing/u],
    [
      "a record that was cut",
      (kept: { at: (name: string) => string }) =>
        writeFileSync(kept.at("current.json"), '{"protocol":'),
      /damaged/u,
    ],
    [
      "a record with a wrong field",
      (kept: { at: (name: string) => string }) =>
        writeFileSync(
          kept.at("current.json"),
          JSON.stringify({
            protocol: OMEGA_VERIFIED_CANDIDATE_PROTOCOL,
            name: "candidate",
            sha256: "../../x",
            sequence: 2,
          }),
        ),
      /damaged/u,
    ],
    [
      "a record that is no object",
      (kept: { at: (name: string) => string }) => writeFileSync(kept.at("current.json"), "null"),
      /damaged/u,
    ],
    [
      "a record without its check",
      (kept: { at: (name: string) => string }) =>
        writeFileSync(
          kept.at("current.json"),
          JSON.stringify({
            protocol: OMEGA_VERIFIED_CANDIDATE_PROTOCOL,
            name: "candidate",
            sha256: sha256("second"),
            sequence: 2,
            bytes: 6,
            verifiedAtMs: 1,
            verification: null,
          }),
        ),
      /damaged/u,
    ],
    [
      "a missing record",
      (kept: { at: (name: string) => string }) => rmSync(kept.at("current.json")),
      /missing/u,
    ],
  ] as const)("gives the candidate before it for %s", async (_title, damage, problem) => {
    const kept = await two();
    damage(kept as never);
    const loaded = await kept.checkpoint.load();
    expect(loaded).toMatchObject({
      status: "recovered",
      content: Buffer.from("first"),
      record: { sequence: 1 },
      problem: expect.stringMatching(problem),
    });
    expect(await kept.checkpoint.restore(kept.file)).toMatchObject({
      restored: true,
      status: "recovered",
      problem: expect.stringMatching(problem),
    });
    expect(readFileSync(kept.file, "utf8")).toBe("first");
  });

  it("gives nothing, and does not touch the file, when neither can be read back whole", async () => {
    const kept = await two();
    writeFileSync(kept.newest, "damaged");
    rmSync(kept.older);
    writeFileSync(kept.file, "mine");
    expect(await kept.checkpoint.load()).toEqual({
      status: "corrupt",
      problem: expect.stringMatching(/size/u),
    });
    expect(await kept.checkpoint.restore(kept.file)).toMatchObject({
      restored: false,
      status: "corrupt",
    });
    expect(readFileSync(kept.file, "utf8")).toBe("mine");
  });

  it("keeps the good older candidate when a save follows damage to the newest record", async () => {
    const kept = await two();
    writeFileSync(kept.at("current.json"), "damaged");
    await kept.checkpoint.save({ content: "third" }, passed());
    writeFileSync(kept.at("current.json"), "damaged again");
    expect(await kept.checkpoint.load()).toMatchObject({
      status: "recovered",
      content: Buffer.from("first"),
    });
  });

  it("is not held up by a lock that a killed process left", async () => {
    const kept = await two();
    writeFileSync(
      kept.at(".lock"),
      JSON.stringify({ pid: 2 ** 22 + 1, token: "gone", at: new Date().toISOString() }),
    );
    expect(await kept.checkpoint.load()).toMatchObject({
      status: "ok",
      content: Buffer.from("second"),
    });
    expect(await kept.checkpoint.save({ content: "third" }, passed())).toMatchObject({
      saved: true,
      record: { sequence: 3 },
    });
  });

  it("survives a save that ended after the artifact and before the record", async () => {
    const kept = await two();
    writeFileSync(kept.at(`${sha256("third")}.bin`), "third");
    expect(await kept.checkpoint.load()).toMatchObject({
      status: "ok",
      content: Buffer.from("second"),
    });
    await kept.checkpoint.save({ content: "fourth" }, passed());
    expect(artifacts(kept.checkpoint)).toEqual(
      [sha256("second"), sha256("fourth")].map((name) => `${name}.bin`).sort(),
    );
  });
});

describe("several writers", () => {
  it("numbers saves of one process one after the other, and keeps the best", async () => {
    const { open } = workspace();
    const scores = [3, 9, 1, 7, 5, 9, 2, 8, 4, 6];
    const results = await Promise.all(
      scores.map((score) => open().save({ content: `score ${score}` }, passed(score))),
    );
    const sequences = results
      .flatMap((result) => (result.saved ? [result.record.sequence] : []))
      .sort((a, b) => a - b);
    expect(sequences).toEqual(sequences.map((_, index) => index + 1));
    expect(await open().load()).toMatchObject({
      status: "ok",
      content: Buffer.from("score 9"),
      record: { sequence: sequences.length },
    });
  });

  it("never shows a reader a mix of two candidates", async () => {
    const { open } = workspace();
    const checkpoint = open();
    await checkpoint.save({ content: "0".repeat(1_000) }, passed(0));
    let writing = true;
    const writer = (async () => {
      for (let turn = 1; turn <= 25; turn += 1)
        await open().save({ content: String(turn % 10).repeat(1_000) }, passed(turn));
      writing = false;
    })();
    const seen = [];
    while (writing) seen.push(await checkpoint.load());
    await writer;
    expect(seen.length).toBeGreaterThan(0);
    for (const loaded of seen) {
      if (!("content" in loaded)) throw new Error(`read ${loaded.status}`);
      expect(sha256(loaded.content.toString("utf8"))).toBe(loaded.record.sha256);
    }
  });

  it("holds across processes: no save is lost, and one that is killed breaks nothing", async () => {
    const { stateDir, open } = workspace();
    const module = path.join(
      path.dirname(fileURLToPath(import.meta.url)),
      "verified-candidate-checkpoint.ts",
    );
    const script = `
      const { VerifiedCandidateCheckpoint } = await import(process.argv[1]);
      const checkpoint = new VerifiedCandidateCheckpoint({ stateDir: process.argv[2] });
      const writer = process.argv[3];
      for (let turn = 0; writer === "killed" || turn < 6; turn += 1) {
        await checkpoint.save({ content: (writer + turn + " ").repeat(5000) }, { passed: true, check: "x" });
        if (turn === 0) console.log("saving");
      }
    `;
    const start = (writer: string) =>
      spawn(
        process.execPath,
        ["--import", "tsx", "--input-type=module", "-e", script, module, stateDir, writer],
        { stdio: ["ignore", "pipe", "inherit"] },
      );
    const killed = start("killed");
    const gone = new Promise((resolve) => killed.once("close", resolve));
    await new Promise((resolve) => killed.stdout.once("data", resolve));
    const others = ["a", "b"].map(
      (writer) => new Promise<number | null>((resolve) => start(writer).once("close", resolve)),
    );
    setTimeout(() => killed.kill("SIGKILL"), 150);
    expect(await Promise.all(others)).toEqual([0, 0]);
    await gone;
    const loaded = await open().load();
    expect(loaded.status).toBe("ok");
    if (!("content" in loaded)) throw new Error(loaded.status);
    expect(loaded.record.sequence).toBeGreaterThanOrEqual(13);
    expect(createHash("sha256").update(loaded.content).digest("hex")).toBe(loaded.record.sha256);
  }, 60_000);
});

it("puts its files only below the state directory", async () => {
  const { root, open } = workspace();
  mkdirSync(path.join(root, "work"));
  await open().save({ content: "x" }, passed());
  expect(readdirSync(root).sort()).toEqual(["state", "work"]);
});
