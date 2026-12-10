/**
 * The vulnerability-disclosure policy check (readiness row L17, finding OSS-02).
 *
 * A public repository must open with a working way to report a vulnerability. Two modes:
 *
 *   static (default, every CI run): SECURITY.md and the help pages that point at it promise the
 *     same two channels, the same response times and the same supported versions, and none of them
 *     still reads as "not enabled yet". This needs nothing but the tracked files.
 *
 *   --release (the publication gate): asks GitHub and DNS whether the promises are TRUE — the
 *     repository is public, private vulnerability reporting is enabled on it, the security address's
 *     domain accepts mail, and the policy names at least one maintainer. It fails until the owner has
 *     done those things, by design.
 *
 * A FAILURE TO ANSWER IS NOT AN ANSWER: when `gh` or DNS cannot be asked, that is a violation,
 * never a pass. The module imports only `node:` builtins because the repository-hygiene workflow
 * runs it with no install step.
 */
import { spawnSync } from "node:child_process";
import { resolveMx } from "node:dns/promises";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const REPOSITORY = "future-agi/omega";
export const SECURITY_ADDRESS = "security@futureagi.com";
export const ADVISORY_URL = `https://github.com/${REPOSITORY}/security/advisories/new`;
export const POLICY_URL = `https://github.com/${REPOSITORY}/security/policy`;

export const FILES = {
  security: "SECURITY.md",
  getHelp: "docs/public-docs/help/get-help.md",
  faq: "docs/public-docs/help/faq.md",
  versioning: "docs/public-docs/help/versioning.md",
  issueConfig: ".github/ISSUE_TEMPLATE/config.yml",
};

/** Text that means a channel or a promise is not real yet. None may appear in a security answer. */
export const HEDGE_PATTERNS = [
  /not enabled yet/i,
  /will be enabled/i,
  /\buntil then\b/i,
  /does not yet list/i,
  /does not currently publish/i,
  /once (?:it|the repository) is public/i,
  /no (?:response|disclosure)[- ]time/i,
];

/** Phrases the release gate forbids in public pages: true while the repository is private, false after. */
export const PRIVATE_REPOSITORY_PATTERNS = [/not public yet/i, /need access to it/i];

/** Promises SECURITY.md must state, each as [rule id, pattern, what is missing]. */
const SECURITY_REQUIREMENTS = [
  ["channel.github", new RegExp(escapeRegExp(ADVISORY_URL)), `the private reporting link ${ADVISORY_URL}`],
  ["channel.github", /Report a vulnerability/, "the name of GitHub's \"Report a vulnerability\" button"],
  ["channel.email", new RegExp(escapeRegExp(SECURITY_ADDRESS)), `the address ${SECURITY_ADDRESS}`],
  ["response.ack", /within 3 business days/i, "acknowledgement \"within 3 business days\""],
  ["response.disclosure", /90 days/i, "the 90-day disclosure window"],
];

