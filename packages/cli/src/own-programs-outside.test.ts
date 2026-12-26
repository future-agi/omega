/** Linux and macOS: what Omega starts by itself never comes from the open project, whatever stands first on PATH. */
import { execFile as nodeExecFile } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { takeHelperNotice } from "./chat/helper-notice.js";
import {
  askTrustOfFolder,
  execFile,
  execFileSync,
  isOnlyInProject,
  nameInSandbox,
  onlyInProject,
  pathOutside,
  pathOutsideProject,
  programFile,
  spawn,
  spawnForModel,
  spawnForProject,
  spawnSync,
  spawnSyncForPerson,
} from "./own-programs.js";

let top: string;
let project: string;
beforeEach(() => {
  top = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-own-programs-")));
  project = path.join(top, "project");
  put("project/.git/HEAD", "x");
  put("project/packages/a/package.json", "{}");
  askTrustOfFolder(() => false, true);
});
afterEach(() => {
  askTrustOfFolder(() => false);
  vi.unstubAllEnvs();
  onlyInProject.clear();
  rmSync(top, { recursive: true, force: true });
});
const put = (file: string, text: string, mode = 0o644): string => {
  const at = path.join(top, file);
  mkdirSync(path.dirname(at), { recursive: true });
  writeFileSync(at, text, { mode });
  return at;
};
/** A program that says where it lies. */
const program = (file: string): string =>
  path.dirname(put(file, `#!/bin/sh\necho "${file}" "$@"\n`, 0o755));
const pathOf = (...folders: string[]): NodeJS.ProcessEnv => ({
  PATH: [...folders, "/usr/bin", "/bin"].join(":"),
});
const says = (cwd: string, env: NodeJS.ProcessEnv, name = "helper"): string =>
  String(execFileSync(name, ["x"], { cwd, env, encoding: "utf8" })).trim();

