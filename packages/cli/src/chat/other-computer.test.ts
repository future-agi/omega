/** Only Windows has paths on another computer. Here a folder with a name of its own stands for one. */
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const AWAY = "other-computer";
const started = vi.hoisted((): string[] => []);
vi.mock("@omega/core", async (original) => {
  const { realpathSync: real } = await import("node:fs");
  const { dirname, join, basename } = await import("node:path");
  const placeOf = (place: string): string => {
    try {
      return real(place);
    } catch {
      return dirname(place) === place ? place : join(placeOf(dirname(place)), basename(place));
    }
  };
  return {
    ...(await original<typeof import("@omega/core")>()),
    lookupSpelling: (place: string) => (place.includes("other-computer") ? undefined : place),
    normalizePathForContainment: placeOf,
  };
});
vi.mock("../own-programs.js", async (original) => {
  const own = await original<typeof import("../own-programs.js")>();
  const noted = <F extends (...args: never[]) => unknown>(start: F): F =>
    ((...args: Parameters<F>) => {
      started.push(String(args[0]));
      return start(...args);
    }) as F;
  return {
    ...own,
    execFile: noted(own.execFile as never),
    execFileSync: noted(own.execFileSync as never),
  };
});
const { currentGitBranch, currentGitBranchAsync, resetGitBranchCacheForTests } = await import(
  "./git-branch.js"
);
const { resolveGitRoot, resolveGitRootAsync } = await import("./directory-trust.js");
const { foldersOfLine, programElsewhere, repositoryByText } = await import("./other-computer.js");
const { farActOfScripts } = await import("./far-scripts.js");

let base = "";
let root = "";
const git = (...args: string[]): string =>
  execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
const linkAway = (name: string, as = "part"): void => {
  const there = path.join(base, AWAY, as);
  renameSync(path.join(root, name), there);
  symlinkSync(there, path.join(root, name));
};
const include = (file: string): void => void git("config", "--local", "include.path", file);

beforeEach(() => {
  base = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-by-text-")));
  root = path.join(base, "project");
  mkdirSync(path.join(base, AWAY));
  mkdirSync(path.join(root, "src"), { recursive: true });
  git("init", "-q", "-b", "main");
  git(
    "-c",
    "user.name=Ada",
    "-c",
    "user.email=ada@example.com",
    "commit",
    "-q",
    "--allow-empty",
    "-m",
    "one",
  );
  vi.spyOn(process, "platform", "get").mockReturnValue("win32");
  resetGitBranchCacheForTests();
  started.length = 0;
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(base, { recursive: true, force: true });
});

/** What Omega finds out about the repository when a chat starts, before the person has trusted the folder. */
const atTheStart = async (): Promise<unknown> => ({
  top: [resolveGitRoot(path.join(root, "src")), await resolveGitRootAsync(path.join(root, "src"))],
  branch: [currentGitBranch(root), await currentGitBranchAsync(root)],
});

describe("the repository of a folder that nobody has trusted yet", () => {
  it("is asked of git where nothing in it leads to another computer", async () => {
    expect(repositoryByText(path.join(root, "src"))).toBeUndefined();
    expect(await atTheStart()).toEqual({ top: [root, root], branch: ["main", "main"] });
    expect(started).toHaveLength(4);
  });

  it.each([
    [
      "a setting includes a file, which can lead anywhere",
      (): void => include(`../../${AWAY}/settings`),
    ],
    [
      "a setting includes a file of the project",
      (): void => {
        writeFileSync(path.join(root, "shared"), "");
        include("../shared");
      },
    ],
    ["the branch in use is a link that leads there", (): void => linkAway(".git/refs/heads/main")],
  ])("is read from its files when %s", async (_name, make) => {
    make();
    expect(await atTheStart()).toEqual({ top: [root, root], branch: ["main", "main"] });
    expect(started).toEqual([]);
  });

  it("says the commit when no branch is in use", () => {
    git("checkout", "-q", "--detach");
    include("../shared");
    expect(repositoryByText(root)).toEqual({
      top: root,
      branch: `detached@${git("rev-parse", "HEAD").slice(0, 7)}`,
    });
  });

  it.each([".git/config", ".git/HEAD", ".git/refs", ".git/objects"])(
    "has no branch to show when %s is a link that leads there",
    async (name) => {
      linkAway(name);
      expect(await atTheStart()).toEqual({ top: [root, root], branch: [undefined, undefined] });
      expect(started).toEqual([]);
    },
  );

  it("is not known when `.git` itself is such a link", async () => {
    linkAway(".git");
    expect(await atTheStart()).toEqual({
      top: [undefined, undefined],
      branch: [undefined, undefined],
    });
    expect(started).toEqual([]);
  });

  it("is asked of git in another working folder of it", () => {
    git("worktree", "add", "-q", "-b", "topic", path.join(base, "second"));
    expect(repositoryByText(path.join(base, "second"))).toBeUndefined();
    include("../shared");
    expect(repositoryByText(path.join(base, "second"))).toEqual({
      top: path.join(base, "second"),
      branch: "topic",
    });
  });

  it("is asked of git on macOS and Linux", () => {
    include("../shared");
    vi.restoreAllMocks();
    expect(repositoryByText(root)).toBeUndefined();
  });
});

