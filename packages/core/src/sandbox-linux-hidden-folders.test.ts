import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  chmodSync,
  chownSync,
  existsSync,
  lchownSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LocalSandbox } from "./index.js";
import {
  linuxStorePaths,
  lookUpLinuxPath,
  movableFoldersAbove,
} from "./sandbox-linux-hidden-folders.js";
import {
  linuxMountCommand,
  planLinuxMountConfinement,
  probeLinuxMountConfinement,
  setLinuxSocketCensusTmpPrefixForTests,
  type LinuxMountPlan,
} from "./sandbox-linux-mount-confinement.js";

/**
 * The hiding is the same for every command of a session: the folders above a hidden path are held in place, a closed folder is
 * hidden as a whole, and the places found before are remembered.
 */
const LINUX = process.platform === "linux";
const ROOT_USER = process.getuid?.() === 0;
const LIVE = LINUX && probeLinuxMountConfinement().ok;
const homeBefore = process.env.HOME;
let base: string, home: string, work: string;
const closed: string[] = [];

beforeEach(() => {
  // Not under /tmp: a sandbox gives its commands a private one, where this home would not be at all.
  base = realpathSync(mkdtempSync(path.join(LINUX ? "/var/tmp" : tmpdir(), "omega-hidden-")));
  home = path.join(base, "home");
  work = path.join(home, "project");
  for (const folder of [".config/gcloud", ".docker", "project/.git"])
    mkdirSync(path.join(home, folder), { recursive: true });
  writeFileSync(path.join(home, ".config/gcloud/creds"), "KEPT-APART\n");
  writeFileSync(path.join(home, ".docker/config.json"), "KEPT-APART\n");
});
afterEach(() => {
  if (homeBefore === undefined) delete process.env.HOME;
  else process.env.HOME = homeBefore;
  for (const folder of closed.splice(0)) if (existsSync(folder)) chmodSync(folder, 0o700);
  rmSync(base, { recursive: true, force: true });
});

function close(folder: string): void {
  closed.unshift(folder);
  chmodSync(folder, 0o000);
}
const plan = (
  extra: Partial<Parameters<typeof planLinuxMountConfinement>[0]> = {},
): LinuxMountPlan =>
  planLinuxMountConfinement({
    root: work,
    hideHomeSecrets: true,
    homeDirectories: [home],
    ...extra,
  });

describe.runIf(LINUX)("looking up what must be hidden", () => {
  it("tells a path that is gone from one that may not be looked at", () => {
    expect(lookUpLinuxPath(path.join(home, ".config/gcloud"))).toEqual({
      real: path.join(home, ".config/gcloud"),
    });
    expect(lookUpLinuxPath(path.join(home, "none/gcloud"))).toEqual({});
    expect(lookUpLinuxPath(path.join(home, ".docker/config.json/below"))).toEqual({});
  });
  it.skipIf(ROOT_USER)("names the closed folder, also behind a link, and whose it is", () => {
    mkdirSync(path.join(home, "dotfiles"));
    renameSync(path.join(home, ".config"), path.join(home, "dotfiles/config"));
    symlinkSync("dotfiles/config", path.join(home, ".config"));
    close(path.join(home, "dotfiles"));
    expect(lookUpLinuxPath(path.join(home, ".config/gcloud"))).toEqual({
      closed: { folder: path.join(home, "dotfiles"), own: true },
    });
  });
  it.skipIf(ROOT_USER)(
    "lists the folders above that the caller could move, outermost first, and no others",
    () => {
      expect(
        movableFoldersAbove([
          path.join(home, ".config/gcloud"),
          path.join(home, ".docker/config.json"),
        ]),
      ).toEqual([base, home, path.join(home, ".config"), path.join(home, ".docker")]);
      expect(movableFoldersAbove(["/usr/lib/none"])).toEqual([]);
    },
  );
});

