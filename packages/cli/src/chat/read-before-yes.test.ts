/** Files that something runs or obeys by itself: a change to one is read to its end before a yes to it. */
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isReadBeforeYes } from "./read-before-yes.js";

let root: string;
beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-read-before-yes-")));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));
const at = (file: string): string => path.join(root, file);
const put = (file: string, mode: number): string => {
  mkdirSync(path.dirname(at(file)), { recursive: true });
  writeFileSync(at(file), "x\n");
  chmodSync(at(file), mode); // the mode of writeFileSync goes through the umask
  return at(file);
};

/** The names say it, so none of these has to be there. */
it.each([
  "package.json",
  "apps/web/package.json",
  "Makefile",
  "GNUmakefile",
  "makefile.local",
  "rules.mk",
  "justfile",
  "Justfile",
  "Taskfile.yml",
  "Rakefile",
  "Gemfile",
  "Podfile",
  "Vagrantfile",
  "Procfile",
  "Dockerfile",
  "Dockerfile.dev",
  "docker-compose.yml",
  "compose.yaml",
  "compose.prod.yaml",
  "build.gradle",
  "build.gradle.kts",
  "settings.gradle.kts",
  "gradlew",
  "pom.xml",
  "CMakeLists.txt",
  "Shop.csproj",
  "Directory.Build.props",
  "Cargo.toml",
  "build.rs",
  "go.mod",
  "pyproject.toml",
  "setup.py",
  "setup.cfg",
  "tox.ini",
  "conftest.py",
  "requirements-dev.txt",
  "deno.json",
  "vite.config.ts",
  "gulpfile.js",
  ".eslintrc.cjs",
  "deploy.sh",
  "deploy.PS1",
  "start.bat",
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "Cargo.lock",
  "skills/pay/SKILL.md",
  "tasks.py",
  "fabfile.py",
  "dodo.py",
  "migrations/env.py",
  "docs/conf.py",
  "postinstall.js",
  "scripts/preinstall.mjs",
  "postinstall",
  "project.json",
  "angular.json",
  "NuGet.config",
  "tsconfig.json",
  "tsconfig.build.json",
  "copilot-instructions.md",
  "docs/tests.instructions.md",
])("%s", (file) => {
  expect(isReadBeforeYes(at(file))).toBe(true);
});

describe("ordinary files are not among them", () => {
  it.each([
    "src/build.ts",
    "src/service.ts",
    "src/module.ts",
    "src/command.ts",
    "src/lock.ts",
    "src/compose.ts",
    "builder.py",
    "lockfile.md",
    "dockerfile-notes.md",
    "package.md",
    "README.md",
    "styles.css",
    "config.json",
    "data.json",
    "index.html",
    "notes.txt",
    "src/profile.ts",
    "src/env.ts",
    "src/tasks.ts",
    "src/config.py",
    "install.md",
    "docs/instructions.md",
    "projects.json",
    "tsconfig-notes.md",
  ])("%s", (file) => {
    expect(isReadBeforeYes(at(file)), "not there yet").toBe(false);
    expect(isReadBeforeYes(put(file, 0o644)), "there").toBe(false);
  });
});

describe.skipIf(process.platform === "win32")("a file with the right to be run", () => {
  it.each([0o755, 0o744, 0o700, 0o654, 0o645])("mode %o", (mode) => {
    expect(isReadBeforeYes(put("tools/release", mode))).toBe(true);
    expect(isReadBeforeYes(put("src/a.ts", mode))).toBe(true);
  });

  it("is told by the file, also behind a link, and not by a folder of that name", () => {
    put("tools/release", 0o755);
    symlinkSync(at("tools/release"), at("release"));
    expect(isReadBeforeYes(at("release"))).toBe(true);
    mkdirSync(at("notes"));
    expect(isReadBeforeYes(at("notes"))).toBe(false);
    expect(isReadBeforeYes(at("notes/new.md"))).toBe(false);
  });
});
