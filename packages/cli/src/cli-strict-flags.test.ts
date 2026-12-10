import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { main } from "./cli-main.js";
import { OMEGA_RUN_FLAGS, closestFlag, maxTurnsArg } from "./cli-strict-flags.js";
import { RELEASE_COMMAND_FLAGS } from "./release-command-flags.js";

const dirs: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  process.exitCode = undefined;
  while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
});

describe("the release family's flag table matches what release-command.ts reads (L13-F01)", () => {
  it("lists every flag read with a value and every flag read as present, and nothing else", async () => {
    const source = await readFile(fileURLToPath(new URL("./release-command.ts", import.meta.url)), "utf8");
    const value = new Set<string>();
    const boolean = new Set<string>(["--help"]);
    for (const match of source.matchAll(/(\w+)\(\s*args\s*,\s*"(--[a-z0-9-]+)"/gu)) {
      (match[1] === "hasFlag" ? boolean : value).add(match[2]!);
    }
    expect([...RELEASE_COMMAND_FLAGS.valueFlags].sort()).toEqual([...value].sort());
    expect([...RELEASE_COMMAND_FLAGS.booleanFlags].sort()).toEqual([...boolean].sort());
  });
});

describe("closestFlag", () => {
  it("names the nearest known flag, and only when it is close", () => {
    expect(closestFlag("--polcy", OMEGA_RUN_FLAGS.valueFlags)).toBe("--policy");
    expect(closestFlag("--definitely-not-a-flag", [...OMEGA_RUN_FLAGS.valueFlags, ...OMEGA_RUN_FLAGS.booleanFlags])).toBeUndefined();
  });
});

describe("omega worker --max-turns is validated (L01-F5)", () => {
  it.each(["abc", "3abc", "0", "-1"])("refuses --max-turns %s with exit 2", async (value) => {
    expect(() => maxTurnsArg(["--max-turns", value], 8)).toThrow(expect.objectContaining({ exitCode: 2 }));
    const dir = await mkdtemp(path.join(tmpdir(), "omega-worker-max-turns-"));
    dirs.push(dir);
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    await expect(main(["worker", "--run-store", path.join(dir, "runs.json"), "--max-runs", "1", "--max-turns", value]))
      .rejects.toMatchObject({ exitCode: 2, message: `--max-turns expects a positive integer, got ${JSON.stringify(value)}.` });
  });

  it("takes a positive integer, and the default without the flag (control)", () => {
    expect(maxTurnsArg(["--max-turns", "3"], 8)).toBe(3);
    expect(maxTurnsArg([], 8)).toBe(8);
  });
});
