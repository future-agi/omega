import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ForgedToolStore } from "./chat/forged-tools-store.js";
import { folderTrouble, omegaHomeNotice, repairForPath } from "./state-folder-notice.js";

let top: string;
beforeEach(() => {
  top = mkdtempSync(path.join(tmpdir(), "omega-state-folder-"));
});
afterEach(() => {
  rmSync(top, { recursive: true, force: true });
});
const folder = (name: string): string => {
  mkdirSync(path.join(top, name), { recursive: true });
  return path.join(top, name);
};
const me = process.getuid?.() ?? 1000;
/** Rights do not hold for root and are not kept by Windows. */
const itWithRights = it.skipIf(process.platform === "win32" || me === 0);

describe("a folder Omega keeps its state in", () => {
  it("is fine when it can be written, or is not there yet and can be made", () => {
    const home = folder("home");
    expect(folderTrouble(home)).toBeUndefined();
    expect(omegaHomeNotice({ OMEGA_HOME: home })).toBeUndefined();
    expect(omegaHomeNotice({ OMEGA_HOME: path.join(home, "a", "b") })).toBeUndefined();
  });

  it("a file in its place is named, with the command that moves it", () => {
    const file = path.join(top, "home");
    writeFileSync(file, "");
    expect(folderTrouble(file, "~/.omega")).toEqual({
      cause: "a file is in the place of the folder",
      repair: "Move it away: `mv ~/.omega ~/.omega.old`",
    });
    expect(folderTrouble(path.join(file, "below"))?.cause).toBe(
      "a file is in the place of a folder above it",
    );
  });

  it("a project folder that is a file, or lies below one, has nothing to repair below it", () => {
    const file = path.join(top, "notes.txt");
    writeFileSync(file, "");
    expect(repairForPath(path.join(file, ".omega", "chat-sessions.json"))).toBeUndefined();
  });

  it("a link to a folder that is gone is named", () => {
    const link = path.join(top, "home");
    symlinkSync(path.join(top, "drive"), link, "dir");
    expect(folderTrouble(link)?.cause).toBe(
      `it is a link to ${path.join(top, "drive")}, which is not there`,
    );
  });

  itWithRights("the home notice is one line with the folder, the cause and the way out", () => {
    const home = folder("home");
    chmodSync(home, 0o500);
    const notice = omegaHomeNotice({ OMEGA_HOME: home });
    chmodSync(home, 0o700);
    expect(notice).toBe(
      `omega chat: Omega cannot save in its folder ${home}: your user may not write there. Changed settings, sign-ins and trust answers are gone when it ends. Allow it: \`chmod -R u+rwX "$OMEGA_HOME"\`.`,
    );
  });

  itWithRights(
    "a folder of root is given back with chown, one of a colleague is left to them",
    () => {
      expect(folderTrouble("/", "~/.omega")?.repair).toBe(
        'Make it yours again: `sudo chown -R "$(id -u)" ~/.omega`',
      );
      const home = folder("home");
      chmodSync(home, 0o500);
      const trouble = folderTrouble(home, "~/.omega", me + 1);
      chmodSync(home, 0o700);
      expect(trouble).toEqual({ cause: "it belongs to another user" });
    },
  );

  itWithRights(
    "a closed project folder is repaired as a whole, by a path a shell reads as one word",
    () => {
      const state = folder("my project/.omega/chat-sessions.v2");
      const omega = path.dirname(state);
      chmodSync(state, 0o500);
      expect(repairForPath(state)).toBe(`Allow it: \`chmod -R u+rwX '${state}'\``);
      chmodSync(omega, 0o500);
      expect(repairForPath(state)).toBe(`Allow it: \`chmod -R u+rwX '${omega}'\``);
      chmodSync(omega, 0o700);
      chmodSync(state, 0o700);
      expect(repairForPath(state)).toBeUndefined();
      expect(repairForPath(path.join(top, "gone", ".omega", "x"))).toBeUndefined();
    },
  );

  itWithRights(
    "a closed file in a project folder is opened again with the others, not moved",
    () => {
      const omega = folder("project/.omega");
      const record = path.join(folder("project/.omega/chat-sessions.v2/records"), "one.json");
      writeFileSync(record, "{}");
      expect(repairForPath(record)).toBe(`Move it away: \`mv ${record} ${record}.old\``); // in the place of a folder
      chmodSync(record, 0o000);
      expect(repairForPath(record)).toBe(`Allow it: \`chmod -R u+rwX ${omega}\``);
      expect(repairForPath(record, me + 1)).toBeUndefined();
    },
  );

  itWithRights(
    "saved tools that cannot be read do not end the turn, and are not written over",
    async () => {
      const file = path.join(folder(".omega"), "forged-tools.json");
      writeFileSync(file, "[]");
      chmodSync(file, 0o000);
      const store = new ForgedToolStore(file);
      expect(store.load()).toEqual([]);
      await expect(store.add([], {} as never, {} as never)).rejects.toThrow("EACCES");
    },
  );
});
