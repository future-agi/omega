import {
  appendFileSync,
  chmodSync,
  closeSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { trajectoryWorkspace } from "./trajectdb-bridge.js";
import { deletedTurnIds, markChatDeleted } from "./deleted-chat-turns.js";
import {
  eraseTurnRecords,
  findUserTrajectories,
  replaceOpenFile,
  TrajectoryFileError,
} from "./trajectory-erasure.js";

/** What happens directly before a step, once. */
const before = vi.hoisted(
  (): { link?: () => void; append?: () => void; remove?: () => void } => ({}),
);
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  const step = (name: keyof typeof before): void => {
    const work = before[name];
    delete before[name];
    work?.();
  };
  return {
    ...fs,
    linkSync: (...args: Parameters<typeof fs.linkSync>) => {
      step("link");
      fs.linkSync(...args);
    },
    appendFileSync: (...args: Parameters<typeof fs.appendFileSync>) => {
      step("append");
      fs.appendFileSync(...args);
    },
    rmSync: (...args: Parameters<typeof fs.rmSync>) => {
      step("remove");
      fs.rmSync(...args);
    },
  };
});

let folder = "";
let file = "";
let open = 0;
beforeEach(() => {
  folder = mkdtempSync(path.join(tmpdir(), "omega-replace-open-"));
  file = path.join(folder, "rows.jsonl");
  writeFileSync(file, "goes\nstays\n");
  open = openSync(file, "r");
});
afterEach(() => {
  for (const name of ["link", "append", "remove"] as const) delete before[name];
  closeSync(open);
  rmSync(folder, { recursive: true, force: true });
});
const fails = (code: string) => (): void => {
  throw Object.assign(new Error(code), { code });
};
/** The file that the error of a replacement names. */
const named = (): string => {
  try {
    replaceOpenFile(file, "stays\n", "win32");
  } catch (error) {
    if (error instanceof TrajectoryFileError) return error.file;
    throw error;
  }
  throw new Error("nothing was refused");
};

describe("replacing a trajectory file that is held open", () => {
  // On Windows itself the first case is the real one; elsewhere "win32" runs its way of doing it.
  it.each([process.platform, "win32"] as const)(
    "leaves only the new text, and the old one readable through the open handle: %s",
    (platform) => {
      replaceOpenFile(file, "stays\n", platform);
      expect(readFileSync(file, "utf8")).toBe("stays\n");
      expect(readdirSync(folder)).toEqual(["rows.jsonl"]);
      expect(readFileSync(open, "utf8")).toBe("goes\nstays\n");
    },
  );

  it("adds the new text to a file that another chat makes while the old one is aside", () => {
    before.link = () => appendFileSync(file, "theirs\n");
    replaceOpenFile(file, "stays\n", "win32");
    expect(readFileSync(file, "utf8")).toBe("theirs\nstays\n");
    expect(readdirSync(folder)).toEqual(["rows.jsonl"]);
  });

  it("adds the new text where the disk has no links", () => {
    before.link = fails("ENOTSUP");
    replaceOpenFile(file, "stays\n", "win32");
    expect(readFileSync(file, "utf8")).toBe("stays\n");
    expect(readdirSync(folder)).toEqual(["rows.jsonl"]);
  });

  it("keeps the rows of both, and names the old file, when the new text cannot be added", () => {
    before.link = () => {
      writeFileSync(file, "theirs\n");
      before.append = fails("ENOSPC");
    };
    const old = named();
    expect(readFileSync(old, "utf8")).toBe("goes\nstays\n");
    expect(readFileSync(file, "utf8")).toBe("theirs\n");
  });

  it("names the old file when it cannot be removed", () => {
    before.remove = fails("EBUSY");
    expect(readFileSync(named(), "utf8")).toBe("goes\nstays\n");
    expect(readFileSync(file, "utf8")).toBe("stays\n");
  });

  it("changes nothing when the new text cannot be written first", () => {
    const long = path.join(folder, `${"r".repeat(230)}.jsonl`); // no room in the name for a file beside it
    writeFileSync(long, "goes\nstays\n");
    expect(() => replaceOpenFile(long, "stays\n", "win32")).toThrow();
    expect(readFileSync(long, "utf8")).toBe("goes\nstays\n");
    expect(readdirSync(folder)).toHaveLength(2);
  });
});

