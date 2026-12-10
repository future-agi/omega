/**
 * @module emit/build-info
 *
 * Hands the page chrome (shell/_page-tools.mjs) what it needs to know about the build.
 * The shell renders a page from the page object, not from the build options, so before
 * any page is written (order < 10, `pages`) this sets on every page:
 *
 *   page.buildInfo = {
 *     repoPublic,   // config.repoPublic (`--repo-public`, A4-CR3.5): write Edit, Report,
 *                   //   Suggest and Open-on-GitHub links; false unless the flag is given
 *     docVersion,   // the commit the build ran from: config.docVersion when the build sets
 *                   //   one, else `git rev-parse HEAD` of the repository root, else ""
 *     testedAt      // the commit the tests ran at, from the evidence the build was given
 *                   //   (`--evidence docs-evidence.json`, G6: its `sha`), or config.testedAt;
 *                   //   else "", and the footer says "Built from" rather than "Tested at"
 *   }
 *
 * It writes no file. The 404 page is built from the home page's object inside its own
 * emitter and takes no page chrome, so it needs nothing from here.
 */

import { execFileSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";

/** The schema of docs-evidence.json (scripts/docs/evidence/stamp.mjs, packet G6). */
export const EVIDENCE_SCHEMA = "omega-docs-evidence/1";

/** The commit a checkout is at, or "" when `root` is not the top of a git checkout. */
export function headCommit(root) {
  try {
    const run = (args) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    if (realpathSync(run(["rev-parse", "--show-toplevel"])) !== realpathSync(root)) return "";
    return run(["rev-parse", "HEAD"]);
  } catch {
    return "";
  }
}

/**
 * The commit a build's test evidence was produced at: `config.evidence` is the path of
 * docs-evidence.json (`--evidence`) or the parsed object. "" when there is none or it is not
 * that schema; checking the file is the evidence stamp's job, not this one's.
 */
export function evidenceCommit(evidence) {
  let data = evidence;
  if (typeof evidence === "string" && evidence !== "") {
    try {
      data = JSON.parse(readFileSync(evidence, "utf8"));
    } catch {
      return "";
    }
  }
  return data && typeof data === "object" && data.schema === EVIDENCE_SCHEMA && typeof data.sha === "string" ? data.sha : "";
}

/** The build info every page shares. */
export function buildInfo({ config, repoRoot }) {
  return Object.freeze({
    repoPublic: config.repoPublic === true,
    docVersion: typeof config.docVersion === "string" && config.docVersion ? config.docVersion : headCommit(repoRoot),
    testedAt: typeof config.testedAt === "string" && config.testedAt ? config.testedAt : evidenceCommit(config.evidence)
  });
}

export const emitter = {
  name: "build-info",
  order: 9.7,
  async emit(site) {
    const info = buildInfo(site);
    for (const page of site.pages) page.buildInfo = info;
  }
};
