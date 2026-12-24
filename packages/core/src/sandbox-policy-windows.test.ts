// The credential stores a command may not reach, on Windows. The list is built when the module loads, so each case loads
// it anew.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const realPlatform = process.platform;
afterEach(() => {
  Object.defineProperty(process, "platform", { value: realPlatform });
  vi.resetModules();
});

async function storesOn(platform: NodeJS.Platform): Promise<readonly string[]> {
  Object.defineProperty(process, "platform", { value: platform });
  vi.resetModules();
  return (await import("./sandbox-shell-confinement.js")).SANDBOX_DEFAULT_HOME_SECRET_PATHS;
}

const WINDOWS_STORES = [
  "AppData/Roaming/gcloud",
  "AppData/Roaming/GitHub CLI",
  "AppData/Roaming/gnupg",
  "AppData/Roaming/terraform.d",
  "AppData/Roaming/postgresql/pgpass.conf",
];

describe("credential stores on Windows", () => {
  it("adds the folders under AppData to the list, on Windows only", async () => {
    const linux = await storesOn("linux");
    expect(linux.some((store) => store.startsWith("AppData"))).toBe(false);
    expect(await storesOn("darwin")).toEqual(linux);
    expect(await storesOn("win32")).toEqual([...linux, ...WINDOWS_STORES]);
  });

  it("refuses a command that names one, however it is written", async () => {
    const stores = await storesOn("win32");
    const { LocalSandbox } = await import("./sandbox.js");
    const root = mkdtempSync(path.join(tmpdir(), "omega-stores-"));
    try {
      const sandbox = new LocalSandbox({
        mode: "local",
        root,
        confineShell: "off",
        antiLeak: {
          forbiddenPaths: stores.map((store) => path.join("/Users/me", store)),
          forbiddenCommandTokens: [],
        },
      });
      for (const file of [
        "/Users/me/AppData/Roaming/gcloud/credentials.db",
        "/Users/me/AppData/Roaming/GitHub CLI/hosts.yml",
      ]) {
        const { refusal } = await sandbox.inspectCommand({
          command: "bash",
          args: ["-lc", `cat "${file}"`],
        });
        expect(refusal, file).toMatch(/protected path/i);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
