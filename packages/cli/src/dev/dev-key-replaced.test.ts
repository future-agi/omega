// A key file that is not used any more is replaced, and the start says so and why: links from before stop working then. On
// a drive without file rights every start replaces it, and the start says that instead, without "only you can read it".
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { keyFileLine } from "./dev-human-print.js";
import { projectStudioKey } from "./dev-key.js";
import { keylessLinkLines } from "./dev-print.js";

const rights = { kept: true };
vi.mock("../private-file-permissions.js", async (original) => {
  const real = await original<typeof import("../private-file-permissions.js")>();
  return {
    ...real,
    hasPrivateFilePermissions: (mode: number | bigint) =>
      rights.kept && real.hasPrivateFilePermissions(mode),
  };
});

let root: string;
const file = () => path.join(root, ".omega", "studio.key");
const key = (rotate = false) => projectStudioKey(root, { env: {}, rotate });
beforeEach(() => {
  rights.kept = true;
  root = mkdtempSync(path.join(tmpdir(), "omega-key-replaced-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("the project's key", () => {
  it("is made and kept without a word", () => {
    const first = key();
    expect(first).toMatchObject({ origin: "new" });
    expect(first.note).toBeUndefined();
    const second = key();
    expect(second).toEqual({ key: first.key, file: file(), origin: "kept" });
    expect(key(true).note).toBeUndefined();
  });

  it.skipIf(process.platform === "win32")(
    "says why a file that others could read is replaced",
    () => {
      const first = key();
      chmodSync(file(), 0o644);
      const second = key();
      expect(second.key).not.toBe(first.key);
      expect(second.origin).toBe("new");
      expect(second.note).toBe(
        "A new key: .omega/studio.key could be read by other users, so its key is no longer used. Links from before cannot open this server.",
      );
      expect(key().note).toBeUndefined();
    },
  );

  it("says why a file without a key, or something that is no file, is replaced", () => {
    mkdirSync(path.dirname(file()), { recursive: true });
    writeFileSync(file(), "not a key\n", { mode: 0o600 });
    expect(key().note).toBe(
      "A new key: .omega/studio.key did not hold a Studio key. Links from before cannot open this server.",
    );
    expect(readFileSync(file(), "utf8").trim()).toHaveLength(43);
  });

  it("on a drive that keeps no rights says so at each start, and names the variable that keeps one key", () => {
    rights.kept = false;
    for (let start = 0; start < 2; start += 1) {
      const made = key();
      expect(made).toMatchObject({ origin: "new", shared: true });
      expect(made.note).toBe(
        "This drive cannot keep .omega/studio.key to you alone, so each start makes a new key and links from before stop working. To keep one key, set OMEGA_STUDIO_TOKEN to the key in that file.",
      );
    }
  });

  it("claims that only you can read the file only where that is so", () => {
    expect(keyFileLine(".omega/studio.key")).toContain("only you can read it");
    expect(keyFileLine(".omega/studio.key", true)).toBe(
      "Key: .omega/studio.key (paste it when Studio asks for the Studio key)",
    );
    expect(keylessLinkLines("http://127.0.0.1:4191", "new", false)[1]).toContain(
      "it is in .omega/studio.key, readable only by you.",
    );
    expect(keylessLinkLines("http://127.0.0.1:4191", "new", false, true)[1]).toMatch(
      /it is in \.omega\/studio\.key\.$/,
    );
  });
});
