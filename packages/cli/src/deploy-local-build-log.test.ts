import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { deployCommand } from "./deploy-command.js";

const NAME = "sample";
const TOKEN = "Tk3_-" + "a".repeat(38);
let root: string, directory: string;
function record() {
  writeFileSync(path.join(directory, "deployment.json"), JSON.stringify({ schema: "omega-local-deployment/1", name: NAME, prefix: "omega-deploy", port: 43123,
    volume: "v", studio: false, current: 2, revisions: [1, 2].map((n) => ({ revision: n, image: `i${n}`, container: `c${n}`, createdAt: "2026-11-01T00:00:00Z",
      status: n === 2 ? "live" : "replaced", bundleSha256: String(n).repeat(64), contentSha256: "c".repeat(64) })) }));
}
beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-local-buildlog-cli-")));
  directory = path.join(root, ".omega", "deploy", "local", NAME);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  record();
  writeFileSync(path.join(directory, "token"), `${TOKEN}\n`, { mode: 0o600 });
  writeFileSync(path.join(directory, "build-r2.log"), ["Step 1/4 : FROM runtime", "Step 2/4 : COPY . .", `curl -H "Authorization: Bearer ${TOKEN}" https://x`, "Successfully built"].join("\n") + "\n", { mode: 0o600 });
});
afterEach(() => { rmSync(root, { recursive: true, force: true }); });
function capture() {
  const out: string[] = [], err: string[] = [];
  return { out, err, io: { print: (text: string) => { out.push(text); }, printError: (text: string) => { err.push(text); }, env: {} } };
}
const flags = () => ["--local-docker", "--project", root, "--name", NAME, "--build"];

describe("omega deploy logs --build --local-docker", () => {
  it("LOGS-LOCAL-BUILD prints the current revision's kept build output, in order", async () => {
    const run = capture();
    expect(await deployCommand(["logs", ...flags()], run.io)).toBe(0);
    expect(run.out[0]).toBe("Step 1/4 : FROM runtime");
    expect(run.out).toHaveLength(4);
    expect(run.out[3]).toBe("Successfully built");
  });

  it("LOGS-LOCAL-BUILD-MASKED masks a credential-looking build line with the output redactor", async () => {
    const run = capture();
    expect(await deployCommand(["logs", ...flags()], run.io)).toBe(0);
    expect(run.out.join("\n")).not.toContain(TOKEN);
    expect(run.out.join("\n")).toContain("[redacted]");
  });

  it("LOGS-LOCAL-BUILD-AFTER --after N skips the first N lines; --json prints one object per line with its number", async () => {
    const run = capture();
    expect(await deployCommand(["logs", ...flags(), "--after", "2"], run.io)).toBe(0);
    expect(run.out).toHaveLength(2);
    expect(run.out[1]).toBe("Successfully built");
    const json = capture();
    expect(await deployCommand(["logs", ...flags(), "--after", "3", "--json"], json.io)).toBe(0);
    expect(json.out.map((line) => JSON.parse(line))).toEqual([{ kind: "line", sequence: 4, line: "Successfully built" }, { kind: "end", reason: "complete" }]);
    const bad = capture();
    expect(await deployCommand(["logs", "--local-docker", "--project", root, "--name", NAME, "--after", "1"], bad.io)).not.toBe(0);
    expect(bad.err.join("\n")).toMatch(/--after/);
  });

  it("LOGS-LOCAL-BUILD-OLD-REVISION says no build log was kept and exits 1", async () => {
    const run = capture();
    expect(await deployCommand(["logs", ...flags(), "--revision", "1"], run.io)).toBe(1);
    expect(run.err.join("\n")).toContain("no build log was kept for revision 1");
  });

  it("LOGS-LOCAL-BUILD-SYMLINK-REFUSED does not read a log that is a link", async () => {
    writeFileSync(path.join(root, "outside.log"), "outside\n");
    rmSync(path.join(directory, "build-r2.log"));
    symlinkSync(path.join(root, "outside.log"), path.join(directory, "build-r2.log"));
    const run = capture();
    expect(await deployCommand(["logs", ...flags()], run.io)).toBe(1);
    expect(run.out.join("\n")).not.toContain("outside");
  });
});
