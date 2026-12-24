/**
 * A member's change that its merge left out stays named, with the member and the file, and keeps the run from
 * `completed`, whatever a later member does to that path: only the path holding exactly the left-out version at the end
 * settles it. The same holds with three members in a wave, over several waves, and in a run that resumes this one and
 * reuses the subtask. Fake executors and real temporary directories.
 */
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createMockDecompositionProvider,
  runSociety,
  type SocietyCandidate,
  type SocietyRunResult,
  type SocietyRuntimeOptions,
} from "./society-runtime.js";
import { createMockEmergenceProvider } from "./testing/mock-emergence.js";

const CANDIDATES: readonly SocietyCandidate[] = [
  {
    id: "agent-alpha",
    name: "Alpha",
    capabilities: "research gather information explore planning",
  },
  { id: "agent-beta", name: "Beta", capabilities: "implement write code build execute" },
  { id: "agent-gamma", name: "Gamma", capabilities: "test verify validate critic review" },
];
const ROLES = [
  { name: "researcher", description: "research planning", required: true },
  { name: "implementer", description: "implement write code", required: true },
  { name: "critic", description: "test verify validate", required: true },
];
const made: string[] = [];
const temporary = (): string => {
  const directory = mkdtempSync(join(tmpdir(), "soc-left-out-"));
  made.push(directory);
  return directory;
};
afterEach(() => {
  for (const directory of made.splice(0)) rmSync(directory, { recursive: true, force: true });
});

type Work = (directory: string) => void;
/** Parts by name: what each does, and the ones it comes after. Parts that come after the same ones run at the same time. */
type Parts = Readonly<Record<string, { readonly after?: readonly string[]; readonly does?: Work }>>;
interface Resume {
  readonly queueFilePath: string;
  readonly resume?: boolean;
  readonly stopIn?: string;
  readonly width?: number;
}

async function society(
  task: string,
  parts: Parts,
  durable?: Resume,
): Promise<{ readonly result: SocietyRunResult; readonly ran: string[] }> {
  const ran: string[] = [];
  const stop = new AbortController();
  const waiting = new Map<string, { left: number; open: () => void; opened: Promise<void> }>();
  for (const [, { after = [] }] of Object.entries(parts)) {
    const key = after.join();
    const gate = waiting.get(key);
    if (gate !== undefined) gate.left += 1;
    else {
      let open = (): void => undefined;
      const opened = new Promise<void>((done) => {
        open = done;
      });
      waiting.set(key, { left: 1, open, opened });
    }
  }
  const options: SocietyRuntimeOptions = {
    roles: ROLES,
    emergenceProvider: createMockEmergenceProvider(),
    decompositionProvider: createMockDecompositionProvider(
      Object.entries(parts).map(([id, { after = [] }]) => ({
        id,
        objective: `Do ${id}`,
        role: "implement",
        dependsOn: [...after],
        successCriterion: `${id} is done`,
      })),
    ),
    checkQuotedCriteria: false,
    termination: {
      maxRounds: 10,
      maxMessages: 200,
      maxWallClockMs: 60_000,
      maxStallRounds: 3,
      perSubtaskMs: 15_000,
    },
    maxConcurrentSubtasks: durable?.width ?? 3,
    workDirectory: task,
    signal: stop.signal,
    durableDispatch:
      durable === undefined
        ? { inMemory: true }
        : { queueFilePath: durable.queueFilePath, resume: durable.resume === true },
    workerExecutor: async ({ subtaskId, context }) => {
      ran.push(subtaskId);
      const gate = waiting.get((parts[subtaskId]!.after ?? []).join())!;
      gate.left -= 1;
      if (gate.left <= 0 || durable?.resume === true) gate.open();
      await gate.opened;
      parts[subtaskId]!.does?.(context.workDirectory!);
      if (subtaskId === durable?.stopIn) stop.abort();
      return `did ${subtaskId}`;
    },
  };
  return {
    result: await runSociety("Do the parts", CANDIDATES, { societyId: "left-out" }, options),
    ran,
  };
}

