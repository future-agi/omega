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
    expect(line({ trusted: false })).toBe(line());
    expect(line({ sandboxLine: EVERY_COMMAND_ASKS })).toBe(
      "Omega asks before it edits files and before most commands that change or send something.",
    );
  });

  it("does not claim it in a trusted folder, where a build or a test runs without a question", () => {
    expect(line()).toBe("Omega asks before it edits files and before most commands that change or send something.");
  });

  it("says where the person is when nobody was asked about the folder, and only then", () => {
    const home = "You are in your home folder: Omega asks before it does more than read.";
    expect(line({ trusted: false, place: "home" })).toBe(home);
    expect(line({ trusted: false, place: "other" })).toBe("This is no project folder: Omega asks before it does more than read.");
    // The header of the full screen names the folder in the row above.
    for (const place of ["home", "other"] as const)
      expect(startSafetyLine({ mode: "default", trusted: false, trustFix: "/trust", place }, "It")).toBe("It asks before it does more than read here.");
    expect(line({ trusted: false, place: "home", withheldFiles: ["AGENTS.md"] })).toBe(
      `${home} AGENTS.md is not used until you trust this folder: /trust`,
    );
    // Trusted by /trust, and at another level, it says what holds.
    expect(line({ trusted: true, place: "home" })).toBe(line());
    expect(line({ trusted: false, place: "home", mode: "full-access" })).toBe(line({ trusted: false, mode: "full-access" }));
  });

  it("names a computer that cannot hold a command inside the folder", () => {
    for (const sandboxLine of [NO_LANDLOCK, NO_KERNEL_SANDBOX])
      expect(line({ sandboxLine })).toBe(
        "Omega asks before it edits files and before most commands that change or send something. Commands can also change files outside this folder.",
      );
  });

  it("names the instruction files that wait for the person's trust, and what lets them in", () => {
    expect(line({ trusted: false, withheldFiles: ["AGENTS.md"] })).toBe(
      "Omega asks before it edits files and before most commands that change or send something. AGENTS.md is not used until you trust this folder: /trust",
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
      "Omega rarely asks: it changes files and runs nearly every command without a question. Files can be lost that way.",
    );
    expect(line({ mode: "auto-edit" })).toBe(
      "Omega edits files without asking, and asks before most commands that change or send something.",
    );
    expect(line({ mode: "auto-edit", trusted: false })).toContain("asks before every command that does more than read.");
    expect(line({ mode: "plan", sandboxLine: NO_LANDLOCK })).toBe(
      "Omega only reads and plans.",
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
      "folder: not trusted (not decided yet). Every web page asks first, and every command that does more than read; its instruction files, skills and saved approvals are not used. To trust it: /trust",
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
      "folder: not trusted (for this chat; the next one asks again). Every web page asks first, and every command that does more than read",
    );
  });

  it("does not say that a command asks where none asks or none runs", () => {
    const home = mkdtempSync(path.join(tmpdir(), "omega-person-status-"));
    homes.push(home);
    const rows = (mode: StartSafetyInput["mode"], enforced = false, plain = false): string =>
      personStatusRows({
        workspaceRoot: path.join(home, "work"),
        env: { OMEGA_HOME: home, HOME: home },
        mode,
        confinement: { shell: { mountNamespace: { enforced } } } as never,
        platformNotes: ["browser: enabled"],
        plain,
      }).join("\n");
    for (const mode of ["full-access", "plan"] as const) {
      expect(rows(mode)).not.toMatch(/asks/u);
      expect(rows(mode)).toContain("instruction files, skills and saved approvals are not used");
      expect(rows(mode)).toContain("tools: browser: enabled");
    }
    for (const mode of ["default", "auto-edit"] as const) {
      expect(rows(mode)).toContain("commands: every command asks:");
      expect(rows(mode, true)).not.toContain("commands:");
      expect(rows(mode, true)).toContain("Every web page asks first, and every command that does more than read");
      expect(rows(mode, false, true)).toContain(
        "commands: each one asks first, because it could read",
      );
      expect(rows(mode, false, true)).not.toMatch(/isolation|tools:/u);
    }
  });

  it("names a tool only when a person can turn it on, or when it will change", () => {
    const tools = (...platformNotes: string[]): readonly string[] =>
      personStatusRows({
        workspaceRoot: tmpdir(),
        env: { OMEGA_HOME: path.join(tmpdir(), "omega-no-home"), HOME: tmpdir() },
        mode: "plan",
        platformNotes,
        plain: true,
      }).slice(1);
    expect(
      tools(
        "search_connectors: enabled (bundled registry, offline)",
        "web_search: set PARALLEL_API_KEY, TAVILY_API_KEY or EXA_API_KEY to enable",
        "browser: unavailable (no Chromium; run `npx -y playwright install chromium`; `omega doctor` shows more)",
      ),
    ).toEqual([
      "web search: off · it needs the key of such a service, for example PARALLEL_API_KEY",
      "browser: off · to turn it on: npx -y playwright install chromium",
    ]);
    expect(
      tools(
        "web_search: enabled (Google, named by OMEGA_SEARCH_PROVIDER); Google ends this API on 1 January 2027",
        "browser: unavailable (it did not start)",
        "something else",
      ),
    ).toEqual([
      "web search: Google ends this API on 1 January 2027",
      "browser: unavailable (it did not start)",
      "something else",
    ]);
  });
});