describe.runIf(LINUX && ROOT_USER)("another person's link in a folder like /tmp", () => {
  const OTHER = 65_533;
  const made: string[] = [];
  let shared: string, agent: string | undefined;
  beforeEach(() => {
    shared = path.join(base, "shared");
    mkdirSync(shared);
    chmodSync(shared, 0o1777);
    process.env.HOME = home;
    agent = process.env.SSH_AUTH_SOCK;
    setLinuxSocketCensusTmpPrefixForTests("omega-link-"); // the rest of this machine's /tmp says nothing here
  });
  afterEach(() => {
    setLinuxSocketCensusTmpPrefixForTests(undefined);
    if (agent === undefined) delete process.env.SSH_AUTH_SOCK;
    else process.env.SSH_AUTH_SOCK = agent;
    for (const one of made.splice(0)) rmSync(one, { recursive: true, force: true });
  });
  function link(at: string, target: string): string {
    symlinkSync(target, at);
    lchownSync(at, OTHER, OTHER);
    made.unshift(at);
    return at;
  }
  /** What each command prints in a sandbox that shares /tmp. */
  async function answers(...lines: string[]): Promise<string[]> {
    const sandbox = new LocalSandbox({
      mode: "local",
      root: work,
      confineShell: "auto",
      tempDirectory: "shared",
    });
    try {
      const out: string[] = [];
      for (const line of lines)
        out.push((await sandbox.run({ command: "/bin/sh", args: ["-c", line] })).stdout.trim());
      return out;
    } finally {
      await sandbox.dispose();
    }
  }

  it("has the real path of what it leads to, first, last or in the middle", () => {
    const file = path.join(home, ".docker/config.json");
    const toFile = link(path.join(shared, "file"), file);
    const toFolder = link(path.join(shared, "folder"), home);
    const own = path.join(shared, "own");
    symlinkSync(toFile, own);
    for (const one of [
      toFile,
      path.join(toFolder, ".docker/config.json"),
      link(path.join(shared, "chain"), toFile),
      own,
    ])
      expect(lookUpLinuxPath(one), one).toEqual({ real: file });
    expect(lookUpLinuxPath(link(path.join(shared, "none"), path.join(base, "none")))).toEqual({});
  });

  /** What the plan says when the person's own socket, runtime folder or home is reached through `at`. */
  const refusals = (at: string): (string | undefined)[] => [
    ...[{ SSH_AUTH_SOCK: path.join(at, "own.sock") }, { XDG_RUNTIME_DIR: at }].map(
      (environment) => plan({ runtimeSockets: { environments: [environment], uid: 0 } }).refusal,
    ),
    plan({ homeDirectories: [at] }).refusal,
  ];

  it("gives the way out where the person's own socket, runtime folder or store leads through it, wherever it leads now", () => {
    const at = path.join(shared, "turned");
    for (const target of [home, path.join(base, "none"), "/"]) {
      link(at, target);
      expect(refusals(at), target).toEqual([
        `Sandbox command is refused: the socket in SSH_AUTH_SOCK is reached through a link that another user has in a shared folder. What is behind it is that user's choice, so it cannot be hidden from the command. Start Omega again with the real path in SSH_AUTH_SOCK, or without it: env -u SSH_AUTH_SOCK omega chat. Cause: '${at}' on the way to '${at}/own.sock'.`,
        expect.stringMatching(/a socket in your XDG_RUNTIME_DIR .* Put the real path of your own/),
        expect.stringMatching(/a credential store of yours .* Lead there by its real path/),
      ]);
      rmSync(at);
      expect(refusals(at), "once met, also when it is gone").not.toContain(undefined);
    }
    expect(refusals(path.join(shared, "never"))).toEqual([undefined, undefined, undefined]);
  });

  it("keeps nobody from a link of their own there, or from one of the folder's owner", () => {
    const at = path.join(shared, "still");
    symlinkSync(home, at);
    expect(refusals(at)).toEqual([undefined, undefined, undefined]);
    rmSync(at);
    chownSync(shared, OTHER, OTHER);
    expect(refusals(link(at, home))).toEqual([undefined, undefined, undefined]);
  });

  it.runIf(LIVE)("starts no command while the person's own socket or store leads through it", async () => {
    process.env.SSH_AUTH_SOCK = path.join(link(path.join(shared, "agent"), base), "own.sock");
    await expect(answers("echo ran")).rejects.toThrow("env -u SSH_AUTH_SOCK");
    delete process.env.SSH_AUTH_SOCK;
    expect(await answers("echo ran")).toEqual(["ran"]);
    renameSync(path.join(home, ".docker"), path.join(base, "real"));
    symlinkSync(link(path.join(shared, "store"), path.join(base, "real")), path.join(home, ".docker"));
    await expect(answers("echo ran")).rejects.toThrow("a credential store of yours");
  });

  it.runIf(LIVE).each(["/tmp", "/run/lock", "/run/screen"].filter((folder) => existsSync(folder)))(
    "in %s stops no command of a sandbox that shares /tmp, and takes no file away",
    async (folder) => {
      const name = path.join(folder, `omega-link-${process.pid}`);
      const file = path.join(base, "file");
      writeFileSync(file, "of the person\n");
      link(`${name}-file`, file);
      link(`${name}-folder`, base);
      link(`${name}-none`, path.join(base, "none"));
      link(`${name}-chain`, `${name}-file`);
      expect(await answers("echo ran", `cat ${file}`)).toEqual(["ran", "of the person"]);
    },
  );
});

