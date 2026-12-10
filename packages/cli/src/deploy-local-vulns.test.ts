import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { deployCommand, deployHelp } from "./deploy-command.js";

// Synthetic record, SBOM and OSV replies only: no Docker daemon, no network (fetch is a stub that records what is sent).
const NAME = "sample";
const NPMJS = "registry.npmjs.org";
const DOC = { format: "omega-sbom/1", node: "22.0.0",
  runtime: [{ name: "left-pad", version: "1.0.0", license: "MIT", source: NPMJS }, { name: "safe-lib", version: "2.0.0", license: "MIT", source: NPMJS }],
  project: [{ name: "lodash", version: "4.17.0", license: "MIT", source: NPMJS }] };
const TEXT = `${JSON.stringify(DOC)}\n`;
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const ADVISORIES: Record<string, unknown> = {
  "GHSA-crit": { id: "GHSA-crit", aliases: ["CVE-2026-0001"], summary: "Prototype pollution", database_specific: { severity: "CRITICAL" },
    affected: [{ package: { name: "lodash", ecosystem: "npm" }, ranges: [{ type: "SEMVER", events: [{ introduced: "0" }, { fixed: "4.17.21" }] }] }] },
  "GHSA-low": { id: "GHSA-low", aliases: [], summary: "Minor leak", database_specific: { severity: "LOW" },
    affected: [{ package: { name: "left-pad", ecosystem: "npm" }, ranges: [{ type: "SEMVER", events: [{ introduced: "0" }, { fixed: "1.0.1" }] }] }] },
  "GHSA-none": { id: "GHSA-none", aliases: [], affected: [] }
};
let root: string, directory: string, sent: { url: string; body: unknown }[];

function record(withSbom: boolean) {
  writeFileSync(path.join(directory, "deployment.json"), JSON.stringify({ schema: "omega-local-deployment/1", name: NAME, prefix: "omega-deploy", port: 43123,
    volume: `omega-deploy-${NAME}-data`, studio: false, current: 2, revisions: [1, 2].map((n) => ({ revision: n, image: `omega-deploy-${NAME}:r${n}`,
      container: `omega-deploy-${NAME}-r${n}`, createdAt: "2026-11-01T00:00:00Z", status: n === 2 ? "live" : "replaced", bundleSha256: String(n).repeat(64),
      contentSha256: "c".repeat(64), ...(withSbom && n === 2 ? { sbom: { file: path.join(directory, "sbom-r2.json"), sha256: sha(TEXT), runtimePackages: 2, projectPackages: 1 } } : {}) })) }));
}
beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-local-vulns-cli-")));
  directory = path.join(root, ".omega", "deploy", "local", NAME);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  writeFileSync(path.join(directory, "sbom-r2.json"), TEXT, { mode: 0o600 });
  record(true);
  sent = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = String(input);
    sent.push({ url, body: init?.body === undefined ? null : JSON.parse(String(init.body)) });
    if (url.endsWith("/v1/querybatch")) {
      const queries = (sent.at(-1)!.body as { queries: { package: { name: string } }[] }).queries;
      const vulns: Record<string, string[]> = { lodash: ["GHSA-crit", "GHSA-none"], "left-pad": ["GHSA-low"] };
      return new Response(JSON.stringify({ results: queries.map((query) => ({ vulns: (vulns[query.package.name] ?? []).map((id) => ({ id })) })) }));
    }
    const advisory = ADVISORIES[url.split("/v1/vulns/")[1]!];
    return advisory === undefined ? new Response("{}", { status: 404 }) : new Response(JSON.stringify(advisory));
  });
});
afterEach(() => { vi.restoreAllMocks(); rmSync(root, { recursive: true, force: true }); });
function capture() {
  const out: string[] = [], err: string[] = [];
  return { out, err, io: { print: (text: string) => { out.push(text); }, printError: (text: string) => { err.push(text); }, env: {} } };
}
const flags = () => ["--local-docker", "--project", root, "--name", NAME];

