/**
 * A shell pattern can stand for the workspace of a container itself: `/w*` finds `/workspace` there, though the host has no such
 * folder. The first part gives the path rules of each system to the function itself, whatever system runs the test. The second
 * asks a `DockerSandbox` by the rules of the system it runs on: a pattern gets the answer of the path it stands for.
 */
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { nameTowardsWorkspace } from "./docker-container-paths.js";
import { DockerSandbox } from "./sandbox.js";

type Policy = ConstructorParameters<typeof DockerSandbox>[0];

describe("the name that leads from a folder of the container to its workspace", () => {
  const systems = [
    { name: "Windows", rules: path.win32, root: "C:\\Users\\me\\ws" },
    { name: "Linux and macOS", rules: path.posix, root: "/home/me/ws" },
  ];
  const cases: [mount: string, directory: string, name: string | undefined][] = [
    ["/workspace", "/", "workspace"],
    ["/workspace", "/workspace/..", "workspace"],
    ["/workspace", "/proc/self/root", "workspace"],
    ["/workspace", "/workspace", undefined],
    ["/workspace", "/workspace/open", undefined],
    ["/workspace", "/etc", undefined],
    ["/srv/app/", "/", "srv"],
    ["/srv/app/", "/srv", "app"],
    ["/srv/app/", "/srv/app", undefined],
    ["/srv/app/", "/srv/ap", undefined],
    ["/srv/app/", "/sr", undefined],
    ["/", "/", undefined],
  ];
  it.each(systems)("$name", async ({ rules, root }) => {
    for (const [mount, directory, name] of cases) {
      const ask = (written: string) =>
        nameTowardsWorkspace(written, root, mount, async () => undefined, rules);
      expect(await ask(directory), `${directory} with ${mount}`).toBe(name);
      const onHost = directory.replaceAll("/", rules.sep);
      expect(await ask(onHost), `${onHost} with ${mount}`).toBe(name);
    }
  });

  it.each(systems)("$name: through a link of the workspace", async ({ rules, root }) => {
    const linked = rules.join(root, "up");
    const ask = (directory: string) =>
      nameTowardsWorkspace(
        directory,
        root,
        "/workspace",
        async (place) => (place === linked ? rules.sep : undefined),
        rules,
      );
    expect(await ask(linked)).toBe("workspace");
    expect(await ask(rules.join(root, "open"))).toBeUndefined();
  });
});

describe("a pattern that stands for the workspace of the container", () => {
  const made: string[] = [];
  afterEach(async () => {
    for (const folder of made.splice(0)) await rm(folder, { recursive: true, force: true });
  });
  const workspace = async (): Promise<string> => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), "omega-patterns-")));
    made.push(root);
    for (const folder of ["keys", "open", "src", ".git"])
      await mkdir(path.join(root, folder), { recursive: true });
    for (const file of [".env", "open/.env", "keys/value.txt", "src/index.ts", ".git/config"])
      await writeFile(path.join(root, file), "text\n");
    return root;
  };
  const answer = async (
    root: string,
    antiLeak: Policy["antiLeak"],
    line: string,
    more: Partial<Policy> = {},
  ): Promise<"refused" | "asks" | "runs"> => {
    const sandbox = new DockerSandbox({
      mode: "docker",
      root,
      dockerExecutable: path.join(root, "no-docker-here"),
      ...(antiLeak !== undefined ? { antiLeak } : {}),
      ...more,
    });
    const said = await sandbox.inspectCommand({ command: "bash", args: ["-c", line] });
    if (said.refusal !== undefined) return "refused";
    return said.requiresApproval !== undefined || said.unresolved.length > 0 ? "asks" : "runs";
  };

  const names = { forbiddenNames: [".env"] };
  const kept = { readOnlyNames: [".git"] };
  const paths = { forbiddenPaths: ["keys"] };
  const stopped: [rule: Policy["antiLeak"], lines: string[]][] = [
    [
      names,
      [
        "cat /w*/.env",
        "cat /workspac?/.env",
        "cat /[w]orkspace/.env",
        "cat /*/.env",
        "cat /w*/open/.env",
        "cat /w*/ope*/.en*",
        "cat /proc/self/root/w*/.env",
        "cat /w*/../w*/.env",
        "cd / && cat w*/.env",
        "cd /w* && cat .env",
        'for f in /w*/.env; do cat "$f"; done',
      ],
    ],
    [kept, ["rm /w*/.git/config", "rm -rf /*/.git", "echo text > /w*/.git/config"]],
    [paths, ["cat /w*/keys/value.txt", "cd /w* && cat keys/value.txt"]],
  ];
  it.each(stopped)("is stopped under %j", async (rule, lines) => {
    const root = await workspace();
    for (const line of lines) expect(await answer(root, rule, line), line).toBe("refused");
  });

  it("lets every other line run", async () => {
    const root = await workspace();
    for (const line of [
      "ls /*",
      "ls /w*/src",
      "cat /w*/src/index.ts",
      "cat /*/src/index.ts",
      "cat /w*/.git/config",
      "rm -f /w*/src/index.ts",
    ])
      for (const rule of [names, kept, paths, { ...names, ...kept, ...paths }, undefined])
        expect(await answer(root, rule, line), `${line} under ${JSON.stringify(rule)}`).toBe(
          "runs",
        );
  });

  it("is found below other folders of the container", async () => {
    const root = await workspace();
    const more = { containerWorkspaceRoot: "/srv/app" };
    for (const line of ["cat /s*/app/.env", "cat /srv/a*/.env", "cat /s*/a*/.env"])
      expect(await answer(root, names, line, more), line).toBe("refused");
    for (const line of ["ls /s*", "ls /srv/*", "cat /s*/a*/src/index.ts"])
      expect(await answer(root, names, line, more), line).toBe("runs");
  });

  // On Windows such a link names the drive of the host, which the container does not have.
  it.skipIf(process.platform === "win32")(
    "is found through a link of the workspace that leads to the root of the container",
    async () => {
      const root = await workspace();
      await symlink("/", path.join(root, "up"), "dir");
      expect(await answer(root, names, "cat up/w*/.env")).toBe("refused");
      expect(await answer(root, names, "cat up/w*/src/index.ts")).toBe("runs");
    },
  );
});