const file = "where.txt";
/** A file that holds the path of its member's copy is not merged. */
let version = "";
const leavesOut: Work = (directory) => {
  version = `${existsSync(join(directory, file)) ? readFileSync(join(directory, file), "utf8") : ""}work in ${directory}\n`;
  rmSync(join(directory, file), { force: true });
  writeFileSync(join(directory, file), version);
};
const other: Work = (directory) => writeFileSync(join(directory, "other.txt"), "other\n");
const missingFrom = (result: SocietyRunResult): string[] =>
  (result.workDirectory?.merges ?? []).flatMap((merge) =>
    (merge.failed ?? [])
      .filter((failure) => failure.arrivedLater !== true)
      .map((failure) => `${failure.path} ${merge.subtaskId}`),
  );

/** Every named part's change is missing: the status, the answer and the merge records say so, with the member. */
function expectMissing(result: SocietyRunResult, ...parts: readonly string[]): void {
  expect(missingFrom(result).sort()).toEqual(parts.map((part) => `${file} ${part}`).sort());
  for (const part of parts) {
    const member = result.workDirectory!.merges.find(
      (merge) => merge.subtaskId === part && merge.failed !== undefined,
    )!.memberId;
    expect(result.finalAnswer).toContain(
      `- ${file} from ${member} (${part}): it holds the path of the member's copy`,
    );
  }
  expect(result.status).toBe("partial");
}

/** What a later member does to the path. It sees the version from before the change that was left out. */
const LATER: readonly (readonly [string, Work])[] = [
  ["does nothing to it", () => undefined],
  ["adds a line", (directory) => writeFileSync(join(directory, file), "a line\n", { flag: "a" })],
  ["writes it anew", (directory) => writeFileSync(join(directory, file), "all new\n")],
  [
    "writes the same content again",
    (directory) =>
      writeFileSync(
        join(directory, file),
        existsSync(join(directory, file)) ? readFileSync(join(directory, file)) : "",
      ),
  ],
  [
    "changes its mode",
    (directory) => {
      if (!existsSync(join(directory, file))) writeFileSync(join(directory, file), "");
      chmodSync(join(directory, file), 0o755);
    },
  ],
  ["deletes it", (directory) => rmSync(join(directory, file), { force: true })],
  [
    "renames it",
    (directory) => {
      if (existsSync(join(directory, file)))
        renameSync(join(directory, file), join(directory, "moved.txt"));
      else other(directory);
    },
  ],
  [
    "puts a link there",
    (directory) => {
      rmSync(join(directory, file), { force: true });
      symlinkSync("other.txt", join(directory, file));
    },
  ],
];
const ROUNDS: readonly (readonly [string, (later: Work) => Parts, readonly string[]])[] = [
  [
    "alone in the next wave",
    (later) => ({
      a: { does: leavesOut },
      b: { does: other },
      c: { after: ["a", "b"], does: later },
    }),
    ["a"],
  ],
  [
    "in its own copy in the next wave",
    (later) => ({
      a: { does: leavesOut },
      b: { does: other },
      c: { after: ["a", "b"], does: later },
      d: { after: ["a", "b"] },
    }),
    ["a"],
  ],
  [
    "after three members worked at once",
    (later) => ({
      a: { does: leavesOut },
      b: { does: other },
      e: { does: (directory) => writeFileSync(join(directory, "e.txt"), "e") },
      c: { after: ["a", "b", "e"], does: later },
    }),
    ["a"],
  ],
  [
    "two waves later",
    (later) => ({
      a: { does: leavesOut },
      b: { does: other },
      c: { after: ["a", "b"] },
      d: { after: ["a", "b"] },
      f: { after: ["c", "d"], does: later },
      g: { after: ["c", "d"] },
    }),
    ["a"],
  ],
  [
    "before another change is left out",
    (later) => ({
      a: { does: leavesOut },
      b: { does: other },
      c: { after: ["a", "b"], does: later },
      d: { after: ["a", "b"] },
      f: { after: ["c", "d"], does: leavesOut },
      g: { after: ["c", "d"] },
    }),
    ["a", "f"],
  ],
];

