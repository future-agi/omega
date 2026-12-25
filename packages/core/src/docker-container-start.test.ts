/**
 * A command line in a container starts in the container's own folder: `..` leads out of the workspace there, and the name of the
 * workspace back into it. The first part gives the path rules of each system to the function itself, whatever system runs the
 * test. The second asks a `DockerSandbox` by the rules of the system it runs on.
 */
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { folderInContainer, nameTowardsWorkspace } from "./docker-container-paths.js";
import { DockerSandbox } from "./sandbox.js";

type Policy = ConstructorParameters<typeof DockerSandbox>[0];

describe("where the container has a folder of the workspace", () => {
  const systems = [
    { name: "Windows", rules: path.win32, root: "C:\\Users\\me\\ws", other: "D:\\other" },
    { name: "a whole drive", rules: path.win32, root: "D:\\", other: "C:\\other" },
    { name: "Linux and macOS", rules: path.posix, root: "/home/me/ws", other: "/home/me" },
  ];
  it.each(systems)("$name", ({ rules, root, other }) => {
    const ask = (folder: string, mount = "/workspace") =>
      folderInContainer(folder, root, mount, rules);
    expect(ask(root)).toBe("/workspace");
    expect(ask(rules.join(root, "src", "lib"))).toBe("/workspace/src/lib");
    expect(ask(rules.join(root, "..src"))).toBe("/workspace/..src");
    expect(ask(rules.join(root, "src"), "/srv/app/")).toBe("/srv/app/src");
    expect(ask(other)).toBe(other); // no folder of the workspace
  });
});

it("finds the name of the workspace where the folder above it is a folder of the host's workspace too", async () => {
  const ask = (directory: string, mount: string) =>
    nameTowardsWorkspace(directory, "/home/me/ws", mount, async () => undefined, path.posix);
  expect(await ask("/home/me/ws", "/home/me/ws/app")).toBe("app");
  expect(await ask("/home/me/ws/app", "/home/me/ws/app")).toBeUndefined();
  expect(await ask("/home/me/ws", "/workspace")).toBeUndefined();
});

