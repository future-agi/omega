/**
 * The lines "New" that a chat shows at the first start after an update stand by version in `packages/cli/src/chat/tui/whats-new.ts`. A
 * release that brings more than repairs needs its own. The plan (release-plan.mjs) always says how they stand; it fails for them only
 * with `needsWhatsNew`, which holds for the pull request of a release, so an ordinary pull request stays green and a publish that runs
 * is never stopped here.
 */
import { compareVersions, isVersion } from "./semver.mjs";

export const WHATS_NEW_FILE = "packages/cli/src/chat/tui/whats-new.ts";
const LINES_AT_MOST = 3;
const CHARACTERS_AT_MOST = 48;
const LIST = /^export const WHATS_NEW\b[^=]*= (\{[\s\S]*?\});$/mu;

/**
 * Whether the plan is asked for a release: by the dry-run of version-policy.yml in a pull request into the default branch, which that
 * step names (`DEFAULT_BRANCH`). GitHub sets the other two.
 */
export function isReleasePullRequest(env) {
  return (
    env.GITHUB_EVENT_NAME === "pull_request" &&
    Boolean(env.DEFAULT_BRANCH) &&
    env.GITHUB_BASE_REF === env.DEFAULT_BRANCH
  );
}

/** The list in the file's text, or an error that says what to repair. */
export function readWhatsNew(text) {
  const written = LIST.exec(text ?? "")?.[1];
  if (written === undefined)
    throw new Error(`${WHATS_NEW_FILE} has no list "export const WHATS_NEW = { ... };"`);
  let list;
  try {
    list = JSON.parse(written.replace(/,(\s*[\]}])/g, "$1"));
  } catch (error) {
    throw new Error(`${WHATS_NEW_FILE}: the list is not plain JSON (${error.message})`);
  }
  return list;
}

/** Everything that is wrong with the lines of `version`, and what the plan says of them when nothing is. */
export function checkWhatsNew(text, version, changesets) {
  let list;
  try {
    list = readWhatsNew(text);
  } catch (error) {
    return { problems: [error.message], detail: error.message };
  }
  const problems = [];
  for (const [key, lines] of Object.entries(list)) {
    if (!isVersion(key)) problems.push(`${WHATS_NEW_FILE}: ${JSON.stringify(key)} is no version`);
    else if (compareVersions(key, version) > 0)
      problems.push(`${WHATS_NEW_FILE} has lines for ${key}, and the next release is ${version}`);
    if (!Array.isArray(lines) || lines.length === 0 || lines.length > LINES_AT_MOST)
      problems.push(`${WHATS_NEW_FILE}, ${key}: one to ${LINES_AT_MOST} lines`);
    else
      for (const line of lines)
        if (
          typeof line !== "string" ||
          line.trim() !== line ||
          line.length === 0 ||
          line.length > CHARACTERS_AT_MOST
        )
          problems.push(
            `${WHATS_NEW_FILE}, ${key}: ${JSON.stringify(line)} must be a line of at most ${CHARACTERS_AT_MOST} characters`,
          );
  }
  const own = list[version];
  if (own === undefined) {
    const more = changesets.filter(
      (changeset) => changeset.label !== "Fixed" && changeset.label !== "Security",
    );
    if (more.length > 0)
      problems.push(
        `${WHATS_NEW_FILE} says nothing of ${version}: write one to ${LINES_AT_MOST} lines on what a person notices, each at most ${CHARACTERS_AT_MOST} characters (${more.length} of the ${changesets.length} pending changesets are more than a repair, for example ${more[0].file})`,
      );
    return {
      problems,
      detail:
        more.length > 0
          ? `no line for ${version}`
          : `${version} is a release of repairs only and needs none`,
    };
  }
  const older = Object.entries(list)
    .filter(([key]) => key !== version)
    .flatMap(([, lines]) => lines);
  for (const line of Array.isArray(own) ? own : [])
    if (older.includes(line))
      problems.push(
        `${WHATS_NEW_FILE}, ${version}: ${JSON.stringify(line)} was said of an older version`,
      );
  return { problems, detail: `${Array.isArray(own) ? own.length : 0} line(s) for ${version}` };
}
