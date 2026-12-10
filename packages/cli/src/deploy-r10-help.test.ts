// Round 10, group C (S15 help): the env set page no longer describes --env-file (its parser refuses it), the scale page keeps
// --env and --env-file (its parser takes both: they are not removed), the scale page's --replicas line reads as plain English,
// and --reset-settings says that it keeps the memory and cpu limits, on the --local-docker page, in the full reference and in the
// line a --reset-settings deploy prints when it drops settings. The deployer keeps the limits whatever --reset-settings says (the
// round 9 walk: memory 768m was kept), so the wording follows the deployer. Synthetic only: parse-time checks in an empty temp
// folder and a pure line builder; no Docker call, no record.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { DEPLOY_FLAGS, deployHelp, parseDeployArgs } from "./deploy-command.js";
import { envSetHelp, localDeployHelp, scaleHelp } from "./deploy-command-help.js";

const cwd = mkdtempSync(path.join(tmpdir(), "omega-r10-help-"));
afterAll(() => { rmSync(cwd, { recursive: true, force: true }); });

/** A help page's flag line, its two columns joined by ": ". */
const flagLine = (page: string, flag: string) => page.split("\n").find((text) => text.startsWith(`  ${flag} `))?.trim().replace(/\s{2,}/u, ": ");

type Dropped = { readonly names: readonly string[]; readonly fromRevision: number; readonly damaged?: true };
type LineOf = (settings: Dropped, given: { readonly memory: boolean; readonly cpus: boolean }) => string;
const droppedLine = async (): Promise<LineOf> => {
  const module = await vi.importActual<{ resetSettingsDroppedLine?: LineOf }>("../../agent-server/src/deploy/local-docker.js");
  expect(typeof module.resetSettingsDroppedLine).toBe("function");
  return module.resetSettingsDroppedLine!;
};

describe("R10 S15 item 1: --env-file and --env appear only on pages whose parser takes them", () => {
  it("R10-HELP-ENVSET-NO-ENVFILE: the env set page does not describe --env-file, and keeps one short note naming where secrets come from", () => {
    const page = envSetHelp();
    expect(flagLine(page, "--env-file")).toBeUndefined();
    expect(page).not.toContain("--env-file <file>");
    expect(page).not.toContain("secret values from a dotenv file");
    expect(page).not.toContain("env set does not take --env-file; omega deploy --local-docker, scale and rollback do.");
    expect(page).toContain("A local env set does not take --env-file.");
    expect(page.match(/--env-file/gu)?.length).toBe(1);
  });

  it("R10-HELP-ENVSET-PARSER: the note is the parser's behaviour: a local env set refuses --env-file and points at --secret", () => {
    expect(() => parseDeployArgs(["env", "set", "--local-docker", "--name", "ux", "A=1", "--env-file", "f.env", "--yes"], cwd, {}))
      .toThrow("--env-file is not taken by a local env set: secret values come from this shell (--secret NAME)");
  });

  it("R10-HELP-SCALE-ENV-KEPT: scale's parser takes --env and --env-file, so the scale page keeps both", () => {
    expect(() => parseDeployArgs(["scale", "--local-docker", "--name", "ux", "--memory", "1g", "--env", "A=1", "--yes"], cwd, {})).not.toThrow();
    expect(() => parseDeployArgs(["scale", "--local-docker", "--name", "ux", "--memory", "1g", "--env-file", "f.env", "--yes"], cwd, {})).not.toThrow();
    expect(flagLine(scaleHelp(), "--env")).toBe("--env <NAME=value>: a setting, kept like one set with env set (repeatable)");
    expect(flagLine(scaleHelp(), "--env-file")).toBe("--env-file <file>: secret values from a dotenv file (they stay out of the argument list)");
  });
});

describe("R10 S15 item 2: the --replicas line reads as plain English", () => {
  it("R10-HELP-REPLICAS: the scale page's --replicas line", () => {
    expect(flagLine(scaleHelp(), "--replicas")).toBe("--replicas <n>: 1 only (one container runs); use it on its own; it changes nothing");
    expect(scaleHelp()).not.toContain("must be 1, given alone");
  });

  it("R10-HELP-REPLICAS-PARSER: the line is the parser's behaviour", () => {
    expect(() => parseDeployArgs(["scale", "--local-docker", "--name", "ux", "--replicas", "2"], cwd, {})).toThrow("a local deployment runs one container");
    expect(() => parseDeployArgs(["scale", "--local-docker", "--name", "ux", "--replicas", "1", "--memory", "1g"], cwd, {})).toThrow("--replicas 1 changes nothing");
    expect(() => parseDeployArgs(["scale", "--local-docker", "--name", "ux", "--replicas", "1"], cwd, {})).not.toThrow();
  });
});

describe("R10 S15 item 3: --reset-settings says the memory and cpu limits are kept", () => {
  it("R10-HELP-RESET-LOCAL-PAGE: the --local-docker page's flag line and its about text", () => {
    const page = localDeployHelp();
    expect(flagLine(page, "--reset-settings")).toBe("--reset-settings: drop the settings set with env set; shows them and needs --yes;");
    expect(page).toMatch(/--yes;\n +limits are kept/u);
    expect(page).toContain("--memory, --cpus and the settings set with env set; --reset-settings drops those settings");
  });

  it("R10-HELP-RESET-FULL: the full reference's --reset-settings line and the redeploy note", () => {
    const flag = DEPLOY_FLAGS.find((entry) => entry.names.includes("--reset-settings"));
    expect(flag?.help).toBe("--local-docker: drop settings set with env set; lists them and needs --yes; limits are kept");
    expect(deployHelp()).toContain("--reset-settings drops those settings (it lists them first and needs --yes).");
  });

  it("R10-HELP-RESET-LINE: the line a --reset-settings deploy prints says the limits it did not replace are kept", async () => {
    const line = await droppedLine();
    const none = { memory: false, cpus: false };
    expect(line({ names: ["FEATURE", "LOG_LEVEL"], fromRevision: 14 }, none))
      .toBe("Dropping FEATURE, LOG_LEVEL (set with env set on revision 14) because of --reset-settings; the memory and cpu limits are kept.");
    expect(line({ names: ["FEATURE"], fromRevision: 2 }, { memory: true, cpus: false }))
      .toBe("Dropping FEATURE (set with env set on revision 2) because of --reset-settings; the cpu limit is kept.");
    expect(line({ names: ["FEATURE"], fromRevision: 2 }, { memory: false, cpus: true }))
      .toBe("Dropping FEATURE (set with env set on revision 2) because of --reset-settings; the memory limit is kept.");
    expect(line({ names: ["FEATURE"], fromRevision: 2 }, { memory: true, cpus: true }))
      .toBe("Dropping FEATURE (set with env set on revision 2) because of --reset-settings.");
    expect(line({ names: ["LOG_LEVEL"], fromRevision: 2, damaged: true }, none))
      .toBe("Dropping LOG_LEVEL (recorded as set with env set on revision 2, in a damaged list) because of --reset-settings; the memory and cpu limits are kept.");
    expect(line({ names: [], fromRevision: 2, damaged: true }, none))
      .toBe("Dropping every setting recorded as set with env set on revision 2 (the list was damaged, so none is named) because of --reset-settings; the memory and cpu limits are kept.");
  });
});