describe("a member's change that was left out of its merge", () => {
  describe.each([
    ["a file of the project", true],
    ["a new file", false],
  ] as const)("%s", (_what, there) => {
    const start = (): string => {
      const task = temporary();
      if (there) writeFileSync(join(task, file), "from before\n");
      return task;
    };
    it.each(
      LATER.flatMap(([how, later]) =>
        ROUNDS.map(([when, parts, missing]) => ({ how, when, parts: parts(later), missing })),
      ),
    )("stays named when a later member $how, $when", async ({ parts, missing }) => {
      expectMissing((await society(start(), parts)).result, ...missing);
    });
    it.each(LATER)(
      "stays named in a run that resumes this one, when a later member %s",
      async (_how, later) => {
        const task = start();
        const queueFilePath = join(temporary(), "queue.jsonl");
        const parts: Parts = {
          a: { does: leavesOut },
          b: { does: other },
          c: { after: ["a", "b"], does: later },
          d: { after: ["c"] },
        };
        await expect(society(task, parts, { queueFilePath, stopIn: "d" })).rejects.toThrow();
        const resumed = await society(task, parts, { queueFilePath, resume: true });
        expect(resumed.ran).toEqual(["d"]);
        expectMissing(resumed.result, "a");
        const again = await society(task, parts, { queueFilePath, resume: true });
        expect(again.ran).toEqual([]);
        expectMissing(again.result, "a");
      },
    );
  });

  it("is settled once the path holds exactly the version that was left out", async () => {
    const task = temporary();
    const queueFilePath = join(temporary(), "queue.jsonl");
    const parts: Parts = {
      a: { does: leavesOut },
      b: { does: other },
      c: { after: ["a", "b"], does: (directory) => writeFileSync(join(directory, file), version) },
    };
    const { result } = await society(task, parts, { queueFilePath });
    expect(readFileSync(join(task, file), "utf8")).toBe(version);
    expect(missingFrom(result)).toEqual([]);
    expect(result.workDirectory?.merges.flatMap((merge) => merge.failed ?? [])).toEqual([
      expect.objectContaining({ path: file, arrivedLater: true }),
    ]);
    expect(result.finalAnswer).not.toContain("Not merged into the work directory");
    expect(result.status).toBe("completed");
    expect(existsSync(`${queueFilePath}.unmerged.json`)).toBe(false);
  });

  it("a conflict stays open when a later member changes the path, and in a run that resumes this one", async () => {
    const task = temporary();
    const queueFilePath = join(temporary(), "queue.jsonl");
    const says =
      (text: string): Work =>
      (directory) =>
        writeFileSync(join(directory, file), text);
    const parts: Parts = {
      a: { does: says("a\n") },
      b: { does: says("b\n") },
      c: { after: ["a", "b"], does: says("c\n") },
    };
    const first = (await society(task, parts, { queueFilePath })).result;
    const resumed = await society(task, parts, { queueFilePath, resume: true });
    expect(resumed.ran).toEqual([]);
    for (const result of [first, resumed.result]) {
      expect(
        result.workDirectory?.conflicts.map((conflict) => [
          conflict.path,
          conflict.members.map((member) => member.subtaskId),
        ]),
      ).toEqual([[file, ["a", "b"]]]);
      expect(result.finalAnswer).toMatch(
        /- where\.txt: \S+ \(a\) and \S+ \(b\) changed it differently/u,
      );
      expect(result.status).toBe("partial");
    }
  });

  it("a run that ends before its copies are merged says so when it is resumed", async () => {
    const task = temporary();
    const queueFilePath = join(temporary(), "queue.jsonl");
    const parts: Parts = { a: { does: other }, b: {}, c: { after: ["a", "b"] } };
    let kept = "";
    await society(
      task,
      {
        ...parts,
        a: {
          does: (directory) => {
            other(directory);
            kept = readFileSync(`${queueFilePath}.unmerged.json`, "utf8");
          },
        },
      },
      { queueFilePath },
    );
    // The record as it was while the first wave ran: the process died there.
    writeFileSync(`${queueFilePath}.unmerged.json`, kept);
    const { result } = await society(task, parts, { queueFilePath, resume: true });
    expect(result.finalAnswer).toMatch(
      /\(a\).*the run ended before it recorded the merge of this copy/u,
    );
    expect(result.status).toBe("partial");
  });

  it.each(["{", '{"version":2}', '{"version":1,"merges":[{}],"conflicts":[]}'])(
    "a resume does not say all is there when the record cannot be read: %s",
    async (text) => {
      const task = temporary();
      const queueFilePath = join(temporary(), "queue.jsonl");
      const parts: Parts = { a: { does: other }, b: {} };
      expect((await society(task, parts, { queueFilePath })).result.status).toBe("completed");
      writeFileSync(`${queueFilePath}.unmerged.json`, text);
      const { result } = await society(task, parts, { queueFilePath, resume: true });
      expect(result.finalAnswer).toContain("could not be read, so changes of it may be missing");
      expect(result.durableDispatch?.errors.join()).toContain("left-out record");
      expect(result.status).toBe("partial");
      // It stays as it is, so a later resume does not take it for "nothing is missing".
      expect(readFileSync(`${queueFilePath}.unmerged.json`, "utf8")).toBe(text);
      expect((await society(task, parts, { queueFilePath, resume: true })).result.status).toBe(
        "partial",
      );
    },
  );

  /** A run in which `at` fails, and a run that resumes it and dies while `at` works again: the record stays as it is then. */
  async function dieWhileResumed(
    parts: Parts,
    at: string,
    width?: number,
  ): Promise<{ readonly task: string; readonly parts: Parts; readonly queueFilePath: string }> {
    const task = temporary();
    const queueFilePath = join(temporary(), "queue.jsonl");
    const record = `${queueFilePath}.unmerged.json`;
    let kept: string | undefined;
    const watched: Parts = {
      ...parts,
      [at]: {
        ...parts[at],
        does: () => {
          kept = existsSync(record) ? readFileSync(record, "utf8") : undefined;
          throw new Error("this part fails");
        },
      },
    };
    expect((await society(task, watched, { queueFilePath })).result.status).not.toBe("completed");
    const resumed = await society(task, watched, {
      queueFilePath,
      resume: true,
      ...(width === undefined ? {} : { width }),
    });
    expect(new Set(resumed.ran)).toEqual(new Set([at]));
    if (kept === undefined) rmSync(record, { force: true });
    else writeFileSync(record, kept);
    return { task, parts, queueFilePath };
  }
  it("a run that dies while it resumes does not make a merged part look lost", async () => {
    const { task, parts, queueFilePath } = await dieWhileResumed(
      {
        a: { does: (directory) => writeFileSync(join(directory, "a.txt"), "a\n") },
        b: { does: other },
        c: {},
      },
      "c",
    );
    const { result, ran } = await society(task, parts, { queueFilePath, resume: true });
    expect(ran).toEqual(["c"]);
    expect(existsSync(join(task, "a.txt"))).toBe(true);
    expect(missingFrom(result)).toEqual([]);
    expect(result.finalAnswer).not.toMatch(/nothing from \S+ \((?:a|b)\)/u);
  });
  it("a run that dies while it resumes keeps what the parts it reused had left out", async () => {
    const after = ["a", "b", "e"];
    // With two at a time, `e` is reused in a wave of its own before `c` and `d` get their copies.
    const { task, parts, queueFilePath } = await dieWhileResumed(
      { a: { does: other }, b: {}, e: { does: leavesOut }, c: { after }, d: { after } },
      "c",
      2,
    );
    const { result } = await society(task, parts, { queueFilePath, resume: true, width: 2 });
    expectMissing(result, "e");
  });
  it("a subtask that runs again in a resumed run no longer counts what it left out before", async () => {
    const task = temporary();
    const queueFilePath = join(temporary(), "queue.jsonl");
    const parts: Parts = { a: { does: leavesOut }, b: { does: other } };
    expectMissing((await society(task, parts, { queueFilePath })).result, "a");
    // Its queue file is gone, so both parts run again; the record of the run before is still there.
    rmSync(queueFilePath);
    const { result, ran } = await society(
      task,
      { ...parts, a: { does: (directory) => writeFileSync(join(directory, file), "good\n") } },
      { queueFilePath, resume: true },
    );
    expect(ran.sort()).toEqual(["a", "b"]);
    expect(missingFrom(result)).toEqual([]);
    expect(result.status).toBe("completed");
    expect(existsSync(`${queueFilePath}.unmerged.json`)).toBe(false);
  });
});
