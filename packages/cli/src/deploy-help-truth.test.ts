import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEPLOY_FLAGS, deployCommand, deployHelp, parseDeployArgs } from "./deploy-command.js";
import { renderPublicHelp } from "./help-public.js";
import { blockAt } from "./ts-source-reader.js";

const REMOTE = ["--control-plane", "https://control.example/omega", "--token-file", "/fixed-fake-missing-token", "--name", "sample"];
afterEach(() => { vi.restoreAllMocks(); });
function capture() {
  const out: string[] = [], err: string[] = [];
  return { out, err, io: { print: (s: string) => { out.push(s); }, printError: (s: string) => { err.push(s); }, env: {} } };
}

describe("CLI02r reference forms and CLI17/03r truthful help", () => {
  it.each(["status", "teardown"])("retains local and remote %s forms in the full reference and public projection", (action) => {
    // Structure guard on the existing reference seam, not execution of the monolithic CLI or a docs generator.
    const source = readFileSync(new URL("./cli-main.ts", import.meta.url), "utf8");
    const start = source.indexOf("function fullHelpText()");
    expect(start).toBeGreaterThanOrEqual(0);
    const body = blockAt(source.slice(start), 0);
    expect(body).toBeDefined();
    const reference = body!.split("\n").filter((line) => /^\s*omega deploy\b/.test(line)).join("\n");
    for (const text of [reference, renderPublicHelp(reference)]) {
      const forms = text.split("\n").filter((line) => line.trimStart().startsWith(`omega deploy ${action} `));
      expect(forms.some((line) => line.includes("--local-docker"))).toBe(true);
      const remote = forms.find((line) => line.includes("--control-plane"));
      expect(remote).toBeDefined();
      for (const flag of ["--control-plane <url>", "--token-file <path>", "--name <name>", "--json"]) expect(remote).toContain(flag);
      if (action === "teardown") expect(remote).toContain("--yes");
    }
  });

  it.each(["status", "teardown"])("keeps the existing %s remote form parseable and independently documented", (action) => {
    const parsed = parseDeployArgs([action, ...REMOTE, ...(action === "teardown" ? ["--yes"] : []), "--json"]);
    expect(parsed).toMatchObject({ action, target: "control-plane", name: "sample", json: true, yes: action === "teardown" });
    expect(deployHelp()).toContain(`omega deploy ${action} --control-plane`);
  });

  it("CLI17 documents text-on-stderr failures for --json without pinning unapproved prose", async () => {
    const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected fixture request"));
    const run = capture();
    expect(await deployCommand(["status", ...REMOTE, "--json"], run.io)).toBe(1);
    expect(run.out).toEqual([]);
    expect(run.err.length).toBeGreaterThan(0);
    expect(fetch).not.toHaveBeenCalled();
    const help = DEPLOY_FLAGS.find((flag) => flag.names.includes("--json"))?.help ?? "";
    expect(help).toMatch(/JSON/);
    expect(help).toMatch(/fail|error/i);
    expect(help).toMatch(/text/i);
    expect(help).toMatch(/stderr|standard error/i);
  });

  it("CLI03r keeps rotation recovery discoverable without a generic-server restart guarantee", () => {
    const lines = deployHelp().split("\n").filter((line) => /rotation/i.test(line));
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.join("\n")).toMatch(/UI|instructions/i);
    expect(lines.join("\n")).not.toMatch(/rotation restarts the live revision|owner\/admin authorization.*required/i);
  });
});
