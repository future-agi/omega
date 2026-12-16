// The workspace test quarantine (test/quarantine.json, scripts/lib/test-quarantine.mjs): every entry names a test file
// that exists, a reason, an owner and the issue that tracks its fix; each package with an entry applies the list in its
// vitest config; and the config wrapper skips the files by default and runs only them under OMEGA_TEST_QUARANTINED=only.
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import {
  QUARANTINE_PATH,
  REPO_ROOT,
  quarantinedGlobs,
  readQuarantine,
  testDir,
  withQuarantine,
} from "./lib/test-quarantine.mjs";

const entries = readQuarantine();
const ISSUE = /^https:\/\/github\.com\/future-agi\/omega\/issues\/\d+$/;
const PLATFORMS = new Set([
  "aix",
  "android",
  "darwin",
  "freebsd",
  "haiku",
  "linux",
  "openbsd",
  "sunos",
  "win32",
  "cygwin",
  "netbsd",
]);

test("test/quarantine.json holds an array of entries", () => {
  const data = JSON.parse(readFileSync(QUARANTINE_PATH, "utf8"));
  assert.ok(Array.isArray(data.entries), "entries is an array");
});

test("each quarantined file exists in its package and has a reason and an owner, listed once", () => {
  const seen = new Set();
  for (const entry of entries) {
    const where = `${entry.package}/${entry.file}`;
    const keys = Object.keys(entry)
      .filter((key) => key !== "platforms")
      .sort();
    assert.deepEqual(
      keys,
      ["file", "issue", "owner", "package", "reason"],
      `${where}: package, file, reason, owner, issue`,
    );
    if (entry.platforms !== undefined) {
      assert.ok(
        Array.isArray(entry.platforms) && entry.platforms.length > 0,
        `${where}: platforms is a non-empty list`,
      );
      for (const platform of entry.platforms)
        assert.ok(PLATFORMS.has(platform), `${where}: ${platform} is a process.platform value`);
    }
    assert.ok(
      existsSync(join(REPO_ROOT, entry.package, "package.json")),
      `${entry.package} is a workspace package`,
    );
    assert.match(entry.file, /\.test\.[cm]?[jt]sx?$/, `${where} is a test file`);
    assert.ok(existsSync(join(REPO_ROOT, entry.package, entry.file)), `${where} exists`);
    assert.ok(
      typeof entry.reason === "string" && entry.reason.trim().length >= 10,
      `${where} says why it is quarantined`,
    );
    assert.ok(
      typeof entry.owner === "string" && entry.owner.trim() !== "",
      `${where} names an owner`,
    );
    assert.ok(!seen.has(where), `${where} is listed once`);
    seen.add(where);
  }
});