describe.runIf(LINUX)("the plan", () => {
  it("holds the folders above every hidden path", () => {
    const held = plan().heldFolders ?? [];
    expect(held).toEqual(
      expect.arrayContaining([home, path.join(home, ".config"), path.join(home, ".docker")]),
    );
    expect(held).not.toContain(work);
  });
  it("holds nothing when nothing is hidden", () => {
    rmSync(path.join(home, ".config"), { recursive: true });
    rmSync(path.join(home, ".docker"), { recursive: true });
    expect(plan()).not.toHaveProperty("heldFolders");
  });
  it.skipIf(ROOT_USER)("hides a closed folder of the caller's own itself", () => {
    close(path.join(home, ".config"));
    const made = plan();
    expect(made.hidden).toContain(path.join(home, ".config"));
    expect(made).not.toHaveProperty("refusal");
  });
  it.skipIf(ROOT_USER)(
    "refuses, with the folder and the way to open it, when that folder holds the workspace",
    () => {
      close(home);
      expect(plan().refusal).toBe(
        `Sandbox command is refused: a folder of your own is closed to you, so what is below it can be neither used nor hidden. Cause: '${home}'. Open it again with: chmod u+rwx '${home}'`,
      );
    },
  );
  it.skipIf(ROOT_USER || lookUpLinuxPath("/root/.config/gcloud").closed === undefined)(
    "leaves a closed folder of another user as it is",
    () => {
      const made = plan({ homeDirectories: ["/root"] });
      expect(made.hidden).toEqual([]);
      expect(made).not.toHaveProperty("refusal");
    },
  );
  it.skipIf(ROOT_USER)(
    "treats the closed folder of an agent socket like that of a store, and refuses where the census looks",
    () => {
      const runtime = path.join(base, "runtime");
      mkdirSync(path.join(runtime, "gnupg"), { recursive: true });
      close(runtime);
      const runtimeSockets = { environments: [{ XDG_RUNTIME_DIR: runtime }] };
      expect(plan({ runtimeSockets }).hidden).toContain(runtime);
      expect(plan({ runtimeSockets, socketCensusRoots: [base] }).refusal).toContain(
        `Cause: '${runtime}'. Open it again`,
      );
    },
  );
  it.skipIf(ROOT_USER)("binds a closed folder read-only when a protected file is below it", () => {
    mkdirSync(path.join(work, "sub"));
    writeFileSync(path.join(work, "sub/keep"), "");
    close(path.join(work, "sub"));
    expect(plan({ protectedPaths: ["sub/keep"] }).readOnly).toEqual([path.join(work, "sub")]);
  });
});

/** Counts the answers of `check` while the permissions of `folder` change. */
async function whilePermissionsChange(
  folder: string,
  times: number,
  check: () => string,
): Promise<Record<string, number>> {
  closed.push(folder);
  const change = `const f=require("fs"),d=${JSON.stringify(folder)};console.log("on");for(;;){f.chmodSync(d,0);f.chmodSync(d,0o700)}`;
  const other = spawn(process.execPath, ["-e", change], { stdio: ["ignore", "pipe", "ignore"] });
  const answers: Record<string, number> = {};
  try {
    await once(other.stdout, "data");
    for (let i = 0; i < times; i += 1) {
      const answer = check();
      answers[answer] = (answers[answer] ?? 0) + 1;
    }
    return answers;
  } finally {
    const ended = once(other, "close");
    other.kill("SIGKILL");
    await ended;
  }
}

