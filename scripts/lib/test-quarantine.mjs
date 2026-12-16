// The workspace test quarantine (test/quarantine.json): test files that fail on main and are not fixed yet, each with
// the package, a plain-words reason, an owner, the issue that tracks the fix and, optionally, the platforms it applies on. A package's vitest.config.ts wraps its
// config in withQuarantine(): a default `pnpm test` skips the listed files, and `pnpm test:quarantined`
// (OMEGA_TEST_QUARANTINED=only) runs only them, so each one can be checked and taken off the list once it passes.
// Plain JavaScript so the vitest configs load it without a build.
import { readFileSync } from "node:fs";
import { dirname, join, posix, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
export const QUARANTINE_PATH = join(REPO_ROOT, "test", "quarantine.json");
export const QUARANTINE_ENV = "OMEGA_TEST_QUARANTINED";

// vitest's own default exclude, used when a config names none (setting `exclude` replaces vitest's default).
const VITEST_DEFAULT_EXCLUDE = [
  "**/node_modules/**",
  "**/dist/**",
  "**/cypress/**",
  "**/.{idea,git,cache,output,temp}/**",
  "**/{karma,rollup,webpack,vite,vitest,jest,ava,babel,nyc,cypress,tsup,build,eslint,prettier}.config.*",
];

/** The quarantine entries: `{ package, file, reason, owner, issue }`, `package` and `file` relative and with `/`. */
export function readQuarantine(path = QUARANTINE_PATH) {
  const data = JSON.parse(readFileSync(path, "utf8"));
  if (!Array.isArray(data?.entries)) throw new Error(`${path}: "entries" must be an array`);
  return data.entries;
}

/** The package directory of `packageDir` as the quarantine names it: relative to the repository root, with `/`. */
export function packageKey(packageDir, root = REPO_ROOT) {
  return relative(root, packageDir).split(sep).join("/");
}

/**
 * The directory vitest scans for the package's `test` script: the `--dir <path>` it passes, else the package root.
 * vitest matches `include` and `exclude` relative to that directory, so a file listed as `src/a.test.ts` is excluded
 * as `a.test.ts` when the script runs `vitest run --dir src`.
 */
export function testDir(packageDir) {
  const manifest = JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8"));
  const match = /(?:^|\s)--dir[\s=]+(\S+)/.exec(manifest.scripts?.test ?? "");
  return match ? posix.normalize(match[1].replace(/^["']|["']$/g, "")).replace(/\/$/, "") : ".";
}

/**
 * The quarantined files of one package as globs relative to its test directory. An entry with `platforms` (values of
 * process.platform) applies only there: a file that fails on Linux but passes in CI's Windows job stays in that job.
 */
export function quarantinedGlobs(
  packageDir,
  entries = readQuarantine(),
  root = REPO_ROOT,
  platform = process.platform,
) {
  const key = packageKey(packageDir, root);
  const dir = testDir(packageDir);
  const prefix = dir === "." ? "" : `${dir}/`;
  return entries
    .filter(
      (entry) =>
        entry.package === key &&
        (entry.platforms === undefined || entry.platforms.includes(platform)),
    )
    .map((entry) =>
      prefix !== "" && entry.file.startsWith(prefix) ? entry.file.slice(prefix.length) : entry.file,
    );
}

/**
 * The package's vitest config with its quarantined files skipped, or, when OMEGA_TEST_QUARANTINED=only, with only
 * those files run. `configUrl` is the config's `import.meta.url`.
 */
export function withQuarantine(
  configUrl,
  config,
  { env = process.env, entries, root = REPO_ROOT } = {},
) {
  const packageDir = dirname(fileURLToPath(configUrl));
  const globs = quarantinedGlobs(packageDir, entries ?? readQuarantine(), root);
  const test = config.test ?? {};
  const exclude = test.exclude ?? VITEST_DEFAULT_EXCLUDE;
  if (env[QUARANTINE_ENV] !== "only")
    return { ...config, test: { ...test, exclude: [...exclude, ...globs] } };
  if (!Array.isArray(test.projects))
    return { ...config, test: { ...test, include: globs, exclude, passWithNoTests: true } };
  // Inline projects that extend this config get its exclude added to their own (vitest concatenates the arrays), so a
  // default run skips the files in every project. Its include would be added to theirs too, so in this mode each project
  // gets only the listed files it runs itself: those its own include names, or, without one, those no project names.
  const named = new Set(
    test.projects.flatMap((project) =>
      Array.isArray(project?.test?.include) ? project.test.include : [],
    ),
  );
  const projects = test.projects.map((project) => {
    if (typeof project !== "object" || project === null || typeof project.test !== "object")
      return project;
    const own = project.test.include;
    const include = Array.isArray(own)
      ? globs.filter((glob) => own.includes(glob))
      : globs.filter((glob) => !named.has(glob));
    return { ...project, test: { ...project.test, include } };
  });
  return { ...config, test: { ...test, projects, passWithNoTests: true } };
}