test("each package with a quarantined file applies the quarantine in its vitest config", () => {
  for (const pkg of new Set(entries.map((entry) => entry.package))) {
    const dir = join(REPO_ROOT, pkg);
    const config = readdirSync(dir).find((name) => /^vitest\.config\.[cm]?[jt]s$/.test(name));
    assert.ok(config, `${pkg} has a vitest config`);
    const source = readFileSync(join(dir, config), "utf8");
    assert.match(
      source,
      /withQuarantine\(import\.meta\.url,/,
      `${pkg}/${config} wraps its config in withQuarantine`,
    );
  }
});

test("each quarantined file links the issue that tracks its fix", () => {
  const missing = entries.filter((entry) => !ISSUE.test(entry.issue ?? ""));
  assert.deepEqual(
    missing.map((entry) => `${entry.package}/${entry.file}: ${entry.issue}`),
    [],
    "file one issue per package on future-agi/omega and put its URL in each entry's issue field",
  );
});

test("withQuarantine skips the listed files by default and runs only them when OMEGA_TEST_QUARANTINED=only", () => {
  const root = mkdtempSync(join(tmpdir(), "omega-quarantine-"));
  try {
    const pkgDir = join(root, "packages", "demo");
    const srcDir = join(root, "packages", "src-dir");
    mkdirSync(pkgDir, { recursive: true });
    mkdirSync(srcDir, { recursive: true });
    writeFileSync(
      join(pkgDir, "package.json"),
      JSON.stringify({ scripts: { test: "vitest run" } }),
    );
    writeFileSync(
      join(srcDir, "package.json"),
      JSON.stringify({ scripts: { test: "vitest run --dir src --exclude '**/*.live.test.ts'" } }),
    );
    const list = [
      {
        package: "packages/demo",
        file: "src/a.test.ts",
        reason: "fails on main",
        owner: "omega maintainers",
        issue: "x",
      },
      {
        package: "packages/src-dir",
        file: "src/b/c.test.ts",
        reason: "fails on main",
        owner: "omega maintainers",
        issue: "x",
      },
      {
        package: "packages/other",
        file: "src/d.test.ts",
        reason: "fails on main",
        owner: "omega maintainers",
        issue: "x",
      },
    ];
    assert.equal(testDir(pkgDir), ".");
    assert.equal(testDir(srcDir), "src");
    assert.deepEqual(quarantinedGlobs(pkgDir, list, root), ["src/a.test.ts"]);
    // vitest matches globs relative to --dir: the file is listed from the package root and excluded relative to src.
    assert.deepEqual(quarantinedGlobs(srcDir, list, root), ["b/c.test.ts"]);
    // An entry with platforms applies only there.
    const unix = [{ ...list[0], platforms: ["linux", "darwin"] }];
    assert.deepEqual(quarantinedGlobs(pkgDir, unix, root, "linux"), ["src/a.test.ts"]);
    assert.deepEqual(quarantinedGlobs(pkgDir, unix, root, "win32"), []);

    const url = (dir) => pathToFileURL(join(dir, "vitest.config.ts")).href;
    const base = { test: { include: ["src/**/*.test.ts"], setupFiles: ["./setup.ts"] } };
    const skipped = withQuarantine(url(pkgDir), base, { env: {}, entries: list, root });
    assert.deepEqual(skipped.test.include, ["src/**/*.test.ts"]);
    assert.ok(
      skipped.test.exclude.includes("**/node_modules/**"),
      "keeps vitest's default exclude when the config sets none",
    );
    assert.equal(skipped.test.exclude.at(-1), "src/a.test.ts");
    assert.deepEqual(skipped.test.setupFiles, ["./setup.ts"]);

    const own = withQuarantine(
      url(pkgDir),
      { test: { exclude: ["**/fixtures/**"] } },
      { env: {}, entries: [], root },
    );
    assert.deepEqual(
      own.test.exclude,
      ["**/fixtures/**"],
      "keeps a config's own exclude and adds nothing when nothing is quarantined",
    );

    const only = withQuarantine(url(pkgDir), base, {
      env: { OMEGA_TEST_QUARANTINED: "only" },
      entries: list,
      root,
    });
    assert.deepEqual(only.test.include, ["src/a.test.ts"]);
    assert.equal(only.test.exclude.includes("src/a.test.ts"), false);
    assert.equal(only.test.passWithNoTests, true);

    // Inline projects (the CLI's parallel and serial groups): each runs only the listed files it would run itself.
    const two = [
      {
        package: "packages/demo",
        file: "src/a.test.ts",
        reason: "fails on main",
        owner: "omega maintainers",
        issue: "x",
      },
      {
        package: "packages/demo",
        file: "src/serial.test.ts",
        reason: "fails on main",
        owner: "omega maintainers",
        issue: "x",
      },
    ];
    const projects = {
      test: {
        projects: [
          { extends: true, test: { name: "main", exclude: ["src/serial.test.ts"] } },
          {
            extends: true,
            test: { name: "serial", include: ["src/serial.test.ts", "src/other.test.ts"] },
          },
        ],
      },
    };
    const projectsSkipped = withQuarantine(url(pkgDir), projects, { env: {}, entries: two, root });
    assert.deepEqual(
      projectsSkipped.test.exclude.slice(-2),
      ["src/a.test.ts", "src/serial.test.ts"],
      "the projects inherit the root exclude",
    );
    const projectsOnly = withQuarantine(url(pkgDir), projects, {
      env: { OMEGA_TEST_QUARANTINED: "only" },
      entries: two,
      root,
    });
    assert.equal(projectsOnly.test.include, undefined);
    assert.deepEqual(
      projectsOnly.test.projects.map((project) => project.test.include),
      [["src/a.test.ts"], ["src/serial.test.ts"]],
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
