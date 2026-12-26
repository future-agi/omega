import { describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { runUpdateCommand } from "./update-command.js";
import { performBundleUpdate } from "./bundle-update.js";
import { persistUpdateCheckState, readUpdateCheckState } from "./start-notice.js";

describe("pre-launch update security & UX regressions (cli)", () => {
  it("omega update rejects unknown flags with exit code 2", async () => {
    const out: string[] = [];
    const code = await runUpdateCommand(
      ["--chek"],
      { stdout: { write: (s: string) => { out.push(s); return true; } } as NodeJS.WritableStream },
      { kind: "git-checkout", root: "/tmp/nonexistent-omega-repo" }
    );
    expect(code).toBe(2);
    expect(out.join("")).toContain("unknown option: --chek");
  });

  it("performBundleUpdate skips a rolled-back version it is told to skip", async () => {
    const fakeFetch = async () =>
      new Response(
        JSON.stringify({
          version: "1.0.1",
          url: "https://releases.example.com/omega-cli-1.0.1.tgz",
          sha256: "a".repeat(64)
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    let swapCalled = false;
    const outcome = await performBundleUpdate({
      currentVersion: "1.0.0",
      installDir: "/tmp/fake-install",
      confirmed: true,
      isSkipped: (version) => version === "1.0.1",
      env: { OMEGA_RELEASE_BASE_URL: "https://releases.example.com" },
      seams: {
        fetchImpl: fakeFetch as typeof fetch,
        checkInstallOwner: () => ({ ok: true, installRoot: "/tmp/fake-install" }),
        applySwap: async () => { swapCalled = true; }
      }
    });
    expect(outcome.kind).toBe("up-to-date");
    expect(swapCalled).toBe(false);
  });

  it("performBundleUpdate refuses redirects to non-https non-loopback URLs", async () => {
    const fakeResponse = {
      ok: true,
      status: 200,
      url: "http://evil.example.com/latest.json",
      text: async () => JSON.stringify({ version: "1.0.1", url: "https://releases.example.com/a.tgz", sha256: "a".repeat(64) })
    } as unknown as Response;

    const outcome = await performBundleUpdate({
      currentVersion: "1.0.0",
      installDir: "/tmp/fake-install",
      confirmed: true,
      env: { OMEGA_RELEASE_BASE_URL: "https://releases.example.com" },
      seams: {
        fetchImpl: (async () => fakeResponse) as typeof fetch,
        checkInstallOwner: () => ({ ok: true, installRoot: "/tmp/fake-install" })
      }
    });
    expect(outcome.kind).toBe("error");
    if (outcome.kind === "error") {
      expect(outcome.reason).toContain("non-https");
    }
  });

  it("update-check.json persists and reads skippedVersion", () => {
    const home = mkdtempSync(path.join(tmpdir(), "omega-upd-state-"));
    try {
      const env = { OMEGA_HOME: home };
      expect(persistUpdateCheckState({ lastCheck: 123, latestVersion: "1.0.1", updateAvailable: true, skippedVersion: "1.0.1" }, env)).toBe(true);
      const state = readUpdateCheckState(env);
      expect(state?.skippedVersion).toBe("1.0.1");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
