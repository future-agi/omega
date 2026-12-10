// The task.toml reader inside the release-task binding is a hand-rolled subset parser: it decides
// the docker image and verifier timeout a release is bound to. Every accepted shape must yield the
// exact value, and every ambiguous or malformed shape must be REFUSED (never guessed), because a
// guess here silently rebinds a release to the wrong evaluator.
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { captureUnattestedTerminalBenchTaskSnapshot } from "./terminal-bench-release-task-binding.js";

const roots: string[] = [];
afterAll(async () => {
  for (const r of roots) await rm(r, { recursive: true, force: true });
});

async function capture(toml: string): Promise<{ dockerImage: string; verifierTimeoutSec: number }> {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "tb-toml-")));
  roots.push(root);
  const task = path.join(root, "task-a");
  await mkdir(path.join(task, "tests"), { recursive: true });
  await writeFile(path.join(task, "instruction.md"), "do it\n");
  await writeFile(path.join(task, "tests", "test.sh"), "#!/bin/sh\nexit 0\n");
  await writeFile(path.join(task, "task.toml"), toml);
  const snap = await captureUnattestedTerminalBenchTaskSnapshot({ datasetPath: root, datasetVersion: "2.1", taskId: "task-a" });
  return snap.taskContract as never;
}

const wrap = (env: string, verifier = "timeout_sec = 120"): string =>
  `[verifier]\n${verifier}\n\n[environment]\n${env}\n`;

describe("task.toml subset parser: accepted shapes", () => {
  it("basic string, literal string and trailing comments yield exact values", async () => {
    expect(await capture(wrap('docker_image = "img/a:1" # pinned'))).toMatchObject({ dockerImage: "img/a:1", verifierTimeoutSec: 120 });
    expect(await capture(wrap("docker_image = 'img/lit:2'"))).toMatchObject({ dockerImage: "img/lit:2" });
  });

  it("a # inside a string is data, not a comment", async () => {
    expect((await capture(wrap('docker_image = "img/a#b:1"'))).dockerImage).toBe("img/a#b:1");
    expect((await capture(wrap("docker_image = 'img/a#b:2'"))).dockerImage).toBe("img/a#b:2");
  });

  it("escapes decode: \\n \\t \\\\ \\\" \\u00e9 \\U0001F600", async () => {
    const got = await capture(wrap('docker_image = "a\\tb\\\\c\\"d\\u00e9\\U0001F600"'));
    expect(got.dockerImage).toBe('a\tb\\c"dé😀');
  });

  it("numbers: underscores, exponents, floats and integers", async () => {
    expect((await capture(wrap('docker_image = "i"', "timeout_sec = 1_200"))).verifierTimeoutSec).toBe(1200);
    expect((await capture(wrap('docker_image = "i"', "timeout_sec = 1.5e2"))).verifierTimeoutSec).toBe(150);
    expect((await capture(wrap('docker_image = "i"', "timeout_sec = 0.5"))).verifierTimeoutSec).toBe(0.5);
  });

  it("other keys, booleans and (nested) arrays are parsed and ignored without confusing the contract", async () => {
    const toml = [
      'schema_version = "1.1"',
      "[verifier]",
      "timeout_sec = 30",
      "[agent]",
      'tags = ["a", "b,c", ["x", "y"], \'z\']',
      "empty = []",
      "[environment]",
      'docker_image = "i"',
      "allow_internet = false",
      "gpu = true"
    ].join("\n");
    expect(await capture(toml)).toEqual({ dockerImage: "i", verifierTimeoutSec: 30 });
  });

  it("CRLF line endings are accepted", async () => {
    expect(await capture(wrap('docker_image = "i"').replaceAll("\n", "\r\n"))).toMatchObject({ dockerImage: "i" });
  });
});

describe("task.toml subset parser: refusals", () => {
  const bad: ReadonlyArray<readonly [string, string, RegExp]> = [
    ["array table", `[[tasks]]\n${wrap('docker_image = "i"')}`, /unsupported task\.toml array table/],
    ["duplicate table", `${wrap('docker_image = "i"')}\n[verifier]\ntimeout_sec = 5\n`, /duplicate task\.toml table: verifier/],
    ["table with bad chars", `[ve rifier!]\nx = 1\n${wrap('docker_image = "i"')}`, /unsupported or duplicate task\.toml table/],
    ["line without =", `oops\n${wrap('docker_image = "i"')}`, /unsupported task\.toml line: oops/],
    ["= first", `= 3\n${wrap('docker_image = "i"')}`, /unsupported task\.toml line/],
    ["duplicate key", wrap('docker_image = "i"\ndocker_image = "j"'), /duplicate task\.toml key: docker_image/],
    ["quoted key", wrap('"docker_image" = "i"'), /unsupported or duplicate task\.toml key/],
    ["empty value", wrap("docker_image ="), /value for docker_image is empty/],
    ["unterminated basic string", wrap('docker_image = "abc'), /unterminated task\.toml string/],
    ["unterminated literal string", wrap("docker_image = 'abc"), /unterminated task\.toml string/],
    ["literal string with inner quote", wrap("docker_image = 'a'b'"), /unsupported task\.toml (literal string|value)|unterminated/],
    ["bad escape", wrap('docker_image = "a\\qb"'), /unsupported task\.toml escape \\q/],
    ["trailing backslash", wrap('docker_image = "a\\"'), /unterminated|invalid task\.toml escape/],
    ["short unicode escape", wrap('docker_image = "\\u12"'), /invalid task\.toml Unicode escape/],
    ["surrogate unicode", wrap('docker_image = "\\ud800x"'), /invalid task\.toml Unicode code point/],
    ["out of range unicode", wrap('docker_image = "\\U00110000"'), /invalid task\.toml Unicode code point/],
    ["bare word value", wrap("docker_image = latest"), /unsupported task\.toml value for docker_image/],
    ["array unterminated", wrap("docker_image = [1, 2"), /unterminated task\.toml array/],
    ["array with empty item", wrap("docker_image = [1,,2]"), /invalid empty task\.toml array item/],
    ["array with stray ]", wrap("docker_image = []]"), /unterminated task\.toml array|invalid task\.toml array/],
    ["missing docker_image", `[verifier]\ntimeout_sec = 5\n[environment]\nx = 1\n`, /docker_image to be a non-empty string/],
    ["blank docker_image", wrap('docker_image = ""'), /docker_image to be a non-empty string/],
    ["padded docker_image", wrap('docker_image = " i"'), /docker_image to be a non-empty string/],
    ["numeric docker_image", wrap("docker_image = 5"), /docker_image to be a non-empty string/],
    ["missing timeout", `[environment]\ndocker_image = "i"\n`, /timeout_sec to be a positive finite number/],
    ["zero timeout", wrap('docker_image = "i"', "timeout_sec = 0"), /positive finite number/],
    ["negative timeout", wrap('docker_image = "i"', "timeout_sec = -3"), /positive finite number/],
    ["string timeout", wrap('docker_image = "i"', 'timeout_sec = "30"'), /positive finite number/],
    ["overflowing timeout", wrap('docker_image = "i"', "timeout_sec = 1e999"), /must be finite/]
  ];
  for (const [label, toml, pattern] of bad) {
    it(`refuses ${label}`, async () => {
      await expect(capture(toml)).rejects.toThrow(pattern);
    });
  }
});