export function violation(file, rule, message) {
  return { file, rule, message };
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** The body of a `## heading` section (up to the next heading of the same or higher level), or null. */
export function sectionBody(markdown, heading) {
  const lines = markdown.split("\n");
  const start = lines.findIndex((line) => /^#{2,3} /.test(line) && line.replace(/^#+ /, "").trim() === heading);
  if (start === -1) return null;
  const level = lines[start].match(/^#+/)[0].length;
  const end = lines.findIndex((line, i) => {
    if (i <= start) return false;
    const m = line.match(/^(#+) /);
    return m !== null && m[1].length <= level;
  });
  return lines.slice(start + 1, end === -1 ? undefined : end).join("\n");
}

/** First-column cells of the first Markdown table in `text`, header and separator removed. */
export function tableFirstColumn(text) {
  const rows = [];
  let inTable = false;
  for (const line of (text ?? "").split("\n")) {
    if (/^\s*\|/.test(line)) {
      inTable = true;
      rows.push(line.trim().replace(/^\|/, "").split("|")[0].trim());
    } else if (inTable) {
      break;
    }
  }
  return rows.slice(2);
}

function hedgeViolations(file, text, scope) {
  return HEDGE_PATTERNS.filter((pattern) => pattern.test(text)).map((pattern) =>
    violation(file, "hedge", `${scope} still says ${JSON.stringify(text.match(pattern)[0])}: a channel or promise that is not real yet`),
  );
}

/**
 * The static check. `texts` maps each key of FILES to that file's contents.
 * Returns a list of violations; an empty list is a pass.
 */
export function checkPolicyTexts(texts) {
  const violations = [];
  const security = texts.security ?? "";

  violations.push(...hedgeViolations(FILES.security, security, "SECURITY.md"));
  for (const [rule, pattern, missing] of SECURITY_REQUIREMENTS) {
    if (!pattern.test(security)) violations.push(violation(FILES.security, rule, `SECURITY.md does not state ${missing}`));
  }
  if (/conduct@futureagi\.com/i.test(security)) {
    violations.push(violation(FILES.security, "channel.email", "SECURITY.md routes reports to the code-of-conduct inbox; security reports go to " + SECURITY_ADDRESS));
  }
  if (sectionBody(security, "Who handles reports") === null) {
    violations.push(violation(FILES.security, "maintainers", "SECURITY.md has no \"## Who handles reports\" section"));
  }

  const supported = tableFirstColumn(sectionBody(security, "Supported versions"));
  const lines = tableFirstColumn(sectionBody(texts.versioning ?? "", "Where Omega stands today"));
  if (supported.length === 0) {
    violations.push(violation(FILES.security, "versions", "SECURITY.md has no \"## Supported versions\" table"));
  } else if (lines.length === 0) {
    violations.push(violation(FILES.versioning, "versions", "Versioning has no release-line table to compare SECURITY.md with"));
  } else if (JSON.stringify(supported) !== JSON.stringify(lines)) {
    violations.push(violation(FILES.security, "versions", `SECURITY.md lists release lines ${JSON.stringify(supported)} but Versioning lists ${JSON.stringify(lines)}`));
  }

  const pointers = [
    [FILES.getHelp, sectionBody(texts.getHelp ?? "", "Report a security problem"), "Get help's \"Report a security problem\""],
    [FILES.faq, sectionBody(texts.faq ?? "", "How do I report a security problem?"), "the FAQ's security answer"],
  ];
  for (const [file, body, scope] of pointers) {
    if (body === null) {
      violations.push(violation(file, "pointer", `${scope} section is missing`));
      continue;
    }
    violations.push(...hedgeViolations(file, body, scope));
    if (!body.includes(SECURITY_ADDRESS)) violations.push(violation(file, "channel.email", `${scope} does not give ${SECURITY_ADDRESS}`));
    if (!/private vulnerability reporting/i.test(body)) violations.push(violation(file, "channel.github", `${scope} does not name GitHub's private vulnerability reporting`));
    if (!body.includes("SECURITY.md")) violations.push(violation(file, "pointer", `${scope} does not link SECURITY.md`));
  }

  if (!(texts.issueConfig ?? "").includes(`url: ${POLICY_URL}`)) {
    violations.push(violation(FILES.issueConfig, "pointer", `the issue chooser's security link is not ${POLICY_URL}`));
  }
  return violations;
}

/** Named maintainers in "## Who handles reports": list items that carry a GitHub handle. */
export function namedMaintainers(security) {
  return (sectionBody(security, "Who handles reports") ?? "")
    .split("\n")
    .filter((line) => /^\s*[-*] .*@[A-Za-z0-9-]+/.test(line) && !line.includes(SECURITY_ADDRESS));
}

/** Runs `gh` and returns parsed JSON, or { error } when it cannot answer. */
export function ghJson(args, { run = spawnSync } = {}) {
  const result = run("gh", args, { encoding: "utf8", timeout: 30_000 });
  if (result.error) return { error: `gh could not run: ${result.error.message}` };
  if (result.status !== 0) return { error: `gh ${args.join(" ")} exited ${result.status}: ${(result.stderr || result.stdout || "").trim().split("\n")[0]}` };
  try {
    return { value: JSON.parse(result.stdout) };
  } catch {
    return { error: `gh ${args.join(" ")} printed no JSON` };
  }
}

/**
 * The publication gate: whether the static policy's promises are true. `gh` and `mx` are
 * injectable for tests; the defaults ask GitHub and DNS.
 */
export async function checkPublicationReadiness(texts, {
  gh = (args) => ghJson(args),
  mx = (domain) => resolveMx(domain),
  repository = REPOSITORY,
} = {}) {
  const violations = [];
  const repo = gh(["repo", "view", repository, "--json", "visibility"]);
  if (repo.error) violations.push(violation(repository, "release.public", `could not read the repository's visibility: ${repo.error}`));
  else if (repo.value?.visibility !== "PUBLIC") violations.push(violation(repository, "release.public", `the repository is ${repo.value?.visibility ?? "of unknown visibility"}, not PUBLIC`));

  const pvr = gh(["api", `repos/${repository}/private-vulnerability-reporting`]);
  if (pvr.error) violations.push(violation(repository, "release.pvr", `could not read private vulnerability reporting: ${pvr.error}`));
  else if (pvr.value?.enabled !== true) violations.push(violation(repository, "release.pvr", "private vulnerability reporting is not enabled"));

  const domain = SECURITY_ADDRESS.split("@")[1];
  try {
    const records = await mx(domain);
    if (!Array.isArray(records) || records.length === 0) violations.push(violation(domain, "release.mail", `${domain} has no MX record, so ${SECURITY_ADDRESS} cannot receive mail`));
  } catch (error) {
    violations.push(violation(domain, "release.mail", `could not resolve MX for ${domain}: ${error.code ?? error.message}`));
  }

  if (namedMaintainers(texts.security ?? "").length === 0) {
    violations.push(violation(FILES.security, "release.maintainers", "\"## Who handles reports\" names no maintainer (a list item with a GitHub @handle)"));
  }
  for (const [key, label] of [["getHelp", FILES.getHelp], ["faq", FILES.faq]]) {
    for (const pattern of PRIVATE_REPOSITORY_PATTERNS) {
      const m = (texts[key] ?? "").match(pattern);
      if (m) violations.push(violation(label, "release.private-wording", `still says ${JSON.stringify(m[0])}, which is false once the repository is public`));
    }
  }
  return violations;
}

export function readPolicyTexts(root) {
  return Object.fromEntries(Object.entries(FILES).map(([key, path]) => {
    try {
      return [key, readFileSync(resolve(root, path), "utf8")];
    } catch {
      return [key, null];
    }
  }));
}

export async function main(argv = process.argv.slice(2), { root = resolve(fileURLToPath(import.meta.url), "../.."), log = console.log, options = {} } = {}) {
  const release = argv.includes("--release");
  const texts = readPolicyTexts(root);
  const missing = Object.entries(texts).filter(([, text]) => text === null).map(([key]) => violation(FILES[key], "file", "file is missing"));
  const violations = [...missing, ...checkPolicyTexts(texts)];
  if (release) violations.push(...await checkPublicationReadiness(texts, options));
  const mode = release ? "static and release" : "static";
  if (violations.length === 0) {
    log(`security policy: ${mode} checks pass`);
    return 0;
  }
  log(`security policy: ${violations.length} violation(s) in the ${mode} checks`);
  for (const v of violations) log(`  ${v.file} [${v.rule}] ${v.message}`);
  return 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main();
}
