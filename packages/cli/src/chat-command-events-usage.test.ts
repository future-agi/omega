import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chatCommand } from "./chat-command.js";
import { maybeRunChatTui } from "./chat-command/tui-routing.js";

// If validation regresses, fail on the observed exit code rather than mounting Ink.
vi.mock("./chat/tui/entry.js", () => ({ runChatTui: () => 0 }));

describe("omega chat --events without --json", () => {
  let workspace: string;
  beforeEach(() => {
    workspace = mkdtempSync(join(tmpdir(), "omega-events-usage-"));
    vi.stubEnv("HOME", workspace);
    vi.stubEnv("OMEGA_HOME", join(workspace, ".omega-home"));
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmSync(workspace, { recursive: true, force: true });
  });

  it.each([
    { surface: "line mode", launch: chatCommand, args: ["--events"] },
    { surface: "explicit TUI", launch: chatCommand, args: ["--tui", "--events"] },
    { surface: "remote workspace", launch: chatCommand, args: ["--events", "--workspace-remote"] },
    { surface: "direct TUI routing", launch: maybeRunChatTui, args: ["--tui", "--events"] },
  ])("reports the missing --json flag on stderr before launching $surface", async ({ launch, args }) => {
    // Separate sinks: a usage error belongs on stderr and leaves stdout empty.
    let stdout = "", stderr = "";
    vi.spyOn(process.stderr, "write").mockImplementation((value: string | Uint8Array) => { stderr += value; return true; });
    const write = (value: string | Uint8Array) => { stdout += value; return true; };
    const code = await launch(args, { workspace, isTty: false, stdin: Readable.from([]), stdout: { write } });
    expect(code, stdout + stderr).toBe(2);
    expect(stdout).toBe("");
    expect(stderr).toContain("--events requires --json");
    expect(stderr).not.toContain("Remove --events for a TUI launch");
  });
});
