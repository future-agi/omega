import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  probeLinuxMountConfinement,
  type LinuxMountPlan,
  type LinuxMountPlanInput,
} from "./sandbox-linux-mount-confinement.js";
/**
 * A credential store found through a link stays hidden in later sessions, also when the link is gone by then. A session is a
 * fresh copy of the modules, since one process remembers what it found by itself.
 */
const LINUX = process.platform === "linux";
const ROOT_USER = process.getuid?.() === 0;
const LIVE = LINUX && probeLinuxMountConfinement().ok;
const homeBefore = process.env.HOME,
  omegaHomeBefore = process.env.OMEGA_HOME;
let base: string, home: string, work: string, kept: string, list: string;
beforeEach(() => {
  base = realpathSync(mkdtempSync(path.join(LINUX ? "/var/tmp" : tmpdir(), "omega-linked-")));
  home = path.join(base, "home");
  work = path.join(home, "project");
  kept = path.join(home, "dotfiles/gcloud");
  list = path.join(home, ".omega/linked-credential-stores.jsonl");
  for (const folder of [".config", "dotfiles/gcloud", "project/src"])
    mkdirSync(path.join(home, folder), { recursive: true });
  writeFileSync(path.join(kept, "creds"), "KEPT-APART\n");
  symlinkSync("../dotfiles/gcloud", path.join(home, ".config/gcloud"));
  delete process.env.OMEGA_HOME;
});
afterEach(() => {
  vi.unstubAllEnvs();
  if (homeBefore === undefined) delete process.env.HOME;
  else process.env.HOME = homeBefore;
  if (omegaHomeBefore === undefined) delete process.env.OMEGA_HOME;
  else process.env.OMEGA_HOME = omegaHomeBefore;
  if (existsSync(path.dirname(list))) chmodSync(path.dirname(list), 0o700);
  rmSync(base, { recursive: true, force: true });
});
/** The plan of one command, or of a report (`report: true`), in a session of its own. */
async function session(
  extra: Partial<LinuxMountPlanInput> & { readonly report?: boolean } = {},
): Promise<LinuxMountPlan> {
  vi.resetModules();
  const { planLinuxMountConfinement, rememberLinuxLinkedStores } = await import(
    "./sandbox-linux-mount-confinement.js"
  );
  const { report, ...input } = {
    root: work,
    hideHomeSecrets: true,
    homeDirectories: [home],
    ...extra,
  };
  if (report !== true) rememberLinuxLinkedStores(input);
  return planLinuxMountConfinement(input);
}
const unlink = (): void => rmSync(path.join(home, ".config/gcloud"));
const lines = (): unknown[] =>
  readFileSync(list, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as unknown);
