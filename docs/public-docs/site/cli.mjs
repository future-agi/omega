/**
 * @module cli
 *
 * The command line of `node docs/public-docs/site/build.mjs`: arguments, usage, and the
 * report printed after a build. build.mjs calls `runCli` when it is run directly.
 */

import path from "node:path";

/**
 * @param {string[]} argv
 * @param {{ repoRoot: string, repoRef: string }} defaults
 */
export function parseArgs(argv, defaults) {
  // No repoRef unless --repo-ref is given: buildSite tells the default (pinned to the built commit
  // in mode B) from an explicit ref, even one equal to the default.
  const options = { out: path.join(defaults.repoRoot, ".omega", "docs-site"), baseUrl: "" };
  const takes = { "--out": "out", "--base-url": "baseUrl", "--repo-ref": "repoRef", "--repo-url": "repoUrl", "--repo-root": "repoRoot", "--evidence": "evidence" };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    if (flag in takes) {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith("--")) throw new Error(`${flag} needs a value`);
      options[takes[flag]] = value;
      index += 1;
    } else if (flag === "--keep-going") {
      options.keepGoing = true;
    } else if (flag === "--repo-public") {
      options.repoPublic = true;
    } else if (flag === "--release") {
      options.release = true;
    } else if (flag === "--help" || flag === "-h") {
      options.help = true;
    } else {
      throw new Error(`unknown argument: ${flag} (see --help)`);
    }
  }
  options.out = path.resolve(options.out);
  if (options.repoRoot) options.repoRoot = path.resolve(options.repoRoot);
  if (options.evidence) options.evidence = path.resolve(options.evidence);
  options.baseUrl = options.baseUrl.replace(/\/+$/, "");
  return options;
}

export function usage({ repoUrl, repoRef }) {
  return (
    "Build the Omega documentation site.\n\n" +
    "  node docs/public-docs/site/build.mjs [--out <dir>] [--base-url <url>] [--repo-ref <ref>]\n" +
    "                                      [--repo-public]\n\n" +
    "  --out         output directory, cleared first (default .omega/docs-site); refused if it holds\n" +
    "                anything but a previous build, or overlaps the repository root or docs sources\n" +
    "  --base-url    absolute prefix for page links, e.g. /omega (default: relative links)\n" +
    `  --repo-ref    branch, tag or commit that repository links point at (default ${repoRef}; in mode B\n` +
    `                with the default, links pin to the built commit and edit links use ${repoRef})\n` +
    `  --repo-url    repository host URL (default ${repoUrl})\n` +
    "  --keep-going  write the site even when links are broken or a page does not render (still exits 1)\n" +
    "  --repo-public mode B: the repository is public, so write the links that point readers at it\n" +
    "                (edit, report, the header and footer repository links). Without it (mode A, the\n" +
    "                default) the builder writes none of those; code title bars, Tested chips, Verified\n" +
    "                by captions and prose links into the repository link the file in both modes\n" +
    "  --evidence    a CI results file (docs-evidence.json) naming the runners that passed in this run\n" +
    "  --release     refuse to build when a page or include is uncommitted, or a Tested chip has no\n" +
    "                passing result in --evidence (a release is built from a clean, tested commit)\n" +
    "  --repo-root   build another checkout or a fixture tree (default: this repository)\n"
  );
}

/**
 * Parse `argv`, build, print the report, and return the exit code.
 *
 * @param {string[]} argv
 * @param {{ buildSite: (options: object) => Promise<any>, repoRoot: string, repoUrl: string, repoRef: string }} context
 */
export async function runCli(argv, { buildSite, repoRoot, repoUrl, repoRef }) {
  const options = parseArgs(argv, { repoRoot, repoRef });
  if (options.help) {
    process.stdout.write(usage({ repoUrl, repoRef }));
    return 0;
  }
  const result = await buildSite(options);
  if (result.missing.length > 0) {
    process.stderr.write(`sidebar: ${result.missing.length} NAV entries have no page yet (skipped): ${result.missing.join(", ")}\n`);
  }
  if (result.more.length > 0) {
    process.stdout.write(`sidebar: ${result.more.length} pages not in NAV, listed under "More": ${result.more.map((page) => page.slug).join(", ")}\n`);
  }
  const unrendered = result.problems.filter((problem) => problem.kind === "render");
  if (unrendered.length > 0) {
    process.stderr.write(`pages that did not render (${unrendered.length}; drawn as source text under --keep-going):\n`);
    for (const problem of unrendered) process.stderr.write(`  ${problem.source}: ${problem.reason}\n`);
  }
  const links = result.problems.filter((problem) => problem.kind !== "render");
  if (links.length > 0) {
    const bySource = Map.groupBy(links, (problem) => problem.source);
    const files = bySource.size === 1 ? "1 file" : `${bySource.size} files`;
    process.stderr.write(`broken links (${links.length}, in ${files}):\n`);
    for (const [source, problems] of bySource) {
      for (const problem of problems) process.stderr.write(`  ${source} -> ${problem.href} (${problem.reason})\n`);
    }
  }
  const { pageLinks, repositoryLinks, anchors, sources } = result.checked;
  process.stdout.write(`checked ${pageLinks} links between pages, ${anchors} anchors and ${sources} snippet sources\n`);
  // Code citations: linked to their lines in internal and preview builds, text in a release of a private repository.
  const citeWarnings = result.citeWarnings ?? [];
  process.stdout.write(
    result.citeLinks
      ? `code citations: ${result.citations ?? 0} linked to their lines, ${citeWarnings.length} left as text (no such file or range)\n`
      : "code citations: left as text (release build of a private repository)\n"
  );
  // The mode, with the repository references checked apart from the links written into the
  // output (build.mjs repositoryLinksIn): mode A, the default, writes no edit, report or header and
  // footer repository links, but still links code title bars, Tested chips, captions and prose links.
  const written = result.linksWritten ?? 0;
  const mode = result.repoPublic
    ? `mode B (--repo-public): ${repositoryLinks} checked, ${written} links written\n`
    : `mode A (default): ${repositoryLinks} source references checked, ${written} links written\n`;
  if (result.written) {
    const headingCount = result.sequence.reduce((total, page) => total + page.headings.length, 0);
    process.stdout.write(
      `built ${result.sequence.length} pages in ${result.groups.length} sidebar groups (${headingCount} headings, ${result.searchEntries} search entries)\n` +
        (result.ok ? "no broken links\n" : `written despite ${unrendered.length > 0 ? "the problems" : "broken links"} (--keep-going)\n`) +
        mode +
        `output: ${options.out}\n`
    );
  } else {
    process.stdout.write(mode);
    process.stderr.write("nothing written: fix the links above, or pass --keep-going to preview anyway\n");
  }
  return result.ok ? 0 : 1;
}
