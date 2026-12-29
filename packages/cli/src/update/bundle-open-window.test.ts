// The background update of a copy from install.sh while windows are open: it waits for the last one and then updates.
import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { withUpdateWait } from "./auto-update.js";
import { waitForLauncherExit } from "./package-manager-update.js";
import { readUpdateCheckState } from "./start-notice.js";
import { runUpdateCommand } from "./update-command.js";

const children: ChildProcess[] = [];
let root = "";
let installDir = "";
beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-open-window-")));
  installDir = path.join(root, "omega", "node_modules", "@omega", "cli");
  mkdirSync(path.join(installDir, ".omega-sessions"), { recursive: true });
  vi.stubEnv("OMEGA_HOME", path.join(root, "home"));
});
afterEach(() => {
  vi.unstubAllEnvs();
  for (const child of children.splice(0)) child.kill("SIGKILL");
  rmSync(root, { recursive: true, force: true });
});

const marker = (pid: number | undefined): string =>
  path.join(installDir, ".omega-sessions", String(pid));

/** A window: a process whose launcher left its marker in the install. */
function openWindow(): { close(): Promise<void>; readonly pid: number | undefined } {
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
  children.push(child);
  writeFileSync(marker(child.pid), "");
  return {
    pid: child.pid,
    async close() {
      const gone = once(child, "exit");
      child.kill("SIGKILL");
      await gone;
    },
  };
}

/** The window that started the update. This test's own parent stands in for the launcher between the two. */
function startingWindow(): ReturnType<typeof openWindow> {
  const window = openWindow();
  writeFileSync(marker(process.ppid), String(window.pid));
  return window;
}

const isOver = async (wait: Promise<unknown>, ms: number): Promise<boolean> =>
  await Promise.race([
    wait.then(() => true),
    new Promise<boolean>((resolve) => setTimeout(() => resolve(false), ms)),
  ]);

describe("the background update of an install.sh copy", { timeout: 60_000 }, () => {
  it("waits for every open window, then installs the version that is newest", async () => {
    const [first, second] = [startingWindow(), openWindow()];
    const env = {
      ...process.env,
      OMEGA_RELEASE_BASE_URL: "https://releases.example.com",
      OMEGA_AUTO_UPDATE: "1",
    };
    const applySwap = vi.fn(async () => undefined);
    const fetchImpl = (async (input: string | URL | Request) =>
      String(input).endsWith("latest.json")
        ? Response.json({
            version: "0.2.0",
            url: "https://releases.example.com/omega.tgz",
            sha256: "a".repeat(64),
          })
        : new Response("omega")) as typeof fetch;
    const update = runUpdateCommand(
      ["--auto", "--background"],
      { env },
      { kind: "npm-bundle", version: "0.1.0" },
      {
        installDir,
        bundleSeams: {
          fetchImpl,
          applySwap,
          computeSha256: () => "a".repeat(64),
          checkInstallOwner: () => ({ ok: true, installRoot: path.join(root, "omega") }),
        },
      },
    );
    await first.close();
    expect(await isOver(update, 7_000)).toBe(false);
    expect(applySwap).not.toHaveBeenCalled();
    await second.close();
    expect(await update).toBe(0);
    expect(applySwap).toHaveBeenCalledTimes(1);
    expect(readUpdateCheckState(env)).toMatchObject({ autoUpdatedTo: "0.2.0" });
  });

  it("only one of them waits for an install, and none is left behind", async () => {
    const window = startingWindow();
    await withUpdateWait(process.env, installDir, async () => {
      expect(await waitForLauncherExit(installDir)).toBe(false);
    });
    const waiting = waitForLauncherExit(installDir);
    expect(await waitForLauncherExit(installDir)).toBe(false);
    await window.close();
    expect(await waiting).toBe(true);
    expect(readdirSync(path.join(root, "home"))).toEqual([]);
  });
});