describe("erasing past turns after a replacement that did not end", () => {
  const LEFT = ".0f8fad5b-d9cb-469f-a165-70867728950e.old";
  const row = (sessionId: string): string =>
    `${JSON.stringify({ goal: `turn of ${sessionId}`, sessionId, workspace: trajectoryWorkspace(folder) })}\n`;
  const goes = "goes",
    stays = "stays";
  const erase = (
    names: readonly string[],
    options: { all?: boolean; file?: string; otherSessions?: ReadonlySet<string> } = {},
  ) =>
    eraseTurnRecords(names, {
      file,
      workspaceRoot: folder,
      userId: undefined,
      projectId: "shop",
      env: { ...process.env, OMEGA_HOME: path.join(folder, "home"), OMEGA_STATE_DIR: undefined },
      otherSessions: new Set(),
      ...options,
    });
  /** The files with rows, and the sessions of their rows. */
  const files = (at = folder): Record<string, string[]> =>
    Object.fromEntries(
      readdirSync(at)
        .filter((name) => name.includes("rows.jsonl"))
        .map((name) => [
          name,
          readFileSync(path.join(at, name), "utf8")
            .split("\n")
            .filter((line) => line !== "")
            .map((line) => (JSON.parse(line) as { sessionId: string }).sessionId),
        ]),
    );
  const old = `rows.jsonl${LEFT}`,
    next = `${old}.new`;
  const put = (name: string, ...sessions: string[]): void =>
    writeFileSync(path.join(folder, name), sessions.map(row).join(""));

  /** The files at each point where the replacement can end early, as they are then. */
  const STOPS: readonly [string, () => void, Record<string, string[]>][] = [
    [
      "before the old file is moved",
      () => {
        put("rows.jsonl", goes, stays);
        put(next, stays);
      },
      { "rows.jsonl": [stays], [next]: [stays] },
    ],
    [
      "before the new text has the name",
      () => {
        put(old, goes, stays);
        put(next, stays);
        rmSync(file);
      },
      { [old]: [stays], [next]: [stays] },
    ],
    [
      "before the second name of the new text is removed",
      () => {
        put(old, goes, stays);
        put(next, stays);
        rmSync(file);
        linkSync(path.join(folder, next), file);
      },
      { "rows.jsonl": [stays], [next]: [stays] },
    ],
    [
      "before the old file is removed",
      () => {
        put(old, goes, stays);
        put("rows.jsonl", stays);
      },
      { "rows.jsonl": [stays] },
    ],
  ];
  it.each(STOPS)("takes the rows it finds, each counted once: %s", (_, stop, after) => {
    closeSync(open);
    stop();
    open = openSync(path.join(folder, readdirSync(folder)[0]!), "r");
    expect(erase([goes])).toEqual({ turnRecordsErased: 1 });
    expect(files()).toEqual(after);
    expect(erase([goes])).toEqual({ turnRecordsErased: 0 });
    expect(erase([stays])).toEqual({ turnRecordsErased: 1 });
    expect(files()).toEqual({});
  });

  it("knows the names that a replacement gives", () => {
    put("rows.jsonl", goes, stays);
    before.link = () => {
      before.append = fails("ENOSPC");
      throw new Error("no links here");
    };
    expect(() => replaceOpenFile(file, row(stays), "win32")).toThrow(TrajectoryFileError);
    expect(Object.keys(files()).map((name) => name.replace(/[0-9a-f-]{36}/u, "*"))).toEqual([
      "rows.jsonl.*.old",
      "rows.jsonl.*.old.new",
    ]);
    expect(erase([goes])).toEqual({ turnRecordsErased: 1 });
    expect(Object.values(files())).toEqual([[stays], [stays]]);
  });

  it("names a leftover it cannot remove, takes the rest, and finds it again later", () => {
    put(old, goes, stays);
    put("rows.jsonl", stays);
    const users = path.join(folder, "home", "trajectories");
    mkdirSync(users, { recursive: true });
    writeFileSync(path.join(users, "trajectories.jsonl"), row(goes));
    before.remove = fails("EBUSY");
    expect(erase([goes])).toEqual({
      turnRecordsErased: 1,
      turnRecordsKept: "EBUSY",
      turnRecordsKeptIn: [path.join(folder, old)],
    });
    expect(readdirSync(users)).toEqual([]);
    expect(files()).toEqual({ [old]: [goes, stays], "rows.jsonl": [stays] });
    expect(erase([], { all: true })).toEqual({ turnRecordsErased: 1 });
    expect(files()).toEqual({ "rows.jsonl": [stays] });
  });

  const damaged = (lines: number[], mayBeErased?: number[]) => ({
    ...(mayBeErased === undefined
      ? {}
      : { turnRecordsKept: "damaged line", turnRecordsKeptIn: [file] }),
    turnRecordsDamaged: [
      {
        file,
        code: "damaged line",
        lines,
        ...(mayBeErased === undefined ? {} : { mayBeErased }),
      },
    ],
  });
  it("names the damaged lines by their numbers after the erase, and takes the rows around them", () => {
    const cut = row(goes).slice(0, -9),
      nobodys = '{"goal":"the end of this line is lo';
    writeFileSync(file, `${row(goes)}${row(stays)}${cut}\n${nobodys}\n`);
    expect(erase([goes])).toEqual({ turnRecordsErased: 1, ...damaged([2, 3], [2]) });
    expect(readFileSync(file, "utf8")).toBe(`${row(stays)}${cut}\n${nobodys}\n`);
    expect(erase([goes])).toEqual({ turnRecordsErased: 0, ...damaged([2, 3], [2]) });
    expect(erase([stays])).toEqual({ turnRecordsErased: 1, ...damaged([1, 2]) });
    writeFileSync(file, `${row(stays)}\n${cut}`); // the last line, and nobody ends it
    expect(erase([goes])).toEqual({ turnRecordsErased: 0, ...damaged([3], [3]) });
    put("rows.jsonl", stays);
    expect(erase([], { all: true })).toEqual({ turnRecordsErased: 0 });
  });

  it.each([
    ["the chat", '{"sessionId":"goes","goal":"lo', true],
    ["the chat, in a second row on the line", '{"goal":"lo{"sessionId":"goes","goal":"x"}', true],
    ["the chat in another folder", '{"workspace":"/other","sessionId":"goes","goal":"lo', false],
    ["the chat of a user", '{"sessionId":"goes","userId":"dana","goal":"lo', false],
    ["a chat with a longer name", '{"sessionId":"goes-2","goal":"lo', false],
    ["the chat in the words of a turn", '{"goal":"a \\"sessionId\\":\\"goes\\" and lo', false],
    ["half of a name", '{"goal":"x","sessionId":"goe', false],
  ])("a damaged line can be of the erased chat when it names %s: %s, %s", (_, line, isErased) => {
    writeFileSync(file, `${line}\n`);
    expect(erase([goes])).toEqual({
      turnRecordsErased: 0,
      ...(isErased ? damaged([1], [1]) : damaged([1])),
    });
  });

  it.skipIf(process.platform === "win32")(
    "does not read a link to something that is no file",
    () => {
      rmSync(file);
      symlinkSync("/dev/null", file); // read, it would be empty and nothing would be named; /dev/zero would never end
      expect(erase([goes])).toEqual({
        turnRecordsErased: 0,
        turnRecordsKept: "not a file",
        turnRecordsKeptIn: ["/dev/null"],
      });
    },
  );

  describe("the line that marks a deleted chat", () => {
    const mark = (sessionId: string): void =>
      markChatDeleted([file], { sessionId, workspace: trajectoryWorkspace(folder) });
    const text = (): string => readFileSync(file, "utf8");

    it("goes with the turns of the chat, is not counted, and stays for another chat", () => {
      put("rows.jsonl", goes, stays);
      mark(goes);
      mark(stays);
      expect(erase([goes])).toEqual({ turnRecordsErased: 1 });
      expect(text()).not.toContain(goes);
      expect(text().split("\n")).toHaveLength(3);
      expect(erase([stays])).toEqual({ turnRecordsErased: 1 });
      expect(files()).toEqual({});
    });

    it("goes when it is all that is left of the chat, also from a leftover", () => {
      put("rows.jsonl", goes, stays);
      mark(goes);
      const [, , alone] = text().split("\n");
      for (const name of ["rows.jsonl", old]) {
        put("rows.jsonl", stays);
        writeFileSync(path.join(folder, name), `${row(stays)}${alone}\n`);
        expect(erase([goes])).toEqual({ turnRecordsErased: 0 });
        expect(files()).toEqual({ "rows.jsonl": [stays] });
      }
    });

    it("stays while a turn of the chat does", () => {
      const id = "trj-1";
      writeFileSync(file, `${JSON.stringify({ ...(JSON.parse(row(goes)) as object), id })}\n`);
      mark(goes);
      const marked = text();
      // Another project of this folder has a chat of the same name, and the turn names no project.
      expect(erase([goes], { otherSessions: new Set([goes]) })).toEqual({
        turnRecordsErased: 0,
        turnRecordsUnclear: 1,
      });
      expect(text()).toBe(marked);
      expect([...deletedTurnIds(file)]).toEqual([id]);
      expect(erase([goes])).toEqual({ turnRecordsErased: 1 });
      expect(files()).toEqual({});
    });

    it("goes with every turn of a user", () => {
      const shared = path.join(folder, "trajectories.jsonl"),
        chat = { sessionId: goes, workspace: trajectoryWorkspace(folder) };
      for (const userId of ["dana", "rosa"]) {
        appendFileSync(shared, `${JSON.stringify({ ...chat, userId })}\n`);
        markChatDeleted([shared], { ...chat, userId });
      }
      const ofDana = findUserTrajectories("dana", {
        memoryStorePath: path.join(folder, "memory.json"),
        workspaceRoot: folder,
        env: { OMEGA_HOME: path.join(folder, "home") },
      });
      expect([ofDana.rows, ofDana.erase().rows]).toEqual([1, 1]);
      const left = readFileSync(shared, "utf8");
      expect(left).not.toContain("dana");
      expect(left.split("\n")).toHaveLength(3);
    });
  });

  it("leaves files alone that only look like one", () => {
    const others = [
      "rows.jsonl.old",
      "rows.jsonl.new",
      `rows.jsonl${LEFT}.bak`,
      `rows.jsonl${LEFT.replace("-4", "-1")}`,
      `my-rows.jsonl${LEFT}`,
    ];
    for (const name of others) put(name, goes);
    mkdirSync(path.join(folder, `notes.jsonl${LEFT}`));
    put("rows.jsonl", goes);
    expect(erase([goes])).toEqual({ turnRecordsErased: 1 });
    expect(files()).toEqual(Object.fromEntries(others.map((name) => [name, [goes]])));
  });

  it.skipIf(process.platform === "win32")("does not follow a link with such a name", () => {
    const outside = path.join(folder, "outside");
    writeFileSync(outside, row(goes));
    symlinkSync(outside, path.join(folder, old));
    put("rows.jsonl", goes);
    expect(erase([goes])).toEqual({ turnRecordsErased: 1 });
    expect(readFileSync(outside, "utf8")).toBe(row(goes));
    expect(files()).toEqual({ [old]: [goes] });
  });

  it.skipIf(process.platform === "win32")(
    "looks beside the file that a link leads to, also when that file is gone",
    () => {
      const real = path.join(folder, "real"),
        links = path.join(folder, "links");
      mkdirSync(real);
      mkdirSync(links);
      symlinkSync(path.join("..", "real", "rows.jsonl"), path.join(links, "second.jsonl"));
      symlinkSync("second.jsonl", path.join(links, "first.jsonl"));
      put(old, goes, stays);
      renameSync(path.join(folder, old), path.join(real, old));
      const first = path.join(links, "first.jsonl");
      expect(erase([goes], { file: first })).toEqual({ turnRecordsErased: 1 });
      expect(files(real)).toEqual({ [old]: [stays] });
    },
  );

  it.runIf(process.platform !== "win32" && process.getuid?.() !== 0)(
    "names a folder it cannot look in",
    () => {
      const closed = path.join(folder, "closed");
      mkdirSync(closed);
      writeFileSync(path.join(closed, "rows.jsonl"), row(stays));
      chmodSync(closed, 0o300);
      try {
        expect(erase([goes], { file: path.join(closed, "rows.jsonl") })).toEqual({
          turnRecordsErased: 0,
          turnRecordsKept: "EACCES",
          turnRecordsKeptIn: [closed],
        });
      } finally {
        chmodSync(closed, 0o700);
      }
    },
  );
});
