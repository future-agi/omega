import assert from "node:assert/strict";
import { resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import {
  ADVISORY_URL,
  checkPolicyTexts,
  checkPublicationReadiness,
  FILES,
  main,
  namedMaintainers,
  readPolicyTexts,
  SECURITY_ADDRESS,
  sectionBody,
  tableFirstColumn,
} from "./check-security-policy.mjs";

const ROOT = resolve(fileURLToPath(import.meta.url), "../..");
const tracked = () => readPolicyTexts(ROOT);
const rules = (violations) => violations.map((v) => v.rule).sort();

/** SECURITY.md:13-19 as it read before this change (base 7c082fc62): the text OSS-02 cites. */
const PRE_FIX_SECURITY = `# Security Policy

## Reporting a vulnerability

**GitHub private vulnerability reporting** (the "Report a vulnerability" button on the repository's Security tab) will be enabled on the public repository. It is not enabled yet. Once it is, use it; it is the preferred channel.

**Until then,** contact the maintainers privately and ask for a private channel before you send any details. This repository does not yet list named maintainers or a dedicated security address. The one private address it publishes is \`conduct@futureagi.com\`.

The project does not currently publish response-time, disclosure-date, bounty or support commitments.
`;

const PRE_FIX_GET_HELP = `## Report a security problem

Never in a public issue, discussion or pull request. [Security](../../../SECURITY.md) describes the private channel: GitHub's private vulnerability reporting once the repository is public, and until then a first message to the address it gives, asking for a private channel.
`;

function allGood() {
  return { gh: (args) => (args[0] === "repo" ? { value: { visibility: "PUBLIC" } } : { value: { enabled: true } }), mx: async () => [{ exchange: "smtp.google.com", priority: 1 }] };
}

const WITH_MAINTAINER = (security) => security.replace(
  "who triage them, coordinate the fix and publish the advisory.",
  "who triage them, coordinate the fix and publish the advisory.\n\n- Jane Doe (@jane-doe)",
);

describe("static check on the tracked files", () => {
  it("passes", () => {
    assert.deepEqual(checkPolicyTexts(tracked()), []);
  });

  it("reads every file it checks", () => {
    for (const [key, text] of Object.entries(tracked())) assert.notEqual(text, null, `${FILES[key]} is missing`);
  });

  it("main exits 0 and says so", async () => {
    const lines = [];
    assert.equal(await main([], { root: ROOT, log: (line) => lines.push(line) }), 0);
    assert.deepEqual(lines, ["security policy: static checks pass"]);
  });
});

describe("static check catches the policy OSS-02 found", () => {
  it("rejects the pre-fix SECURITY.md for every reason the finding gives", () => {
    const found = rules(checkPolicyTexts({ ...tracked(), security: PRE_FIX_SECURITY }));
    for (const rule of ["hedge", "channel.email", "channel.github", "response.ack", "response.disclosure", "maintainers", "versions"]) {
      assert.ok(found.includes(rule), `expected a ${rule} violation, got ${found.join(", ")}`);
    }
    const hedges = checkPolicyTexts({ ...tracked(), security: PRE_FIX_SECURITY }).filter((v) => v.rule === "hedge").map((v) => v.message);
    assert.ok(hedges.some((m) => m.includes("not enabled yet")), "the docs lint must name \"not enabled yet\"");
  });

  it("rejects the pre-fix Get help paragraph", () => {
    const getHelp = tracked().getHelp.replace(sectionBody(tracked().getHelp, "Report a security problem"), PRE_FIX_GET_HELP.split("\n").slice(1).join("\n"));
    const violations = checkPolicyTexts({ ...tracked(), getHelp }).filter((v) => v.file === FILES.getHelp);
    assert.deepEqual(rules(violations), ["channel.email", "hedge", "hedge"]);
  });

  for (const hedge of ["It is not enabled yet.", "Until then, write to us.", "This will be enabled later.", "There is no response time."]) {
    it(`rejects ${JSON.stringify(hedge)} anywhere in SECURITY.md`, () => {
      const security = `${tracked().security}\n${hedge}\n`;
      assert.deepEqual(rules(checkPolicyTexts({ ...tracked(), security })), ["hedge"]);
    });
  }

  it("rejects the conduct inbox as the security channel", () => {
    const security = `${tracked().security}\nOr write to conduct@futureagi.com.\n`;
    assert.deepEqual(rules(checkPolicyTexts({ ...tracked(), security })), ["channel.email"]);
  });
});

describe("static check: each promise is required", () => {
  const cases = [
    ["the advisory link", ADVISORY_URL, "channel.github"],
    ["the security address", SECURITY_ADDRESS, "channel.email"],
    ["the acknowledgement time", "within 3 business days", "response.ack"],
    ["the disclosure window", "90 days", "response.disclosure"],
  ];
  for (const [what, text, rule] of cases) {
    it(`fails without ${what}`, () => {
      const security = tracked().security.replaceAll(text, "REMOVED");
      assert.ok(rules(checkPolicyTexts({ ...tracked(), security })).includes(rule));
    });
  }

  it("fails when the supported versions disagree with Versioning", () => {
    const [line] = tableFirstColumn(sectionBody(tracked().versioning, "Where Omega stands today"));
    const security = tracked().security.replace(`| ${line} |`, "| 1.x |");
    assert.notEqual(security, tracked().security, `SECURITY.md has no "| ${line} |" row to change`);
    const violations = checkPolicyTexts({ ...tracked(), security });
    assert.deepEqual(rules(violations), ["versions"]);
    assert.match(violations[0].message, /"1\.x"/);
  });

  it("fails when SECURITY.md has no supported-versions table", () => {
    const security = tracked().security.replace("## Supported versions", "## Versions we patch");
    assert.deepEqual(rules(checkPolicyTexts({ ...tracked(), security })), ["versions"]);
  });

  it("fails when the FAQ answer drops the email channel", () => {
    const faq = tracked().faq.replaceAll(SECURITY_ADDRESS, "us");
    assert.deepEqual(rules(checkPolicyTexts({ ...tracked(), faq })), ["channel.email"]);
  });

  it("fails when the issue chooser stops linking the policy", () => {
    const issueConfig = tracked().issueConfig.replace("/security/policy", "/issues");
    assert.deepEqual(rules(checkPolicyTexts({ ...tracked(), issueConfig })), ["pointer"]);
  });
});

describe("release gate", () => {
  const ready = () => ({ ...tracked(), security: WITH_MAINTAINER(tracked().security), getHelp: tracked().getHelp.replace(/The repository is not public yet, so both need access to it\. /, "") });

  it("passes only when every promise is true", async () => {
    assert.deepEqual(await checkPublicationReadiness(ready(), allGood()), []);
  });

  it("fails while the repository is not public", async () => {
    const gh = (args) => (args[0] === "repo" ? { value: { visibility: "INTERNAL" } } : { value: { enabled: true } });
    assert.deepEqual(rules(await checkPublicationReadiness(ready(), { ...allGood(), gh })), ["release.public"]);
  });

  it("fails while private vulnerability reporting is off", async () => {
    const gh = (args) => (args[0] === "repo" ? { value: { visibility: "PUBLIC" } } : { value: { enabled: false } });
    assert.deepEqual(rules(await checkPublicationReadiness(ready(), { ...allGood(), gh })), ["release.pvr"]);
  });

  it("treats a gh that cannot answer as a failure, never a pass", async () => {
    const gh = () => ({ error: "gh could not run: spawn gh ENOENT" });
    const violations = await checkPublicationReadiness(ready(), { ...allGood(), gh });
    assert.deepEqual(rules(violations), ["release.public", "release.pvr"]);
    assert.ok(violations.every((v) => v.message.includes("ENOENT")));
  });

  it("fails when the mail domain has no MX record or DNS cannot answer", async () => {
    assert.deepEqual(rules(await checkPublicationReadiness(ready(), { ...allGood(), mx: async () => [] })), ["release.mail"]);
    const mx = async () => { throw Object.assign(new Error("queryMx ENOTFOUND"), { code: "ENOTFOUND" }); };
    const violations = await checkPublicationReadiness(ready(), { ...allGood(), mx });
    assert.deepEqual(rules(violations), ["release.mail"]);
    assert.match(violations[0].message, /ENOTFOUND/);
  });

  it("fails until a maintainer is named", async () => {
    const texts = { ...ready(), security: tracked().security };
    assert.deepEqual(rules(await checkPublicationReadiness(texts, allGood())), ["release.maintainers"]);
  });

  it("fails while Get help still says the repository is private", async () => {
    const getHelp = `${tracked().getHelp}\nThe repository is not public yet, so both need access to it.\n`;
    const texts = { ...ready(), getHelp };
    assert.deepEqual(rules(await checkPublicationReadiness(texts, allGood())), ["release.private-wording", "release.private-wording"]);
  });

  it("main --release exits 1 and lists each violation", async () => {
    const lines = [];
    const gh = () => ({ error: "offline" });
    assert.equal(await main(["--release"], { root: ROOT, log: (line) => lines.push(line), options: { gh, mx: async () => [] } }), 1);
    assert.match(lines[0], /violation\(s\) in the static and release checks/);
    assert.ok(lines.some((line) => line.includes("[release.pvr]")));
  });
});

describe("helpers", () => {
  it("sectionBody stops at the next heading of the same level", () => {
    const md = "# T\n\n## A\n\none\n\n### A1\n\ntwo\n\n## B\n\nthree\n";
    assert.equal(sectionBody(md, "A"), "\none\n\n### A1\n\ntwo\n");
    assert.equal(sectionBody(md, "Missing"), null);
  });

  it("tableFirstColumn skips the header and separator", () => {
    assert.deepEqual(tableFirstColumn("x\n\n| Line | Fix |\n| --- | --- |\n| a | 1 |\n| b | 2 |\n\nafter | not a row"), ["a", "b"]);
    assert.deepEqual(tableFirstColumn(null), []);
  });

  it("namedMaintainers counts list items with a GitHub handle, not the address", () => {
    const md = `## Who handles reports\n\n- Jane Doe (@jane-doe)\n- ${SECURITY_ADDRESS}\n- Someone without a handle\n`;
    assert.deepEqual(namedMaintainers(md), ["- Jane Doe (@jane-doe)"]);
  });
});
