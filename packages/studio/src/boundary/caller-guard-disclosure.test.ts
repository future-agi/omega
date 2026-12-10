// C-WORDING (part-c controls/11; D2 PART-D2-WORDING; REQUIRED-DISCLOSURE-r2; FISEC L04; MAIN L04_L06; ledger L03,
// L04, L08, L09). The shipped notice comes from ONE production constant equal to REQUIRED-DISCLOSURE-r2
// requiredVerbatim; the qualified claim carries every scope qualification together. This is a local wording
// invariant, not public-site coverage (claim/guide/site inventory stays UNKNOWN) and never a prevention PASS.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { STUDIO_BOUNDARY_CLAIM, STUDIO_BOUNDARY_DISCLOSURE, STUDIO_BOUNDARY_RESIDUALS } from "../worker/entries.js";

// Frozen oracles. REQUIRED is the shorter required notice (main and fi-security, 11-22, replacing REQUIRED-DISCLOSURE-r2). The rest are the
// D2 PART-D2-WORDING claim parts (sha256 ba77031a...), ledger L09 C1+ and FISEC L04 disclosureAddition, verbatim.
// They are expected values, not a second production source of the notice.
const REQUIRED: string = "Studio runs your project's code with your user account's files, network and environment (including model API keys); it removes only Omega's own platform credentials. It is not a sandbox; open only projects you trust.";
const SCOPE: string = "For supported protected-worker profiles, Studio-initiated import/require loads, including static/dynamic imports, createRequire, package conditions, transitive user/core dependencies, entries and companions, are mediated by a bootstrap-installed broker. The broker admits by canonical final location in the parent-admitted project root or CLI-realpath-derived installed Omega runtime directory, or as a node: builtin, and returns exactly the verified source bytes for file loads. Independent guards remain.";
const C1_PLUS: string = "The claim states that admission is BY LOCATION, not content: a file written into the project root at runtime and then imported is admitted; that residual is named under FIX-RUNTIME-BOUNDARY-2; the static sink rule still FAILs model/HTTP-origin import arguments.";
const BOOTSTRAP: string = "The admission claim applies only while the installed Omega runtime is not modified during the session. The builtins-only worker-main bootstrap installs the broker and hook freeze before importing worker-runtime and any project/config module. Bootstrap race/closure is UNKNOWN; FS-02 and INFOFLOW-r1-002 remain disclosed residuals. Optional manifest-hash comparison detects accidents, not attestation or concurrent mutation.";
const WORKER_PRELOAD: string = "The protected worker never evaluates a preload: initial fork, restart and session env updates refuse executable startup options. The omega dev CLI checks its own process.execArgv and NODE_OPTIONS before starting the server or any worker, and refuses with a typed option-naming error. A preload injected by the user launcher into the CLI Node process itself runs BEFORE Studio can refuse it; this CLI-side evaluation is disclosed, not covered by the worker-only no-preload promise.";
const SAFETY_NET: string = "The omega dev startup self-check is a safety net, not a boundary: a preload injected by the launcher runs first and can rewrite process.env or execArgv or patch the check. Studio's guarantees assume the omega process itself runs no injected code.";
const HOOKS: string = "Where enforceable hook freeze is unavailable, the qualified admission claim holds until user code registers a hook; a run where that happens is marked BOUNDARY_YIELDED. Detection marks it before the next Studio load and revokes protected success. A user hook can affect later Studio-initiated loads under the permitted main_C5 residual; unknown profiles are refused. Disclosure is never a passing prevention test.";
const USER_ACTIONS: string = "Already-admitted user code may use vm, eval, new Function, create native worker threads, spawn child processes and register hooks; these actions are outside the narrowed claim under FIX-RUNTIME-BOUNDARY-2. Studio-initiated thread helpers are refused before evaluation; functional support is a separate protected-process route, not an admitted-thread guarantee.";
const FD: string = "FD hygiene is UNPROVEN until C-FD passes on E2B for exact production bytes/runtime: fresh fd0-2 pipes, fd3 IPC and optional sole J06 fd4. File/socket reachability is NOT MET under FIX-RUNTIME-BOUNDARY-2; no operator socket authority beyond J06 is supplied.";
const PARTS: readonly string[] = [SCOPE, C1_PLUS, BOOTSTRAP, WORKER_PRELOAD, SAFETY_NET, HOOKS, USER_ACTIONS, REQUIRED, FD];
const RN03_5: string = "only while the installed Omega runtime is not modified during the session";
const HOOK_QUALIFICATION: string = "until user code registers a hook; a run where that happens is marked BOUNDARY_YIELDED";
// Assembled so this test file is not itself an occurrence of a prohibited phrase.
const NEVER: readonly string[] = [["isolation", "of user code"], ["untrusted", "code"], ["all code", "is admitted"], ["env", "allow" + "list"]]
  .map((words: string[]): string => words.join(" "));
const SANDBOX: string = "sand" + "box";
const ALLOW_LIST: string = "allow" + "list";

function occurrences(text: string, needle: string): number {
  return text.split(needle).length - 1;
}

function assertNotice(actual: string): void {
  expect(actual).toBe(REQUIRED);
}

