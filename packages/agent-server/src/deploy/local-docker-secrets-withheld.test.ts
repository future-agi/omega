// LocalSecretsNeededError when the revision the names come from is not proven to be written on this machine (invocation.recordNotProven:
// its secrets MAC does not verify, or Docker does not hold the deployment as this project's): a planted record could list a secret of the
// host (AWS_SECRET_ACCESS_KEY), so the message lists NO recorded name at all (not as missing, not as received, not as --secret, no
// export line), and the command carries only the --secret names this invocation itself supplied.
import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { LocalSecretsNeededError, type SecretsNeededCommand, type SecretsNeededInvocation } from "./local-docker-secrets.js";

const HEADLINE = "Revision 1 of demo needs its secrets again";
const ROLLBACK: SecretsNeededCommand = { verb: ["rollback", "1"], name: "demo", prefix: "omega-deploy" };
// SUPPLIED was passed again by this invocation; the other two exist only in the record.
const REQUIRED = ["API_KEY", "AWS_SECRET_ACCESS_KEY", "SUPPLIED"];
const MISSING = ["API_KEY", "AWS_SECRET_ACCESS_KEY"];
const FIRST = `${HEADLINE}. Received SUPPLIED; still missing API_KEY, AWS_SECRET_ACCESS_KEY (no kept value).`;
const UNPROVEN_FIRST = `${HEADLINE}. This revision's secrets cannot be verified as written on this machine; deploy again with --secret NAME for each secret it needs.`;

const error = (invocation?: SecretsNeededInvocation, over: Partial<{ headline: string; missing: string[]; required: string[]; command: SecretsNeededCommand; revision: number }> = {}) =>
  new LocalSecretsNeededError(over.headline ?? HEADLINE, over.missing ?? MISSING, over.required ?? REQUIRED, over.command ?? ROLLBACK, invocation, over.revision);
/** The printed command: the message's last line, indented. */
const commandLine = (message: string) => message.split("\n").at(-1)!;
/** Whether bash reads the command line as syntax (nothing is executed: -n only parses). */
function parses(line: string): boolean {
  const result = spawnSync("bash", ["-n", "-c", line.trim()], { encoding: "utf8" });
  return result.status === 0 && result.stderr === "";
}

describe("a refusal for missing secrets whose revision is not proven to be written on this machine", () => {
  it("lists no recorded name, and prints a command with only the names this invocation supplied", () => {
    const message = error({ recordNotProven: true }).message;
    expect(message.split("\n")).toEqual([
      UNPROVEN_FIRST,
      "  omega deploy rollback 1 --local-docker --name demo --secret SUPPLIED"
    ]);
  });

  it("never names a name only the record listed: not as missing, not as --secret, no export line", () => {
    const message = error({ recordNotProven: true }).message;
    for (const recorded of MISSING) expect(message).not.toContain(recorded);
    expect(message).not.toContain("still missing");
    expect(message).not.toContain("export ");
    expect(message).not.toContain("Set them in your environment first");
    expect(message).not.toContain("<value>");
  });

  it("the command is the last line, has nothing after it, and parses as shell", () => {
    const message = error({ recordNotProven: true }).message;
    const lines = message.split("\n");
    expect(lines).toHaveLength(2);
    expect(lines[1]).toMatch(/^ {2}omega deploy /);
    expect(parses(commandLine(message))).toBe(true);
  });

  it("with nothing received the command carries no --secret at all", () => {
    const message = error({ recordNotProven: true }, { missing: REQUIRED, required: REQUIRED }).message;
    expect(message.split("\n")).toEqual([UNPROVEN_FIRST, "  omega deploy rollback 1 --local-docker --name demo"]);
    for (const recorded of REQUIRED) expect(message).not.toContain(recorded);
    expect(parses(commandLine(message))).toBe(true);
  });

  it("a secret from --env-file is named by that file, not by --secret, and the invocation's other options follow the received names", () => {
    const message = error({ recordNotProven: true, project: "/work/my app", envFile: { path: ".env.prod", names: ["SUPPLIED"] }, timeoutSeconds: 30, json: true, yes: true,
      skipReleaseCommand: true }).message;
    expect(commandLine(message)).toBe("  omega deploy rollback 1 --local-docker --project '/work/my app' --name demo --env-file .env.prod --timeout 30 --json --yes --skip-release-command");
    expect(commandLine(message)).not.toContain("--secret");
    expect(parses(commandLine(message))).toBe(true);
  });

  it("still quotes what it prints, and a recorded name that needs quoting never reaches the message", () => {
    const hostile = "X'; touch /tmp/omega-withheld-probe; echo '";
    const message = error({ recordNotProven: true }, { missing: [hostile], required: [hostile, "SUPPLIED"],
      command: { verb: ["env", "set"], name: "demo", prefix: "custom", args: ["A=it's 2"] } }).message;
    expect(commandLine(message)).toBe("  omega deploy env set --local-docker --name demo --prefix custom 'A=it'\\''s 2' --secret SUPPLIED");
    expect(message).not.toContain("touch");
    expect(parses(commandLine(message))).toBe(true);
  });

  it(".within() keeps the withheld state, the headline, missing and required lists, and the revision", () => {
    const refusal = error({ recordNotProven: true }, { revision: 1 });
    expect(refusal.revision).toBe(1);
    expect(refusal.invocation.recordNotProven).toBe(true);
    const completed = refusal.within({ recordNotProven: true, json: true, yes: true });
    expect(completed).toBeInstanceOf(LocalSecretsNeededError);
    expect(completed.missing).toEqual(MISSING);
    expect(completed.required).toEqual(REQUIRED);
    expect(completed.revision).toBe(1);
    expect(completed.message.split("\n")).toEqual([UNPROVEN_FIRST, "  omega deploy rollback 1 --local-docker --name demo --secret SUPPLIED --json --yes"]);
    expect(parses(commandLine(completed.message))).toBe(true);
    // A refusal that was built without the flag and completed with it takes the flag from the completing invocation.
    const late = error().within({ recordNotProven: true });
    expect(late.message).toBe(refusal.message);
  });

  it(".within() never drops the deployer's own recordNotProven: an invocation that does not say it stays unproven", () => {
    const refusal = error({ recordNotProven: true }, { revision: 3 });
    for (const invocation of [{}, { recordNotProven: false }, { json: true }] as const) {
      const completed = refusal.within(invocation);
      expect(completed.invocation.recordNotProven).toBe(true);
      expect(completed.revision).toBe(3);
      for (const recorded of MISSING) expect(completed.message).not.toContain(recorded);
    }
    expect(error(undefined, { revision: 2 }).within({ json: true }).revision).toBe(2);
    expect(error().revision).toBeUndefined();
  });
});

