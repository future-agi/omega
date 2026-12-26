import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { cliVersion, isNewerRelease } from "../../cli-version.js";
import { sanitizeTuiPreferences } from "./preferences.js";
import { startNews } from "./start-news.js";
import { newLines, noMessageSentYet, WHATS_NEW } from "./whats-new.js";

const LIST = {
  "1.9.0": ["nine"],
  "1.10.0": ["ten a", "ten b"],
  "1.11.0": ["eleven a", "eleven b"],
};

describe("what is new since the last start", () => {
  it("says the lines of every version in between, the newest first, three at most", () => {
    expect(newLines("1.9.0", "1.11.0", LIST)).toEqual(["eleven a", "eleven b", "ten a"]);
    expect(newLines("1.10.0", "1.11.0", LIST)).toEqual(["eleven a", "eleven b"]);
    expect(newLines("1.8.4", "1.10.2", LIST)).toEqual(["ten a", "ten b", "nine"]);
  });

  it("says nothing twice, and nothing of a version that is not here yet", () => {
    expect(newLines("1.11.0", "1.11.0", LIST)).toEqual([]);
    expect(newLines("1.11.0", "1.11.1", LIST)).toEqual([]);
    expect(newLines("1.12.0", "1.11.0", LIST)).toEqual([]);
    expect(newLines("1.9.0", "1.9.1", LIST)).toEqual([]);
  });

  it("takes a home that never kept its version for an older one", () => {
    expect(newLines(undefined, "1.10.0", LIST)).toEqual(["ten a", "ten b", "nine"]);
  });

  it("has lines that fit beside the star in a window of 80 columns", () => {
    for (const [version, lines] of Object.entries(WHATS_NEW)) {
      expect(isNewerRelease(version, "1.0.0"), version).toBe(true);
      expect(lines.length, version).toBeGreaterThan(0);
      expect(lines.length, version).toBeLessThanOrEqual(3);
      for (const line of lines) {
        expect(line).toMatch(/^[\x20-\x7e]{8,48}$/u);
        expect(line).not.toMatch(/^ | $|\.$/u);
      }
    }
  });
});

describe("the version of the last start", () => {
  const homes: string[] = [];
  const home = (files: Record<string, string>): NodeJS.ProcessEnv => {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-news-"));
    homes.push(dir);
    for (const [name, text] of Object.entries(files)) writeFileSync(path.join(dir, name), text);
    return { OMEGA_HOME: dir, OMEGA_DIR: dir, HOME: dir };
  };
  afterEach(() => {
    for (const dir of homes.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it("is kept only when it is one", () => {
    expect(sanitizeTuiPreferences({ startedVersion: "1.14.2" })).toEqual({
      startedVersion: "1.14.2",
    });
    for (const value of [
      "",
      "new",
      1,
      null,
      "1.14",
      `1.14.2-${"x".repeat(60)}`,
      "1.14.2\u001b[2J",
    ]) {
      expect(sanitizeTuiPreferences({ startedVersion: value })).toEqual({});
    }
  });

  it("tells somebody who starts for the first time nothing new", () => {
    expect(startNews(home({})).news).toEqual([]);
    expect(startNews(home({ "chat-input-history.jsonl": "" })).news).toEqual([]);
    expect(startNews(home({})).version).toBe(cliVersion());
  });

  it("knows a home without a message from one with some", () => {
    const { OMEGA_DIR: fresh } = home({});
    const { OMEGA_DIR: used } = home({ "chat-input-history.jsonl": "{}\n" });
    expect(noMessageSentYet(fresh!)).toBe(true);
    expect(noMessageSentYet(used!)).toBe(false);
  });
});
