import {
  appendFileSync,
  closeSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { replaceOpenFile, TrajectoryFileError } from "./trajectory-erasure.js";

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
