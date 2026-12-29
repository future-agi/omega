import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DockerSandbox, type DockerSandboxPolicy, LocalSandbox } from "../../sandbox.js";
import type { SandboxCommandResult, SandboxRunCommand } from "../../types.js";
import { createContainerSandboxProvider } from "./provider.js";
import { makeWorkFolder, missingWorkFolder } from "./work-folder.js";

let base: string;
let root: string;
const ownRun = LocalSandbox.prototype.run;
beforeEach(() => {
  base = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-work-folder-")));
  root = path.join(base, "root");
  mkdirSync(root);
});
afterEach(() => {
  LocalSandbox.prototype.run = ownRun;
  rmSync(base, { recursive: true, force: true });
});
const inRoot = (...names: string[]): string => path.join(root, ...names);

describe.skipIf(process.platform === "win32")(
  "the folder a command in a container starts in",
  () => {
    const missing = (workdir: string) => missingWorkFolder(root, workdir, "/workspace");

    it("has to be made only where it is not there", async () => {
      mkdirSync(inRoot("src"));
      expect(await missing("/workspace")).toBeUndefined();
      expect(await missing("/workspace/src")).toBeUndefined();
      expect(await missing("/workspace/src/a/b")).toBe(inRoot("src", "a", "b"));
    });

    it("is looked for where the container finds it, through the links of the workspace", async () => {
      mkdirSync(inRoot("src"));
      symlinkSync("/workspace/src", inRoot("full"));
      symlinkSync("src", inRoot("short"));
      symlinkSync("later", inRoot("dangling"));
      expect(await missing("/workspace/full")).toBeUndefined();
      expect(await missing("/workspace/full/a")).toBe(inRoot("src", "a"));
      expect(await missing("/workspace/short/a")).toBe(inRoot("src", "a"));
      expect(await missing("/workspace/dangling")).toBe(inRoot("later"));
    });

    it("is left to the runtime outside the workspace and below a file", async () => {
      writeFileSync(inRoot("file"), "");
      symlinkSync("/opt", inRoot("image"));
      symlinkSync("../outside", inRoot("up"));
      for (const workdir of [
        "/workspace/image/a",
        "/workspace/up/a",
        "/workspace/file/a",
        "/opt/a",
        "/",
      ])
        expect(await missing(workdir)).toBeUndefined();
      expect(existsSync(path.join(base, "outside"))).toBe(false);
    });

    it("is made through no link that came after the look", async () => {
      const folder = (await missing("/workspace/a/b"))!;
      mkdirSync(path.join(base, "outside"));
      symlinkSync("../outside", inRoot("a"));
      await expect(makeWorkFolder(root, folder)).rejects.toThrow();
      expect(existsSync(path.join(base, "outside", "b"))).toBe(false);
    });
  },
);

describe.skipIf(process.platform === "win32")(
  "a command that starts in a folder that is not there",
  () => {
    /** Plays the daemon: `docker create` fails, and `atCreate` looks at the host at that moment. */
    function sandbox(
      atCreate: () => void,
      antiLeak?: DockerSandboxPolicy["antiLeak"],
    ): DockerSandbox {
      const docker = path.join(base, "docker");
      writeFileSync(docker, "#!/bin/sh\nexit 99\n", { mode: 0o755 });
      LocalSandbox.prototype.run = async function (
        this: LocalSandbox,
        command: SandboxRunCommand,
      ): Promise<SandboxCommandResult> {
        if (command.command !== docker) return ownRun.call(this, command);
        const verb = command.args?.[0],
          answer = { exitCode: 0, stdout: "", stderr: "", timedOut: false, timeoutMs: 0 };
        if (verb === "create") atCreate();
        if (verb === "create") return { ...answer, exitCode: 1, stderr: "fixture: no container" };
        return verb === "container" && command.args?.[1] === "inspect"
          ? { ...answer, exitCode: 1, stderr: "Error: No such container: fixture" }
          : answer;
      };
      return new DockerSandbox({
        mode: "docker",
        image: "unused:test",
        root,
        dockerExecutable: docker,
        ...(antiLeak === undefined ? {} : { antiLeak }),
      });
    }

    it("has it from the host, before the container is made", async () => {
      let owner: number | undefined;
      const result = await sandbox(() => {
        owner = lstatSync(inRoot("new", "deep")).uid;
      }).run({ command: "pwd", cwd: "new/deep" });
      expect(result.stderr).toBe("fixture: no container");
      expect(owner).toBe(process.getuid?.());
    });

    it("is refused where the folder would be a protected one", async () => {
      mkdirSync(inRoot("fixed"));
      let containers = 0;
      const kept = sandbox(
        () => {
          containers += 1;
        },
        { forbiddenPaths: ["secrets"], readOnlyPaths: ["fixed"] },
      );
      await expect(kept.run({ command: "pwd", cwd: "secrets/new" })).rejects.toThrow(
        "protected path: secrets",
      );
      await expect(kept.run({ command: "pwd", cwd: "fixed/new" })).rejects.toThrow(
        "read-only path: fixed",
      );
      expect([
        containers,
        existsSync(inRoot("secrets")),
        existsSync(inRoot("fixed", "new")),
      ]).toEqual([0, false, false]);
      await kept.writeFile("after.txt", "free"); // the refused commands gave the workspace back
      expect(readFileSync(inRoot("after.txt"), "utf8")).toBe("free");
    });
  },
);

it.skipIf(process.platform === "win32")(
  "a provider's command and service have their folder from the host too",
  async () => {
    const seen = path.join(base, "seen"),
      runtime = path.join(base, "runtime");
    // Answers every question, and refuses to run: only what is on the host by then counts.
    writeFileSync(
      runtime,
      `#!/bin/sh
if [ "$1" = run ]; then
  for word; do case "$word" in *:/workspace*) root=\${word%%:/workspace*};; type=bind,*) root=\${word#*src=}; root=\${root%%,*};; esac; done
  ls -d "$root"/new/* >> ${seen} 2>&1; echo refused >&2; exit 125
fi
[ "$1" = network ] && [ "$2" = create ] && { echo refused >&2; exit 1; }
exit 0
`,
      { mode: 0o755 },
    );
    mkdirSync(path.join(base, "workspaces"), { mode: 0o700 });
    const provider = createContainerSandboxProvider({
      baseDir: path.join(base, "workspaces"),
      image: "unused:test",
      binaryPath: runtime,
    });
    const workspace = await provider.createWorkspace({});
    await provider.exec(workspace, { command: "pwd", cwd: "new/exec" }).catch(() => undefined);
    expect(readFileSync(seen, "utf8").trim()).toBe(path.join(workspace.rootDir, "new", "exec"));
    await provider
      .startService(workspace, {
        id: "web",
        command: "pwd",
        cwd: "new/service",
        ports: [{ containerPort: 8080 }],
      })
      .catch(() => undefined);
    expect(existsSync(path.join(workspace.rootDir, "new", "service"))).toBe(true);
    writeFileSync(path.join(workspace.rootDir, "file"), "");
    symlinkSync("/nowhere", path.join(workspace.rootDir, "out"));
    await provider.exec(workspace, { command: "pwd", cwd: "out/a" }).catch(() => undefined);
    expect(existsSync("/nowhere")).toBe(false);
  },
);
