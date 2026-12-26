import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ModelProvider } from "@omega/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { chatCommand } from "../chat-command.js";
import {
  recordDirectoryTrustDecision,
  resolveDirectoryTrust,
  savedDirectoryTrustDecision,
} from "./directory-trust.js";

const cleanup: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of cleanup.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function launch(flags: readonly string[], recorded?: "trusted" | "reduced") {
  const home = mkdtempSync(path.join(tmpdir(), "omega-trust-flag-home-"));
  const workspace = mkdtempSync(path.join(tmpdir(), "omega-trust-flag-ws-"));
  cleanup.push(home, workspace);
  let calls = 0;
  const provider: ModelProvider = {
    id: "gpt-4o",
    supports: ["text"],
    async generate() {
      calls += 1;
      return { content: "ran" };
    },
  };
  let stdout = "";
  let stderr = "";
  vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
    stderr += String(chunk);
    return true;
  });
  const env = { ...process.env, OMEGA_HOME: home, HOME: home };
  if (recorded !== undefined)
    recordDirectoryTrustDecision({
      workspaceRoot: workspace,
      decision: recorded,
      sessionId: "s",
      env,
    });
  const code = await chatCommand(
    ["--model", "gpt-4o", "--no-tui", "--lean", "--workspace", workspace, ...flags, "say hi"],
    {
      stdout: {
        isTTY: false,
        write: (chunk: string) => {
          stdout += chunk;
          return true;
        },
      },
      provider,
      env,
    },
  );
  return {
    code,
    calls,
    stdout,
    stderr,
    saved: savedDirectoryTrustDecision({ workspaceRoot: workspace, env }),
    posture: resolveDirectoryTrust({ workspaceRoot: workspace, env }).posture,
  };
}

describe("omega chat with a --trust-directory value it cannot read", () => {
  it.each([
    [["--trust-directory", "trust"], 'must be trusted or reduced, got "trust"'],
    [["--trust-directory=maybe"], 'must be trusted or reduced, got "maybe"'],
    [
      ["--trust-directory", "trusted", "--trust-directory=reduced"],
      "two different decisions: trusted, reduced",
    ],
  ])(
    "%j names the right values and runs with reduced trust in a new folder",
    async (flags, reason) => {
      const run = await launch(flags);
      expect(run).toMatchObject({ code: 0, calls: 1, saved: undefined, posture: "reduced" });
      expect(run.stderr).toContain("omega chat: --trust-directory ");
      expect(run.stderr).toContain(
        `${reason}. It was not used, so this directory keeps the trust it has\n`,
      );
      expect(run.stderr).toContain("running REDUCED");
    },
  );

  it.each([
    ["trusted", "full"],
    ["reduced", "reduced"],
  ] as const)("keeps to a decision that was saved earlier (%s)", async (saved, posture) => {
    const run = await launch(["--trust-directory=maybe"], saved);
    expect(run).toMatchObject({ code: 0, calls: 1, saved, posture });
    expect(run.stderr).toContain('--trust-directory must be trusted or reduced, got "maybe"');
  });

  it.each([[], ["--json"]])(
    "prints the same on stdout as without the flag (%j)",
    async (...rest) => {
      const flags = rest as string[];
      const [plain, wrong] = [
        await launch(flags),
        await launch(["--trust-directory=maybe", ...flags]),
      ];
      const shape = (text: string) =>
        text.replace(/trust-flag-ws-\w+|[0-9a-f]{8}-[0-9a-f-]{27}|\d+/gu, "#");
      expect(shape(wrong.stdout)).toBe(shape(plain.stdout));
      expect(wrong.stdout).not.toContain("--trust-directory must");
    },
  );

  it("takes a value it can read", async () => {
    const run = await launch(["--trust-directory", "trusted", "--json"]);
    expect(run).toMatchObject({ code: 0, calls: 1, saved: "trusted", posture: "full" });
  });
});
