import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  MENTION_FRECENCY_MAX_ENTRIES,
  createMentionFrecencyStore,
  frecencyScore,
  mentionFrecencyFilePath,
  normalizeFrecencyKey,
} from "./mention-frecency.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("mention-frecency store", () => {
  it("computes score = freq / (1 + ageDays)", () => {
    const t0 = 1_700_000_000_000;
    const day = 86_400_000;
    expect(frecencyScore(4, t0, t0)).toBeCloseTo(4, 6);
    expect(frecencyScore(4, t0, t0 + day)).toBeCloseTo(2, 6);
    expect(frecencyScore(4, t0, t0 + 3 * day)).toBeCloseTo(1, 6);
    expect(frecencyScore(0, t0, t0)).toBe(0);
    expect(frecencyScore(2, t0 + day, t0)).toBeCloseTo(2, 6); // future timestamp clamps ageDays to 0
  });

  it("normalizes leading @ and rejects control characters", () => {
    expect(normalizeFrecencyKey("@src/app.ts")).toBe("src/app.ts");
    expect(normalizeFrecencyKey("  @@review-skill ")).toBe("review-skill");
    expect(normalizeFrecencyKey("src\\win\\file.ts")).toBe("src/win/file.ts");
    expect(normalizeFrecencyKey("   ")).toBeUndefined();
    expect(normalizeFrecencyKey("bad\x1b[31mfile")).toBeUndefined();
  });

  it("persists atomically under ~/.omega/state/frecency.jsonl with 0600 mode and survives reload", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-frecency-"));
    dirs.push(dir);
    const env = { OMEGA_HOME: dir } as NodeJS.ProcessEnv;
    const file = mentionFrecencyFilePath(env);
    expect(file).toBe(path.join(dir, "state", "frecency.jsonl"));

    let clock = 1_700_000_000_000;
    const store = createMentionFrecencyStore({ env, now: () => clock });
    store.record("@src/app.ts", "file");
    clock += 1000;
    store.record("@src/app.ts", "file");
    store.record("@deploy-skill", "skill");
    store.record("@architect", "agent");

    expect(existsSync(file)).toBe(true);
    expect(statSync(file).mode & 0o777).toBe(0o600);

    // Reload from disk and verify corrupt lines are ignored cleanly.
    const raw = readFileSync(file, "utf8");
    writeFileSync(file, `${raw}not-json\n{"key":"","freq":5,"lastUsedAt":1}\n`, "utf8");

    const reloaded = createMentionFrecencyStore({ env, now: () => clock });
    expect(reloaded.get("src/app.ts")).toMatchObject({ key: "src/app.ts", kind: "file", freq: 2 });
    expect(reloaded.get("deploy-skill")).toMatchObject({
      key: "deploy-skill",
      kind: "skill",
      freq: 1,
    });
    expect(reloaded.get("architect")).toMatchObject({ key: "architect", kind: "agent", freq: 1 });
    expect(reloaded.rankKeys(["@other.ts", "@deploy-skill", "@src/app.ts"])).toEqual([
      "@src/app.ts",
      "@deploy-skill",
      "@other.ts",
    ]);
  });

  it("caps stored entries at 1,000 by evicting lowest-frecency entries", () => {
    let clock = 1_700_000_000_000;
    const store = createMentionFrecencyStore({ memoryOnly: true, now: () => clock });
    // Hot item used repeatedly
    for (let i = 0; i < 5; i += 1) {
      store.record("src/hot.ts", "file", clock);
    }
    // Insert 1,050 distinct older entries
    for (let i = 0; i < 1_050; i += 1) {
      store.record(`src/file-${i}.ts`, "file", clock - (1_050 - i) * 60_000);
    }
    expect(store.entries().length).toBe(MENTION_FRECENCY_MAX_ENTRIES);
    expect(store.get("src/hot.ts")?.freq).toBe(5);
    expect(store.get("src/file-0.ts")).toBeUndefined();
    expect(store.get("src/file-1049.ts")).toBeDefined();
  });
});
