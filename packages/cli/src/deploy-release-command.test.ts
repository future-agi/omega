// `omega deploy --local-docker --release-command <cmd> [--release-timeout <seconds>]`: parsed, checked before anything runs, and
// handed to the local deployer; a local Docker deploy flag only.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { DEPLOY_FLAGS, deployHelp, localDockerOptions, parseDeployArgs } from "./deploy-command.js";
import { HELP_LINE_LIMIT, wrapHelpText } from "./help-public.js";

const FIXTURE = fileURLToPath(new URL("../../agent-server/fixtures/serve-fixture", import.meta.url));
const resolved = { projectPath: FIXTURE, name: "serve-fixture", secrets: {}, log: () => undefined };
const flag = (name: string) => DEPLOY_FLAGS.find((item) => item.names[0] === name);

describe("omega deploy --release-command", () => {
  it("hands the command and its timeout to the local deployer", () => {
    const args = ["--local-docker", "--release-command", "node migrate.js", "--release-timeout", "60"];
    expect(() => parseDeployArgs(args)).not.toThrow();
    const parsed = parseDeployArgs(args);
    expect(localDockerOptions(parsed, resolved)).toMatchObject({ releaseCommand: "node migrate.js", releaseTimeoutS: 60 });
    expect(localDockerOptions(parseDeployArgs(["--local-docker", "--release-command=npm run migrate"]), resolved)).toMatchObject({ releaseCommand: "npm run migrate" });
    expect(flag("--release-command")?.value).toBe("<cmd>");
    expect(flag("--release-timeout")?.value).toBe("<seconds>");
  });

  it("the help says what the command does and that a failure keeps the live revision", () => {
    expect(flag("--release-command")?.help ?? "").toContain("before it takes traffic");
    expect(flag("--release-command")?.help ?? "").toContain("A failure keeps the live revision.");
    expect(flag("--release-timeout")?.help ?? "").toContain("1 to 3600; default 300");
    expect(deployHelp()).toContain("--release-command");
  });

  it("the help and the reference say to pass secrets with --secret, never in the recorded command text", () => {
    expect(flag("--release-command")?.help ?? "").toContain("Pass secrets with --secret NAME; keep secrets out of the command text (it is recorded).");
    const sentence = "Pass secrets with --secret NAME and read them from the environment in the command; do not put a secret value in the command text itself, because the command is recorded.";
    expect(readFileSync(fileURLToPath(new URL("../../../docs/public-docs/reference/cli/deploy.md", import.meta.url)), "utf8")).toContain(sentence);
  });

  it("the --release-command entry of deploy --help renders in at most 5 lines at the help's line limit, one sentence after another", () => {
    const lines = wrapHelpText(deployHelp()).split("\n");
    const start = lines.findIndex((line) => line.startsWith("  --release-command <cmd>"));
    expect(start).toBeGreaterThan(-1);
    const end = lines.findIndex((line, index) => index > start && line.startsWith("  --"));
    const entry = lines.slice(start, end);
    expect(entry.length).toBeLessThanOrEqual(5);
    for (const line of entry) expect(line.length).toBeLessThanOrEqual(HELP_LINE_LIMIT);
    const text = entry.join(" ").replace(/\s+/g, " ");
    for (const part of ["sh -c", "in the new image before it takes traffic.", "A failure keeps the live revision.", "It reruns on every later deploy, env set and env unset.", "It is skipped on scale and rollback.", "Example: omega deploy --local-docker --release-command 'npm run migrate'",
      "Pass secrets with --secret NAME; keep secrets out of the command text (it is recorded)."]) expect(text).toContain(part);
  });

  it("refuses a bad timeout, a timeout without a command, an empty command and any other target or action", () => {
    for (const value of ["0", "3601", "-5", "1.5", "abc", "1e3"]) {
      expect(() => parseDeployArgs(["--local-docker", "--release-command", "true", "--release-timeout", value])).toThrow("--release-timeout must be a whole number of seconds from 1 to 3600");
    }
    expect(() => parseDeployArgs(["--local-docker", "--release-timeout", "60"])).toThrow("--release-timeout needs --release-command; no release command is recorded.");
    expect(() => parseDeployArgs(["--local-docker", "--release-command", " "])).toThrow("--release-command needs a command to run.");
    expect(() => parseDeployArgs(["--control-plane", "https://cp.example", "--token-file", "t", "--release-command", "true"])).toThrow("--release-command is for omega deploy --local-docker");
    expect(() => parseDeployArgs(["teardown", "--local-docker", "--release-command", "true"])).toThrow("--release-command is for omega deploy --local-docker");
    expect(() => parseDeployArgs(["--local-docker", "--name", "app", "--image-uri", `acme/app@sha256:${"a".repeat(64)}`, "--release-command", "true"]))
      .toThrow("--image-uri cannot use build options");
  });

  it("without the flags the deployer gets no release command", () => {
    const options = localDockerOptions(parseDeployArgs(["--local-docker"]), resolved);
    expect(Object.hasOwn(options, "releaseCommand")).toBe(false);
    expect(Object.hasOwn(options, "releaseTimeoutS")).toBe(false);
  });
});
