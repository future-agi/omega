import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { holdDirectoryTrustForSession, recordDirectoryTrustDecision } from "./directory-trust.js";
import { chatSandboxLineFor } from "./sandbox-start-line.js";
import {
  folderTrustStatusLine,
  personStatusRows,
  startSafetyLine,
  type StartSafetyInput,
} from "./start-safety-line.js";

vi.unmock("./shell-confinement-posture.js"); // vitest.setup.ts pins a host that holds the shell

const homes: string[] = [];
afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

const line = (input: Partial<StartSafetyInput> = {}): string =>
  startSafetyLine({ mode: "default", trusted: true, trustFix: "/trust", ...input });

// The lines the hosts really print (sandbox-start-line.ts).
const EVERY_COMMAND_ASKS = chatSandboxLineFor(undefined, undefined, {
  enforced: false,
  reason: "a user and mount namespace could not be made",
} as never)!;
const NO_LANDLOCK = chatSandboxLineFor(
  undefined,
  undefined,
  { enforced: true } as never,
  undefined,
  true,
)!;
const NO_KERNEL_SANDBOX = chatSandboxLineFor(undefined, undefined, undefined, undefined, true)!;

describe("the one safety line of a start", () => {
  it("says that Omega asks before every change where every command asks", () => {
    expect(line({ trusted: false })).toBe("Omega asks before it changes anything here.");
    expect(line({ sandboxLine: EVERY_COMMAND_ASKS })).toBe(
      "Omega asks before it changes anything here.",
    );
  });

  it("does not claim it in a trusted folder, where a build or a test runs without a question", () => {
    expect(line()).toBe("Omega asks before it edits files or runs a risky command here.");
  });

  it("names a computer that cannot hold a command inside the folder", () => {
    for (const sandboxLine of [NO_LANDLOCK, NO_KERNEL_SANDBOX])
      expect(line({ sandboxLine })).toBe(
        "Omega asks before it edits files or runs a risky command here. Commands can also change files outside this folder.",
      );
  });

  it("names the instruction files that wait for the person's trust, and what lets them in", () => {
    expect(line({ trusted: false, withheldFiles: ["AGENTS.md"] })).toBe(
      "Omega asks before it changes anything here. AGENTS.md is not used until you trust this folder: /trust",
    );
    expect(line({ trusted: false, withheldFiles: ["AGENTS.md", "CLAUDE.md"] })).toContain(
      "AGENTS.md and CLAUDE.md are not used until",
    );
    expect(
      line({ trusted: false, withheldFiles: ["AGENTS.md", "CLAUDE.md", "a.md", "b.md"] }),
    ).toContain("AGENTS.md, CLAUDE.md and 2 more are not used until");
  });

  it("says what each other mode does without asking", () => {
    expect(line({ mode: "full-access", trusted: false })).toBe(
      "⚠ Omega does everything here without asking. /mode changes that.",
    );
    expect(line({ mode: "auto-edit" })).toBe(
      "Omega edits files here without asking, and asks before a risky command. /mode changes that.",
    );
    expect(line({ mode: "auto-edit", trusted: false })).toContain("asks before every command");
    expect(line({ mode: "plan", sandboxLine: NO_LANDLOCK })).toBe(
      "Omega only reads and plans here. /mode changes that.",
    );
  });
});

describe("the folder in /status", () => {
  it("says whether it is trusted, for how long, and what waits", () => {
    const home = mkdtempSync(path.join(tmpdir(), "omega-folder-status-"));
    homes.push(home);
    const env = { OMEGA_HOME: home, HOME: home };
    const status = (workspaceRoot: string, mode: StartSafetyInput["mode"] = "default"): string =>
      folderTrustStatusLine({ workspaceRoot, env, mode, fix: "/trust" });
    const [open, saved, held] = ["open", "saved", "held"].map((name) => path.join(home, name)) as [
      string,
      string,
      string,
    ];
    expect(status(open)).toBe(
      "folder: not trusted (not decided yet). Every command and web page asks first; its instruction files, skills and saved approvals are not used. To trust it: /trust",
    );
    expect(status(open, "full-access")).not.toContain("asks first");
    recordDirectoryTrustDecision({
      workspaceRoot: saved,
      decision: "trusted",
      sessionId: "s",
      env,
    });
    expect(status(saved)).toMatch(/^folder: trusted \(saved \d{4}-/u);
    holdDirectoryTrustForSession({ workspaceRoot: held, decision: "reduced", env });
    expect(status(held)).toContain(
      "folder: not trusted (for this chat; the next one asks again). Every command",
    );
  });

  it("does not say that a command asks where none asks or none runs", () => {
    const home = mkdtempSync(path.join(tmpdir(), "omega-person-status-"));
    homes.push(home);
    const rows = (mode: StartSafetyInput["mode"], enforced = false): string =>
      personStatusRows({
        workspaceRoot: path.join(home, "work"),
        env: { OMEGA_HOME: home, HOME: home },
        mode,
        confinement: { shell: { mountNamespace: { enforced } } } as never,
        platformNotes: ["browser: enabled"],
      }).join("\n");
    for (const mode of ["full-access", "plan"] as const) {
      expect(rows(mode)).not.toMatch(/asks/u);
      expect(rows(mode)).toContain("instruction files, skills and saved approvals are not used");
      expect(rows(mode)).toContain("tools: browser: enabled");
    }
    for (const mode of ["default", "auto-edit"] as const) {
      expect(rows(mode)).toContain("commands: every command asks:");
      expect(rows(mode, true)).not.toContain("commands:");
      expect(rows(mode, true)).toContain("Every command and web page asks first");
    }
  });
});
