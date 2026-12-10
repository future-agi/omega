// Fix round 5, finding F1, end to end: a committed report (api-reports/core/harness-os-realtime-rooms.api.md),
// read verbatim as a stable root report, loses a member from a later arm of a union. The pull-request
// gate needs a major whatever note the changeset carries, and the release dry-run holds the removal to
// the deprecation window, as it does for the first arm (the control). Notes name nested members by the
// path the gate prints. Throwaway repositories (test-fixtures.mjs). (The cases were first written
// against the SDK's root report; its unions left with the managed client, and these have the same shapes.)
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { checkApiChanges } from "./check-api-changes.mjs";
import { reportKey, wasDeprecated } from "./lib/api-assessment.mjs";
import { parseChangeset } from "./lib/changesets.mjs";
import { REPO_ROOT } from "./lib/policy.mjs";
import { parseReport } from "./lib/api-report-model.mjs";
import { planRelease } from "./release-plan.mjs";
import { apiReport, changeset, commit, demoRepoFiles, demoStability, fixtureRepo, git, versionPolicy, writeFiles } from "./test-fixtures.mjs";

const REPORT = readFileSync(path.join(REPO_ROOT, "api-reports", "core", "harness-os-realtime-rooms.api.md"), "utf8");
const STABILITY = demoStability({ ".": "stable", "./lab": "experimental" });

function edit(text, before, after) {
  const at = text.indexOf(before);
  assert.ok(at !== -1 && text.indexOf(before, at + 1) === -1, `the anchor is in the committed report exactly once: ${before.slice(0, 60)}`);
  return text.slice(0, at) + after + text.slice(at + before.length);
}

// VendorRoomSignal's participant.leave arm (its third literal) loses `options?`; the control drops `input?` from the first.
const LEAVE_ARM = "} | {\n    readonly kind: \"participant.leave\";\n    readonly participantId: string;\n    readonly options?: LeaveRealtimeRoomParticipantOptions;\n} | {";
const LATER_ARM = edit(REPORT, LEAVE_ARM, LEAVE_ARM.replace("    readonly options?: LeaveRealtimeRoomParticipantOptions;\n", ""));
const FIRST_ARM = edit(REPORT, "    readonly kind: \"room.open\";\n    readonly input?: CreateRealtimeRoomInput;\n} | {", "    readonly kind: \"room.open\";\n} | {");
// Its participant.join arm (the second literal) loses its required `input`.
const JOIN_ARM = "} | {\n    readonly kind: \"participant.join\";\n    readonly input: JoinRealtimeRoomParticipantInput;\n} | {";
const JOIN = edit(REPORT, JOIN_ARM, JOIN_ARM.replace("    readonly input: JoinRealtimeRoomParticipantInput;\n", ""));
const NOTE = (item) => `\n\n<!-- api-compatible: @omega/demo#${item} - reviewed: every existing caller still compiles -->`;

function gate(t, base, change) {
  const repo = fixtureRepo(demoRepoFiles({ stability: STABILITY, rootReport: base }));
  t.after(repo.cleanup);
  git(repo.dir, "checkout", "-q", "-b", "feature");
  writeFiles(repo.dir, change);
  commit(repo.dir, "feature");
  return checkApiChanges({ root: repo.dir, base: "main" });
}

function releaseRemoving(t, released, next) {
  const repo = fixtureRepo(demoRepoFiles({ stability: STABILITY, rootReport: released }));
  t.after(repo.cleanup);
  writeFiles(repo.dir, {
    "release/version-policy.json": versionPolicy([{ version: "1.0.0", date: "2026-10-01", commit: repo.base }]),
    "api-reports/demo/index.api.md": next,
    ".changeset/c.md": changeset({ "@omega/demo": "major" }, "Breaking: a member of a stable type is removed.\n\nUpgrade: stop setting it.")
  });
  commit(repo.dir, "release candidate");
  return planRelease({ root: repo.dir, version: "2.0.0", date: "2026-10-20" });
}

const shown = (summary) => summary.findings.map((f) => `${f.change} ${f.item} ${f.bump}${f.compatible ? " waived" : ""}`);
const window = (plan) => plan.checks.find((c) => c.check === "deprecation-window");

