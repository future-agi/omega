// local-revision-mac.ts: an older signed entry for a REUSED revision number must not verify once a newer entry for that number was
// signed. The record lives in the project, so whoever controls the project can put back any entry this machine ever signed (a copy of an
// older deployment.json, a clone's history): the MAC alone vouches only that this machine signed the entry once, not that it is the
// entry this machine last wrote for that revision. What says "last" has to live outside the project, under the Omega home beside
// local-deploy.key (the record's own `generation` is project-controlled and replays with it). Every case here runs against a temporary
// Omega home (OMEGA_HOME, no OMEGA_LOCAL_DEPLOY_KEY in the environment passed in), so nothing touches ~/.omega. No Docker.
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LocalRevision } from "./local-record.js";
import { revisionSecretsProven, withSecretsMac } from "./local-revision-mac.js";

const NAME = "replay-app";

let temporary: string;
let project: string;
let home: string;
beforeEach(() => {
  temporary = mkdtempSync(path.join(tmpdir(), "omega-revision-mac-replay-"));
  project = path.join(temporary, "project");
  home = path.join(temporary, "home", ".omega");
  mkdirSync(project, { recursive: true });
});
afterEach(() => { rmSync(temporary, { recursive: true, force: true }); });

/** Only the Omega home: the key file (and whatever the machine keeps beside it) lives in the temporary home. */
const env = (): Record<string, string> => ({ OMEGA_HOME: home });

function entry(revision: number, settings: Record<string, string>, overrides: Record<string, unknown> = {}): LocalRevision {
  return { revision, image: `omega-deploy-${NAME}:r${revision}`, container: `omega-deploy-${NAME}-r${revision}`, createdAt: "2026-01-01T00:00:00.000Z",
    status: "live", bundleSha256: "a".repeat(64), contentSha256: "b".repeat(64), environment: { env: settings, secrets: ["API_KEY"] }, ...overrides } as LocalRevision;
}
const sign = (value: LocalRevision, root = project, name = NAME): LocalRevision => withSecretsMac(value, root, name, undefined, env());
const proven = (value: LocalRevision, root = project, name = NAME): boolean => revisionSecretsProven({ projectRoot: root, name, revision: value, env: env() });
/** The entry as a record file round-trips it: what an attacker copies back is the JSON, not this object. */
const replayed = (value: LocalRevision): LocalRevision => JSON.parse(JSON.stringify(value)) as LocalRevision;

describe("a replayed older signed entry for a reused revision number", () => {
  it("is unproven once a newer entry for the same revision number was signed (E1 A=1, then E2 A=2, then E1 put back)", () => {
    const first = sign(entry(2, { A: "1" }));
    expect(typeof (first as { secretsMac?: unknown }).secretsMac).toBe("string");
    // E1 is this machine's entry for revision 2 while it is the last one signed for that number.
    expect(proven(first)).toBe(true);

    // A later write reuses revision number 2 (a rollback re-signs the entry, or a redeploy after teardown restarts the numbering).
    const second = sign(entry(2, { A: "2" }, { createdAt: "2026-02-01T00:00:00.000Z" }));
    expect(proven(second)).toBe(true);

    // The project's record is edited back to E1: the older entry, still carrying the MAC this machine once made, must not verify.
    expect(proven(replayed(first))).toBe(false);
    // The newer entry is still this machine's.
    expect(proven(replayed(second))).toBe(true);
  });

  it("stays unproven in a fresh process: what makes E1 older is kept on disk under the Omega home, not in memory", async () => {
    const first = replayed(sign(entry(2, { A: "1" })));
    const second = replayed(sign(entry(2, { A: "2" })));
    vi.resetModules();
    const fresh = await import("./local-revision-mac.js");
    const provenFresh = (value: LocalRevision): boolean => fresh.revisionSecretsProven({ projectRoot: project, name: NAME, revision: value, env: env() });
    expect(provenFresh(second)).toBe(true);
    expect(provenFresh(first)).toBe(false);
  });
});

describe("signing a revision does not unprove the entries of other revisions, deployments or projects", () => {
  it("another revision number of the same deployment stays proven", () => {
    const one = sign(entry(1, { A: "0" }));
    sign(entry(2, { A: "1" }));
    sign(entry(2, { A: "2" }));
    sign(entry(3, { A: "3" }));
    expect(proven(replayed(one))).toBe(true);
  });

  it("the same revision number of another deployment name or another project stays proven", () => {
    const other = path.join(temporary, "other-project");
    mkdirSync(other, { recursive: true });
    const mine = sign(entry(2, { A: "1" }));
    sign(entry(2, { A: "2" }), project, "other-app");
    sign(entry(2, { A: "3" }), other, NAME);
    expect(proven(replayed(mine))).toBe(true);
  });
});
