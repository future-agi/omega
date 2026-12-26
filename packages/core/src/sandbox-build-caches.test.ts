import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CACHE_LINKS_SCRIPT, cacheLinksText } from "./sandbox-build-cache-links.js";
import {
  applySandboxBuildCaches,
  BUILD_CACHES,
  buildCachesOf,
  hasFolderNextTime,
  makeBuildCaches,
} from "./sandbox-build-caches.js";
import { LocalSandbox } from "./sandbox.js";

let base: string, home: string, root: string, caches: string;
beforeEach(() => {
  base = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-build-caches-")));
  [home, root, caches] = ["home", "project", "caches"].map((name) => path.join(base, name)) as [
    string,
    string,
    string,
  ];
  for (const folder of [home, root, caches]) mkdirSync(folder);
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

const write = (at: string, text: string): string => {
  mkdirSync(path.dirname(at), { recursive: true });
  writeFileSync(at, text);
  return at;
};
const told = async (
  env: Record<string, string> = {},
  more: { platform?: NodeJS.Platform; writableRoots?: string[]; cwd?: string } = {},
): Promise<NodeJS.ProcessEnv> => {
  const child: NodeJS.ProcessEnv = { HOME: home, ...env };
  const links = await applySandboxBuildCaches(child, {
    directory: caches,
    root,
    cwd: more.cwd ?? root,
    writableRoots: more.writableRoots ?? [root],
    platform: more.platform ?? "linux",
  });
  // What the held helper does before the command starts.
  if (links !== undefined)
    spawnSync("/bin/sh", ["-c", CACHE_LINKS_SCRIPT, "sh", links.base], {
      input: cacheLinksText(links),
    });
  return child;
};

describe("where build tools keep their caches", () => {
  it("tells each tool about its folder in the project's folder for caches", async () => {
    const env = await told();
    expect(env).toMatchObject({
      GOCACHE: `${caches}/go-build`,
      GOMODCACHE: `${caches}/go/pkg/mod`,
      GOPATH: `${caches}/go`,
      UV_CACHE_DIR: `${caches}/uv`,
      UV_PYTHON_INSTALL_DIR: `${caches}/uv-python`,
      PIP_CACHE_DIR: `${caches}/pip`,
      POETRY_CACHE_DIR: `${caches}/poetry`,
      PRE_COMMIT_HOME: `${caches}/pre-commit`,
      DENO_DIR: `${caches}/deno`,
      YARN_GLOBAL_FOLDER: `${caches}/yarn`,
      BUNDLE_USER_CACHE: `${caches}/bundle`,
      VIRTUALENV_OVERRIDE_APP_DATA: `${caches}/virtualenv`,
      PNPM_HOME: `${caches}/pnpm`,
      COREPACK_HOME: `${caches}/corepack`,
      COMPOSER_CACHE_DIR: `${caches}/composer`,
      CCACHE_DIR: `${caches}/ccache`,
      SCCACHE_DIR: `${caches}/sccache`,
      ZIG_GLOBAL_CACHE_DIR: `${caches}/zig`,
      electron_config_cache: `${caches}/electron`,
      PLAYWRIGHT_BROWSERS_PATH: `${caches}/ms-playwright`,
      PUPPETEER_CACHE_DIR: `${caches}/puppeteer`,
      CYPRESS_CACHE_FOLDER: `${caches}/cypress`,
      CARGO_HOME: `${caches}/cargo`,
      GRADLE_USER_HOME: `${caches}/gradle`,
      MAVEN_USER_HOME: `${caches}/maven-wrapper`,
      NUGET_PACKAGES: `${caches}/nuget`,
      NUGET_HTTP_CACHE_PATH: `${caches}/nuget-http`,
    });
    // It would move browsers and models too, which commands can read where they are.
    expect(env).not.toHaveProperty("XDG_CACHE_HOME");
  });

  it.each([
    "GOCACHE",
    "GOMODCACHE",
    "UV_CACHE_DIR",
    "CARGO_HOME",
    "GRADLE_USER_HOME",
    "PLAYWRIGHT_BROWSERS_PATH",
    "NUGET_PACKAGES",
    "MAVEN_USER_HOME",
    "POETRY_CACHE_DIR",
  ])("leaves %s as somebody has set it", async (name) =>
    expect((await told({ [name]: "/elsewhere" }))[name]).toBe("/elsewhere"),
  );

  it("leaves a tool alone whose usual place the command may write", async () => {
    const env = await told(
      {},
      { writableRoots: [root, `${home}/.cache/uv`, `${home}/.gradle`, `${home}/go`] },
    );
    for (const name of ["UV_CACHE_DIR", "GRADLE_USER_HOME", "GOMODCACHE"])
      expect(env).not.toHaveProperty(name);
    expect(env.GOCACHE).toBe(`${caches}/go-build`);
    expect(await told({}, { writableRoots: [home] })).toEqual({ HOME: home });
  });

  it("knows the usual places of macOS", async () => {
    const env = await told(
      {},
      {
        platform: "darwin",
        writableRoots: [
          root,
          `${home}/Library/Caches/go-build`,
          `${home}/Library/Caches/Mozilla.sccache`,
          `${home}/.cache/uv`,
        ],
      },
    );
    for (const name of ["GOCACHE", "SCCACHE_DIR", "UV_CACHE_DIR"])
      expect(env).not.toHaveProperty(name);
    expect(env.PIP_CACHE_DIR).toBe(`${caches}/pip`);
  });
});

it("leaves uv the Python versions it has downloaded for the person", async () => {
  write(`${home}/.local/share/uv/python/.lock`, "");
  expect(await told()).toHaveProperty("UV_PYTHON_INSTALL_DIR");
  mkdirSync(`${home}/.local/share/uv/python/cpython-3.13`);
  expect(await told()).not.toHaveProperty("UV_PYTHON_INSTALL_DIR");
});

it("leaves pnpm the store that is in the project", async () => {
  mkdirSync(`${root}/.pnpm-store`);
  expect(await told()).not.toHaveProperty("PNPM_HOME");
});

describe("what the person has already", () => {
  it("links the modules that go.sum names, and nothing with a name that leads away", async () => {
    const theirs = `${home}/go/pkg/mod/cache/download/github.com/!burnt!sushi/toml/@v`;
    for (const ending of ["info", "mod", "zip", "ziphash"])
      write(`${theirs}/v1.0.0.${ending}`, ending);
    write(`${theirs}/list`, "v1.0.0");
    write(`${home}/secret/@v/v1.0.0.zip`, "no");
    write(
      `${root}/go.sum`,
      [
        "github.com/BurntSushi/toml v1.0.0 h1:x=",
        "github.com/BurntSushi/toml v1.0.0/go.mod h1:x=",
        "../../../../../secret v1.0.0 h1:x=",
        "a/../../b v1.0.0 h1:x=",
        "/abs v1.0.0 h1:x=",
        "x.y/z ../../v h1:x=",
      ].join("\n"),
    );
    await told();
    const at = `${caches}/go/pkg/mod/cache/download/github.com/!burnt!sushi/toml/@v`;
    expect(readdirSync(at).sort()).toEqual([
      "v1.0.0.info",
      "v1.0.0.mod",
      "v1.0.0.zip",
      "v1.0.0.ziphash",
    ]);
    expect(readlinkSync(`${at}/v1.0.0.zip`)).toBe(`${theirs}/v1.0.0.zip`);
    expect(readdirSync(`${caches}/go/pkg/mod/cache/download`)).toEqual(["github.com"]);
    expect(readdirSync(caches)).not.toContain("secret");
    expect(readdirSync(base).sort()).toEqual(["caches", "home", "project"]);
  });

  it("finds go's modules where `go env -w` put them", async () => {
    write(`${home}/.config/go/env`, `GOPATH=${home}/other\n`);
    write(`${home}/other/pkg/mod/cache/download/x.y/z/@v/v1.0.0.zip`, "zip");
    write(`${root}/api/go.sum`, "x.y/z v1.0.0 h1:x=\n");
    await told();
    expect(readFileSync(`${caches}/go/pkg/mod/cache/download/x.y/z/@v/v1.0.0.zip`, "utf8")).toBe(
      "zip",
    );
  });

  it("finds and installs go's programs where they always were, and leaves a project in GOPATH alone", async () => {
    write(`${home}/go/bin/tool`, "tool");
    expect(await told()).toMatchObject({ GOPATH: `${caches}/go`, GOBIN: `${home}/go/bin` });
    expect(readlinkSync(`${caches}/go/bin`)).toBe(`${home}/go/bin`);
    write(`${home}/.config/go/env`, `GOPATH=${base}\n`);
    expect(await told()).not.toHaveProperty("GOPATH");
  });

  const lock = (more = ""): string =>
    `version = 4\n\n[[package]]\nname = "mine"\nversion = "0.1.0"\ndependencies = ["itoa"]\n\n[[package]]\nname = "itoa"\nversion = "1.0.0"\nsource = "registry+https://github.com/rust-lang/crates.io-index"\nchecksum = "x"\n${more}`;
  const registry = "registry/cache/index.crates.io-1949cf8c6b5b557f";

  it("leaves cargo its own folder while nothing is to be downloaded, because another one builds everything anew", async () => {
    write(`${root}/Cargo.toml`, '[package]\nname = "mine"\n[dependencies]\nitoa = "1"\n');
    write(`${root}/Cargo.lock`, lock());
    write(`${home}/.cargo/${registry}/itoa-1.0.0.crate`, "crate");
    expect(await told()).not.toHaveProperty("CARGO_HOME");
    // A new name in Cargo.toml.
    write(
      `${root}/Cargo.toml`,
      '[package]\nname = "mine"\n[dependencies]\nitoa = "1"\nryu = "1"\n',
    );
    write(`${home}/.cargo/config.toml`, "[net]\n");
    write(`${home}/.cargo/bin/cargo-other`, "other");
    expect(await told()).toMatchObject({
      CARGO_HOME: `${caches}/cargo`,
      CARGO_INSTALL_ROOT: `${home}/.cargo`,
    });
    expect(readFileSync(`${caches}/cargo/${registry}/itoa-1.0.0.crate`, "utf8")).toBe("crate");
    expect(readFileSync(`${caches}/cargo/config.toml`, "utf8")).toBe("[net]\n");
    expect(readdirSync(`${caches}/cargo/bin`)).toEqual(["cargo-other"]);
    // A package in the lock file that is not there.
    write(
      `${root}/Cargo.lock`,
      lock(
        '\n[[package]]\nname = "ryu"\nversion = "1.0.0"\nsource = "registry+https://github.com/rust-lang/crates.io-index"\n',
      ),
    );
    expect((await told()).CARGO_HOME).toBe(`${caches}/cargo`);
    write(`${home}/.cargo/${registry}/ryu-1.0.0.crate`, "crate");
    expect(await told()).not.toHaveProperty("CARGO_HOME");
  });

  it("looks for the commit of a package from git", async () => {
    write(
      `${root}/Cargo.toml`,
      '[package]\nname = "mine"\n[dependencies]\nfromgit = { git = "https://x.y/z" }\n',
    );
    write(
      `${root}/Cargo.lock`,
      lock(
        '\n[[package]]\nname = "fromgit"\nversion = "1.0.0"\nsource = "git+https://x.y/z#0123456789abcdef"\n',
      ),
    );
    write(`${home}/.cargo/${registry}/itoa-1.0.0.crate`, "crate");
    expect((await told()).CARGO_HOME).toBe(`${caches}/cargo`);
    mkdirSync(`${home}/.cargo/git/checkouts/z-1/0123456`, { recursive: true });
    expect(await told()).not.toHaveProperty("CARGO_HOME");
  });

  it("says that cargo may write the next time once its lock file names something new", async () => {
    write(`${root}/Cargo.toml`, '[dependencies]\nitoa = "1"\n');
    write(`${root}/Cargo.lock`, lock());
    write(`${home}/.cargo/${registry}/itoa-1.0.0.crate`, "crate");
    const place = `${home}/.cargo/registry/cache/x`,
      project = { root, cwd: root };
    expect(hasFolderNextTime(place, { HOME: home }, project)).toBe(false);
    write(`${root}/Cargo.lock`, lock().replace('version = "1.0.0"', 'version = "1.0.1"'));
    expect(hasFolderNextTime(place, { HOME: home }, project)).toBe(true);
    expect(hasFolderNextTime(`${home}/other`, { HOME: home }, project)).toBe(false);
    expect(hasFolderNextTime(place, { HOME: home, CARGO_HOME: "/x" }, project)).toBe(false);
  });

  it("keeps Gradle's settings, its downloads and the versions that the wrapper has", async () => {
    write(`${home}/.gradle/gradle.properties`, "a=b");
    write(`${home}/.gradle/init.d/a.gradle`, "");
    write(`${home}/.gradle/caches/modules-2/x`, "");
    write(`${home}/.gradle/wrapper/dists/gradle-8.11.1-bin/abc/gradle-8.11.1/bin/gradle`, "");
    write(`${home}/.gradle/wrapper/dists/gradle-8.11.1-bin/abc/gradle-8.11.1-bin.zip.ok`, "");
    expect(await told()).toMatchObject({
      GRADLE_USER_HOME: `${caches}/gradle`,
      GRADLE_RO_DEP_CACHE: `${home}/.gradle/caches`,
    });
    expect(readFileSync(`${caches}/gradle/gradle.properties`, "utf8")).toBe("a=b");
    expect(readdirSync(`${caches}/gradle/init.d`)).toEqual(["a.gradle"]);
    const dist = `${caches}/gradle/wrapper/dists/gradle-8.11.1-bin/abc`;
    expect(readdirSync(dist).sort()).toEqual(["gradle-8.11.1", "gradle-8.11.1-bin.zip.ok"]);
    // The wrapper makes a file for its lock there.
    expect(lstatSync(dist).isSymbolicLink()).toBe(false);
  });

  it("lets Maven read the person's repository and write its own", async () => {
    const both = `-Dmaven.repo.local=${caches}/maven -Dmaven.repo.local.tail=${home}/.m2/repository`;
    const own = `-Duser.home=${home} ${both}`;
    expect(await told()).toMatchObject({ MAVEN_OPTS: own, MAVEN_ARGS: both });
    expect((await told({}, { platform: "darwin" })).MAVEN_OPTS).toBe(both);
    expect((await told({ MAVEN_OPTS: "-Xmx2g" })).MAVEN_OPTS).toBe(`-Xmx2g ${own}`);
    expect((await told({ MAVEN_OPTS: "-Dmaven.repo.local=/x" })).MAVEN_OPTS).toBe(
      "-Dmaven.repo.local=/x",
    );
    write(
      `${home}/.m2/settings.xml`,
      `<settings><!-- <localRepository>/no</localRepository> --><localRepository> ${"$"}{user.home}/repo </localRepository></settings>`,
    );
    expect((await told()).MAVEN_OPTS).toContain(`tail=${home}/repo`);
    // `mvn` splits its options at a space.
    write(
      `${home}/.m2/settings.xml`,
      "<settings><localRepository>/a b</localRepository></settings>",
    );
    expect(await told()).not.toHaveProperty("MAVEN_OPTS");
  });

  it("lets NuGet, Poetry and the browsers of test tools go on with what is there", async () => {
    write(`${home}/.nuget/packages/x/1.0.0/x`, "");
    write(`${home}/.cache/pypoetry/virtualenvs/z-AbCd-py3.12/bin/python`, "");
    write(`${home}/.cache/ms-playwright/chromium-1148/chrome`, "");
    write(`${home}/.cache/ms-playwright/.links/x`, "");
    write(`${home}/.cache/puppeteer/chrome/linux-131/chrome`, "");
    write(`${home}/.cache/node/corepack/v1/yarn/1.22.22/yarn.js`, "");
    const env = await told();
    expect(env).toMatchObject({ NUGET_FALLBACK_PACKAGES: `${home}/.nuget/packages` });
    expect(existsSync(`${caches}/poetry/virtualenvs/z-AbCd-py3.12/bin/python`)).toBe(true);
    expect(readdirSync(`${caches}/ms-playwright`)).toEqual(["chromium-1148"]);
    expect(lstatSync(`${caches}/puppeteer/chrome`).isDirectory()).toBe(true);
    expect(lstatSync(`${caches}/puppeteer/chrome/linux-131`).isSymbolicLink()).toBe(true);
    expect(lstatSync(`${caches}/corepack/v1/yarn/1.22.22`).isSymbolicLink()).toBe(true);
    // What is gone there makes room for a download.
    rmSync(`${home}/.cache/ms-playwright/chromium-1148`, { recursive: true });
    await told();
    expect(readdirSync(`${caches}/ms-playwright`)).toEqual([]);
  });

  it("is linked as it is called, whatever its name and however many there are", async () => {
    const names = Array.from({ length: 450 }, (_, at) => `chromium-${at}`).concat([
      "-rf",
      "a b",
      "=",
      "+x",
      "$(id)",
      "'q\"",
    ]);
    for (const name of names) write(`${home}/.cache/ms-playwright/${name}/chrome`, name);
    write(`${home}/.cache/ms-playwright/two\nlines/chrome`, "no");
    await told();
    expect(readdirSync(`${caches}/ms-playwright`).sort()).toEqual([...names].sort());
    for (const name of names.slice(-6))
      expect(readFileSync(`${caches}/ms-playwright/${name}/chrome`, "utf8")).toBe(name);
  });

  it("is only written down by Omega itself, which leaves the folder to the held helper", async () => {
    write(`${home}/.cache/ms-playwright/chromium-1148/chrome`, "");
    write(`${home}/.gradle/gradle.properties`, "a=b");
    const input = {
      directory: caches,
      root,
      cwd: root,
      writableRoots: [root],
      platform: "linux" as const,
    };
    const links = await applySandboxBuildCaches({ HOME: home }, input);
    expect(links?.make).toEqual([
      ["ms-playwright/chromium-1148", `${home}/.cache/ms-playwright/chromium-1148`],
      ["gradle/gradle.properties", `${home}/.gradle/gradle.properties`],
    ]);
    expect(readdirSync(caches)).toEqual([]);
    // Nothing for a command that is only looked at.
    expect(
      await applySandboxBuildCaches({ HOME: home }, { ...input, link: false }),
    ).toBeUndefined();
  });
});

describe("the project's folder for caches", () => {
  it("is what the policy names, made when it is needed", async () => {
    const directory = path.join(base, "new", "omega", "builds", "z-0123456789abcdef");
    const policy = { mode: "local", root, [BUILD_CACHES]: { directory } };
    expect(buildCachesOf(policy)).toEqual({ directory });
    expect(makeBuildCaches(policy, base)).toBe(directory);
    expect(statSync(directory).mode & 0o777).toBe(0o700);
    expect(buildCachesOf({ mode: "local" })).toBeUndefined();
    expect(makeBuildCaches({ mode: "local" }, base)).toBeUndefined();
    // Without a folder that stays, they go with the sandbox.
    expect(makeBuildCaches({ [BUILD_CACHES]: {} }, base)).toBe(path.join(base, "build-caches"));
    rmSync(path.join(base, "build-caches"), { recursive: true });
    symlinkSync(home, path.join(base, "build-caches"));
    expect(makeBuildCaches({ [BUILD_CACHES]: {} }, base)).toBeUndefined();
    write(path.join(base, "file"), "");
    expect(
      makeBuildCaches({ [BUILD_CACHES]: { directory: path.join(base, "file", "x") } }, base),
    ).toBeUndefined();
  });

  const live =
    new LocalSandbox({ mode: "local", root: tmpdir(), confineShell: "auto" }).describeConfinement()
      .shell.writeConfinement === "enforced";
  it.runIf(live)(
    "can be written by a held command, and the person's own caches and another project's cannot",
    async () => {
      // Not in a folder for temporary files: a held command has its own.
      const apart = realpathSync(
        mkdtempSync(path.join(import.meta.dirname, "..", "node_modules", ".omega-caches-")),
      );
      const [home, root, caches, other, elsewhere] = [
        "home",
        "project",
        "caches",
        "other",
        "elsewhere",
      ].map((name) => path.join(apart, name)) as [string, string, string, string, string];
      for (const folder of [home, root, other, elsewhere]) mkdirSync(folder);
      write(`${home}/.cache/uv/x`, "");
      const sandbox = new LocalSandbox({
        mode: "local",
        root,
        confineShell: "auto",
        env: { HOME: home, XDG_RUNTIME_DIR: apart }, // without one a command may get no temp directory of its own
        [BUILD_CACHES]: { directory: caches },
      } as ConstructorParameters<typeof LocalSandbox>[0]);
      try {
        const run = async (line: string) => sandbox.run({ command: "/bin/sh", args: ["-c", line] });
        expect(
          await run('mkdir -p "$GOCACHE" && echo a > "$GOCACHE/a" && cat "$GOCACHE/a"'),
        ).toMatchObject({ exitCode: 0, stdout: "a\n" });
        expect(sandbox.describeConfinement().shell.writableRoots).toContain(caches);
        const refused = await run('echo a > "$HOME/.cache/uv/new"');
        expect(refused.exitCode).not.toBe(0);
        expect(refused.stderr).toContain(
          `omega: "${home}/.cache/uv/new" is outside the places this command may write`,
        );
        expect((await run(`echo a > ${other}/a`)).exitCode).not.toBe(0);
        expect(existsSync(`${other}/a`) || existsSync(`${home}/.cache/uv/new`)).toBe(false);
        // The helper stays in the folder.
        symlinkSync("/nowhere", path.join(elsewhere, "chromium-1"));
        write(`${home}/.cache/ms-playwright/chromium-2/chrome`, "");
        expect(
          await sandbox.inspectCommand({ command: "/bin/sh", args: ["-c", "true"] }),
        ).not.toHaveProperty("refusal");
        expect(existsSync(`${caches}/ms-playwright`)).toBe(false);
        expect((await run('ls "$PLAYWRIGHT_BROWSERS_PATH"')).stdout).toBe("chromium-2\n");
        rmSync(`${caches}/ms-playwright`, { recursive: true });
        symlinkSync(elsewhere, `${caches}/ms-playwright`);
        await run("true");
        expect(readdirSync(elsewhere)).toEqual(["chromium-1"]);
        // It is made again when somebody has taken it away.
        rmSync(caches, { recursive: true });
        expect((await run('mkdir -p "$GOCACHE" && echo b > "$GOCACHE/a"')).exitCode).toBe(0);
      } finally {
        await sandbox.dispose();
        rmSync(apart, { recursive: true });
      }
    },
  );

  it.runIf(live && process.platform === "linux")(
    "is there too where a command gets no temp directory of its own",
    async () => {
      const apart = realpathSync(
        mkdtempSync(path.join(import.meta.dirname, "..", "node_modules", ".omega-caches-")),
      );
      const [home, root, caches] = ["home", "project", "caches"].map((name) =>
        path.join(apart, name),
      ) as [string, string, string];
      for (const folder of [home, root]) mkdirSync(folder);
      const make = (given: object) => {
        const sandbox = new LocalSandbox({
          mode: "local",
          root,
          confineShell: "auto",
          env: { HOME: home },
          [BUILD_CACHES]: given,
        } as ConstructorParameters<typeof LocalSandbox>[0]);
        // An account without a folder for sockets, as in a container.
        Object.assign(Reflect.get(sandbox, "tempDirectory"), {
          userRuntimeDirectoryUsable: () => false,
        });
        return sandbox;
      };
      const run = async (sandbox: LocalSandbox, line: string) =>
        sandbox.run({ command: "/bin/sh", args: ["-c", line] });
      const sandbox = make({ directory: caches }),
        without = make({});
      try {
        for (const name of ["a", "b"])
          expect(
            await run(
              sandbox,
              `echo "[$TMPDIR]"; mkdir -p "$GOCACHE" && echo ${name} > "$GOCACHE/${name}" && cat "$GOCACHE"/*`,
            ),
          ).toMatchObject({
            exitCode: 0,
            // The variables keep the values of this machine then.
            stdout: `[${process.env.TMPDIR ?? ""}]\n${name === "a" ? "a" : "a\nb"}\n`,
          });
        expect(sandbox.describeConfinement().shell.writableRoots).toContain(caches);
        expect((await run(sandbox, `echo a > ${home}/a`)).exitCode).not.toBe(0);
        // One that would lie in the temp directory is not there without it.
        expect((await run(without, 'echo "[$GOCACHE]"')).stdout).toBe("[]\n");
      } finally {
        await sandbox.dispose();
        await without.dispose();
        rmSync(apart, { recursive: true });
      }
    },
  );

  it.skipIf(process.platform !== "linux")(
    "does not end the hold when its name cannot stand in the rules, and is not made before a command runs",
    async () => {
      const apart = realpathSync(
        mkdtempSync(path.join(import.meta.dirname, "..", "node_modules", ".omega-caches-")),
      );
      const [home, root] = ["home", "project"].map((name) => path.join(apart, name)) as [
        string,
        string,
      ];
      for (const folder of [home, root]) mkdirSync(folder);
      try {
        for (const hasRuntimeFolder of [true, false]) {
          const caches = path.join(apart, `caches"${String(hasRuntimeFolder)}`);
          const sandbox = new LocalSandbox({
            mode: "local",
            root,
            confineShell: "auto",
            env: { HOME: home, XDG_RUNTIME_DIR: hasRuntimeFolder ? apart : "" },
            [BUILD_CACHES]: { directory: caches },
          } as ConstructorParameters<typeof LocalSandbox>[0]);
          Object.assign(Reflect.get(sandbox, "tempDirectory"), {
            userRuntimeDirectoryUsable: () => hasRuntimeFolder,
          });
          const isMadeEarly = existsSync(caches);
          await sandbox
            .run({ command: "/bin/sh", args: ["-c", `echo a > ${home}/a`] })
            .catch(() => undefined);
          await sandbox.dispose();
          expect(existsSync(`${home}/a`)).toBe(false);
          expect(isMadeEarly).toBe(false);
        }
        const open = path.join(apart, "open");
        await new LocalSandbox({
          mode: "local",
          root,
          confineShell: "off",
          [BUILD_CACHES]: { directory: open },
        } as ConstructorParameters<typeof LocalSandbox>[0]).dispose();
        expect(existsSync(open)).toBe(false);
      } finally {
        rmSync(apart, { recursive: true });
      }
    },
  );

  it.runIf(live)(
    "opens no door when a command puts a link in place of the folder in its temp directory",
    async () => {
      const apart = realpathSync(
        mkdtempSync(path.join(import.meta.dirname, "..", "node_modules", ".omega-caches-")),
      );
      const [home, root, letters] = ["home", "project", "letters"].map((name) =>
        path.join(apart, name),
      ) as [string, string, string];
      for (const folder of [home, root, letters]) mkdirSync(folder);
      write(`${letters}/letter`, "mine");
      write(`${home}/.cache/ms-playwright/chromium-1/chrome`, "");
      const sandbox = new LocalSandbox({
        mode: "local",
        root,
        confineShell: "auto",
        env: { HOME: home, XDG_RUNTIME_DIR: apart }, // without one a command may get no temp directory of its own
        [BUILD_CACHES]: {},
      } as ConstructorParameters<typeof LocalSandbox>[0]);
      try {
        const run = async (line: string) => sandbox.run({ command: "/bin/sh", args: ["-c", line] });
        expect(
          (
            await run(
              'test -d "$TMPDIR/build-caches" && echo "$GOCACHE" && ls "$PLAYWRIGHT_BROWSERS_PATH"',
            )
          ).stdout,
        ).toMatch(/\/build-caches\/go-build\nchromium-1\n$/u);
        await run(`rm -rf "$TMPDIR/build-caches"; ln -s ${letters} "$TMPDIR/build-caches"`);
        // As for a project in a folder with keys, where the rules are made anew for each command.
        Object.assign(Reflect.get(sandbox, "shellConfinement"), { replanEachCommand: true });
        const { stdout } = await run(
          `rm ${letters}/letter; echo a > ${letters}/new; echo "[$GOCACHE]"`,
        );
        expect(stdout).toBe("[]\n");
        expect(sandbox.describeConfinement().shell.writableRoots).not.toContain(letters);
        expect(readdirSync(letters)).toEqual(["letter"]);
      } finally {
        await sandbox.dispose();
        rmSync(apart, { recursive: true });
      }
    },
  );
});
