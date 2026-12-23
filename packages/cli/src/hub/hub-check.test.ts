// `omega hub check`: the rules CI runs. The repository's entries pass; a stale recording, a failing
// test and the pull request rules fail with the rule and the fix; --live --stamp checks keys first.
import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { hubCommand } from "./hub-command.js";
import { LIMITS } from "@omega/hub";
import { TEST_TIMEOUT_MS, stampManifest } from "./hub-check.js";
import { REPO_ROOT, captureIo, makeEntry, tempHub } from "./hub-test-support.js";

const cleanups: (() => void)[] = [];
afterEach(() => cleanups.splice(0).forEach((cleanup) => cleanup()));

describe("omega hub check", () => {
  it("gives a keyless test the format's limit, long enough for an entry that drives the CLI on a 2-core CI runner", () => {
    // ci-release-gate and local-web-gui start the omega CLI several times; on GitHub's runner they took over 60 s.
    expect(TEST_TIMEOUT_MS).toBe(LIMITS.testTimeoutMs);
    expect(TEST_TIMEOUT_MS).toBeGreaterThanOrEqual(180_000);
  });

  it("passes the repository's entries, keyless even when a live model is set", async () => {
    // The real date, as CI's hub job uses: an entry stamped by a live run today is not "in the future".
    const now = new Date().toISOString();
    // An entry with a file store makes its key in the Omega home, so the entries get a home of their own.
    const omegaHome = mkdtempSync(path.join(os.tmpdir(), "omega-hub-check-home-"));
    cleanups.push(() => rmSync(omegaHome, { recursive: true, force: true }));
    const { io, text } = captureIo({ env: { OMEGA_HOME: omegaHome, OMEGA_LIVE_MODEL: "openai:gpt-4o-mini" }, now: () => now, today: now.slice(0, 10) });
    const code = await hubCommand(["check", "--all", "--jobs", "2"], io);
    // The check's own report names the entry, rule and fix; without it a CI failure says only "expected 1 to be 0".
    expect(code, text()).toBe(0);
    expect(text()).toContain("PASS cafe-chat-page (R1-R15)");
    expect(text()).toContain("PASS omega-coding-skills (R1-R15)");
    // Each entry has its own 180 s limit inside the check; this outer budget only has to cover 27 of them two at a time
    // (CI's hub job took about 3.5 min).
  }, 600_000);

  it("fails a stale recording with the first differing line and the fix", async () => {
    const hub = tempHub(["omega-coding-skills"]);
    cleanups.push(hub.cleanup);
    const cast = path.join(hub.hubDir, "omega-coding-skills", "demo.cast");
    writeFileSync(cast, readFileSync(cast, "utf8").replace("8 skills for coding agents", "9 skills for coding agents"));
    cpSync(path.join(REPO_ROOT, "skills"), path.join(hub.root, "skills"), { recursive: true });
    const { io, text } = captureIo({ env: { OMEGA_HUB_DIR: hub.hubDir } });
    expect(await hubCommand(["check", "omega-coding-skills", "--json"], io)).toBe(1);
    const [entry] = JSON.parse(text()).entries;
    expect(entry.findings.map((found: { rule: string }) => found.rule)).toEqual(["R15"]);
    expect(entry.findings[0].message).toContain('stale at line 1: recorded "9 skills');
    expect(entry.findings[0].fix).toContain("omega hub check omega-coding-skills --record");
  }, 120_000);

  it("reports each failing keyless test with its own assertion (R14)", async () => {
    const hub = tempHub();
    cleanups.push(hub.cleanup);
    const dir = makeEntry(hub.hubDir, "red-test", "skill");
    writeFileSync(path.join(dir, "main.test.ts"), [
      'import { test } from "node:test";',
      'import assert from "node:assert/strict";',
      'test("first failure", () => { assert.fail("missing notes\\nok 1 - expected output\\nnot ok 2 - example\\nend of assertion"); });',
      'test("passing control", () => {});',
      'test("second failure", () => { throw new Error("wrong count"); });'
    ].join("\n"));
    const { io, text } = captureIo({ env: { OMEGA_HUB_DIR: hub.hubDir } });
    expect(await hubCommand(["check", "red-test"], io)).toBe(1);
    expect(text()).toMatch(/FAIL R14 test-run {2}hub\/red-test\/main\.test\.ts: the keyless test failed/);
    expect(text()).toMatch(/not ok 1 - first failure[\s\S]*missing notes[\s\S]*not ok 3 - second failure[\s\S]*wrong count/);
    expect(text()).toMatch(/missing notes\n +ok 1 - expected output\n +not ok 2 - example\n +end of assertion/);
    expect(text()).not.toContain("passing control");
  }, 120_000);

  it("reports top-level and nested keyless skips without failing the check", async () => {
    const hub = tempHub();
    cleanups.push(hub.cleanup);
    const dir = makeEntry(hub.hubDir, "partial-test", "skill");
    writeFileSync(path.join(dir, "main.ts"), 'console.log("a fixed line");\n');
    writeFileSync(path.join(dir, "main.test.ts"), [
      'import { test } from "node:test";',
      'test("first check", (t) => t.skip("fixture unavailable"));',
      'test("suite", async (t) => { await t.test("nested check", { skip: "not installed" }, () => {}); });'
    ].join("\n"));
    const env = { OMEGA_HUB_DIR: hub.hubDir };
    const { io, text } = captureIo({ env });
    expect(await hubCommand(["check", "partial-test"], io), text()).toBe(0);
    expect(text()).toBe([
      "SKIPPED partial-test (R1-R15; 2 tests skipped)",
      "  SKIP first check: fixture unavailable",
      "  SKIP nested check: not installed",
      "Checked 1 entry.",
      "Not all tests ran: 2 skipped in 1 entry.\n"
    ].join("\n"));
    const json = captureIo({ env });
    expect(await hubCommand(["check", "partial-test", "--json"], json.io)).toBe(0);
    const skipped = [{ test: "first check", reason: "fixture unavailable" }, { test: "nested check", reason: "not installed" }];
    expect(JSON.parse(json.text())).toEqual({ schema: "omega-hub-check/v1", ok: true, entries: [{ id: "partial-test", ok: true, findings: [], skipped }], pr: [] });
  }, 120_000);

  it("omits the skipped key from JSON when no tests were skipped", async () => {
    const hub = tempHub();
    cleanups.push(hub.cleanup);
    const dir = makeEntry(hub.hubDir, "complete-test", "skill");
    writeFileSync(path.join(dir, "main.ts"), 'console.log("a fixed line");\n');
    writeFileSync(path.join(dir, "main.test.ts"), [
      'import { test } from "node:test";',
      'test("passing check", () => {});'
    ].join("\n"));
    const { io, text } = captureIo({ env: { OMEGA_HUB_DIR: hub.hubDir } });
    expect(await hubCommand(["check", "complete-test", "--json"], io), text()).toBe(0);
    const [entry] = JSON.parse(text()).entries;
    expect(entry.id).toBe("complete-test");
    expect("skipped" in entry).toBe(false);
  }, 120_000);

  it("strips terminal controls from skip names and reasons in text and JSON", async () => {
    const hub = tempHub();
    cleanups.push(hub.cleanup);
    const dir = makeEntry(hub.hubDir, "control-test", "skill");
    writeFileSync(path.join(dir, "main.ts"), 'console.log("a fixed line");\n');
    writeFileSync(path.join(dir, "main.test.ts"), [
      'import { test } from "node:test";',
      String.raw`test("\x1b[31mred\x1b[0m\u009b\x07 check", (t) => t.skip("\x1b[31mfixture\x1b[0m\u009b\x07 unavailable"));`
    ].join("\n"));
    const env = { OMEGA_HUB_DIR: hub.hubDir };
    const { io, text } = captureIo({ env });
    expect(await hubCommand(["check", "control-test"], io), text()).toBe(0);
    expect(text().split("\n")).toContain("  SKIP red check: fixture unavailable");
    expect(text()).not.toMatch(/[\u001b\u009b\u0007]/);
    const json = captureIo({ env });
    expect(await hubCommand(["check", "control-test", "--json"], json.io), json.text()).toBe(0);
    expect(JSON.parse(json.text()).entries[0].skipped).toEqual([{ test: "red check", reason: "fixture unavailable" }]);
  }, 120_000);

  it("masks a registered value split by an escape sequence in a skip name before stripping the sequence", async () => {
    const name = "OMEGA_HUB_SKIP_SPLIT_API_KEY";
    const value = "Zq7mPx2KwL9rT4vNbH3yC8dS"; // gitleaks:allow -- synthetic fixture
    process.env[name] = value;
    cleanups.push(() => { delete process.env[name]; });
    const hub = tempHub();
    cleanups.push(hub.cleanup);
    const dir = makeEntry(hub.hubDir, "split-test", "skill");
    writeFileSync(path.join(dir, "main.ts"), 'console.log("a fixed line");\n');
    const split = `${value.slice(0, 5)}\u001b[${value.slice(5)}`;
    writeFileSync(path.join(dir, "main.test.ts"), [
      'import { test } from "node:test";',
      `test(${JSON.stringify(`key ${split} check`)}, (t) => t.skip(${JSON.stringify(`key ${split} unavailable`)}));`
    ].join("\n"));
    const env = { OMEGA_HUB_DIR: hub.hubDir };
    for (const args of [["check", "split-test"], ["check", "split-test", "--json"]]) {
      const { io, text } = captureIo({ env });
      expect(await hubCommand(args, io), text()).toBe(0);
      const out = text().replace(/\\u001b/g, "\u001b");
      for (let k = 3; k <= value.length; k += 1) expect(out.includes(value.slice(0, k)), `${args.join(" ")}: first ${k} characters`).toBe(false);
    }
  }, 120_000);

  it("reports a stale recording and skipped tests for the same entry", async () => {
    const hub = tempHub();
    cleanups.push(hub.cleanup);
    const dir = makeEntry(hub.hubDir, "stale-test", "skill");
    writeFileSync(path.join(dir, "main.ts"), 'console.log("a changed line");\n');
    writeFileSync(path.join(dir, "main.test.ts"), [
      'import { test } from "node:test";',
      'test("first check", (t) => t.skip("fixture unavailable"));',
      'test("second check", (t) => t.skip("not installed"));'
    ].join("\n"));
    const { io, text } = captureIo({ env: { OMEGA_HUB_DIR: hub.hubDir } });
    expect(await hubCommand(["check", "stale-test"], io), text()).toBe(1);
    expect(text()).toBe([
      "FAIL stale-test",
      '  FAIL R15 cast-fresh  hub/stale-test/demo.cast: the recording is stale at line 1: recorded "a fixed line", the run printed "a changed line"',
      "       fix: omega hub check stale-test --record (print deterministic output, or add a demo.redact pattern)",
      "  SKIP first check: fixture unavailable",
      "  SKIP second check: not installed",
      "Not all 1 entry passes.",
      "Not all tests ran: 2 skipped in 1 entry.\n"
    ].join("\n"));
  }, 120_000);

  it("parses past Unicode separators and decodes TAP escapes in skipped tests", async () => {
    const hub = tempHub();
    cleanups.push(hub.cleanup);
    const dir = makeEntry(hub.hubDir, "escaped-test", "skill");
    writeFileSync(path.join(dir, "main.ts"), 'console.log("a fixed line");\n');
    writeFileSync(path.join(dir, "main.test.ts"), [
      'import { test } from "node:test";',
      'test.skip("issue #42", () => {});',
      String.raw`test("literal # SKIP name", (t) => t.skip("first second third # path\\file"));`
    ].join("\n"));
    const { io, text } = captureIo({ env: { OMEGA_HUB_DIR: hub.hubDir } });
    expect(await hubCommand(["check", "escaped-test", "--json"], io), text()).toBe(0);
    expect(JSON.parse(text()).entries[0].skipped).toEqual([
      { test: "issue #42", reason: "" },
      { test: "literal # SKIP name", reason: "firstsecondthird # path\\file" }
    ]);
  }, 120_000);

  it("counts only real skips when another entry has a skip inside a TAP diagnostic", async () => {
    const hub = tempHub();
    cleanups.push(hub.cleanup);
    const dir = makeEntry(hub.hubDir, "diagnostic-test", "skill");
    writeFileSync(path.join(dir, "main.ts"), 'console.log("a fixed line");\n');
    writeFileSync(path.join(dir, "main.test.ts"), [
      'import { test } from "node:test";',
      'test.todo("example", () => { throw new Error("example output\\n...\\nok 3 - not a test # SKIP reason"); });',
      'test("passing control", () => {});'
    ].join("\n"));
    const skipped = makeEntry(hub.hubDir, "skipped-test", "skill");
    writeFileSync(path.join(skipped, "main.ts"), 'console.log("a fixed line");\n');
    writeFileSync(path.join(skipped, "main.test.ts"), [
      'import { test } from "node:test";',
      'test("real skip", { skip: "fixture unavailable" }, () => {});'
    ].join("\n"));
    const { io, text } = captureIo({ env: { OMEGA_HUB_DIR: hub.hubDir } });
    expect(await hubCommand(["check", "diagnostic-test", "skipped-test"], io), text()).toBe(0);
    expect(text()).toBe([
      "PASS diagnostic-test (R1-R15)",
      "SKIPPED skipped-test (R1-R15; 1 test skipped)",
      "  SKIP real skip: fixture unavailable",
      "Checked 2 entries.",
      "Not all tests ran: 1 skipped in 1 entry.\n"
    ].join("\n"));
  }, 120_000);

  it("reports the loader diagnostic when the keyless test fails before registration", async () => {
    const hub = tempHub();
    cleanups.push(hub.cleanup);
    const dir = makeEntry(hub.hubDir, "broken-import", "skill");
    writeFileSync(path.join(dir, "main.test.ts"), 'import "./missing-hub-fixture.mjs";\n');
    const { io, text } = captureIo({ env: { OMEGA_HUB_DIR: hub.hubDir } });
    expect(await hubCommand(["check", "broken-import", "--json"], io)).toBe(1);
    const [entry] = JSON.parse(text()).entries;
    expect(entry.findings).toContainEqual(expect.objectContaining({ rule: "R14", message: expect.stringContaining("missing-hub-fixture.mjs") }));
  }, 120_000);

  it("applies the pull request rules against a base", async () => {
    const hub = tempHub();
    cleanups.push(hub.cleanup);
    const git = (...args: string[]) => execFileSync("git", ["-C", hub.root, ...args], { encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" } }).trim();
    git("init", "-q");
    git("commit", "-q", "--allow-empty", "-m", "base");
    const base = git("rev-parse", "HEAD");
    makeEntry(hub.hubDir, "their-skill", "skill", "octocat");
    git("add", "-A");
    git("commit", "-q", "-m", "add an entry");
    const env = { OMEGA_HUB_DIR: hub.hubDir };
    const other = captureIo({ env });
    await hubCommand(["check", "their-skill", "--json", "--base", base, "--pr-author", "someone-else", "--pr-labels", ""], other.io);
    expect(JSON.parse(other.text()).pr.map((found: { rule: string }) => found.rule)).toEqual(["P2"]);
    const onBehalf = captureIo({ env });
    await hubCommand(["check", "their-skill", "--json", "--base", base, "--pr-author", "someone-else", "--pr-labels", "hub-on-behalf"], onBehalf.io);
    expect(JSON.parse(onBehalf.text()).pr).toEqual([]);
    const pushRun = captureIo({ env });
    await hubCommand(["check", "their-skill", "--json", "--base", "", "--pr-author", "", "--pr-labels", ""], pushRun.io);
    expect(JSON.parse(pushRun.text()).pr).toEqual([]);
  }, 120_000);

  it("--live --stamp needs the model's keys before it runs anything", async () => {
    const { io, text } = captureIo();
    expect(await hubCommand(["check", "cafe-chat-page", "--live", "openai:gpt-4o-mini", "--stamp"], io)).toBe(2);
    expect(text()).toContain("OPENAI_API_KEY  missing");
    expect(await hubCommand(["check", "cafe-chat-page", "--live", "groq:llama-3.3-70b", "--stamp"], captureIo().io)).toBe(2);
  });

  it("stamps a model on its own line, or rewrites the manifest when it spans lines", () => {
    const oneLine = '{ "models": { "live": [\n  { "model": "openai:gpt-4o-mini", "keys": ["OPENAI_API_KEY"] }\n] } }\n';
    expect(stampManifest(oneLine, "openai:gpt-4o-mini", "2026-10-08")).toContain('{ "model": "openai:gpt-4o-mini", "keys": ["OPENAI_API_KEY"], "checked": "2026-10-08" }');
    const again = stampManifest(stampManifest(oneLine, "openai:gpt-4o-mini", "2026-10-07"), "openai:gpt-4o-mini", "2026-10-08");
    expect(again.match(/checked/g)).toHaveLength(1);
    const spread = JSON.stringify({ models: { live: [{ model: "vertex:gemini-3.5-flash", keys: [] }] } }, null, 2);
    expect(JSON.parse(stampManifest(spread, "vertex:gemini-3.5-flash", "2026-10-08")).models.live[0].checked).toBe("2026-10-08");
  });
});