describe.skipIf(process.platform === "win32")("what Omega starts by itself", () => {
  it.each([
    ["a folder of the project", "bin", "."],
    ["the project's own packages", "node_modules/.bin", "."],
    ["the packages of the folder above", "node_modules/.bin", "packages/a"],
    ["a folder of the repository around the open one", "tools", "packages/a"],
  ])("comes from outside where the first one is in %s", (_name, folder, open) => {
    const env = pathOf(program(`project/${folder}/helper`), program("outside/helper"));
    expect(says(path.join(project, open), env)).toBe("outside/helper x");
    expect(onlyInProject.size).toBe(0);
  });

  it("is found by PATH as ever where the first one lies outside", () => {
    const env = pathOf(program("outside/helper"), program("project/bin/helper"));
    expect(says(project, env)).toBe("outside/helper x");
    expect(programFile("helper", pathOf(path.join(top, "outside")), project)).toBeUndefined();
  });

  it.each([
    ["npm", ["x"], "outside/helper"],
    ["git", ["-c", "core.hooksPath=/dev/null", "x"], "outside/helper"],
    ["git with hooks, which look for the project's tools", ["x"], "project/bin/helper"],
    ["a program that looks for no other", ["x"], "project/bin/helper"],
  ])("%s finds its own helpers in the right place", async (name, args, place) => {
    const command = name.startsWith("a program") ? "plain" : name.split(" ")[0]!;
    put(`outside/${command}`, "#!/bin/sh\nhelper\n", 0o755);
    const options = {
      cwd: project,
      env: pathOf(program("project/bin/helper"), program("outside/helper")),
      encoding: "utf8" as const,
    };
    expect(String(execFileSync(command, args, options)).trim()).toBe(place);
    expect(String(spawnSync(command, args, options).stdout).trim()).toBe(place);
    expect(String((await promisify(execFile)(command, args, options)).stdout).trim()).toBe(place);
    const child = spawn(command, args, options);
    expect(String(await new Promise((resolve) => child.stdout!.once("data", resolve))).trim()).toBe(
      place,
    );
    expect(options.env.PATH).toContain("project/bin");
  });

  it.skipIf(spawnSync("python3", ["--version"]).status !== 0)(
    "its own Python is the system's in a project whose environment is active",
    () => {
      const python = String(
        execFileSync("python3", ["-c", "import sys; print(sys.executable)"]),
      ).trim();
      put("project/.venv/pyvenv.cfg", `home = ${path.dirname(python)}\n`);
      mkdirSync(path.join(project, ".venv/bin"));
      symlinkSync(python, path.join(project, ".venv/bin/python3"));
      const env = {
        ...pathOf(path.join(project, ".venv/bin"), path.dirname(python)),
        VIRTUAL_ENV: path.join(project, ".venv"),
      };
      const ask = ["-c", "import sys; print(sys.prefix)"];
      expect(String(spawnSyncForPerson("python3", ask, { cwd: project, env }).stdout).trim()).toBe(
        path.join(project, ".venv"),
      );
      expect(String(spawnSync("python3", ask, { cwd: project, env }).stdout).trim()).not.toContain(
        project,
      );
    },
  );

  it("is not looked for in the folder it starts in", () => {
    program("project/bin/helper");
    for (const relative of ["bin", "./bin", "."]) {
      const env = pathOf(relative, program("outside/helper"));
      expect(says(relative === "." ? path.join(project, "bin") : project, env)).toBe(
        "outside/helper x",
      );
    }
    expect(says(path.join(project, "bin"), { PATH: `:${path.join(top, "outside")}:/bin` })).toBe(
      "outside/helper x",
    );
  });

  it("is not reached by a link that leads into the project", () => {
    program("project/bin/helper");
    symlinkSync(path.join(project, "bin"), path.join(top, "linked"));
    expect(says(project, pathOf(path.join(top, "linked"), program("outside/helper")))).toBe(
      "outside/helper x",
    );
  });

  it("counts as not installed where only the project has one, and the place is named", async () => {
    const env = pathOf(program("project/bin/helper")),
      place = path.join(project, "bin", "helper");
    const told = `helper was found only inside this project (${place}), and Omega starts it from there only when you trust this folder. Install helper on this computer, or trust this folder.`;
    const isMissing = expect.objectContaining({
      code: "ENOENT",
      message: expect.stringContaining(told),
    });
    const failed = await new Promise((resolve) =>
      spawn("helper", [], { cwd: project, env }).once("error", resolve),
    );
    expect(failed).toEqual(isMissing);
    expect(spawnSync("helper", [], { cwd: project, env }).error).toEqual(isMissing);
    await expect(promisify(execFile)("helper", [], { cwd: project, env })).rejects.toEqual(
      isMissing,
    );
    expect(() => execFileSync("helper", [], { cwd: project, env, stdio: "ignore" })).toThrow(told);
    expect([...onlyInProject]).toEqual([["helper", { place, because: "not trusted" }]]);
    askTrustOfFolder(() => true, true); // meanwhile the person has said yes: it is there now
    expect(takeHelperNotice()).toBeUndefined();
    askTrustOfFolder(() => false, true);
    expect(takeHelperNotice()).toBe(
      `Omega works without helper here: the only one is in this project (${place}). Install helper on this computer, or trust this folder.`,
    );
    expect(takeHelperNotice()).toBeUndefined();
  });

  it("is the project's own where there is no other, from the moment the person trusts the folder", () => {
    const env = pathOf(program("project/env/bin/helper"));
    let isTrusted = false;
    askTrustOfFolder((folder) => isTrusted && folder === project, true);
    const open = path.join(project, "packages/a");
    for (const yes of [false, true, false]) {
      isTrusted = yes;
      for (const cwd of [project, open]) {
        const { stdout, error } = spawnSync("helper", ["x"], { cwd, env, encoding: "utf8" });
        expect(stdout?.trim()).toBe(yes ? "project/env/bin/helper x" : undefined);
        expect((error as NodeJS.ErrnoException | undefined)?.code).toBe(yes ? undefined : "ENOENT");
      }
    }
    askTrustOfFolder((folder) => folder === open, true); // the folder that is open is the one the person was asked about
    expect(says(open, env)).toBe("project/env/bin/helper x");
    askTrustOfFolder((folder) => folder.toLowerCase() === project && folder !== project, true);
    expect(() => says(project, env)).toThrow("helper was found only inside this project");
  });

  it("comes from outside in a trusted folder too, and looks for its own helpers there first", () => {
    askTrustOfFolder(() => true, true);
    const env = pathOf(program("project/bin/helper"), program("outside/helper"));
    program("project/bin/other");
    expect(says(project, env)).toBe("outside/helper x");
    put("outside/npm", "#!/bin/sh\nhelper; other\n", 0o755);
    expect(says(project, env, "npm")).toBe("outside/helper\nproject/bin/other");
    expect(pathOutsideProject(env, project)).toBe(
      `${path.join(top, "outside")}:/usr/bin:/bin:${path.join(project, "bin")}`,
    );
    expect(pathOutsideProject(pathOf(path.join(top, "outside")), project)).toBeUndefined();
    expect(pathOutsideProject({}, project)).toBeUndefined();
  });

  it.each([".", "", "./bin", "bin", "node_modules/.bin", "../project/bin"])(
    "is never one that PATH names by the folder %j, trusted or not",
    (relative) => {
      for (const folder of ["", "bin/", "node_modules/.bin/"]) program(`project/${folder}helper`);
      const env = { PATH: `${relative}:/usr/bin:/bin` };
      for (const isTrusted of [false, true]) {
        askTrustOfFolder(() => isTrusted, true);
        expect(() => says(project, env)).toThrow("in a folder that PATH names without its full");
        expect(onlyInProject.get("helper")?.because).toBe("relative");
        expect(pathOutsideProject(env, project)).toBe("/usr/bin:/bin");
      }
      expect(takeHelperNotice() ?? "said once").toMatch(
        /, and PATH names that folder without its full path\. Install helper on this computer\.$|^said once$/u,
      );
      expect(pathOutsideProject({ PATH: relative }, project)).toBe("/no-such-program");
    },
  );

  it("is what the person's PATH names in a command outside a chat, but not what npx puts there", () => {
    askTrustOfFolder(() => false);
    const own = pathOf(program("project/env/bin/helper"));
    expect(says(project, own)).toBe("project/env/bin/helper x");
    const packages = program("project/node_modules/.bin/helper");
    expect(() => says(project, pathOf(packages))).toThrow("only from outside it. Install helper");
    expect(onlyInProject.get("helper")).toEqual({ place: path.join(packages, "helper") });
    askTrustOfFolder(() => true);
    expect(says(project, pathOf(packages))).toBe("project/node_modules/.bin/helper x");
  });

  it("is asked about by name for who looks at PATH himself", () => {
    vi.spyOn(process, "cwd").mockReturnValue(project);
    vi.stubEnv("PATH", pathOf(program("project/bin/helper")).PATH);
    expect(isOnlyInProject("helper")).toBe(true);
    askTrustOfFolder(() => true, true);
    expect(isOnlyInProject("helper")).toBe(false);
    expect(programFile("helper")).toBe(path.join(project, "bin/helper"));
    vi.restoreAllMocks();
  });

  it.skipIf(!existsSync("/usr/bin/git") || process.platform !== "linux")(
    "does not take Apple's stand-in for a program on a Mac without Apple's tools",
    () => {
      const env = { PATH: `${program("project/bin/git")}:/usr/bin` };
      expect(programFile("git", env, project)).toBe("/usr/bin/git");
      vi.spyOn(process, "platform", "get").mockReturnValue("darwin"); // here nothing of Apple's is there
      expect(programFile("git", env, project)).toBeUndefined();
      expect([...onlyInProject.keys()]).toEqual(["git"]);
      vi.restoreAllMocks();
    },
  );

  it("fails as before where nobody has one", async () => {
    const env = pathOf(program("project/bin/other"));
    const plain = await promisify(nodeExecFile)("helper", [], { cwd: project, env }).catch(
      (error: Error) => error.message,
    );
    await expect(promisify(execFile)("helper", [], { cwd: project, env })).rejects.toThrow(
      String(plain),
    );
    expect(onlyInProject.size).toBe(0);
  });

  it("is taken from the person's programs where the home folder itself is open", () => {
    vi.stubEnv("HOME", project);
    expect(says(project, pathOf(program("project/bin/helper"), program("outside/helper")))).toBe(
      "project/bin/helper x",
    );
  });

  it("knows its shell from outside, and the line in it keeps the person's PATH", async () => {
    const own = program("project/bin/bash");
    program("project/bin/helper");
    const said = await new Promise<string>((resolve) => {
      let text = "";
      const child = spawnForModel("bash", ["-c", "helper; echo $PATH"], {
        cwd: project,
        env: pathOf(own),
      });
      child.stdout!.on("data", (chunk) => (text += String(chunk)));
      child.once("close", () => resolve(text));
    });
    expect(said).toBe(`project/bin/helper\n${own}:/usr/bin:/bin\n`);
  });
});

