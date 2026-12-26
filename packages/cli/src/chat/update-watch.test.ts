import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readUpdateCheckState, type UpdateCheckState } from "../update/start-notice.js";
import type { InstallMethod } from "../update/update-command.js";
import { createUpdateWatch, restartedLine, type UpdateWatchInput } from "./update-watch.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const npm: InstallMethod = {
  kind: "npm-registry",
  packageName: "@future-agi/omega",
  version: "1.9.1",
  prefix: "/usr/local",
};
const HOUR = 3_600_000;

function fixture(input: Partial<UpdateWatchInput> = {}, extra: NodeJS.ProcessEnv = {}) {
  const home = mkdtempSync(path.join(os.tmpdir(), "omega-watch-"));
  roots.push(home);
  const env: NodeJS.ProcessEnv = { OMEGA_HOME: home, ...extra };
  const clock = { now: 1_000 * HOUR };
  const next = { version: "1.9.1" };
  let checks = 0;
  const found = (state: Partial<UpdateCheckState>): void => {
    mkdirSync(home, { recursive: true });
    writeFileSync(
      path.join(home, "update-check.json"),
      JSON.stringify({ lastCheck: clock.now, installedBy: "npm", ...state }),
    );
  };
  found({ latestVersion: "1.9.1" });
  const watch = createUpdateWatch({
    cwd: home,
    env,
    running: "1.9.1",
    method: npm,
    platform: "linux",
    now: () => clock.now,
    startVersion: () => next.version,
    startCheck: () => {
      checks += 1;
    },
    writable: () => true,
    ...input,
  });
  return { env, watch, clock, next, found, checks: () => checks };
}