describe("a refusal for missing secrets whose record is this machine's (unchanged)", () => {
  it("names every recorded secret in the command and gives the export hint with a quoted placeholder", () => {
    const message = error().message;
    expect(message.split("\n")).toEqual([
      FIRST,
      "Export API_KEY and AWS_SECRET_ACCESS_KEY in this shell first, then run:",
      "  omega deploy rollback 1 --local-docker --name demo --secret API_KEY --secret AWS_SECRET_ACCESS_KEY --secret SUPPLIED"
    ]);
    expect(message).not.toContain("…");
    expect(parses(commandLine(message))).toBe(true);
  });

  it("never offers a process name (LD_PRELOAD, NODE_OPTIONS, OMEGA_*) as --secret or in the export hint, even for a proven record", () => {
    const message = error(undefined, { missing: ["API_KEY", "LD_PRELOAD", "OMEGA_DOCKER_BIN"], required: ["API_KEY", "LD_PRELOAD", "OMEGA_DOCKER_BIN"] }).message;
    expect(commandLine(message)).toBe("  omega deploy rollback 1 --local-docker --name demo --secret API_KEY");
    expect(message).toContain("Export API_KEY in this shell first, then run:"); // round 11 (S12): the names to export, no placeholder value
    expect(message).not.toContain("LD_PRELOAD in this shell");
    expect(message).not.toContain("--secret LD_PRELOAD");
    expect(message).not.toContain("--secret OMEGA_DOCKER_BIN");
  });

  it("recordNotProven: false is the same as leaving it out", () => {
    expect(error({ recordNotProven: false }).message).toBe(error().message);
    expect(error({ recordNotProven: false, json: true }).message).toBe(error({ json: true }).message);
  });

  it("the export hint is for the missing names only, and --env-file names drop out of the command", () => {
    const message = error({ envFile: { path: ".env", names: ["SUPPLIED"] }, yes: true }).message;
    expect(message.split("\n")).toEqual([
      FIRST,
      "Export API_KEY and AWS_SECRET_ACCESS_KEY in this shell first, then run:",
      "  omega deploy rollback 1 --local-docker --name demo --env-file .env --secret API_KEY --secret AWS_SECRET_ACCESS_KEY --yes"
    ]);
    expect(parses(commandLine(message))).toBe(true);
  });

  it(".within() on a proven refusal completes the command and keeps the hint", () => {
    const completed = error().within({ project: "/work/demo", timeoutSeconds: 90 });
    expect(completed.message.split("\n")).toEqual([
      FIRST,
      "Export API_KEY and AWS_SECRET_ACCESS_KEY in this shell first, then run:",
      "  omega deploy rollback 1 --local-docker --project /work/demo --name demo --secret API_KEY --secret AWS_SECRET_ACCESS_KEY --secret SUPPLIED --timeout 90"
    ]);
  });

  it("the default API_KEY case: one missing name, the hint and the command", () => {
    const message = new LocalSecretsNeededError("Scaling demo starts a new revision, which needs its secrets again", ["API_KEY"], ["API_KEY"],
      { verb: ["scale"], name: "demo", prefix: "omega-deploy", args: ["--memory", "1g"] }).message;
    expect(message.split("\n")).toEqual([
      "Scaling demo starts a new revision, which needs its secrets again. Received none; still missing API_KEY (no kept value).",
      "Export API_KEY in this shell first, then run:",
      "  omega deploy scale --local-docker --name demo --memory 1g --secret API_KEY"
    ]);
  });
});
