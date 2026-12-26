import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { handleQuickShell } from "../input-workflow.js";
import { setManagedSettingsSystemPathForTests } from "../managed-settings.js";
import { stepEnd } from "./step-words.js";
import { noCommandRunsNoticeOnce, wayOutOfLimit } from "../sandbox-policy.js";
import { formatTuiToolNotRun, whyToolDidNotRun } from "./turn-error-copy.js";

// The beginnings are core's own (sandbox-shell-confinement.ts, sandbox-network-confinement.ts).
const SHELL =
  "Sandbox shell confinement is required but unavailable, so the command was refused: Landlock is active, but the Linux mount namespace it needs is unavailable. Recovery: set OMEGA_SHELL_CONFINEMENT=auto to run with interactive approval prompts.";
const NETWORK =
  "Sandbox network 'none' cannot be enforced for a local command on this host, so the command was refused: no user namespaces.";
const card = (error: string): string => formatTuiToolNotRun("shell", error)!;
const roots: string[] = [];
const OWN_WAY =
  process.platform === "linux"
    ? ["Or let this computer do it: omega doctor sandbox says how."]
    : [];

function managed(settings: object): string {
  const root = mkdtempSync(path.join(tmpdir(), "omega-way-out-"));
  roots.push(root);
  const file = path.join(root, "managed.json");
  writeFileSync(file, JSON.stringify(settings));
  setManagedSettingsSystemPathForTests(file);
  return file;
}

afterEach(() => {
  vi.unstubAllEnvs();
  setManagedSettingsSystemPathForTests(undefined);
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("a command refused because this computer cannot hold a limit", () => {
  it("names the variable, what to set and what follows, and does not speak of the connection", () => {
    vi.stubEnv("OMEGA_SHELL_CONFINEMENT", "requried");
    expect(card(SHELL)).toBe(
      [
        "Tool shell did not run: this computer cannot confine a command. [TUI-TOOL-004]",
        'OMEGA_SHELL_CONFINEMENT is set to "requried".',
        "Set it to auto and start Omega again: a command then also runs where it cannot be confined.",
        ...OWN_WAY,
      ].join("\n"),
    );
    vi.stubEnv("OMEGA_SANDBOX_NETWORK", "none");
    expect(card(NETWORK)).toContain(
      '\nOMEGA_SANDBOX_NETWORK is set to "none".\nSet it to full and start Omega again: ',
    );
  });

  it("offers no setting of the computer where the system has none: Windows, macOS", () => {
    vi.stubEnv("OMEGA_SHELL_CONFINEMENT", "required");
    for (const limit of ["shell", "network"] as const) {
      expect(wayOutOfLimit(limit, process.env, "linux").at(-1)).toContain("omega doctor sandbox");
      for (const platform of ["win32", "darwin"] as const) {
        const lines = wayOutOfLimit(limit, process.env, platform);
        expect(lines).toEqual(wayOutOfLimit(limit, process.env, "linux").slice(0, 2));
      }
    }
  });

  it("names the managed settings where they ask for it: the variable would not help", () => {
    const file = managed({ sandbox: { confineShell: "required", network: "none" } });
    vi.stubEnv("OMEGA_SHELL_CONFINEMENT", "auto");
    for (const [error, key, open] of [
      [SHELL, "confineShell", "auto"],
      [NETWORK, "network", "full"],
    ] as const) {
      expect(card(error)).toContain(
        `\nThe managed settings (${file}) ask for it with sandbox.${key}.\nWhoever manages this computer can set that to ${open}: `,
      );
      expect(card(error)).not.toContain("OMEGA_");
    }
  });

  it("names the launch where neither of them asks for it", () => {
    vi.stubEnv("OMEGA_SHELL_CONFINEMENT", "auto");
    vi.stubEnv("OMEGA_SANDBOX_NETWORK", undefined);
    expect(card(SHELL)).toContain(
      "\n--confine-shell or a permission profile asks for it.\nStart Omega without that:",
    );
    expect(card(NETWORK)).toContain("\n--sandbox-network or a permission profile asks for it.\n");
  });

  it("says it whole in the list of steps", () => {
    vi.stubEnv("OMEGA_SHELL_CONFINEMENT", "required");
    const output = card(SHELL);
    expect(whyToolDidNotRun(output)).toBe("this computer cannot confine a command");
    const step = { id: "1", name: "shell", state: "failed", output } as unknown as Parameters<
      typeof stepEnd
    >[0];
    expect(stepEnd(step, () => undefined)).toMatchObject({
      state: "notRun",
      result: "this computer cannot confine a command",
      tail: output.split("\n").slice(1),
    });
  });

  it("says it once in a chat, and again in another one", () => {
    vi.stubEnv("OMEGA_SHELL_CONFINEMENT", "required");
    const [chat, other] = [{}, {}];
    expect(noCommandRunsNoticeOnce(chat, "exit 1")).toBeUndefined();
    expect(noCommandRunsNoticeOnce(chat, SHELL)).toBe(
      '⚠ No command runs here: this computer cannot confine a command.\n  OMEGA_SHELL_CONFINEMENT is set to "required".\n  Set it to auto and start Omega again: a command then also runs where it cannot be confined.' +
        OWN_WAY.map((line) => `\n  ${line}`).join(""),
    );
    expect(noCommandRunsNoticeOnce(chat, SHELL)).toBeUndefined();
    expect(noCommandRunsNoticeOnce(other, SHELL)).toBeDefined();
  });

  it("says it for a typed ! line as well, and a script reads the refusal as before", async () => {
    vi.stubEnv("OMEGA_SHELL_CONFINEMENT", "required");
    const typed = async (json: boolean): Promise<string> => {
      let out = "";
      const refuses = new Proxy(
        {},
        {
          get: () => {
            throw new Error(SHELL);
          },
        },
      );
      await handleQuickShell({
        command: "ls -la | head",
        json,
        io: {
          env: process.env,
          stdout: {
            write: (text: string) => {
              out += text;
              return true;
            },
          },
        },
        sandbox: refuses,
        confirm: async () => true,
        escalation: () => undefined,
      } as unknown as Parameters<typeof handleQuickShell>[0]);
      return out;
    };
    expect(await typed(false)).toContain(
      '⚠ No command runs here: this computer cannot confine a command.\n    OMEGA_SHELL_CONFINEMENT is set to "required".\n    Set it to auto',
    );
    expect(await typed(true)).toContain("Sandbox shell confinement is required but unavailable");
  });

  it("leaves every other failure as it was", () => {
    expect(formatTuiToolNotRun("shell", "Sandbox exploded")).toBeUndefined();
    expect(
      formatTuiToolNotRun(
        "shell",
        "the text says: Sandbox shell confinement is required but unavailable",
      ),
    ).toBeUndefined();
  });
});
