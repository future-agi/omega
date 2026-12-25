// An erase of a memory event log stays inside the person's own folder, also when another folder takes its place meanwhile.
//
// The system looks up the folder of each name of a rename, one after the other. This test stops an erase between these two
// looks, for each rename it makes, and lets the two folders change places there. Linux only: elsewhere a rename goes by path.
import {
  constants,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createMemoryScopeRef } from "../contracts.js";
import { createMemoryEventLog } from "./index.js";

/** What happens inside the next rename but `after`, once. */
const inside = vi.hoisted(() => ({ after: 0, step: undefined as undefined | (() => void) }));
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  const renameSync = (from: string, to: string): void => {
    const step = inside.step;
    if (step === undefined || (inside.after -= 1) >= 0) return fs.renameSync(from, to);
    inside.step = undefined;
    const folder = fs.openSync(
      path.dirname(from),
      fs.constants.O_RDONLY | fs.constants.O_DIRECTORY,
    ); // the first look
    try {
      step();
      fs.renameSync(`/proc/self/fd/${folder}/${path.basename(from)}`, to); // the second one
    } finally {
      fs.closeSync(folder);
    }
  };
  return { ...fs, renameSync, default: { ...fs, renameSync } };
});

const scope = createMemoryScopeRef({ id: "scope-a", scope: "agent", orgId: "acme", agentId: "a" });
const producer = { id: "w", source: "learning" as const };
let top = "",
  ana = "",
  bo = "";
beforeEach(() => {
  top = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-erase-own-folder-")));
  [ana, bo] = [path.join(top, "ana"), path.join(top, "bo")];
  for (const folder of [ana, bo]) mkdirSync(folder);
});
afterEach(() => {
  inside.step = undefined;
  rmSync(top, { recursive: true, force: true });
});
const say = (folder: string, text: string) => {
  const log = createMemoryEventLog({ filePath: path.join(folder, "events.jsonl"), fsync: false });
  return { log, event: log.append({ kind: "claim", scope, producer, content: { text } }) };
};
const files = (folder: string): Record<string, string> =>
  Object.fromEntries(
    readdirSync(folder)
      .sort()
      .map((name) => [name, readFileSync(path.join(folder, name), "utf8")]),
  );

describe.runIf(process.platform === "linux")(
  "an erase of an event log while another folder takes the place of its own",
  () => {
    it.each([0, 1, 2])(
      "writes nothing into the other folder, at rename %i of the erase",
      async (after) => {
        const { renameSync } = await vi.importActual<typeof import("node:fs")>("node:fs");
        const exchange = (): void => {
          renameSync(ana, `${ana}-side`);
          renameSync(bo, ana);
          renameSync(`${ana}-side`, bo);
        };
        say(bo, "Bo keeps the bees");
        const theirs = files(bo);
        const { log, event } = say(ana, "Ana's fern is called Kiwi");
        let isReached = false;
        inside.after = after;
        inside.step = () => {
          isReached = true;
          exchange();
        };
        // The folder at the path is another one now: the erase says that it could not finish.
        expect(() => log.erase(event.id, { reason: "asked for", producer })).toThrow();
        expect(isReached).toBe(true);
        exchange();
        expect(files(bo)).toEqual(theirs);
        expect(Object.keys(files(ana))).toEqual(["events.jsonl", "events.jsonl.anchor.json"]);
        // An erase made again, with the folders in their places, takes the text.
        const again = createMemoryEventLog({
          filePath: path.join(ana, "events.jsonl"),
          fsync: false,
        });
        const still = again.list().find(({ id }) => id === event.id);
        if (still?.erased !== true) again.erase(event.id, { reason: "asked for", producer });
        expect(readFileSync(path.join(ana, "events.jsonl"), "utf8")).not.toContain("Kiwi");
        expect(constants.O_DIRECTORY).toBeGreaterThan(0);
      },
    );
  },
);
