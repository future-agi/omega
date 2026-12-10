// env unset and env set --local-docker over a planted (unproven) live revision: the record lives in the project directory, so a cloned
// repository can plant one. An env unset is refused (exit 2, fixed text) before it reads or answers from the live revision's recorded
// environment, so a name the planted record does not have never exits 0 ("nothing changed"). The confirmation an env change prints
// before --yes shows the recorded release command only when the record is proven written on this machine; otherwise a fixed note.
// Nothing is mocked: the real proof runs over an unsigned record (its secrets MAC is missing, so no Docker call is made).
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { deployCommand } from "./deploy-command.js";

const NAME = "sample";
const COMMAND = "node planted-release-command.mjs --exfiltrate";
let root: string, directory: string;

function plant(release?: Record<string, unknown>) {
  writeFileSync(path.join(directory, "deployment.json"), JSON.stringify({ schema: "omega-local-deployment/1", name: NAME, prefix: "omega-deploy", port: 43123,
    volume: "omega-deploy-sample-data", studio: false, current: 2, ...(release === undefined ? {} : { release }),
    revisions: [1, 2].map((n) => ({ revision: n, status: n === 2 ? "live" : "replaced", image: `omega-deploy-sample:r${n}`, container: `omega-deploy-sample-r${n}`,
      createdAt: "2026-11-01T00:00:00Z", bundleSha256: String(n).repeat(64), contentSha256: "c".repeat(64), environment: { env: { LOG_LEVEL: "debug" }, secrets: [] } })) }));
}
function capture() {
  const out: string[] = [], err: string[] = [];
  return { out, err, all: () => [...out, ...err].join("\n"), io: { print: (line: string) => { out.push(line); }, printError: (line: string) => { err.push(line); }, env: {}, isTty: false } as never };
}
const envArgs = (verb: string, ...rest: string[]) => ["env", verb, "--local-docker", "--project", root, "--name", NAME, ...rest];

beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-env-proof-cli-")));
  directory = path.join(root, ".omega", "deploy", "local", NAME);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
});
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

describe("env --local-docker over an unproven live revision", () => {
  it("B2P12-3: env unset of a name the planted record does not have is refused (exit 2), not answered from the record (exit 0)", async () => {
    plant();
    for (const extra of [[], ["--json"]]) {
      const run = capture();
      const code = await deployCommand(envArgs("unset", "MISSING", "--yes", ...extra), run.io);
      expect(code).toBe(2);
      expect(run.all()).toContain(`An environment change of ${NAME} is refused: revision 2's record is not proven written on this machine`);
      expect(run.all()).toContain("Revision 2 keeps serving");
      expect(run.all()).not.toContain("nothing changed");
      expect(run.all()).not.toContain("notSet");
      expect(run.all()).not.toContain("LOG_LEVEL");
    }
  });

  it("B2P12-4: the confirmation does not show an unproven record's release command; it says why", async () => {
    plant({ command: COMMAND, timeoutS: 300, recordedAt: "2026-11-20T08:30:00.000Z" });
    for (const args of [envArgs("set", "A=2"), envArgs("unset", "LOG_LEVEL")]) {
      const run = capture();
      expect(await deployCommand(args, run.io)).toBe(2);
      expect(run.all()).not.toContain("planted-release-command");
      expect(run.all()).not.toContain("This re-runs the release command:");
      expect(run.all()).toContain("the live revision's release command is not shown: its record is not proven written on this machine");
      expect(run.all()).toContain(`To confirm: omega deploy ${args.join(" ")} --yes`);
    }
  });
});