describe("omega deploy vulnerabilities --local-docker", () => {
  it("VULNS-LOCAL-REPORT prints the remote report shape for the live revision, highest severity first, and sends names and versions only", async () => {
    const run = capture();
    expect(await deployCommand(["vulnerabilities", ...flags()], run.io)).toBe(0);
    expect(run.out[0]).toMatch(/^sample revision 2: 3 findings \(3 npm, 0 OS; 1 critical, 0 high, 0 moderate, 1 low, 1 unknown\)\. Report only: nothing gates a deploy on it\.$/);
    expect(run.out.join("\n")).toContain("OS packages: not reported");
    const rows = run.out.filter((line) => /^GHSA-/.test(line));
    expect(rows.map((line) => line.split(/\s+/)[0])).toEqual(["GHSA-crit", "GHSA-low", "GHSA-none"]);
    expect(rows[0]).toMatch(/CRITICAL\s+lodash\s+4\.17\.0\s+4\.17\.21$/);
    const batch = sent.find((item) => item.url.endsWith("/v1/querybatch"))!;
    expect(batch.url.startsWith("https://api.osv.dev/")).toBe(true);
    expect(batch.body).toEqual({ queries: [{ package: { name: "left-pad", ecosystem: "npm" }, version: "1.0.0" }, { package: { name: "safe-lib", ecosystem: "npm" }, version: "2.0.0" },
      { package: { name: "lodash", ecosystem: "npm" }, version: "4.17.0" }] });
    expect(JSON.stringify(sent)).not.toContain(root);
  });

  it("VULNS-LOCAL-REPORT --json prints the omega-vulns/1 document with the osv.dev mirror and no OS section", async () => {
    const run = capture();
    expect(await deployCommand(["vulnerabilities", ...flags(), "--json"], run.io)).toBe(0);
    const report = JSON.parse(run.out.join("\n"));
    expect(report).toMatchObject({ deployment: { name: NAME }, revision: 2, severity: null, format: "omega-vulns/1", os: null,
      mirror: { ageDays: 0, stale: false }, scanned: { runtime: 2, project: 1, unparsed: 0 } });
    expect(report.mirror.source).toContain("osv.dev");
    expect(report.findings.map((item: { id: string; layer: string; fixed: string | null }) => [item.id, item.layer, item.fixed])).toEqual([
      ["GHSA-crit", "project", "4.17.21"], ["GHSA-low", "runtime", "1.0.1"], ["GHSA-none", "project", null]]);
  });

  it("VULNS-LOCAL-SEVERITY keeps findings at or above the minimum, as the remote command does", async () => {
    const run = capture();
    expect(await deployCommand(["vulnerabilities", ...flags(), "--severity", "high"], run.io)).toBe(0);
    expect(run.out[0]).toContain("1 finding at HIGH or above");
    expect(run.out.filter((line) => /^GHSA-/.test(line))).toHaveLength(1);
    const low = capture();
    expect(await deployCommand(["vulnerabilities", ...flags(), "--severity", "LOW"], low.io)).toBe(0);
    expect(low.out.filter((line) => /^GHSA-/.test(line)).map((line) => line.split(/\s+/)[0])).toEqual(["GHSA-crit", "GHSA-low"]);
  });

  it("VULNS-LOCAL-NO-SBOM exits 1 without any lookup when the revision has no recorded SBOM or the deployment does not exist", async () => {
    record(false);
    const run = capture();
    expect(await deployCommand(["vulnerabilities", ...flags()], run.io)).toBe(1);
    expect(run.err.join("\n")).toContain("has no recorded SBOM");
    const missing = capture();
    expect(await deployCommand(["vulnerabilities", "--local-docker", "--project", root, "--name", "other"], missing.io)).toBe(1);
    expect(missing.err.join("\n")).toContain("No local Docker deployment named other");
    expect(sent).toEqual([]);
  });

  it("VULNS-LOCAL-EXIT-CODES: a bad --severity is a usage error (2) before any lookup; findings still exit 0; an unreachable osv.dev exits 1 naming what was not sent", async () => {
    const bad = capture();
    expect(await deployCommand(["vulnerabilities", ...flags(), "--severity", "bad"], bad.io)).toBe(2);
    expect(sent).toEqual([]);
    const found = capture();
    expect(await deployCommand(["vulnerabilities", ...flags()], found.io)).toBe(0);
    vi.mocked(globalThis.fetch).mockRejectedValue(new Error("offline"));
    const down = capture();
    expect(await deployCommand(["vulnerabilities", ...flags()], down.io)).toBe(1);
    expect(down.err.join("\n")).toMatch(/osv\.dev/);
  });

  it("VULNS-LOCAL-BATCHES sends at most 1000 packages per request", async () => {
    const big = { ...DOC, runtime: Array.from({ length: 1500 }, (_x, i) => ({ name: `p${i}`, version: "1.0.0", license: null, source: NPMJS })), project: [] };
    const text = `${JSON.stringify(big)}\n`;
    writeFileSync(path.join(directory, "sbom-r2.json"), text);
    const file = JSON.parse(readFileSync(path.join(directory, "deployment.json"), "utf8"));
    file.revisions[1].sbom = { file: path.join(directory, "sbom-r2.json"), sha256: sha(text), runtimePackages: 1500, projectPackages: 0 };
    writeFileSync(path.join(directory, "deployment.json"), JSON.stringify(file));
    const run = capture();
    expect(await deployCommand(["vulnerabilities", ...flags()], run.io)).toBe(0);
    const batches = sent.filter((item) => item.url.endsWith("/v1/querybatch")).map((item) => (item.body as { queries: unknown[] }).queries.length);
    expect(batches).toEqual([1000, 500]);
  });
});