describe("what an open chat says about updates", () => {
  it("says once for each version that it is ready", () => {
    const f = fixture();
    expect(f.watch.poll()).toBeUndefined();
    f.next.version = "1.9.2";
    expect(f.watch.poll()).toBe("Omega 1.9.2 is ready. Restart to use it: /restart");
    expect(f.watch.ready()).toBe("1.9.2");
    expect(f.watch.poll()).toBeUndefined();
    f.next.version = "1.9.3";
    expect(f.watch.poll()).toBe("Omega 1.9.3 is ready. Restart to use it: /restart");
    f.next.version = "1.9.0"; // rolled back in another terminal
    expect(f.watch.poll()).toBeUndefined();
    expect(f.watch.ready()).toBeUndefined();
  });

  it("starts the daily check again in a chat that stays open for days, at most once an hour while it cannot run", () => {
    const f = fixture();
    f.watch.poll();
    expect(f.checks()).toBe(0);
    f.clock.now += 25 * HOUR;
    f.watch.poll();
    f.watch.poll();
    expect(f.checks()).toBe(1);
    f.clock.now += HOUR;
    f.watch.poll();
    expect(f.checks()).toBe(2);
    f.found({ latestVersion: "1.9.1" }); // it ran
    f.clock.now += 2 * HOUR;
    f.watch.poll();
    expect(f.checks()).toBe(2);
  });

  it.each([
    ["an install.sh copy", { kind: "npm-bundle", version: "1.9.1" }],
    ["a source checkout", { kind: "git-checkout", root: "/src/omega" }],
  ] as const)(
    "leaves the check of %s to the launch: its updater waits for the chat to close, so a second one only piles up",
    (_name, method) => {
      const f = fixture({ method });
      f.clock.now += 25 * HOUR;
      for (let hour = 0; hour < 5; hour += 1) {
        f.watch.poll();
        f.clock.now += HOUR;
      }
      expect(f.checks()).toBe(0);
      f.next.version = "1.9.2"; // updated in another terminal: the chat still says so
      expect(f.watch.poll()).toBe("Omega 1.9.2 is ready. Restart to use it: /restart");
    },
  );

  it("goes on checking after the clock was set back", () => {
    const f = fixture();
    f.clock.now += 25 * HOUR;
    f.watch.poll();
    expect(f.checks()).toBe(1);
    f.clock.now -= 100 * HOUR;
    f.watch.poll();
    expect(f.checks()).toBe(2);
  });

  it("says nothing while Omega is still getting the new version ready, or when it was skipped or named at launch", () => {
    const f = fixture();
    f.found({ latestVersion: "1.9.2" });
    expect(f.watch.poll()).toBeUndefined();
    const skipped = fixture({}, { OMEGA_NO_AUTO_UPDATE: "1" });
    skipped.found({ latestVersion: "1.9.2", skippedVersion: "1.9.2" });
    expect(skipped.watch.poll()).toBeUndefined();
    skipped.found({ latestVersion: "1.9.2", skippedVersion: "1.9.5", alsoSkipped: ["1.9.2"] }); // 1.9.5 was withdrawn
    expect(skipped.watch.poll()).toBeUndefined();
    const named = fixture({ announced: "1.9.2" }, { OMEGA_NO_AUTO_UPDATE: "1" });
    named.found({ latestVersion: "1.9.2" });
    expect(named.watch.poll()).toBeUndefined();
  });

  it.each([
    [
      "updates are off",
      {},
      { OMEGA_NO_AUTO_UPDATE: "1" },
      {},
      "Omega 1.9.2 is available. Update it in another terminal with: omega update",
    ],
    [
      "npm's folder is read-only",
      { writable: () => false },
      {},
      {},
      "Omega 1.9.2 is available. You cannot write to /usr/local/lib/node_modules. Ask its owner to close all Omega windows and run: npm install -g @future-agi/omega@latest",
    ],
    [
      "the folder of the command is read-only",
      { writable: (dir: string) => dir !== "/usr/local/bin" },
      {},
      {},
      "Omega 1.9.2 is available. Close all Omega windows, then run: omega update",
    ],
    [
      "Windows",
      { platform: "win32" },
      {},
      {},
      "Omega 1.9.2 is available. Close all Omega windows, then run: npm install -g @future-agi/omega@latest",
    ],
    [
      "a project's own copy",
      { method: { kind: "npm-registry", packageName: "@future-agi/omega", version: "1.9.1" } },
      {},
      {},
      "Omega 1.9.2 is available. Close all Omega windows, then run in your project folder: npm install @future-agi/omega@latest",
    ],
    [
      "Homebrew",
      {
        method: {
          kind: "homebrew",
          formula: "future-agi/tap/omega",
          version: "1.9.1",
          prefix: "/opt/homebrew",
        },
      },
      {},
      { installedBy: "homebrew" },
      "Omega 1.9.2 is available. Update it in another terminal with: omega update  Then: /restart",
    ],
    [
      "it stores new data",
      {},
      {},
      { notReady: { version: "1.9.2", why: "data" } },
      "Omega 1.9.2 is available. It stores data in a new way, so close all Omega windows, then run: omega update",
    ],
    [
      "npm left out a package",
      {},
      {},
      { missingPackage: "playwright" },
      "Omega 1.9.2 is available. Update it in another terminal with: omega update  npm left out playwright, so Omega did not install it by itself (the browser tools do not work then).",
    ],
  ] as const)(
    "names the command when %s, once and without sudo",
    (_name, input, extra, state, line) => {
      const f = fixture(input as Partial<UpdateWatchInput>, extra);
      f.found({ latestVersion: "1.9.2", ...(state as Partial<UpdateCheckState>) });
      const said = f.watch.poll();
      expect(said).toBe(line);
      expect(said).not.toContain("sudo");
      expect(f.watch.poll()).toBeUndefined();
    },
  );

  it("says in plain words that a version did not start here", () => {
    const f = fixture();
    f.found({ latestVersion: "1.9.2", notReady: { version: "1.9.2", why: "start" } });
    expect(f.watch.poll()).toMatch(
      /^Omega 1\.9\.2 did not start on this computer, so you keep Omega 1\.9\.1\. Omega will not try 1\.9\.2 again\. Details: .*auto-update\.log$/u,
    );
  });

  it("says once, in the first window that asks, that it cannot tell whether another Omega is open", () => {
    const f = fixture();
    f.found({ latestVersion: "1.9.2", updateAvailable: true, sessionsUnclear: "new" });
    expect(f.watch.poll()).toMatch(
      /^Omega 1\.9\.2 is available\. Update it in another terminal with: omega update {2}Omega cannot tell whether another Omega is open, so it did not install it by itself\. Details: .*auto-update\.log$/u,
    );
    expect(readUpdateCheckState(f.env)?.sessionsUnclear).toBe("told"); // the next start need not say it again
  });

  it.each([["OMEGA_NO_UPDATE_CHECK"], ["OMEGA_OFFLINE"]])(
    "%s: names no version it would have to ask for",
    (name) => {
      const f = fixture({ writable: () => false }, { [name]: "1" });
      f.found({ latestVersion: "1.9.2" });
      expect(f.watch.poll()).toBeUndefined();
    },
  );

  it("says after a restart that the chat was changed in another window", () => {
    const note = { sessionId: "s", fromVersion: "1.9.1", changedElsewhere: true };
    expect(restartedLine(note, "1.9.2").split("\n")).toEqual([
      "You are now on Omega 1.9.2 (before: 1.9.1). /changelog shows what changed.",
      "Another window also wrote in this chat. You now see its messages too.",
    ]);
  });

  it("says after a restart which version runs, and that full access ended", () => {
    expect(restartedLine({ sessionId: "s", fromVersion: "1.9.1" }, "1.9.2")).toBe(
      "You are now on Omega 1.9.2 (before: 1.9.1). /changelog shows what changed.",
    );
    expect(
      restartedLine({ sessionId: "s", fromVersion: "1.9.2", fullAccessEnded: true }, "1.9.2"),
    ).toBe(
      "Restarted. This is still Omega 1.9.2.\nFull access is off after a restart. To turn it on: /mode full-access",
    );
  });
});