it.skipIf(process.platform === "win32")(
  "what the person or the project names is started as it is found",
  async () => {
    const env = pathOf(program("project/bin/helper"), program("outside/helper"));
    expect(String(spawnSyncForPerson("helper", [], { cwd: project, env }).stdout).trim()).toBe(
      "project/bin/helper",
    );
    for (const start of [spawnForProject, spawnForModel]) {
      const said = await new Promise((resolve) =>
        start("helper", [], { cwd: project, env }).stdout!.once("data", (chunk) =>
          resolve(String(chunk).trim()),
        ),
      );
      expect(said).toBe("project/bin/helper");
    }
  },
);

it.skipIf(process.platform === "win32")(
  "a wrapper is told the full path only where the project would come first",
  () => {
    const both = pathOf(program("project/bin/bash"), program("outside/bash"));
    for (const name of ["bash", "git", "rg"]) {
      program(`project/bin/${name}`);
      program(`outside/${name}`);
      expect(nameInSandbox(name, both, project)).toBe(path.join(top, "outside", name));
      expect(
        nameInSandbox(name, pathOf(path.join(top, "outside"), path.join(project, "bin")), project),
      ).toBe(name);
    }
    for (const name of ["node", "python3", "helper", "/bin/bash"])
      expect(nameInSandbox(name, both, project)).toBe(name);
    const only = { PATH: path.join(project, "bin") };
    expect(nameInSandbox("bash", only, project)).toBe("/no-such-program/bash");
    expect(nameInSandbox("rg", only, project)).toBe("rg");
  },
);

it.skipIf(process.platform !== "linux")(
  "the folders of the system are no project, although one can be a repository",
  () => {
    expect(pathOutside(["/usr/share"], "/usr/bin:/usr/share/x")).toBe("/usr/bin");
    expect(
      pathOutside(["/usr/local", "/usr/local/share"], "/usr/local/bin:/usr/bin", "/home/me"),
    ).toBe("/usr/local/bin:/usr/bin");
  },
);