// The lookup's hygiene: an https-only mirror, --offline sends nothing, the help names what leaves the machine, advisory ids are
// checked, control text in answers is removed, and the request body carries only name, ecosystem and version.
describe("omega deploy vulnerabilities --local-docker: lookup hygiene", () => {
  it("VULNS-OFFLINE-NO-NETWORK: --offline makes no request and lists every package as not checked (offline)", async () => {
    const run = capture();
    expect(await deployCommand(["vulnerabilities", ...flags(), "--offline"], run.io)).toBe(0);
    expect(sent).toEqual([]);
    expect(run.out.join("\n")).toContain("Not checked (offline): 3 packages; nothing was sent.");
    const json = capture();
    expect(await deployCommand(["vulnerabilities", ...flags(), "--offline", "--json"], json.io)).toBe(0);
    expect(sent).toEqual([]);
    expect(JSON.parse(json.out.join("\n"))).toMatchObject({ findings: [], notChecked: { offline: 3 } });
  });

  it("VULNS-MIRROR-URL-HTTPS-ONLY: --osv-url sends to that https base; http, credentials, query, fragment and non-URLs are usage errors before any request", async () => {
    const run = capture();
    expect(await deployCommand(["vulnerabilities", ...flags(), "--osv-url", "https://osv.mirror.example/api/"], run.io)).toBe(0);
    expect(sent.length).toBeGreaterThan(0);
    expect(sent.every((item) => item.url.startsWith("https://osv.mirror.example/api/v1/"))).toBe(true);
    for (const bad of ["http://osv.mirror.example", "https://user:secret@osv.mirror.example", "https://osv.mirror.example/?key=1", "https://osv.mirror.example/#x", "ftp://osv.mirror.example", "osv.mirror.example"]) {
      sent = [];
      const refused = capture();
      expect(await deployCommand(["vulnerabilities", ...flags(), "--osv-url", bad], refused.io)).toBe(2);
      expect(sent).toEqual([]);
      expect(refused.err.join("\n")).not.toContain("secret");
    }
  });

  it("VULNS-HELP-NAMES-EGRESS: help names what is sent and where, and both opt-outs", () => {
    const help = deployHelp();
    expect(help).toContain("package NAMES and VERSIONS are sent to");
    expect(help).toContain("api.osv.dev");
    expect(help).toMatch(/--offline/);
    expect(help).toMatch(/--osv-url <https-url>/);
  });

  it("VULNS-ID-CHARSET: an advisory id outside the OSV charset is never put in a request path", async () => {
    vi.mocked(globalThis.fetch).mockImplementation(async (input, init) => {
      const url = String(input);
      sent.push({ url, body: init?.body === undefined ? null : JSON.parse(String(init.body)) });
      if (url.endsWith("/v1/querybatch")) return new Response(JSON.stringify({ results: [{ vulns: [{ id: "../../admin?x=1" }] }, { vulns: [] }, { vulns: [{ id: "GHSA-crit" }] }] }));
      const advisory = ADVISORIES[url.split("/v1/vulns/")[1]!];
      return new Response(JSON.stringify(advisory ?? {}));
    });
    const run = capture();
    expect(await deployCommand(["vulnerabilities", ...flags()], run.io)).toBe(1);
    expect(sent.some((item) => item.url.includes("admin"))).toBe(false);
    expect(run.err.join("\n")).toContain("invalid advisory id");
  });

  it("VULNS-REPLY-ANSI-STRIPPED: control and ANSI sequences in osv.dev reply text are removed from text and JSON output", async () => {
    const original = ADVISORIES["GHSA-low"];
    onTestFinished(() => { ADVISORIES["GHSA-low"] = original; });
    ADVISORIES["GHSA-low"] = { id: "GHSA-low", aliases: ["CVE-\u001b[2J1"], summary: "\u001b[31mred\u001b[0m \u001b]0;title\u0007leak\u0085", database_specific: { severity: "LOW" },
      affected: [{ package: { name: "left-pad", ecosystem: "npm" }, ranges: [{ type: "SEMVER", events: [{ introduced: "0" }, { fixed: "\u001b[1m1.0.1\u001b[0m" }] }] }] };
    const run = capture();
    expect(await deployCommand(["vulnerabilities", ...flags()], run.io)).toBe(0);
    const row = run.out.find((line) => line.startsWith("GHSA-low"))!;
    expect(row).toMatch(/1\.0\.1$/);
    const json = capture();
    expect(await deployCommand(["vulnerabilities", ...flags(), "--json"], json.io)).toBe(0);
    const finding = JSON.parse(json.out.join("\n")).findings.find((item: { id: string }) => item.id === "GHSA-low");
    expect(finding).toMatchObject({ summary: "red leak", fixed: "1.0.1", aliases: ["CVE-1"] });
    for (const text of [...run.out, ...json.out]) expect(text).not.toMatch(/\u001b|\[31m|\[0m|\]0;title/u);
  });

  it("VULNS-BODY-AND-TLS: each query is only {package: {name, ecosystem}, version}; fetch gets no TLS override", async () => {
    const calls: RequestInit[] = [];
    const real = vi.mocked(globalThis.fetch).getMockImplementation()!;
    vi.mocked(globalThis.fetch).mockImplementation(async (input, init) => { calls.push(init ?? {}); return real(input, init); });
    const run = capture();
    expect(await deployCommand(["vulnerabilities", ...flags()], run.io)).toBe(0);
    const batch = sent.find((item) => item.url.endsWith("/v1/querybatch"))!.body as { queries: Record<string, unknown>[] };
    expect(Object.keys(batch)).toEqual(["queries"]);
    for (const query of batch.queries) {
      expect(Object.keys(query).sort()).toEqual(["package", "version"]);
      expect(Object.keys(query.package as object).sort()).toEqual(["ecosystem", "name"]);
    }
    for (const init of calls) for (const key of ["dispatcher", "agent", "rejectUnauthorized"]) expect(Object.hasOwn(init, key)).toBe(false);
    const sources = [readFileSync(new URL("./deploy-local-vulns.ts", import.meta.url), "utf8"),
      readFileSync(new URL("../../agent-server/src/deploy/local-docker-vulns.ts", import.meta.url), "utf8")].join("\n");
    expect(sources).not.toMatch(/rejectUnauthorized|NODE_TLS_REJECT_UNAUTHORIZED|insecure/u);
  });
});

// Only a package that is provably public leaves this machine.
describe("omega deploy vulnerabilities --local-docker: only provably public packages are sent", () => {
  type Item = { name: string; version: string; license: null; source?: string | null };
  const item = (name: string, source?: string | null): Item => ({ name, version: "1.0.0", license: null, ...(source === undefined ? {} : { source }) });
  function useSbom(runtime: Item[], project: Item[] = []) {
    const text = `${JSON.stringify({ ...DOC, runtime, project })}\n`;
    writeFileSync(path.join(directory, "sbom-r2.json"), text);
    const file = JSON.parse(readFileSync(path.join(directory, "deployment.json"), "utf8"));
    file.revisions[1].sbom = { file: path.join(directory, "sbom-r2.json"), sha256: sha(text), runtimePackages: runtime.length, projectPackages: project.length };
    writeFileSync(path.join(directory, "deployment.json"), JSON.stringify(file));
  }
  const npmrc = (text: string) => writeFileSync(path.join(root, ".npmrc"), text);
  const sentNames = () => sent.filter((entry) => entry.url.endsWith("/v1/querybatch")).flatMap((entry) => (entry.body as { queries: { package: { name: string } }[] }).queries.map((query) => query.package.name));

  it("VULNS-PRIVATE-SOURCE-NOT-SENT: file, link, git, github, workspace and other-registry packages are listed, never sent", async () => {
    useSbom([item("pub", NPMJS), item("a", "file"), item("b", "link"), item("c", "git"), item("d", "github"), item("w", "workspace"), item("o", "npm.corp.example"), item("r", "registry")]);
    const run = capture();
    expect(await deployCommand(["vulnerabilities", ...flags()], run.io)).toBe(0);
    expect(sentNames()).toEqual(["pub", "r"]);
    const text = run.out.join("\n");
    expect(text).toContain("Not checked (private or unknown source): 6 packages");
    for (const name of ["a@1.0.0", "b@1.0.0", "c@1.0.0", "d@1.0.0", "w@1.0.0", "o@1.0.0"]) expect(text).toContain(name);
    sent = [];
    npmrc("registry=https://npm.corp.example/\n//npm.corp.example/:_authToken=T0KEN\n");
    expect(await deployCommand(["vulnerabilities", ...flags()], capture().io)).toBe(0);
    expect(sentNames()).toEqual(["pub"]);
  });

  it("VULNS-SCOPED-WITH-NPMJS-AUTH-NOT-SENT: with auth for registry.npmjs.org a scoped package is possibly private; an unscoped one is still sent", async () => {
    useSbom([item("@acme/x", NPMJS), item("plain", NPMJS)]);
    const open = capture();
    expect(await deployCommand(["vulnerabilities", ...flags()], open.io)).toBe(0);
    expect(sentNames()).toEqual(["@acme/x", "plain"]);
    sent = [];
    npmrc("//registry.npmjs.org/:_authToken=T0KEN\n");
    const run = capture();
    expect(await deployCommand(["vulnerabilities", ...flags()], run.io)).toBe(0);
    expect(sentNames()).toEqual(["plain"]);
    expect(run.out.join("\n")).toContain("Not checked (possibly private): 1 package");
    expect(run.out.join("\n")).toContain("@acme/x@1.0.0");
    sent = [];
    npmrc("_authToken=T0KEN\n");
    expect(await deployCommand(["vulnerabilities", ...flags()], capture().io)).toBe(0);
    expect(sentNames()).toEqual(["plain"]);
  });

  it("VULNS-SCOPE-ON-AUTH-REGISTRY-NOT-SENT: a scope assigned to an authenticated registry is not sent, whatever source the SBOM recorded", async () => {
    useSbom([item("@acme/x", "registry"), item("@acme/y", NPMJS), item("z", NPMJS)]);
    npmrc("@acme:registry=https://npm.corp.example/\n//npm.corp.example/:_authToken=T0KEN\n");
    const run = capture();
    expect(await deployCommand(["vulnerabilities", ...flags()], run.io)).toBe(0);
    expect(sentNames()).toEqual(["z"]);
    expect(run.out.join("\n")).toContain("@acme/x@1.0.0");
    expect(run.out.join("\n")).toContain("@acme/y@1.0.0");
  });

  it("VULNS-UNKNOWN-SOURCE-NOT-SENT: in a mixed SBOM each package with no readable source is unknown on its own", async () => {
    useSbom([item("known", NPMJS), item("nullsrc", null), item("missing")]);
    const run = capture();
    expect(await deployCommand(["vulnerabilities", ...flags()], run.io)).toBe(0);
    expect(sentNames()).toEqual(["known"]);
    expect(run.out.join("\n")).toContain("Not checked (private or unknown source): 2 packages");
    expect(run.out.join("\n")).not.toContain("source not recorded");
  });

  it("VULNS-OLD-SBOM-NOTHING-SENT-DISTINCT-EXIT: an SBOM with no recorded sources sends nothing, names the fix, and exits 3", async () => {
    useSbom([item("a"), item("b")], [item("c")]);
    const run = capture();
    expect(await deployCommand(["vulnerabilities", ...flags()], run.io)).toBe(3);
    expect(sent).toEqual([]);
    const text = [...run.out, ...run.err].join("\n");
    expect(text).toContain("Not checked (source not recorded; redeploy to record it): 3 packages");
    expect(text).toContain("redeploy");
    const json = capture();
    expect(await deployCommand(["vulnerabilities", ...flags(), "--json"], json.io)).toBe(3);
    expect(JSON.parse(json.out.join("\n")).notChecked.sourceNotRecorded).toHaveLength(3);
    expect(sent).toEqual([]);
  });

  it("VULNS-NPMRC-TOKEN-NEVER-PRINTED: no token value from .npmrc appears in any output, error or request", async () => {
    useSbom([item("@acme/x", NPMJS), item("plain", NPMJS)]);
    npmrc("//registry.npmjs.org/:_authToken=TOKEN-ONE\n_auth=TOKEN-TWO\n//npm.corp.example/:_password=TOKEN-THREE\n@acme:registry=https://bob:TOKEN-FOUR@npm.corp.example/\n");
    const run = capture(), json = capture();
    await deployCommand(["vulnerabilities", ...flags()], run.io);
    await deployCommand(["vulnerabilities", ...flags(), "--json"], json.io);
    const everything = JSON.stringify([run.out, run.err, json.out, json.err, sent]);
    for (const token of ["TOKEN-ONE", "TOKEN-TWO", "TOKEN-THREE", "TOKEN-FOUR"]) expect(everything).not.toContain(token);
  });
  // Auth for a private scope often lives in the user's npm config or a token variable, not the project's .npmrc.
  const withEnv = (env: Record<string, string>) => { const run = capture(); return { ...run, io: { ...run.io, env } }; };
  const userFile = (text: string) => { const home = mkdtempSync(path.join(realpathSync(tmpdir()), "omega-npm-user-")); onTestFinished(() => rmSync(home, { recursive: true, force: true }));
    writeFileSync(path.join(home, ".npmrc"), text); return home; };

  it("VULNS-USER-NPMRC-AUTH-NOT-SENT: with no project .npmrc, npmjs auth in the user's npmrc ($NPM_CONFIG_USERCONFIG or $HOME/.npmrc) keeps a scoped package unsent", async () => {
    useSbom([item("@acme/x", NPMJS), item("plain", NPMJS)]);
    const home = userFile("//registry.npmjs.org/:_authToken=USER-T0KEN\n");
    for (const env of [{ NPM_CONFIG_USERCONFIG: path.join(home, ".npmrc") }, { npm_config_userconfig: path.join(home, ".npmrc") }, { HOME: home }]) {
      sent = [];
      const run = withEnv(env);
      expect(await deployCommand(["vulnerabilities", ...flags()], run.io)).toBe(0);
      expect(sentNames()).toEqual(["plain"]);
      expect(run.out.join("\n")).toContain("Not checked (possibly private): 1 package");
      expect([...run.out, ...run.err, JSON.stringify(sent)].join("\n")).not.toContain("USER-T0KEN");
    }
  });

  it("VULNS-TOKEN-ENV-NOT-SENT: a token variable (NPM_TOKEN, NODE_AUTH_TOKEN, an npm_config_ auth key) keeps a scoped package unsent, and its value is never used", async () => {
    useSbom([item("@acme/x", NPMJS), item("plain", NPMJS)]);
    for (const env of [{ NPM_TOKEN: "ENV-T0KEN" }, { NODE_AUTH_TOKEN: "ENV-T0KEN" }, { "npm_config_//registry.npmjs.org/:_authToken": "ENV-T0KEN" }, { npm_config__auth: "ENV-T0KEN" }]) {
      sent = [];
      const run = withEnv(env);
      expect(await deployCommand(["vulnerabilities", ...flags()], run.io)).toBe(0);
      expect(sentNames()).toEqual(["plain"]);
      expect([...run.out, ...run.err, JSON.stringify(sent)].join("\n")).not.toContain("ENV-T0KEN");
    }
  });

  it("VULNS-USER-NPMRC-UNREADABLE-IS-AUTH: a user npmrc that exists but cannot be read counts as auth (fail closed)", async () => {
    useSbom([item("@acme/x", NPMJS), item("plain", NPMJS)]);
    const home = userFile("");
    rmSync(path.join(home, ".npmrc")); mkdirSync(path.join(home, ".npmrc"));
    const run = withEnv({ HOME: home });
    expect(await deployCommand(["vulnerabilities", ...flags()], run.io)).toBe(0);
    expect(sentNames()).toEqual(["plain"]);
  });

  it("VULNS-NO-USER-CONFIG-SENDS-PUBLIC: with no user npmrc and no token variable, a public scoped package is sent (no blanket refusal)", async () => {
    useSbom([item("@acme/x", NPMJS), item("plain", NPMJS)]);
    const run = withEnv({ HOME: userFile("registry=https://registry.npmjs.org/\n") });
    expect(await deployCommand(["vulnerabilities", ...flags()], run.io)).toBe(0);
    expect(sentNames()).toEqual(["@acme/x", "plain"]);
  });
});
