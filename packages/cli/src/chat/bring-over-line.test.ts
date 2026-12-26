import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { bringOverLine } from "./bring-over-line.js";

const scratch = mkdtempSync(path.join(tmpdir(), "omega-bring-over-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

function computer(...files: readonly string[]): NodeJS.ProcessEnv {
  const home = mkdtempSync(path.join(scratch, "home-"));
  for (const file of files) {
    mkdirSync(path.dirname(path.join(home, file)), { recursive: true });
    writeFileSync(path.join(home, file), "made up\n");
  }
  return { HOME: home, OMEGA_HOME: path.join(home, ".omega") };
}

describe("the line about what was set up in other tools", () => {
  it("names them once and never again", () => {
    const env = computer(".claude.json", ".codex/config.toml", ".cursor/mcp.json");
    expect(bringOverLine(env)).toBe(
      "You use Claude Code, Codex and Cursor here too. /import agents shows what can come over.",
    );
    expect(bringOverLine(env)).toBeUndefined();
  });

  it("comes at the first start after such a tool is there, and not without one", () => {
    const env = computer();
    expect(bringOverLine(env)).toBeUndefined();
    writeFileSync(path.join(env.HOME!, ".claude.json"), "{}");
    expect(bringOverLine(env)).toBe(
      "You use Claude Code here too. /import agents shows what can come over.",
    );
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "is not said where it could not be kept",
    () => {
      const env = computer(".claude.json");
      mkdirSync(env.OMEGA_HOME!);
      chmodSync(env.OMEGA_HOME!, 0o500);
      expect(bringOverLine(env)).toBeUndefined();
      chmodSync(env.OMEGA_HOME!, 0o700);
    },
  );
});