describe("a program that a link in the project brings from another computer", () => {
  const put = (name: string, text = ""): void => {
    mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    writeFileSync(path.join(root, name), text);
  };
  beforeEach(() => {
    put("tools/build.cmd");
    put("own/build.cmd");
    linkAway("tools");
    symlinkSync(path.join(base, AWAY, "part", "build.cmd"), path.join(root, "one.cmd"));
    symlinkSync("tools", path.join(root, "chain"));
  });

  it("is found by the text of the link", () => {
    for (const name of ["tools/build.cmd", "./tools/build", "chain/build", "./one", "./one.cmd"])
      expect(programElsewhere(name, root), name).toContain(AWAY);
    expect(programElsewhere("../tools/build", path.join(root, "src"))).toContain(AWAY);
    for (const name of ["own/build.cmd", "./own/build", "npm", "one.cmd", "./none/x"])
      expect(programElsewhere(name, root), name).toBeUndefined();
  });

  it("is asked about when a script of the project starts it", () => {
    const scripts = {
      link: "node tools/x.js",
      own: "node own/x.js",
      named: "node //srv/share/x.js",
      back: "node \\\\srv\\share\\x.js",
    };
    put("package.json", JSON.stringify({ scripts: { ...scripts, last: "cd src && ../tools/x" } }));
    put("run.sh", "#!/bin/sh\ntools/build.cmd now\n");
    for (const line of [
      "npm run link",
      "npm run named",
      "npm run back",
      "npm run last",
      "bash run.sh",
    ])
      expect(farActOfScripts(line, root), line).toMatch(/^this uses a file on another computer \(/);
    expect(farActOfScripts("npm run own", root)).toBeUndefined();
  });

  it("is no question about a script that only prints such a name, or writes a key for a registry", () => {
    const texts = {
      key: 'echo "//registry.npmjs.org/:_authToken=$TOKEN" > .npmrc',
      said: "echo see //docs/readme && node own/x.js",
      set: "npm config set //registry.npmjs.org/:_authToken $TOKEN",
      written: "echo done > //srv/share/log.txt",
      box: "docker exec -it web //bin/bash && docker run -v //var/run/docker.sock:/var/run/docker.sock a",
      folder: "docker run --rm -w //app/src node:22 node //app/src/x.js",
      address: "node own/x.js --url=//cdn.example.com/lib/x.js //api/v1",
      label: "bazel test //app/web && bazel build //app/web:all",
      quiet: "node own/x.js > //dev/null",
      copied: "cp -r own //srv/share/out",
      started: "//srv/share/x.cmd now",
    };
    put("package.json", JSON.stringify({ scripts: texts }));
    for (const name of ["key", "said", "set", "box", "folder", "address", "label", "quiet"])
      expect(farActOfScripts(`npm run ${name}`, root), name).toBeUndefined();
    for (const name of ["written", "copied", "started"])
      expect(farActOfScripts(`npm run ${name}`, root), name).toContain("(//srv/share/");
  });

  it("is asked about when it comes with a package", () => {
    put("package.json", JSON.stringify({ scripts: { lint: "eslint src" } }));
    put("node_modules/.bin/eslint");
    for (const line of ["npm run lint", "npx eslint src"])
      expect(farActOfScripts(line, root), line).toBeUndefined();
    linkAway("node_modules/.bin", "bin");
    // An answer about a place holds for a tenth of a second.
    const now = performance.now();
    vi.spyOn(performance, "now").mockReturnValue(now + 1_000);
    for (const line of ["npm run lint", "npx eslint src"])
      expect(farActOfScripts(line, root), line).toMatch(/another computer/);
  });
});

describe("the folders that a line goes to", () => {
  it("are found by its `cd`", () => {
    const names = (line: string): string[] =>
      foldersOfLine(line, "/p").map((folder) => path.relative("/p", folder));
    expect(names("ls && cat cd x")).toEqual(["x"]);
    expect(names("npm test")).toEqual([]);
    expect(names("cd src && ls; cd 'a b' && ls")).toEqual(["src", "a b", "src/a b"]);
    expect(names("(cd web; ls) && pushd api")).toEqual(["web", "api", "web/api"]);
  });
});
