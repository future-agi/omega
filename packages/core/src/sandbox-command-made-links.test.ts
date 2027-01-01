import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DockerSandbox, LocalSandbox } from "./sandbox.js";
import type { SandboxCommandInspection } from "./types.js";

let base: string;
let root: string;
let boxes: Readonly<Record<"local" | "docker", LocalSandbox | DockerSandbox>>;
beforeAll(() => {
  base = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-made-links-")));
  root = path.join(base, "p");
  for (const file of [
    ".env",
    "secrets/key",
    "config/deep/token.txt",
    "config/open.txt",
    "sub/b.txt",
    "sub/.git/HEAD",
    "app.js",
    ".env.example",
  ]) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), "text\n");
  }
  symlinkSync("later/key", path.join(root, "early")); // leads through a link that a line may make
  const antiLeak = {
    forbiddenPaths: [".env", "secrets", "config/deep/token.txt"],
    forbiddenNames: [".env.local"],
    readOnlyNames: [".git"],
  };
  boxes = {
    local: new LocalSandbox({ mode: "local", root, confineShell: "off", antiLeak }),
    docker: new DockerSandbox({
      mode: "docker",
      root,
      antiLeak,
      dockerExecutable: path.join(root, "no-docker"),
    }),
  };
});
afterAll(() => rmSync(base, { recursive: true, force: true }));

const inspect = (
  line: string,
  kinds: readonly ("local" | "docker")[] = ["local", "docker"],
): Promise<SandboxCommandInspection[]> =>
  Promise.all(
    kinds.map((kind) => boxes[kind].inspectCommand({ command: "bash", args: ["-c", line] })),
  );

describe("a protected path behind a link that the same line makes", () => {
  it.each([
    ["ln -s . d; cat d/.env", ".env"],
    ["ln -s . d && cat d/secrets/key", "secrets"],
    ["ln -s config c; cat c/deep/token.txt", "config/deep/token.txt"],
    ["ln -s . d; echo x > d/.env", ".env"],
    ["ln -s . d; cat < d/secrets/key", "secrets"],
    ["ln -s . d; cp d/secrets/key out", "secrets"],
    ["ln -s . d; . d/.env", ".env"],
    // however the line is put together
    ["(ln -s . d); cat d/.env", ".env"],
    ["ln -s . d | cat; cat d/.env", ".env"],
    ["ln -s . d & wait; cat d/.env", ".env"],
    ["ln -s . d || true; cat d/.env", ".env"],
    ["if ln -s . d; then cat d/.env; fi", ".env"],
    ["for l in d e; do ln -s . $l; done; cat e/.env", ".env"],
    ["while true; do cat d/.env && break; ln -s . d; done", ".env"],
    ["f() { ln -s . d; }; f; cat d/.env", ".env"],
    ["D=d; ln -s . $D; cat $D/.env", ".env"],
    ["bash -c 'ln -s . d'; cat d/.env", ".env"],
    ["env ln -s . d; cat d/.env", ".env"],
    ["busybox ln -s . d; cat d/.env", ".env"],
    // however the link is written
    ["ln --symbolic . d; cat d/.env", ".env"],
    ["ln -sfnT . d; cat d/.env", ".env"],
    ["ln -s -t sub ../config; cat sub/config/deep/token.txt", "config/deep/token.txt"],
    [
      "ln --sym --target-directory=sub ../config; cat sub/config/deep/token.txt",
      "config/deep/token.txt",
    ],
    ["ln -s ../config sub; cat sub/config/deep/token.txt", "config/deep/token.txt"],
    ["mkdir new; ln -s ../config new; cat new/config/deep/token.txt", "config/deep/token.txt"],
    ["ln -sr config sub/c; cat sub/c/deep/token.txt", "config/deep/token.txt"],
    ["ln -s {.,d}; cat d/.env", ".env"],
    ["cp -rs $PWD/config c; cat c/deep/token.txt", "config/deep/token.txt"],
    ["cp -al config c; cat c/deep/token.txt", "config/deep/token.txt"],
    ['python3 -c \'import os; os.symlink(".", "d")\'; cat d/.env', ".env"],
    ['python3 -c \'from pathlib import Path; Path("d").symlink_to(".")\'; cat d/.env', ".env"],
    ['node -e \'require("fs").symlinkSync(".", "d")\'; cat d/.env', ".env"],
    ['perl -e \'symlink(".", "d")\'; cat d/.env', ".env"],
    ['ruby -e \'File.symlink(".", "d")\'; cat d/.env', ".env"],
    // from another folder, through other links, and with patterns and `..`
    ["ln -s .. sub/up; cat sub/up/.env", ".env"],
    ["cd sub; ln -s .. up; cat up/.env", ".env"],
    ["ln -s config d; cd d/deep; cat token.txt", "config/deep/token.txt"],
    ["ln -s ../p d; cat d/.env", ".env"],
    ["ln -s . a; ln -s a b; ln -s b c; cat c/.env", ".env"],
    ["ln -s . a; cp -P a b; cat b/.env", ".env"],
    ["ln -s . a; mv a b; cat b/.env", ".env"],
    ["ln -sfn sub cur; ln -sfn . cur; cat cur/.env", ".env"],
    ["ln -s secrets later; cat early", "secrets"],
    ["ln -s config/deep d; cat d/../deep/token.txt", "config/deep/token.txt"],
    ["ln -s . d; cat d/.e*", ".env"],
    ["ln -s . d; cat d/sec*/key", "secrets"],
    // under a name that only the run tells
    ["echo d | xargs ln -s .; cat d/.env", ".env"],
    ["find sub -maxdepth 0 -exec ln -s .. {}/up \\;; cat sub/up/.env", ".env"],
  ])("is refused: %s", async (line, matched) => {
    for (const { refusal } of await inspect(line))
      expect(refusal).toContain(`protected path: ${matched}`);
  });

  it("is refused with full paths, each as the sandbox has them", async () => {
    const [local] = await inspect(`ln -s ${root} d; cat d/.env`, ["local"]);
    expect(local!.refusal).toContain("protected path: .env");
    const [docker] = await inspect("ln -s /workspace d; cat d/.env", ["docker"]);
    expect(docker!.refusal).toContain("protected path: .env");
    for (const { refusal } of await inspect("ln -s / d; cat d/workspace/.env", ["docker"]))
      expect(refusal).toContain("protected path: .env");
  });

  it("says that the line made the link itself", async () => {
    for (const { refusal } of await inspect("ln -s . d; cat d/.env"))
      expect(refusal).toContain("The command reaches it through a link that it makes itself");
  });

  it("is refused by its name in any folder", async () => {
    for (const { refusal } of await inspect("ln -s sub d; cat d/.env.local"))
      expect(refusal).toContain("protected path: sub/.env.local");
  });

  it("is asked about where it may be read, as behind a link that is there", async () => {
    for (const line of ["ln -s sub d; echo x > d/.git/HEAD", "ln -s sub d; some-tool d/.git/HEAD"])
      for (const { refusal, unresolved } of await inspect(line)) {
        expect(refusal).toBeUndefined();
        expect(unresolved.map((entry) => entry.path)).toContain("sub/.git");
      }
    for (const report of await inspect("ln -s sub d; cat d/.git/HEAD"))
      expect(report).toEqual({ unresolved: [] });
  });

  it("is asked about where only the run tells what the link leads to", async () => {
    for (const line of [
      "ln -s conf* c; cat c/deep/token.txt",
      "python3 -c 'import os; os.symlink(a, b)'; cat c/deep/token.txt",
    ])
      for (const { refusal, unresolved } of await inspect(line)) {
        expect(refusal).toBeUndefined();
        expect(unresolved.map((entry) => entry.path)).toContain("config/deep/token.txt");
      }
  });

  it("does not run", async () => {
    await expect(
      boxes.local.run({ command: "bash", args: ["-c", "ln -s . d; cat d/.env"] }),
    ).rejects.toThrow("protected path: .env");
    const { stdout } = await boxes.local.run({
      command: "bash",
      args: ["-c", "ln -s sub ok && cat ok/b.txt && rm ok"],
    });
    expect(stdout).toBe("text\n");
  });
});

