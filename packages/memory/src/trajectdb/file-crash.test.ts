/**
 * Processes that are stopped or killed while they write to a memory in TrajectDB files, or that write to it all the time.
 * What was confirmed is there, what was removed is gone, and the memory can be written again.
 */
import { existsSync, readFileSync } from "node:fs";
import { cp, link, mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, onTestFinished } from "vitest";
import { TrajectDbFile } from "./file.js";
import { filesWith, TEST_KEY, type Writer, type WriterRun, writerOf } from "./file.test-support.js";

let scratch: string;
let writer: Writer;
beforeAll(async () => {
  scratch = await mkdtemp(path.join(tmpdir(), "omega-trajectdb-crash-"));
  writer = writerOf(scratch);
});
afterAll(() => rm(scratch, { recursive: true, force: true }));

const said = (run: WriterRun, what: "ok" | "no") =>
  [...run.output.matchAll(new RegExp(`^${what} (\\S+)`, "gm"))].map((match) => match[1] as string);
const after = async (run: WriterRun) => {
  await run.ended;
  return run;
};
const until = async (is: () => boolean, run: WriterRun) => {
  while (!is()) {
    if (run.child.exitCode !== null) throw new Error(`The process ended early: ${run.output}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};

/** What the memory has to hold after these runs, in this order: each "a" that was confirmed and not removed later. */
function confirmed(...runs: WriterRun[]): string[] {
  const rows = new Set<string>();
  for (const step of runs.flatMap((run) => said(run, "ok")))
    if (step.startsWith("-")) rows.delete(step.slice(1));
    else rows.add(step);
  return [...rows].sort();
}

const rowsIn = async (folder: string) => [
  ...(await TrajectDbFile.open(folder, { key: TEST_KEY })).rows.keys(),
];

// Windows has no SIGSTOP, and SIGKILL ends a process there in another way.
describe.skipIf(process.platform === "win32")("a process that writes to the memory", () => {
  it("is killed after each single step that it does to a file", { timeout: 240_000 }, async () => {
    const [before, plan, next] = [
      ["a0", "a1", "a2"],
      ["c1", "c2", "-c1", "c3", "-"],
      ["z1", "-a2", "z2"],
    ];
    const log = path.join(scratch, "steps");
    await after(writer(path.join(scratch, "whole.tedge"), [...before, ...plan], { STEP_LOG: log }));
    const steps = (await readFile(log, "utf8")).trim().split("\n");
    const first = path.join(scratch, "before.log");
    await after(writer(path.join(scratch, "before.tedge"), before, { STEP_LOG: first }));
    const done = new Set((await readFile(first, "utf8")).trim().split("\n"));
    const points = steps
      .filter((step) => !done.has(step))
      .map((step) => step.split(" ")[0] as string);
    expect(points.length).toBeGreaterThan(40);
    expect(points.filter((point) => point.startsWith("w")).length).toBeGreaterThan(3); // in the engine's thread

    const wrong: string[] = [];
    const killAt = async (point: string) => {
      const folder = path.join(scratch, `kill-${point}.tedge`);
      const killed = await after(writer(folder, [...before, ...plan], { STEP_AT: point }));
      if (killed.child.signalCode !== "SIGKILL") wrong.push(`${point}: was not killed`);
      await rm(`${folder}.lock`, { force: true }); // a dead process's lock lasts 10 s: not waited for here
      const going = await after(writer(folder, next));
      const rows = await rowsIn(folder);
      const [open, removed] = [
        [...before, ...plan][said(killed, "ok").length],
        confirmed(killed, going),
      ];
      const missing = removed.filter((id) => !rows.includes(id) && open !== `-${id}`);
      const back = rows.filter((id) => !removed.includes(id) && id !== open);
      if (
        missing.length + back.length > 0 ||
        said(going, "ok").length !== next.length ||
        going.output.includes("damaged")
      )
        wrong.push(`${point}: missing ${missing}, back ${back}, ${going.output}`);
      const left = await readdir(folder);
      if (
        left.some((name) => name.endsWith(".tmp")) ||
        (await filesWith(folder, "text of a2")).length > 0
      )
        wrong.push(`${point}: left ${left}`);
    };
    const waiting = [...points];
    await Promise.all(
      Array.from({ length: 6 }, async () => {
        for (let point = waiting.shift(); point !== undefined; point = waiting.shift())
          await killAt(point);
      }),
    );
    expect(wrong).toEqual([]);
  });

  /** One process stops inside its last step, the other waits until the lock is 10 s old and goes on; then the first one goes on too. */
  const stopped = async (
    name: string,
    plan: readonly string[],
    where: string,
    other: readonly string[],
    look?: (folder: string) => Promise<void>,
    first?: (folder: string) => Promise<void>,
    env: Readonly<Record<string, string>> = {},
  ) => {
    const folder = path.join(scratch, `stop-${name}.tedge`);
    const start = await after(writer(folder, ["a0", "a1", "a2"]));
    const late = writer(folder, plan, { ...env, STEP_WHAT: where, STEP_SIGNAL: "SIGSTOP" });
    const lock = `${path.basename(folder)}.lock`;
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    expect(late.output).toBe("");
    expect(await readdir(scratch)).toContain(lock);
    await first?.(folder);
    const taker = await after(writer(folder, other));
    expect(said(taker, "ok")).toEqual(other);
    await look?.(folder);
    late.child.kill("SIGCONT");
    await late.ended;
    const last = await after(writer(folder, ["e1", "e2"]));
    const rows = await rowsIn(folder);
    expect(rows).toEqual(expect.arrayContaining(confirmed(start, taker, late, last)));
    expect(late.output + taker.output + last.output).not.toContain("damaged");
    expect((await readdir(folder)).filter((left) => left.endsWith(".tmp"))).toEqual([]);
    return { late, rows, folder };
  };

  it.concurrent("is stopped before its save has a number: it saves again when only other rows came", {
    timeout: 60_000,
  }, async () => {
    const { late, rows } = await stopped("change", ["late"], "sync", ["b1", "b2"]);
    expect(said(late, "ok")).toEqual(["late"]);
    expect(rows.sort()).toEqual(["a0", "a1", "a2", "b1", "b2", "e1", "e2", "late"]);
  });

  it.concurrent("is stopped, and the other one saves the same row: the newer text stays", {
    timeout: 60_000,
  }, async () => {
    const { late, folder } = await stopped("same", ["b1"], "sync", ["b1", "b2", "b1"]);
    expect(late.output).toContain("no b1 TRAJECTDB_SAVE_NOT_CERTAIN");
    expect(await filesWith(folder, "text of b1")).toHaveLength(2);
  });

  it.concurrent("is stopped, and the other one removes that row: it does not come back, and no file has it", {
    timeout: 60_000,
  }, async () => {
    const { late, rows } = await stopped(
      "removed",
      ["secret"],
      "sync",
      ["secret", "-secret"],
      async (folder) => {
        expect(await readdir(folder)).toHaveLength(1);
        expect(await filesWith(folder, "secret")).toEqual([]);
      },
    );
    expect(late.output).toContain("no secret TRAJECTDB_SAVE_NOT_CERTAIN");
    expect(rows).not.toContain("secret");
  });

  it.concurrent("is stopped with its text in a temporary file only: a removal takes that file away", {
    timeout: 60_000,
  }, async () => {
    const { late, rows, folder } = await stopped(
      "temporary",
      ["secret"],
      "sync",
      ["-secret"],
      async (at) => {
        expect(await readdir(at)).toHaveLength(1);
        expect(await filesWith(at, "secret")).toEqual([]);
      },
    );
    expect(late.output).toContain("no secret TRAJECTDB_SAVE_NOT_CERTAIN");
    expect(rows).not.toContain("secret");
    expect(await filesWith(folder, "secret")).toEqual([]);
  });

  it.concurrent("gives its file a number behind a newer full file: it does not say that it was saved", {
    timeout: 60_000,
  }, async () => {
    // The other one removes the temporary file, so it is put back here: as after a removal that failed.
    const kept = path.join(scratch, "kept");
    let name = "";
    const { late, rows, folder } = await stopped(
      "behind",
      ["late"],
      "sync",
      ["b1", "-b1"],
      (at) => link(kept, path.join(at, name)),
      async (at) => {
        name = (await readdir(at)).find((each) => each.endsWith(".tmp")) as string;
        await link(path.join(at, name), kept);
      },
    );
    expect(late.output).toContain("no late TRAJECTDB_SAVE_NOT_CERTAIN");
    expect(rows).not.toContain("late");
    expect(await filesWith(folder, "text of late")).toEqual([]);
  });

  it.concurrent("is stopped before it writes its text: after a removal it writes none", {
    timeout: 60_000,
  }, async () => {
    const { late, folder } = await stopped("empty", ["secret"], "create", ["-secret"]);
    expect(late.output).toContain("no secret TRAJECTDB_SAVE_NOT_CERTAIN");
    expect(await filesWith(folder, "secret")).toEqual([]);
  });

  it.concurrent("is stopped before its temporary file is there, and killed once it goes on: no file has the text that was removed", {
    timeout: 60_000,
  }, async () => {
    const { late, folder } = await stopped(
      "unborn",
      ["secret"],
      "before create",
      ["secret", "-secret"],
      undefined,
      undefined,
      { STEP_THEN: "sync" }, // when the text is in the file
    );
    expect(await filesWith(folder, "secret")).toEqual([]);
    expect(late.output).toContain("no secret TRAJECTDB_SAVE_NOT_CERTAIN");
  });

  it.concurrent.each(["EPERM", "ENOTSUP"])(
    "cannot save where hard links end with %s, says so and leaves nothing",
    { timeout: 60_000 },
    async (code) => {
      const folder = path.join(scratch, `links-${code}.tedge`);
      const run = await after(writer(folder, ["a0"], { STEP_FAIL: `link ${code}` }));
      expect(run.output).toContain("no a0 TRAJECTDB_NO_HARD_LINKS");
      expect(await readdir(folder)).toEqual([]);
    },
  );

  it.concurrent("is stopped just after its save has a number: the save counts", {
    timeout: 60_000,
  }, async () => {
    const { late, rows } = await stopped("linked", ["late"], "link", ["b1", "-b1", "b2"]);
    expect(said(late, "ok")).toEqual(["late"]);
    expect(rows).toContain("late");
  });

  it.concurrent("is stopped in a removal: it removes the row from the newer files too", {
    timeout: 60_000,
  }, async () => {
    const { late, rows, folder } = await stopped("removal", ["-a1"], "sync", ["b1", "-a2", "b2"]);
    expect(said(late, "ok")).toEqual(["-a1"]);
    expect(rows.sort()).toEqual(["a0", "b1", "b2", "e1", "e2"]);
    expect(await filesWith(folder, "text of a1")).toEqual([]);
  });
});

/** Writes one full file after the other, with `count` memories open on the folder, until it is killed. */
const BUSY = `
import { writeSync } from "node:fs";
const [module, folder, count] = process.argv.slice(2);
const { TrajectDbFile } = await import(module);
const removeAllTheTime = async () => {
  const memory = await TrajectDbFile.open(folder, { key: "${TEST_KEY.toString("base64")}" });
  for (;;) {
    await memory.erase([]);
    writeSync(1, "written\\n");
  }
};
await Promise.all(Array.from({ length: Number(count) }, removeAllTheTime));
`;

describe("a process that writes one full file after the other, as a loop that removes rows does", () => {
  it.each(["1", "2"])(
    "leaves room for the saves of another one, with %s memories open on the folder",
    {
      timeout: 120_000,
    },
    async (count) => {
      const own = await mkdtemp(path.join(scratch, "busy-"));
      const entry = new URL("./file.ts", import.meta.url);
      const folder = path.join(own, "busy.tedge");
      const memory = await TrajectDbFile.open(folder, { key: TEST_KEY });
      await memory.put(Array.from({ length: 100 }, (_, n) => [`row ${n}`, "x".repeat(10_000)]));
      const busy = writerOf(own, { entry, script: BUSY })(folder, [count]);
      onTestFinished(() => void busy.child.kill("SIGKILL"));
      const written = () => busy.output.split("written").length - 1;
      const waited: number[] = []; // for how many full files, by save
      for (let n = 0, before = 0; n < 10; n += 1) {
        await until(() => written() > before, busy);
        before = written();
        await memory.put([[`save ${n}`, "text"]]);
        waited.push(written() - before);
      }
      expect(waited.filter((files) => files > 5)).toEqual([]);
    },
  );
});

describe.skipIf(process.platform === "win32")(
  "a process that has the memory open while its folder is replaced",
  () => {
    const names = async (folder: string) => (await rowsIn(folder)).sort();
    /** A folder with the files of `plan`, and beside it a copy from after the first two. */
    const withBackup = async (name: string, plan: readonly string[]) => {
      const [folder, backup] = [
        path.join(scratch, `${name}.tedge`),
        path.join(scratch, `${name}.backup`),
      ];
      await after(writer(folder, plan.slice(0, 2)));
      await cp(folder, backup, { recursive: true });
      await after(writer(folder, plan.slice(2)));
      const restore = async () => {
        await rm(folder, { recursive: true });
        await rename(backup, folder);
      };
      return { folder, restore };
    };

    it.each([
      ["removed", ["b0", "b1", "b2"], ["b0", "b1", "b2"]],
      ["restored", ["b2"], ["a0", "b2"]],
    ])(
      "keeps what another one saved since the folder was %s, and brings nothing back",
      { timeout: 30_000 },
      async (what, other, expected) => {
        const { folder, restore } = await withBackup(what, ["a0", "a1"]);
        const go = path.join(scratch, `${what}.go`);
        const open = writer(folder, ["a2", "?" + go, "-a1"]); // its last file is number 3, as that of the other one
        await until(() => said(open, "ok").length === 1, open);
        if (what === "removed") await rm(folder, { recursive: true });
        else await restore();
        expect(said(await after(writer(folder, other)), "ok")).toEqual(other);
        await writeFile(go, "");
        expect(said(await after(open), "ok")).toEqual(["a2", "-a1"]);
        expect(await names(folder)).toEqual(expected);
        expect(open.output).not.toContain("damaged");
      },
    );

    const stopAt = async (
      folder: string,
      plan: readonly string[],
      step: string,
      env: Record<string, string>,
    ) => {
      const log = `${folder}.log`;
      const run = writer(folder, plan, { ...env, STEP_SIGNAL: "SIGSTOP", STEP_LOG: log });
      await until(() => existsSync(log) && readFileSync(log, "utf8").includes(step), run);
      return run;
    };

    it("does not read some files of the one and some of the other", {
      timeout: 30_000,
    }, async () => {
      const { folder, restore } = await withBackup("reading", ["a0", "a1", "a2", "a3"]);
      const reader = await stopAt(folder, ["-"], "3 open", { STEP_AT: "3" });
      await restore();
      await after(writer(folder, ["b2", "b3"]));
      reader.child.kill("SIGCONT");
      expect(said(await after(reader), "ok")).toEqual(["-"]);
      expect(await names(folder)).toEqual(["a0", "a1", "b2", "b3"]);
    });

    it("removes the row from the new files too, and none of these files, when that happens in a removal", {
      timeout: 30_000,
    }, async () => {
      const folder = path.join(scratch, "removing.tedge");
      await after(writer(folder, ["a0", "a1", "a2"]));
      const late = await stopAt(folder, ["-a1"], " link", { STEP_WHAT: "link" }); // its full file is there, the older ones too
      await rename(folder, `${folder}.away`);
      await rm(`${folder}.lock`);
      await after(writer(folder, ["b0", "a1"]));
      late.child.kill("SIGCONT");
      expect(said(await after(late), "ok")).toEqual(["-a1"]);
      expect(await names(folder)).toEqual(["b0"]);
      expect(await filesWith(folder, "text of a1")).toEqual([]);
    });

    it("writes no text into a temporary file once a removal has its full file, also while the older files are there", {
      timeout: 30_000,
    }, async () => {
      const folder = path.join(scratch, "half.tedge");
      await after(writer(folder, ["a0", "a1", "a2"]));
      const env = { STEP_WHAT: "before create", STEP_THEN: "sync" }; // killed when a text is in the file
      const late = await stopAt(folder, ["secret"], "before create", env);
      await rm(`${folder}.lock`); // of the process that is stopped: not waited for here
      await after(writer(folder, ["-a1"], { STEP_WHAT: "link" })); // killed before it removes a file
      await rm(`${folder}.lock`);
      expect(await readdir(folder)).toContain("000000000003");
      late.child.kill("SIGCONT");
      await after(late);
      expect(await filesWith(folder, "secret")).toEqual([]);
      expect(late.output).toContain("no secret TRAJECTDB_SAVE_NOT_CERTAIN");
    });

    it("does not save in the folder that was moved away", { timeout: 30_000 }, async () => {
      const folder = path.join(scratch, "moved.tedge");
      await after(writer(folder, ["a0", "a1", "a2"]));
      const late = await stopAt(folder, ["late"], "before create", { STEP_WHAT: "before create" });
      await rename(folder, `${folder}.away`);
      await rm(`${folder}.lock`); // of the process that is stopped: not waited for here
      await after(writer(folder, ["b0", "b1", "b2"]));
      late.child.kill("SIGCONT");
      expect(said(await after(late), "ok")).toEqual(["late"]);
      expect(await names(folder)).toEqual(["b0", "b1", "b2", "late"]);
    });
  },
);
