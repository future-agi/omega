import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { deployCommand } from "./deploy-command.js";
import {
  interceptFrontierDeployArgs,
  parseCanaryStagesBps,
  runDeployPreflight,
  scrubDeployCliText
} from "./deploy-preflight.js";

const tempDirs: string[] = [];

function makeTempProject(files: Record<string, string>): string {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-w14-deploy-preflight-"));
  tempDirs.push(dir);
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(path.join(dir, name), content, "utf8");
  }
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("deploy frontier UX: --dry-run, --canary, --promote, --rollback, --status, pre-deploy secret scan", () => {
  it("runs --dry-run capability preflight and deterministic SHA-256 revision digest without mutating state", async () => {
    const dir = makeTempProject({
      "omega.studio.json": JSON.stringify({ name: "frontier-agent", entries: [{ id: "main", kind: "agent", module: "./index.js", export: "handler" }] }),
      "index.js": "export const handler = () => 'ok';\n"
    });

    const out: string[] = [];
    const err: string[] = [];
    const exit = await deployCommand(
      ["--dry-run", "--project", dir, "--name", "frontier-agent", "--canary", "auto", "--secret", "MODEL_API_KEY", "--budget-ceiling", "100", "--json"],
      { print: (l) => out.push(l), printError: (l) => err.push(l), env: {} }
    );

    expect(exit).toBe(0);
    expect(err).toEqual([]);
    const parsed = JSON.parse(out.join("\n")) as {
      ok: boolean;
      revisionDigest: string;
      canaryStagesBps: number[];
      secretScan: { passed: boolean; findings: unknown[] };
      budgetCeilingUsd: number;
    };
    expect(parsed.ok).toBe(true);
    expect(parsed.revisionDigest).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(parsed.canaryStagesBps).toEqual([0, 1_000, 5_000, 10_000]);
    expect(parsed.secretScan.passed).toBe(true);
    expect(parsed.budgetCeilingUsd).toBe(100);

    // Identical project produces identical SHA-256 revision digest.
    const report2 = runDeployPreflight({
      projectDir: dir,
      deploymentName: "frontier-agent",
      secretRefs: ["MODEL_API_KEY"],
      canarySpec: "auto",
      budgetCeilingUsd: 100
    });
    expect(report2.revisionDigest).toBe(parsed.revisionDigest);
  });

  it("fails closed on hardcoded secrets in project files or plain --env and NEVER leaks secret values", async () => {
    const fakeKey = ["sk", "proj", "0123456789abcdefABCDEF0123456789"].join("-");
    const dir = makeTempProject({
      "omega.studio.json": JSON.stringify({ name: "leaky-agent", entries: [] }),
      "config.ts": `export const leaked = "${fakeKey}";\n`
    });

    const out: string[] = [];
    const err: string[] = [];
    const exit = await deployCommand(
      ["--dry-run", "--project", dir, "--name", "leaky-agent", "--env", `MY_TOKEN=${fakeKey}`, "--json"],
      { print: (l) => out.push(l), printError: (l) => err.push(l), env: {} }
    );

    expect(exit).toBe(1);
    const combined = out.join("\n") + err.join("\n");
    expect(combined).not.toContain(fakeKey);
    const parsed = JSON.parse(out.join("\n")) as { ok: boolean; secretScan: { passed: boolean; findings: Array<{ location: string }> } };
    expect(parsed.ok).toBe(false);
    expect(parsed.secretScan.passed).toBe(false);
    expect(parsed.secretScan.findings.some((f) => f.location === "config.ts")).toBe(true);
    expect(parsed.secretScan.findings.some((f) => f.location === "--env MY_TOKEN")).toBe(true);
  });

  it("supports ergonomic --canary, --promote, --status, and --rollback shortcuts plus strict text scrubbing", () => {
    expect(parseCanaryStagesBps("auto")).toEqual([0, 1_000, 5_000, 10_000]);
    expect(parseCanaryStagesBps("25")).toEqual([0, 2_500, 10_000]);
    expect(parseCanaryStagesBps("10,50,100")).toEqual([0, 1_000, 5_000, 10_000]);
    expect(() => parseCanaryStagesBps("50,10")).toThrow();

    const statusRewrite = interceptFrontierDeployArgs(["--status", "--local-docker", "--name", "app"], {
      print: () => {},
      printError: () => {}
    });
    expect(statusRewrite).toEqual({ kind: "rewrite", rewrittenArgs: ["status", "--local-docker", "--name", "app"] });

    const rollbackRewrite = interceptFrontierDeployArgs(["--rollback=3", "--control-plane", "https://cp.example"], {
      print: () => {},
      printError: () => {}
    });
    expect(rollbackRewrite).toEqual({
      kind: "rewrite",
      rewrittenArgs: ["rollback", "3", "--control-plane", "https://cp.example"]
    });

    const dir = makeTempProject({
      "omega.studio.json": JSON.stringify({ name: "promo-agent", entries: [{ id: "main", kind: "agent", module: "./index.js", export: "handler" }] }),
      "index.js": "export const handler = () => 'ok';\n"
    });
    // Without --dry-run, --promote must NOT be intercepted as a local preflight no-op (DJ-001).
    expect(
      interceptFrontierDeployArgs(
        ["--promote", "--project", dir, "--name", "promo-agent", "--json"],
        { print: () => {}, printError: () => {} }
      )
    ).toBeUndefined();

    // With --dry-run, --promote runs preflight cleanly.
    const promoteOut: string[] = [];
    const promoteResult = interceptFrontierDeployArgs(
      ["--dry-run", "--promote", "--project", dir, "--name", "promo-agent", "--json"],
      { print: (l) => promoteOut.push(l), printError: () => {} }
    );
    expect(promoteResult).toEqual({ kind: "handled", exitCode: 0 });
    expect((JSON.parse(promoteOut.join("\n")) as { mode: string }).mode).toBe("promote");

    const syntheticBearer = ["Bearer", "secret_deploy_token_9876543210abcdef"].join(" ");
    const scrubbed = scrubDeployCliText(`Error: auth ${syntheticBearer} API_KEY=supersecretvalue123`);
    expect(scrubbed).not.toContain("secret_deploy_token_9876543210abcdef");
    expect(scrubbed).not.toContain("supersecretvalue123");
    expect(scrubbed).toContain("[REDACTED]");
  });
});