function assertQualifiedClaim(actual: string): void {
  assertNotice(STUDIO_BOUNDARY_DISCLOSURE);
  for (const part of PARTS) expect(actual).toContain(part);
  expect(occurrences(actual, REQUIRED)).toBe(1);
  expect(actual).toContain(RN03_5);
  expect(actual).toContain(HOOK_QUALIFICATION);
  for (const residual of ["FIX-RUNTIME-BOUNDARY-2", "FS-02", "INFOFLOW-r1-002", "main_C5", "BOUNDARY_YIELDED"]) expect(actual).toContain(residual);
  // MAIN L04_L06: the launcher-injected preload runs before Studio can refuse it.
  expect(actual).toContain("runs BEFORE Studio can refuse it");
  // The word appears only inside the required notice; the worker env is never called an allow-list.
  expect(occurrences(actual.toLowerCase(), SANDBOX)).toBe(1);
  expect(actual.toLowerCase()).not.toContain(ALLOW_LIST);
  for (const wide of NEVER) expect(actual.toLowerCase()).not.toContain(wide.toLowerCase());
}

describe("C-WORDING: the shipped disclosure and the qualified claim (local wording, not public-site coverage)", () => {
  it("C-WORDING the shipped notice equals REQUIRED-DISCLOSURE-r2 requiredVerbatim from one production constant", () => {
    assertNotice(STUDIO_BOUNDARY_DISCLOSURE);
    expect(occurrences(STUDIO_BOUNDARY_CLAIM, STUDIO_BOUNDARY_DISCLOSURE)).toBe(1);
  });

  it("C-WORDING the claim carries scope, C1+, RN03-5, worker-only preload, L04 safety net, L08 hooks, user actions and FD together", () => {
    assertQualifiedClaim(STUDIO_BOUNDARY_CLAIM);
  });

  it("C-WORDING the same oracle rejects a stale wide notice and every removed qualification", () => {
    const stale: string = "Studio prevents every user-code side effect.";
    expect(() => assertNotice(stale)).toThrow();
    expect(() => assertQualifiedClaim(stale)).toThrow();
    for (const part of PARTS) expect(() => assertQualifiedClaim(STUDIO_BOUNDARY_CLAIM.replace(part, ""))).toThrow();
    expect(() => assertQualifiedClaim(STUDIO_BOUNDARY_CLAIM.replaceAll("FIX-RUNTIME-BOUNDARY-2", ""))).toThrow();
    expect(() => assertQualifiedClaim(`${STUDIO_BOUNDARY_CLAIM} Studio runs code in a ${SANDBOX}.`)).toThrow();
    expect(() => assertQualifiedClaim(`${STUDIO_BOUNDARY_CLAIM} The worker env is an ${ALLOW_LIST}.`)).toThrow();
  });

  it("C-WORDING one source constant: only entries.ts spells the notice; the private load path emits that constant", () => {
    const read = (relative: string): string => readFileSync(new URL(relative, import.meta.url), "utf8");
    const entries: string = read("../worker/entries.ts");
    const privateEntries: string = read("../worker/protected-entries.ts");
    const loader: string = read("./protected-project-loader.ts");
    const publicLoader: string = read("../project/entry-loader.ts");
    expect(occurrences(entries, REQUIRED)).toBe(1);
    expect(occurrences(entries.toLowerCase(), SANDBOX)).toBe(1);
    for (const text of [privateEntries, loader, publicLoader]) {
      expect(text).not.toContain("It is not a");
      expect(text.toLowerCase()).not.toContain(SANDBOX);
      expect(text.toLowerCase()).not.toContain(ALLOW_LIST);
    }
    // Shipped, not an unused export a bundle could discard: the protected load path writes the constant itself.
    expect(privateEntries).toMatch(/process\.stderr\.write\(`\$\{STUDIO_BOUNDARY_DISCLOSURE\}\\n`\)/);
    // The claim is DO_NOT_PUBLISH_AS_ACHIEVED (D2 publicationBlock): no production path emits it.
    expect(privateEntries).not.toContain("STUDIO_BOUNDARY_CLAIM");
  });

  it("C-WORDING native behavior and hook interference are labelled residuals, never prevention evidence", () => {
    expect(STUDIO_BOUNDARY_RESIDUALS).toMatchObject({
      owner: "FIX-RUNTIME-BOUNDARY-2",
      classification: "RESIDUAL_DISCLOSURE",
      prevention: "NOT_CLAIMED",
      fileSocketReachability: "NOT_MET",
      bootstrapRaceClosure: "UNKNOWN",
      nativeThread: { initiator: "packages/studio/src/boundary/fixtures/user-thread-factory.mjs", line: 4 },
      hooks: { owner: "main_C5", mayAffectLaterStudioLoads: true, yielded: "BOUNDARY_YIELDED" }
    });
    expect(STUDIO_BOUNDARY_RESIDUALS.nativeThread.sha256).toBe("9d75cf809d2bca3befeef060e0838d99bea676916423b261b3e7855f747d1a21");
    expect(Object.isFrozen(STUDIO_BOUNDARY_RESIDUALS)).toBe(true);
  });
});