describe.runIf(LINUX && !ROOT_USER)("looking up a path while permissions change", () => {
  it("gives a settled answer", async () => {
    const answers = await whilePermissionsChange(path.join(home, ".config"), 6000, () => {
      const at = lookUpLinuxPath(path.join(home, ".config/gcloud"));
      return at.real !== undefined ? "there" : at.closed?.own === true ? "closed" : "not there";
    });
    expect(Object.keys(answers).sort()).toEqual(["closed", "there"]);
  });
  it("plans the same hiding every time", { timeout: 30_000 }, async () => {
    const answers = await whilePermissionsChange(path.join(home, ".config"), 1500, () => {
      const { hidden, refusal } = plan();
      const names = [".config/gcloud", ".config"].map((name) => path.join(home, name));
      return refusal !== undefined || names.some((name) => hidden.includes(name)) ? "safe" : "open";
    });
    expect(answers).toEqual({ safe: 1500 });
  });
  it("plans the same sockets every time", { timeout: 30_000 }, async () => {
    const gnupg = path.join(base, "runtime/gnupg");
    mkdirSync(gnupg, { recursive: true });
    const names = ["S.gpg-agent", "S.gpg-agent.ssh"].map((name) => path.join(gnupg, name));
    const servers = names.map((name) => createServer().listen(name));
    try {
      await Promise.all(servers.map((server) => once(server, "listening")));
      const runtimeSockets = { environments: [{ XDG_RUNTIME_DIR: path.join(base, "runtime") }] };
      const agent = { environments: [{ SSH_AUTH_SOCK: names[1]! }] };
      const answers = await whilePermissionsChange(gnupg, 500, () => {
        const safe = [
          { made: plan({ runtimeSockets }), all: names },
          { made: plan({ runtimeSockets: agent }), all: [names[1]!] },
          { made: plan({ hostSocketPaths: names }), all: names },
        ].map(
          ({ made, all }) =>
            made.refusal !== undefined ||
            made.hidden.includes(gnupg) ||
            all.every((name) => made.hidden.includes(name)),
        );
        return safe.map((one) => (one ? "safe" : "open")).join(" ");
      });
      expect(answers).toEqual({ "safe safe safe": 500 });
    } finally {
      for (const server of servers) server.close();
    }
  });
});

describe.runIf(LINUX && !ROOT_USER)("a path that cannot be looked at", () => {
  it("refuses the command and names it, when a folder can be entered but not listed", () => {
    const gnupg = path.join(base, "runtime/gnupg");
    mkdirSync(gnupg, { recursive: true });
    closed.push(gnupg);
    chmodSync(gnupg, 0o100);
    const runtimeSockets = { environments: [{ XDG_RUNTIME_DIR: path.join(base, "runtime") }] };
    expect(plan({ runtimeSockets }).refusal).toContain(
      `Cause: EACCES for '${path.join(gnupg, "S.gpg-agent")}'.`,
    );
  });
  it("hides the closed folder that a link among the sockets leads into", () => {
    const run = path.join(base, "run"),
      apart = path.join(base, "apart");
    mkdirSync(run);
    mkdirSync(apart);
    symlinkSync("../apart/agent", path.join(run, "agent"));
    expect(plan({ socketCensusRoots: [run] }).hidden).not.toContain(apart);
    close(apart);
    expect(plan({ socketCensusRoots: [run] }).hidden).toContain(apart);
  });
});

describe.runIf(LINUX)("what an earlier command found", () => {
  const store = (): string => path.join(home, ".config/gcloud");
  it("goes on hiding what a link led to after the link is gone", () => {
    mkdirSync(path.join(home, "dotfiles"));
    renameSync(store(), path.join(home, "dotfiles/gcloud"));
    symlinkSync("../dotfiles/gcloud", store());
    expect(linuxStorePaths(store())).toEqual({ paths: [store()] });
    rmSync(store());
    expect(linuxStorePaths(store())).toEqual({ paths: [path.join(home, "dotfiles/gcloud")] });
    expect(plan().hidden).toContain(path.join(home, "dotfiles/gcloud"));
  });
  it("goes on after a logout that removes only the store", () => {
    expect(linuxStorePaths(store()).paths).toEqual([store()]);
    rmSync(store(), { recursive: true });
    expect(linuxStorePaths(store())).toEqual({ paths: [] });
  });
  it("refuses when the folder that held the store is gone or is another one", () => {
    expect(linuxStorePaths(store()).paths).toEqual([store()]);
    renameSync(path.join(home, ".config"), path.join(home, "elsewhere"));
    expect(linuxStorePaths(store()).refusal).toContain(
      `start Omega again. Cause: '${store()}' is gone.`,
    );
    mkdirSync(path.join(home, ".config"));
    expect(plan().refusal).toContain("was moved or removed since this session started");
  });
  it("says nothing about a store it never found", () => {
    expect(linuxStorePaths(path.join(home, "none/store"))).toEqual({ paths: [] });
  });
});