test("a member lost from a later arm of a committed stable union is a removal no note waives", (t) => {
  const later = gate(t, REPORT, { "api-reports/demo/index.api.md": LATER_ARM, ".changeset/c.md": changeset({ "@omega/demo": "minor" }, `Changed: VendorRoomSignal.${NOTE("VendorRoomSignal")}`) });
  assert.deepEqual(shown(later), ["removed VendorRoomSignal.(3).options major"]);
  assert.match(later.problems.join("\n"), /api-compatible @omega\/demo#VendorRoomSignal matches no changed or newly required/);
  assert.match(later.problems.join("\n"), /the API changes need major, the added changesets bump only minor/);
  const join = gate(t, REPORT, { "api-reports/demo/index.api.md": JOIN, ".changeset/c.md": changeset({ "@omega/demo": "patch" }, `Fixed: signal.${NOTE("VendorRoomSignal")}`) });
  assert.deepEqual(shown(join), ["removed VendorRoomSignal.(2).input major"]);
  // The control: the first arm, which round 4 already saw.
  assert.deepEqual(shown(gate(t, REPORT, { "api-reports/demo/index.api.md": FIRST_ARM, ".changeset/c.md": changeset({ "@omega/demo": "minor" }, "Changed: VendorRoomSignal.") })), ["removed VendorRoomSignal.input major"]);
});

test("a major that removes a never-deprecated member of a later arm fails the deprecation window; one deprecated in the release passes", (t) => {
  for (const next of [LATER_ARM, JOIN, FIRST_ARM]) {
    const plan = releaseRemoving(t, REPORT, next);
    assert.equal(window(plan).result, "fail");
    assert.equal(window(plan).detail, "1 stable removals, 1 without a released deprecation");
    assert.match(plan.problems.join("\n"), /is stable and removed, but was not @deprecated in 1\.0\.0/);
  }
  const deprecated = edit(REPORT, LEAVE_ARM, LEAVE_ARM.replace("    readonly options?: LeaveRealtimeRoomParticipantOptions;\n", "    // @deprecated\n    readonly options?: LeaveRealtimeRoomParticipantOptions;\n"));
  const clean = releaseRemoving(t, deprecated, LATER_ARM);
  assert.equal(window(clean).detail, "1 stable removals, 0 without a released deprecation");
  assert.deepEqual(clean.problems, []);
});

test("notes name nested members by the path the gate prints", () => {
  const parse = (item) => parseChangeset(`---\n"@omega/demo": minor\n---\n\nChanged: x.\n\n<!-- api-compatible: @omega/demo#${item} - the member widened, so every old value still type-checks -->\n`, { file: ".changeset/x.md", knownPackages: new Set(["@omega/demo"]) });
  for (const item of ["Thing", "Thing.retries", "Thing.(2).text", "Thing.run.text", "Thing.run.(3).ok", "Thing.(run:static)", "Thing.()", "Thing.new()", "Thing.[index string]", "Headers.content-type", "Thing.#secret"]) {
    const parsed = parse(item);
    assert.deepEqual(parsed.errors, [], item);
    assert.deepEqual(parsed.compatible.map((record) => record.item), [item]);
  }
});

test("a nested member's change is waived by a note on its path, and the note on its holder matches nothing", (t) => {
  const thing = (type) => apiReport("@omega/demo", [`// @public\nexport interface Thing {\n    readonly id: string;\n    run(input: {\n        text: ${type};\n    }): Promise<string>;\n}`]);
  const widened = gate(t, thing("string"), { "api-reports/demo/index.api.md": thing("string | number"), ".changeset/c.md": changeset({ "@omega/demo": "minor" }, `Changed: run takes a number too.${NOTE("Thing.run.text")}`) });
  assert.deepEqual(shown(widened), ["changed Thing.run.text minor waived"]);
  assert.deepEqual(widened.problems, []);
  const wrong = gate(t, thing("string"), { "api-reports/demo/index.api.md": thing("string | number"), ".changeset/c.md": changeset({ "@omega/demo": "minor" }, `Changed: run takes a number too.${NOTE("Thing.run")}`) });
  assert.match(wrong.problems.join("\n"), /api-compatible @omega\/demo#Thing\.run matches no changed/);
  assert.match(wrong.problems.join("\n"), /the API changes need major/);
});

test("a deprecation is read back through a member path, and a member nested in a deprecated member is deprecated", () => {
  const report = parseReport(apiReport("@omega/demo", ["// @public\nexport type Thing = {\n    kind: \"a\";\n} | {\n    kind: \"b\";\n    // @deprecated\n    text?: string;\n};", "// @public\nexport interface Box {\n    // @deprecated\n    run(input: {\n        legacy?: string;\n    }): void;\n    open(input: {\n        mode: string;\n    }): void;\n}"]));
  const key = reportKey("@omega/demo", ".");
  const reports = new Map([[key, { package: "@omega/demo", entry: ".", report }]]);
  assert.equal(wasDeprecated(reports, key, "Thing.(2).text"), true);
  assert.equal(wasDeprecated(reports, key, "Thing.(2).kind"), false);
  assert.equal(wasDeprecated(reports, key, "Box.run.legacy"), true);
  assert.equal(wasDeprecated(reports, key, "Box.open.mode"), false);
});