describe("a line that leaves the workspace of the container and comes back", () => {
  const made: string[] = [];
  afterEach(async () => {
    for (const folder of made.splice(0)) await rm(folder, { recursive: true, force: true });
  });
  const workspace = async (name = "project"): Promise<string> => {
    const top = await realpath(await mkdtemp(path.join(tmpdir(), "omega-start-")));
    made.push(top);
    const root = path.join(top, name);
    for (const folder of ["keys", "open", "src/lib", ".git"])
      await mkdir(path.join(root, folder), { recursive: true });
    for (const file of [".env", "keys/value.txt", "src/index.ts", "main.go", ".git/config"])
      await writeFile(path.join(root, file), "text\n");
    return root;
  };
  const answer = async (
    root: string,
    antiLeak: Policy["antiLeak"],
    line: string,
    { cwd, ...more }: Partial<Policy> & { readonly cwd?: string } = {},
  ): Promise<"refused" | "asks" | "runs"> => {
    const said = await new DockerSandbox({
      mode: "docker",
      root,
      dockerExecutable: path.join(root, "no-docker-here"),
      ...(antiLeak !== undefined ? { antiLeak } : {}),
      ...more,
    }).inspectCommand({
      command: "bash",
      args: ["-c", line],
      ...(cwd !== undefined ? { cwd } : {}),
    });
    if (said.refusal !== undefined) return "refused";
    return said.requiresApproval !== undefined || said.unresolved.length > 0 ? "asks" : "runs";
  };
  const back = (program: string, file: string, name = "workspace"): string[] => [
    `${program} ../${name}/${file}`,
    `cd .. && ${program} ${name}/${file}`,
    `cd ..; ${program} ./${name}/${file}`,
    `(cd ..; ${program} ${name}/${file})`,
    `pushd .. && ${program} ${name}/${file}`,
    `cd open/../.. && ${program} ${name}/${file}`,
    `cd open && cd ../.. && ${program} ${name}/${file}`,
    `cd .. && cd ${name} && ${program} ${file}`,
    `cd ../${name} && ${program} ${file}`,
    `bash -c 'cd .. && ${program} ${name}/${file}'`,
    `cd .. && ${program} ${name.slice(0, 2)}*/${file}`,
    `cd /tmp && cd - && ${program} ${file}`,
    `${program} "$PWD/${file}"`,
  ];

  it.each<[rule: Policy["antiLeak"], program: string, file: string]>([
    [{ forbiddenPaths: ["keys"] }, "cat", "keys/value.txt"],
    [{ forbiddenNames: [".env"] }, "cat", ".env"],
    [{ readOnlyNames: [".git"] }, "rm", ".git/config"],
  ])("is stopped under %j", async (rule, program, file) => {
    const root = await workspace();
    for (const line of back(program, file))
      expect(await answer(root, rule, line), line).toBe("refused");
    for (const line of [`cd ../.. && ${program} workspace/${file}`, `${program} ../${file}`])
      expect(await answer(root, rule, line, { cwd: "open" }), `${line} in open`).toBe("refused");
    for (const line of back(program, file, "app"))
      expect(await answer(root, rule, line, { containerWorkspaceRoot: "/srv/app" }), line).toBe(
        "refused",
      );
  });

  it("is stopped with `-C` of a program", async () => {
    const root = await workspace();
    const rule = { forbiddenPaths: ["keys"] };
    for (const line of [
      "env -C .. cat workspace/keys/value.txt",
      "tar -C .. -cf /tmp/x.tar workspace/keys/value.txt",
    ])
      expect(await answer(root, rule, line), line).toBe("refused");
  });

  it("lets the everyday lines run, also in a project with the name of the workspace", async () => {
    const rule = { forbiddenPaths: ["keys"], forbiddenNames: [".env"], readOnlyNames: [".git"] };
    for (const name of ["project", "workspace"]) {
      const root = await workspace(name);
      for (const line of [
        "cd .. && ls",
        "ls ..",
        "cat ../README.md",
        "cat ../etc/hosts",
        "cd .. && cat etc/hosts",
        "cd .. && ls workspace",
        "cd .. && cat workspace/src/index.ts",
        "cd .. && cat workspace/.git/config",
        "cd src && cat ../main.go",
        "cd src/lib && cat ../../main.go",
        "(cd .. && pwd); cat main.go",
        "cd /tmp && cd - && cat main.go",
        "git -C src status",
        "tar -C .. -cf /tmp/x.tar etc/hosts",
      ])
        expect(await answer(root, rule, line), `${line} in ${name}`).toBe("runs");
      expect(await answer(root, rule, "cd ../src && cat index.ts", { cwd: "open" })).toBe("runs");
    }
  });

  it.each([
    [
      "through many folders",
      Array.from({ length: 9 }, (_, index) => `cd packages/p${index} && ls && cd ../..`).join(
        " && ",
      ),
    ],
    [
      "with many names",
      `wc -l ${Array.from({ length: 12_000 }, (_, index) => `f${index}`).join(" ")}`,
    ],
  ])(
    "a long line %s is followed as far as from one place",
    async (_name, line) => {
      const root = await realpath(await workspace());
      for (let index = 0; index < 9; index += 1)
        await mkdir(path.join(root, `packages/p${index}`), { recursive: true });
      const rule = { forbiddenNames: [".env"] };
      expect(await answer(root, rule, `${line} && cat main.go`)).toBe("runs");
      expect(await answer(root, rule, `${line} && cat .env`)).toBe("refused");
    },
    30_000,
  );

  it("a path of the project itself is not said to mean two files", async () => {
    const root = await workspace();
    // The container's path of the workspace lies below the project's own one on the host.
    const box = new DockerSandbox({
      mode: "docker",
      root,
      dockerExecutable: path.join(root, "no-docker-here"),
      containerWorkspaceRoot: `${root.replaceAll("\\", "/").replace(/^[A-Za-z]:/, "")}/app`,
      antiLeak: { forbiddenPaths: ["keys"] },
    });
    const said = await box.inspectCommand({ command: "bash", args: ["-c", "cat keys/value.txt"] });
    expect(said.refusal).toContain("protected path: keys");
    expect(said.refusal).not.toContain("two files");
  });

  it("the path of the project on the host stays refused", async () => {
    const root = (await workspace()).replaceAll("\\", "/");
    const rule = { forbiddenNames: [".env"] };
    for (const line of [`cat ${root}/.env`, `cd ${root} && cat .env`])
      expect(await answer(root, rule, line), line).toBe("refused");
  });
});
