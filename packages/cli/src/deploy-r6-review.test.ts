// Round 6 review findings, RED first. (3) `omega deploy status --local-docker` adds its env-set note to the Settings row only when the
// revision's envSetSettings passes the deployer's own rules (agent-server revisionEnvSetSettings: an own array of unique strings, each a
// NAME and a key of the revision's recorded settings); a field the deployer would refuse shows today's text with no note. (4) The Last
// run annotation never names the last run's own revision as having skipped it (a rollback back to the revision that ran the command).
// The status reader is a mock, as in deploy-r6-settings.test.ts; the release lines are built from records, as in deploy-r6-release.test.ts.
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LocalReleaseLog } from "@omega/agent-server";
import { deployCommand } from "./deploy-command.js";
import { releaseStatusLines } from "./deploy-release.js";

const local = vi.hoisted(() => ({ status: vi.fn(), owned: vi.fn() }));
vi.mock("@omega/agent-server", async () => {
  const actual = await vi.importActual<typeof import("@omega/agent-server")>("@omega/agent-server");
  return { ...actual, localDockerStatus: local.status, localDeploymentOwnedHere: local.owned };
});

const NAME = "sample";
const URL_ = "http://127.0.0.1:43123";
let root: string;
/** Round 9: the Settings row ends with the read that prints the values (the row itself holds names only). */
const values = () => `values: omega deploy env list --local-docker --project ${root} --name ${NAME}`;
function capture() {
  const out: string[] = [], err: string[] = [];
  return { out, err, io: { print: (text: string) => { out.push(text); }, printError: (text: string) => { err.push(text); }, env: {} } };
}
function statusOf(revision: Record<string, unknown>) {
  return { record: { schema: "omega-local-deployment/1", name: NAME, prefix: "omega-deploy", port: 43123, volume: "v", studio: false, current: 4,
    revisions: [{ revision: 4, status: "live", image: "i4", container: "omega-deploy-sample-r4", createdAt: "2026-11-01T00:00:00Z",
      bundleSha256: "b".repeat(64), contentSha256: "c".repeat(64), ...revision }] },
    container: "omega-deploy-sample-r4", state: "running", url: URL_, health: { status: 200, body: { status: "ok" } }, runtime: null };
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-r6-review-cli-")));
  for (const mock of Object.values(local)) mock.mockReset();
  local.owned.mockResolvedValue(true);
});
afterEach(() => { vi.restoreAllMocks(); rmSync(root, { recursive: true, force: true }); });

describe("review (3): status trusts envSetSettings only when the deployer would", () => {
  const settingsRow = async (revision: Record<string, unknown>) => {
    local.status.mockResolvedValue(statusOf(revision));
    const out = capture();
    await deployCommand(["status", "--local-docker", "--project", root, "--name", NAME], out.io);
    return out.out.filter((line) => line.startsWith("  Settings"));
  };
  const environment = { env: { A: "1", FEATURE: "on" }, secrets: [] };

  it("a valid field keeps the note's wording", async () => {
    expect(await settingsRow({ environment, envSetSettings: ["FEATURE"] }))
      .toEqual([`  Settings   A, FEATURE (FEATURE set with env set; the next deploy keeps it, --reset-settings drops it; ${values()})`]);
    expect(await settingsRow({ environment, envSetSettings: ["A", "FEATURE"] }))
      .toEqual([`  Settings   A, FEATURE (set with env set; the next deploy keeps them, --reset-settings drops them; ${values()})`]);
  });

  it("duplicates, a name not among the settings, a non-string or a non-NAME: today's text, no note", async () => {
    for (const envSetSettings of [["FEATURE", "FEATURE"], ["FEATURE", "GONE"], ["FEATURE", 7], ["FEATURE", "bad name"], ["FEATURE", null]]) {
      expect(await settingsRow({ environment, envSetSettings }), JSON.stringify(envSetSettings)).toEqual([`  Settings   A, FEATURE (${values()})`]);
    }
  });

  it("an inherited or getter field gives no note", async () => {
    const inherited = Object.assign(Object.create({ envSetSettings: ["FEATURE"] }), { environment });
    local.status.mockResolvedValue({ ...statusOf({}), record: { ...statusOf({}).record, revisions: [Object.assign(inherited, statusOf({}).record.revisions[0], { environment })] } });
    const out = capture();
    await deployCommand(["status", "--local-docker", "--project", root, "--name", NAME], out.io);
    expect(out.out.filter((line) => line.startsWith("  Settings"))).toEqual([`  Settings   A, FEATURE (${values()})`]);
    const getter = { ...statusOf({}).record.revisions[0], environment };
    Object.defineProperty(getter, "envSetSettings", { get: () => ["FEATURE"], enumerable: true });
    local.status.mockResolvedValue({ ...statusOf({}), record: { ...statusOf({}).record, revisions: [getter] } });
    const again = capture();
    await deployCommand(["status", "--local-docker", "--project", root, "--name", NAME], again.io);
    expect(again.out.filter((line) => line.startsWith("  Settings"))).toEqual([`  Settings   A, FEATURE (${values()})`]);
  });
});

describe("review (4): the Last run annotation leaves out the last run's own revision", () => {
  const COMMAND = "node scripts/migrate.mjs";
  const revision = (n: number, extra: Record<string, unknown> = {}) => ({ revision: n, image: `omega-deploy-ux:r${n}`, container: `c${n}`, createdAt: `2026-11-25T10:0${n}:00.000Z`,
    status: "replaced", bundleSha256: "b".repeat(64), contentSha256: "c".repeat(64), ...extra });
  const run = (n: number, at: string): LocalReleaseLog => ({ revision: n, exitCode: 0, timedOut: false, at, lines: [], seconds: 1.2, timeoutS: 100 });
  const recordOf = (revisions: object[], current: number) => ({ schema: "omega-local-deployment/1", name: "ux", current, revisions,
    release: { command: COMMAND, timeoutS: 100, recordedAt: "2026-11-25T10:02:00.000Z" } });
  const lastRunLine = (lines: readonly string[]) => lines.find((line) => line.trimStart().startsWith("Last run"));

  it("last run r3, env set --skip-release-command as r4, then a rollback to r3: only r4 is named", () => {
    const record = recordOf([revision(1), revision(2), revision(3, { rolledBackAt: "2026-11-25T11:00:00.000Z", status: "live" }),
      revision(4, { change: "env", imageOf: 3 })], 3);
    expect(lastRunLine(releaseStatusLines(record, "ux", () => run(3, "2026-11-25T10:03:30.000Z"))))
      .toBe("    Last run  r3: exit 0 in 1.2 s (r4 skipped: --skip-release-command)");
  });

  it("a rollback to an older revision after the run is still named", () => {
    const record = recordOf([revision(1), revision(2, { rolledBackAt: "2026-11-25T11:00:00.000Z", status: "live" }), revision(3), revision(4, { change: "env", imageOf: 3 })], 2);
    expect(lastRunLine(releaseStatusLines(record, "ux", () => run(3, "2026-11-25T10:03:30.000Z"))))
      .toBe("    Last run  r3: exit 0 in 1.2 s (r4 skipped: --skip-release-command; r2 skipped: rollback)");
  });
});