describe.runIf(LINUX)("credential stores found through a link", () => {
  it("stay hidden in a later session after the link is gone, and the report names them", async () => {
    expect((await session()).hidden).toEqual([path.join(home, ".omega"), kept]);
    expect(lines()).toEqual([kept]);
    expect(statSync(list).mode & 0o777).toBe(0o600);
    expect(await session()).not.toHaveProperty("linkedStores");
    unlink();
    const later = await session();
    expect(later.hidden).toContain(kept);
    expect(later.linkedStores).toEqual({ file: list, unlinked: [kept] });
    expect(lines()).toEqual([kept]);
  });
  it("are shown again when the line is deleted", async () => {
    await session();
    unlink();
    writeFileSync(list, "");
    expect((await session()).hidden).not.toContain(kept);
  });
  it("are kept in OMEGA_HOME when it is set", async () => {
    process.env.HOME = home;
    process.env.OMEGA_HOME = path.join(base, "omega");
    const plan = await session({ homeDirectories: undefined });
    expect(plan.hidden).toEqual(expect.arrayContaining([path.join(base, "omega"), kept]));
    expect(readFileSync(path.join(base, "omega/linked-credential-stores.jsonl"), "utf8")).toBe(
      `${JSON.stringify(kept)}\n`,
    );
    expect(existsSync(path.join(home, ".omega"))).toBe(false);
  });
  it("a report writes nothing", async () => {
    await session({ report: true });
    expect(existsSync(path.join(home, ".omega"))).toBe(false);
  });
  it("a home without such links gets no list", async () => {
    unlink();
    mkdirSync(path.join(home, ".aws"));
    await session();
    expect(existsSync(path.join(home, ".omega"))).toBe(false);
  });
  it("a home that is reached through a link is no link to a store", async () => {
    unlink();
    mkdirSync(path.join(home, ".aws"));
    symlinkSync(home, path.join(base, "other-name"));
    const plan = await session({ homeDirectories: [path.join(base, "other-name")] });
    expect(plan.hidden).toEqual([path.join(home, ".aws")]);
    expect(existsSync(list)).toBe(false);
  });
});
describe.runIf(LINUX)("what a link may not hide for good", () => {
  it("the workspace, a folder above it, the home, the root and the system's folders", async () => {
    unlink();
    const links = {
      ".aws": work,
      ".ssh": home,
      ".kube": base,
      ".azure": "/",
      ".gnupg": "/usr/lib",
    };
    for (const [store, target] of Object.entries(links))
      symlinkSync(target, path.join(home, store));
    await session();
    expect(existsSync(list)).toBe(false);
    for (const store of Object.keys(links)) rmSync(path.join(home, store));
    // A later session elsewhere sees the project.
    expect((await session({ root: path.join(home, "dotfiles") })).hidden).not.toContain(work);
  });
  it.each([
    ..."/etc /var /run /tmp /opt /mnt /srv /media /home /var/tmp /var/lib".split(" "),
    ..."/run/user /run/dbus /usr/lib /dev".split(" "),
    `/run/user/${process.getuid?.()}`,
    `/run/user/${process.getuid?.()}/gnupg`,
  ])("%s, neither when a link leads there nor by a line in the list", async (target) => {
    unlink();
    symlinkSync(target, path.join(home, ".aws"));
    await session();
    expect(existsSync(list)).toBe(false);
    rmSync(path.join(home, ".aws"));
    mkdirSync(path.dirname(list));
    // Also under another name.
    symlinkSync(target, path.join(home, "alias"));
    writeFileSync(list, `${JSON.stringify(target)}\n${JSON.stringify(path.join(home, "alias"))}\n`);
    expect((await session()).hidden).toEqual([path.join(home, ".omega")]);
  });
  it("Omega's own folder or one above it, wherever it is", async () => {
    unlink();
    process.env.HOME = home;
    process.env.OMEGA_HOME = path.join(base, "omega/own");
    mkdirSync(process.env.OMEGA_HOME, { recursive: true });
    symlinkSync(path.join(base, "omega"), path.join(home, ".aws"));
    await session({ homeDirectories: undefined });
    expect(existsSync(path.join(base, "omega/own/linked-credential-stores.jsonl"))).toBe(false);
  });
  it("a new place that holds a folder on PATH, also when PATH names it through a link", async () => {
    unlink();
    mkdirSync(path.join(home, "tools/bin"), { recursive: true });
    symlinkSync("tools/bin", path.join(home, "bin"));
    symlinkSync("tools", path.join(home, ".aws"));
    vi.stubEnv("PATH", `${path.join(home, "bin")}:relative::${path.join(home, "gone")}`);
    await session();
    expect(existsSync(list)).toBe(false);
  });
  it("but not the folder that npm run and npx put on PATH: a new place that holds it is remembered", async () => {
    const programs = path.join(kept, "node_modules/.bin");
    mkdirSync(programs, { recursive: true });
    vi.stubEnv("PATH", `${programs}:${process.env.PATH}`);
    await session();
    unlink();
    expect((await session()).hidden).toContain(kept);
  });
  it("but PATH uncovers no place on the list, since a project may put folders on it", async () => {
    await session();
    unlink();
    symlinkSync(kept, path.join(work, "bin"));
    vi.stubEnv("PATH", `${path.join(work, "bin")}:${process.env.PATH}`);
    expect((await session()).hidden).toContain(kept);
  });
  it.each(["tools", "tools/bin", "tools/bin/node"])(
    "the node that sets up every command, not on PATH: a link to %s",
    async (target) => {
      unlink();
      mkdirSync(path.join(home, "tools/bin"), { recursive: true });
      writeFileSync(path.join(home, "tools/bin/node"), "");
      symlinkSync(target, path.join(home, ".netrc"));
      const before = process.execPath;
      try {
        process.execPath = path.join(home, "tools/bin/node");
        await session();
        expect(existsSync(list)).toBe(false);
        rmSync(path.join(home, ".netrc"));
        mkdirSync(path.dirname(list));
        writeFileSync(list, `${JSON.stringify(path.join(home, target))}\n`);
        expect((await session()).hidden).toEqual([path.join(home, ".omega")]);
      } finally {
        process.execPath = before;
      }
    },
  );
  it("nor does a line in the list", async () => {
    mkdirSync(path.dirname(list));
    writeFileSync(
      list,
      [work, home, base, "/", "/usr/bin"].map((entry) => `${JSON.stringify(entry)}\n`).join(""),
    );
    unlink();
    const plan = await session();
    expect(plan.hidden).toEqual([path.join(home, ".omega")]);
    expect(plan).not.toHaveProperty("refusal");
  });
  it("a workspace that is a remembered place is still a workspace", async () => {
    await session();
    unlink();
    const plan = await session({ root: kept });
    expect(plan.hidden).not.toContain(kept);
    expect(plan).not.toHaveProperty("refusal");
  });
});
describe.runIf(LINUX)("what cannot be looked at", () => {
  type Lookups = typeof import("./sandbox-linux-hidden-folders.js");
  /** The plan of a later session, the link gone, in which looking at paths goes as `change` says. */
  async function laterWith(change: (real: Lookups) => Partial<Lookups>): Promise<LinuxMountPlan> {
    await session();
    unlink();
    vi.doMock("./sandbox-linux-hidden-folders.js", async (original) => {
      const real = await original<Lookups>();
      return { ...real, ...change(real) };
    });
    try {
      return await session();
    } finally {
      vi.doUnmock("./sandbox-linux-hidden-folders.js");
    }
  }
  const failsWith = (code: string) => (real: Lookups) => ({
    lookUpLinuxPath: (absolute: string) => {
      if (absolute === kept) throw new real.LinuxPathUnsettledError(absolute, code);
      return real.lookUpLinuxPath(absolute);
    },
  });
  it("a remembered place, because of permissions that keep changing: the command is refused", async () => {
    expect((await laterWith(failsWith("EACCES"))).refusal).toMatch(/^Sandbox command is refused/u);
  });
  it("a remembered place on a file system that does not answer: the command runs, and cannot read it either", async () => {
    const plan = await laterWith(failsWith("EIO"));
    expect(plan).not.toHaveProperty("refusal");
    expect(plan.hidden).toEqual([path.join(home, ".omega")]);
  });
  it.skipIf(ROOT_USER)(
    "a remembered place below a closed folder, which a command could open again: that folder is hidden",
    async () => {
      const above = path.dirname(kept);
      const plan = await laterWith(() => (chmodSync(above, 0o000), {})).finally(() =>
        chmodSync(above, 0o700),
      );
      expect(plan).not.toHaveProperty("refusal");
      expect(plan.hidden).toContain(above);
    },
  );
  it("the list, in a folder that was closed since the stores were looked at: that folder is hidden", async () => {
    const plan = await laterWith((real) => ({
      lookUntilSettled: <T>(absolute: string, read: () => T) =>
        absolute === list
          ? { closed: { folder: path.join(home, "dotfiles"), own: true } }
          : real.lookUntilSettled(absolute, read),
    }));
    expect(plan.hidden).toContain(path.join(home, "dotfiles"));
  });
});
describe.runIf(LINUX)("a list that cannot be used stops no command", () => {
  it.skipIf(ROOT_USER)(
    "a closed folder above it: that folder is named, to be hidden as a whole",
    async () => {
      await session();
      const folder = path.dirname(list);
      chmodSync(folder, 0o000);
      const { linuxLinkedStores } = await import("./sandbox-linux-linked-stores.js");
      const found = linuxLinkedStores({
        homes: [home],
        stores: [],
        nodeFolder: undefined,
        folder,
        root: work,
        remember: true,
      });
      expect(found).toEqual({ places: [], closed: { folder, own: true } });
    },
  );
  const other = (): string => path.join(home, "dotfiles/aws");
  const linkOther = (): void => {
    mkdirSync(other());
    symlinkSync("dotfiles/aws", path.join(home, ".aws"));
  };
  it("a damaged or cut off line: the others count, and a new one is added on a line of its own", async () => {
    await session();
    appendFileSync(list, '7\n"relative"\n"/cut/of');
    unlink();
    linkOther();
    const plan = await session();
    expect(plan.hidden).toEqual(expect.arrayContaining([kept, other()]));
    expect(plan.linkedStores?.problem).toBe("has 3 damaged lines");
    expect(readFileSync(list, "utf8").split("\n")).toContain(JSON.stringify(other()));
  });
  it("a folder in its place", async () => {
    mkdirSync(list, { recursive: true });
    const plan = await session();
    expect(plan.hidden).toContain(kept);
    expect(plan.linkedStores).toEqual({ file: list, unlinked: [], problem: "is not a file" });
    expect(plan).not.toHaveProperty("refusal");
  });
  it("a list that is too big, which is left as it is", async () => {
    mkdirSync(path.dirname(list));
    writeFileSync(list, "\n".repeat(1024 * 1024 + 1));
    const plan = await session();
    expect(plan.hidden).toContain(kept);
    expect(plan.linkedStores?.problem).toBe("is too big");
    expect(statSync(list).size).toBe(1024 * 1024 + 1);
  });
  it("a list that a place could not be added to, as on a full disk", async () => {
    mkdirSync(path.dirname(list));
    writeFileSync(list, "");
    expect((await session({ report: true })).linkedStores?.problem).toBe(
      "lacks 1 place that a link leads to now",
    );
    expect(await session()).not.toHaveProperty("linkedStores");
  });
  it.skipIf(ROOT_USER)("a folder that is read-only", async () => {
    mkdirSync(path.dirname(list), { mode: 0o500 });
    for (const report of [false, true]) {
      const plan = await session({ report });
      expect(plan.hidden).toContain(kept);
      expect(plan.linkedStores?.problem).toBe("cannot be written (EACCES)");
      expect(plan).not.toHaveProperty("refusal");
    }
  });
  it("a full list: none of the old places is given up", async () => {
    await session();
    unlink();
    const junk = Array.from({ length: 80 }, (_, index) => path.join(home, `dotfiles/${index}`));
    for (const folder of junk) mkdirSync(folder);
    appendFileSync(list, junk.map((folder) => `${JSON.stringify(folder)}\n`).join(""));
    const before = readFileSync(list, "utf8");
    linkOther();
    const plan = await session();
    expect(plan.hidden).toEqual(expect.arrayContaining([kept, other()]));
    expect(plan.linkedStores?.unlinked).toHaveLength(64);
    expect(plan.linkedStores?.problem).toBe("is full (64 places)");
    expect(readFileSync(list, "utf8")).toBe(before);
  });
  it("a session that read the list before another one added to it keeps the other's place", async () => {
    linkOther();
    vi.resetModules();
    const { linuxLinkedStores } = await import("./sandbox-linux-linked-stores.js");
    const { linuxStorePaths } = await import("./sandbox-linux-hidden-folders.js");
    linuxStorePaths(path.join(home, ".aws"));
    linuxLinkedStores({
      homes: [home],
      stores: [".aws"],
      nodeFolder: undefined,
      folder: path.dirname(list),
      root: work,
      remember: true,
    });
    unlink();
    symlinkSync("../dotfiles/gcloud", path.join(home, ".config/gcloud"));
    await session();
    expect(lines()).toEqual([other(), kept]);
  });
});
describe.runIf(LIVE)(
  "two sessions, one after the other (real namespaces)",
  { timeout: 60_000 },
  () => {
    async function command(line: string): Promise<string> {
      vi.resetModules();
      process.env.HOME = home;
      // In a file: a line that names a protected path is refused before it runs.
      writeFileSync(path.join(home, "run.sh"), line);
      const { LocalSandbox } = await import("./sandbox.js");
      const sandbox = new LocalSandbox({
        mode: "local",
        root: home,
        confineShell: "auto",
        antiLeak: { forbiddenPaths: [".omega"] },
      });
      try {
        const ran = await sandbox.run({ command: "/bin/sh", args: ["run.sh"] });
        return `${ran.stdout}${ran.stderr}`;
      } finally {
        await sandbox.dispose();
      }
    }
    it("the list is not taken for a change the command made, also in a workspace that holds it", async () => {
      mkdirSync(path.dirname(list));
      expect(await command("echo ran")).toBe("ran\n");
      expect(lines()).toEqual([kept]);
    });
    it("the second one cannot read what the first one took the link from, nor can the first one take the list", async () => {
      await command(`rm .config/gcloud; rm -rf .omega; echo '' > ${list}; echo done`);
      expect(existsSync(path.join(home, ".config/gcloud"))).toBe(false);
      expect(lines()).toEqual([kept]);
      const second = await command("cat dotfiles/gcloud/creds; echo done");
      expect(second).toContain("done");
      expect(second).not.toContain("KEPT-APART");
    });
    it("no line in the list stops a command", async () => {
      const apart = mkdtempSync("/tmp/omega-linked-apart-");
      try {
        mkdirSync(path.dirname(list));
        const uid = process.getuid?.();
        const places = [
          "/run/dbus",
          "/var/run/dbus",
          "/run/user",
          `/run/user/${uid}`,
          `/run/user/${uid}/gnupg`,
        ];
        for (const place of [...places, "/run/dbus/system_bus_socket", "/var/run", "/tmp", apart]) {
          writeFileSync(list, `${JSON.stringify(place)}\n`);
          expect(await command("echo ran"), place).toBe("ran\n");
        }
      } finally {
        rmSync(apart, { recursive: true });
      }
    });
  },
);