describe("a line that makes links and reaches nothing protected through them", () => {
  it.each([
    "ln -s . d",
    "ln -s sub d; cat d/b.txt",
    "ln -s config c; cat c/open.txt",
    "ln -sfn .env.example settings; cat settings",
    "ln -s ../sub sub/again; cat sub/again/b.txt",
    "cd sub && ln -s ../app.js app.js && node app.js",
    "ln -s *.js sub/; cat sub/app.js",
    "ln -s ../tools/* sub/ && sub/tool --version",
    "mv app.js main.js; cat main.js",
    "cp -r sub other; cat other/b.txt",
    "ln -s . d; echo d/.env",
    "ln -s . d; ls d/secrets",
    "ln -s loop loop; cat loop/x",
    "ln -s b a; ln -s a b; cat a/x",
    "python3 -c 'import os; os.symlink(a, b)'; cat sub/b.txt",
    "git commit -m 'make a symlink to .env.example'",
  ])("is not held: %s", async (line) => {
    for (const report of await inspect(line)) expect(report).toEqual({ unresolved: [] });
  });

  it("takes a bounded time, however many links without a name it makes", {
    timeout: 60_000,
  }, async () => {
    const values = Array.from({ length: 2_000 }, (_, index) => `t${index}`).join(" ");
    const started = performance.now();
    const { refusal, unresolved } = await boxes.local.inspectCommand({
      command: "bash",
      args: ["-c", `for l in ${values}; do echo $l | xargs ln -s $l; cat x/$l; done`],
    });
    expect(performance.now() - started).toBeLessThan(12_000);
    expect(refusal).toBeUndefined();
    expect(unresolved.map((entry) => entry.detail)).toContain(
      "the command makes more links, or changes its folder more often, than is followed",
    );
  });

  it("is asked about when it makes more links than are followed", async () => {
    const links = Array.from({ length: 1_100 }, (_, index) => `l${index}`).join(" ");
    for (const { refusal, unresolved } of await inspect(
      `for l in ${links}; do ln -s sub $l; done`,
    )) {
      expect(refusal).toBeUndefined();
      expect(unresolved.map((entry) => entry.detail)).toContain(
        "the command makes more links, or changes its folder more often, than is followed",
      );
    }
  });
});