/** The real setup script under `sh`, with a stand-in `mount` that logs and mounts nothing. */
function runScript(
  thePlan: LinuxMountPlan,
  cwd = work,
  between: { afterStart?: string; onMount?: string; mountFlags?: string } = {},
): { status: number | null; stdout: string; stderr: string; mounts: string[] } {
  const tools = mkdtempSync(path.join(base, "tools-")),
    log = path.join(tools, "log"),
    mountinfo = path.join(tools, "mountinfo");
  const script = (name: string, body: string): string => {
    writeFileSync(path.join(tools, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    return path.join(tools, name);
  };
  writeFileSync(log, "");
  writeFileSync(
    mountinfo,
    thePlan.hidden
      .map((entry) => `36 25 0:30 / ${entry} ro${between.mountFlags ?? ""} - tmpfs tmpfs rw\n`)
      .join(""),
  );
  const mount = script("mount", `echo "$*" >> '${log}'; ${between.onMount ?? ":"}`),
    setpriv = script("setpriv", 'while [ "$1" != -- ]; do shift; done; shift; exec "$@"');
  const wrapped = linuxMountCommand(
    undefined,
    thePlan,
    { mount, setpriv, shell: "/bin/sh", stat: "/usr/bin/stat" },
    "/bin/pwd",
    [],
    { unshare: "/bin/true", mountinfo },
  );
  const args = wrapped.args.slice(wrapped.args.indexOf("--") + 1);
  // `afterStart` runs in the working directory, before the script does.
  const ran = spawnSync(
    "/bin/sh",
    ["-c", `${between.afterStart ?? ":"}; exec "$@"`, "sh", ...args],
    {
      cwd,
      encoding: "utf8",
      env: { PATH: "/usr/bin:/bin" },
    },
  );
  return {
    status: ran.status,
    stdout: ran.stdout,
    stderr: ran.stderr,
    mounts: readFileSync(log, "utf8").split("\n").filter(Boolean),
  };
}

describe.runIf(LINUX)("the setup script (stand-in mount)", () => {
  it("binds the folders above first, outermost first, then hides, and starts the command in its working directory", () => {
    const ran = runScript(plan());
    expect(ran.status, ran.stderr).toBe(0);
    expect(ran.stdout).toBe(`${work}\n`);
    const at = (part: string): number => ran.mounts.findIndex((line) => line.includes(part));
    const config = path.join(home, ".config");
    expect(at("--make-rprivate")).toBe(0);
    expect(at(`--rbind -- ${home} ${home}`)).toBeGreaterThan(0);
    expect(at(`--rbind -- ${config} ${config}`)).toBeGreaterThan(at(`--rbind -- ${home} ${home}`));
    expect(at(`tmpfs ${path.join(config, "gcloud")}`)).toBeGreaterThan(
      at(`--rbind -- ${config} ${config}`),
    );
  });
  it("exits 125 when a folder above is a link or another folder by then", () => {
    const made = plan(),
      config = path.join(home, ".config");
    renameSync(config, path.join(home, "elsewhere"));
    symlinkSync("elsewhere", config);
    expect(runScript(made)).toMatchObject({
      status: 125,
      stdout: "",
      stderr: expect.stringContaining(`symlink now: ${config}`),
    });
    rmSync(config);
    mkdirSync(config);
    expect(runScript(made)).toMatchObject({
      status: 125,
      stdout: "",
      stderr: expect.stringContaining(`not the one that was planned: ${config}`),
    });
  });
  it("keeps the flags of a mount that `mount` does not find by its path", () => {
    const ran = runScript(plan(), work, {
      mountFlags: ",nosuid,nodev,relatime",
      onMount: `case "$*" in "-o remount,bind,ro -- "*) exit 32;; esac`,
    });
    expect(ran.status, ran.stderr).toBe(0);
    const file = path.join(home, ".docker/config.json");
    expect(ran.mounts).toContain(`-o remount,bind,ro,nosuid,nodev -- ${file} ${file}`);
  });
  it("starts the command in a folder whose name ends with a line break", () => {
    const odd = `${work}\n`;
    mkdirSync(odd);
    const ran = runScript(plan({ root: odd }), odd);
    expect(ran.status, ran.stderr).toBe(0);
    expect(ran.stdout).toBe(`${odd}\n`);
  });
  it("exits 125 when another folder is at the path of the working directory by then", () => {
    const was = path.join(home, "was");
    const swap = `[ -e '${was}' ] || { mv '${work}' '${was}' && mkdir '${work}'; }`;
    expect(
      runScript(plan(), work, { onMount: `case "$*" in *--rbind*) ${swap};; esac` }),
    ).toMatchObject({
      status: 125,
      stdout: "",
      stderr: expect.stringContaining("not the one the command was started in"),
    });
  });
  it.skipIf(ROOT_USER)(
    "exits 125 below a closed folder of the caller's own, which the command could open again",
    () => {
      const other = path.join(base, "other"),
        project = path.join(other, "app/project");
      mkdirSync(project, { recursive: true });
      closed.unshift(other);
      const ran = runScript(plan({ root: project }), project, {
        afterStart: `chmod 000 '${other}'`,
      });
      expect(ran).toMatchObject({
        status: 125,
        stdout: "",
        stderr: expect.stringContaining(`the folder above ${path.dirname(project)} is closed`),
      });
    },
  );
  it.skipIf(ROOT_USER)(
    "exits 125 when a hidden path is below a folder closed since the plan",
    () => {
      const { identities: _planned, heldFolders: _held, ...made } = plan();
      close(path.join(home, ".config"));
      expect(runScript(made)).toMatchObject({
        status: 125,
        stdout: "",
        stderr: expect.stringContaining(`the folder ${path.join(home, ".config")} is closed`),
      });
    },
  );
});

/** Root is nobody to another user's files inside the sandbox, so it cannot enter that user's closed home by its path. */
describe.runIf(LIVE && ROOT_USER)(
  "root, in a project below another user's closed folder (real namespaces)",
  () => {
    const ANOTHER = 65_533;
    let other: string, app: string, project: string;
    beforeEach(() => {
      chmodSync(base, 0o755);
      other = path.join(base, "other");
      app = path.join(other, "app");
      project = path.join(app, "project");
      mkdirSync(path.join(project, "sub"), { recursive: true });
      writeFileSync(path.join(project, ".env"), "KEPT-APART\n");
      writeFileSync(path.join(project, "plain"), "plain text\n");
      writeFileSync(path.join(project, "write"), 'echo CHANGED >> "$1/.env"; echo done\n');
      for (const folder of [app, project, path.join(project, "sub")]) chmodSync(folder, 0o755);
      chownSync(other, ANOTHER, ANOTHER);
      chmodSync(other, 0o750);
    });
    async function ran(
      homeFolder: string,
      args: string[],
      cwd = ".",
    ): Promise<{ exitCode: number | null; text: string }> {
      process.env.HOME = homeFolder;
      const sandbox = new LocalSandbox({
        mode: "local",
        root: project,
        confineShell: "auto",
        antiLeak: { forbiddenPaths: [".env"] },
      });
      try {
        const result = await sandbox.run({ command: "/bin/sh", args, cwd });
        return { exitCode: result.exitCode, text: `${result.stdout}${result.stderr}` };
      } finally {
        await sandbox.dispose();
      }
    }
    const store = (folder: string): string => {
      mkdirSync(path.join(folder, ".docker"), { recursive: true });
      writeFileSync(path.join(folder, ".docker/config.json"), "KEPT-APART\n");
      return folder;
    };

    it("a command runs, and what is hidden elsewhere stays hidden", async () => {
      const result = await ran(home, ["-c", `cat plain ${home}/.docker/config.json; pwd`]);
      expect(result).toMatchObject({
        exitCode: 0,
        text: expect.stringContaining(`plain text\n${project}`),
      });
      expect(result.text).not.toContain("KEPT-APART");
    });
    it.each([
      [".", "."],
      ["sub", ".."],
    ])("a protected file of the project is read-only, from %s", async (cwd, top) => {
      const result = await ran(home, [path.join(top, "write"), top], cwd);
      expect(result.text).toContain("Read-only file system");
      expect(readFileSync(path.join(project, ".env"), "utf8")).toBe("KEPT-APART\n");
    });
    it.each([
      ["beside", () => path.join(app, "home")],
      ["above", () => app],
      ["inside", () => project],
    ])("a command is refused when a hidden file is %s the project", async (_where, folder) => {
      const result = await ran(store(folder()), ["-c", "cat plain"]);
      expect(result).toMatchObject({
        exitCode: 125,
        text: expect.stringContaining("cannot be hidden"),
      });
      expect(result.text).not.toContain("plain text");
    });
    it("a command is refused when the way up is too long to follow to its end", async () => {
      project = path.join(app, "d/".repeat(1_400));
      mkdirSync(project, { recursive: true });
      writeFileSync(path.join(project, "plain"), "plain text\n");
      const result = await ran(store(app), ["-c", "cat plain"]);
      expect(result.exitCode).toBe(125);
      expect(result.text).not.toContain("plain text");
    });
    it("a hidden file in the closed folder itself is out of reach, so the command runs", async () => {
      const result = await ran(store(other), ["-c", "cat plain ../../.docker/config.json"]);
      expect(result.text).toContain("plain text");
      expect(result.text).not.toContain("KEPT-APART");
    });
  },
);

/** The mount layer alone with the real tools, as on a system without Landlock. */
function mountLayer(
  made: LinuxMountPlan,
  cwd: string,
  line: string,
): { status: number | null; text: string } {
  const probe = probeLinuxMountConfinement();
  if (!probe.ok) throw new Error(probe.reason);
  const { command, args } = linuxMountCommand(undefined, made, probe, "/bin/sh", ["-c", line], {
    unshare: probe.unshare,
  });
  const ran = spawnSync(command, [...args], {
    cwd,
    encoding: "utf8",
    env: { PATH: "/usr/bin:/bin" },
  });
  return { status: ran.status, text: `${ran.stdout}${ran.stderr}` };
}

describe.runIf(LIVE && ROOT_USER)(
  "root, below another user's closed folder, with the mounts alone (real namespaces)",
  () => {
    let app: string;
    beforeEach(() => {
      const other = path.join(base, "other");
      app = path.join(other, "app");
      mkdirSync(app, { recursive: true });
      chmodSync(base, 0o755);
      chmodSync(app, 0o755);
      chownSync(other, 65_533, 65_533);
      chmodSync(other, 0o750);
    });
    /** A project that many folders below `app`, with one file to protect, and the plan for it. */
    function project(
      depth: number,
      name = ".env",
    ): { cwd: string; file: string; made: LinuxMountPlan } {
      const cwd = path.join(app, "d/".repeat(depth)).replace(/\/$/, "");
      mkdirSync(cwd, { recursive: true });
      const file = path.join(cwd, name);
      writeFileSync(file, "AS BEFORE\n");
      const made = planLinuxMountConfinement({
        root: cwd,
        hideHomeSecrets: false,
        homeDirectories: [],
      });
      return { cwd, file, made: { ...made, readOnly: [file], hidden: [], heldFolders: [] } };
    }
    it("a protected file is read-only also when no folder is held in place", () => {
      const { cwd, file, made } = project(1);
      const ran = mountLayer(made, cwd, "echo CHANGED >> .env; echo went on");
      expect(ran).toMatchObject({
        status: 0,
        text: expect.stringContaining("Read-only file system"),
      });
      expect(readFileSync(file, "utf8")).toBe("AS BEFORE\n");
    });
    it("a command is refused when the way to a protected file is too long", () => {
      const { cwd, file, made } = project(830);
      expect(mountLayer(made, cwd, "echo CHANGED >> .env")).toMatchObject({
        status: 125,
        text: expect.stringContaining("cannot reach a protected path"),
      });
      expect(readFileSync(file, "utf8")).toBe("AS BEFORE\n");
    });
    it("a protected file stays as it is on both sides of the longest path", () => {
      // From 817 folders below, the way up and down again is 4,087 bytes and the name.
      for (const length of [6, 7, 8, 9, 10, 11]) {
        const name = "n".repeat(length);
        const { cwd, file, made } = project(817, name);
        const ran = mountLayer(made, cwd, `echo CHANGED >> ${name}`);
        expect([length, readFileSync(file, "utf8")]).toEqual([length, "AS BEFORE\n"]);
        expect(ran.status, `${length}: ${ran.text}`).not.toBe(0);
      }
    });
    it("a command is refused when a host socket above the project cannot be hidden", async () => {
      const { cwd, made } = project(1);
      const socket = path.join(app, "s");
      const server = createServer().listen(socket);
      await once(server, "listening");
      try {
        const planned = { ...made, readOnly: [], hidden: [socket], sockets: [socket] };
        expect(mountLayer(planned, cwd, "echo went on")).toMatchObject({
          status: 125,
          text: expect.stringContaining("cannot be hidden"),
        });
      } finally {
        server.close();
      }
    });
    it("a protected file that is gone since the plan stops nothing", () => {
      for (const depth of [1, 830]) {
        const { cwd, file, made } = project(depth);
        rmSync(file);
        expect(mountLayer(made, cwd, "echo went on")).toEqual({ status: 0, text: "went on\n" });
      }
    });
  },
);

describe.runIf(LIVE)("a workspace that is the temporary folder itself (real namespaces)", () => {
  const tmpBefore = process.env.TMPDIR;
  beforeEach(() => {
    process.env.TMPDIR = "/tmp";
  });
  afterEach(() => {
    if (tmpBefore === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = tmpBefore;
  });
  it.each(["/tmp", "/"])("runs a command that starts in /tmp of the workspace %s", async (root) => {
    process.env.HOME = home;
    const sandbox = new LocalSandbox({ mode: "local", root, confineShell: "auto" });
    try {
      const cwd = root === "/" ? "tmp" : ".";
      const ran = await sandbox.run({ command: "/bin/sh", args: ["-c", "pwd"], cwd });
      expect(ran, ran.stderr).toMatchObject({ exitCode: 0, stdout: "/tmp\n" });
    } finally {
      await sandbox.dispose();
    }
  });
});

describe.runIf(LIVE)("a project whose name ends with a line break (real namespaces)", () => {
  it("runs a command there, not in the folder beside it, when a folder in /tmp is kept", () => {
    const beside = path.join(base, "project"),
      own = `${beside}\n`,
      kept = realpathSync(mkdtempSync("/tmp/omega-kept-"));
    mkdirSync(beside);
    mkdirSync(own);
    try {
      const made = planLinuxMountConfinement({
        root: own,
        hideHomeSecrets: false,
        homeDirectories: [],
      });
      const ran = mountLayer(
        { ...made, tmpIsolation: { root: "/tmp", keep: [kept] } },
        own,
        "echo here > made",
      );
      expect(ran).toEqual({ status: 0, text: "" });
      expect(existsSync(path.join(own, "made"))).toBe(true);
      expect(existsSync(path.join(beside, "made"))).toBe(false);
    } finally {
      rmSync(kept, { recursive: true, force: true });
    }
  });
});

describe.runIf(LIVE)("two commands, one after the other (real namespaces)", () => {
  async function twice(
    root: string,
    first: string,
    second: string,
  ): Promise<{ first: string; second: string }> {
    process.env.HOME = home;
    const sandbox = new LocalSandbox({
      mode: "local",
      root,
      confineShell: "auto",
      antiLeak: { forbiddenPaths: [".git"] },
    });
    const run = async (line: string): Promise<string> => {
      const ran = await sandbox.run({ command: "/bin/sh", args: ["-c", line] });
      return `${ran.stdout}${ran.stderr}`;
    };
    try {
      return { first: await run(first), second: await run(second) };
    } finally {
      await sandbox.dispose();
    }
  }
  it("neither reads a store, by a full or a relative path", async () => {
    const ran = await twice(
      work,
      `cat ${home}/.config/gcloud/creds ../.config/gcloud/creds; echo done`,
      "cat ../.docker/config.json ../.config/gcloud/creds; echo done",
    );
    expect(ran.first + ran.second).not.toContain("KEPT-APART");
    expect(ran.second).toContain("done");
  });
  it("the folder above a store stays where it is, also when the home is the workspace", async () => {
    mkdirSync(path.join(home, ".git"));
    const ran = await twice(
      home,
      "mv .config moved; echo done",
      "cat moved/gcloud/creds .config/gcloud/creds; echo done",
    );
    expect(existsSync(path.join(home, "moved"))).toBe(false);
    expect(ran.second).toContain("done");
    expect(ran.second).not.toContain("KEPT-APART");
  });
  it.skipIf(ROOT_USER)(
    "a command is refused, with the way to open it, when its own workspace is below a closed folder",
    async () => {
      process.env.HOME = home;
      const sandbox = new LocalSandbox({ mode: "local", root: work, confineShell: "auto" });
      close(home);
      await expect(sandbox.run({ command: "/bin/true" })).rejects.toThrow(
        `Open it again with: chmod u+rwx '${home}'`,
      );
      await sandbox.dispose();
    },
  );
  it("a command is refused when the folder that held a store has gone since", async () => {
    process.env.HOME = home;
    const sandbox = new LocalSandbox({ mode: "local", root: work, confineShell: "auto" });
    expect((await sandbox.run({ command: "/bin/echo", args: ["ran"] })).stdout).toBe("ran\n");
    renameSync(path.join(home, ".config"), path.join(home, "elsewhere"));
    await expect(sandbox.run({ command: "/bin/echo", args: ["ran"] })).rejects.toThrow(
      "was moved or removed since this session started",
    );
    await sandbox.dispose();
  });
  it("a closed folder stays closed to the next command", async () => {
    closed.push(path.join(home, ".config"));
    const ran = await twice(
      work,
      `chmod 000 ${home}/.config; echo done`,
      `chmod 700 ${home}/.config; cat ${home}/.config/gcloud/creds; echo done`,
    );
    expect(ran.second).toContain("done");
    expect(ran.second).not.toContain("KEPT-APART");
  });
});
