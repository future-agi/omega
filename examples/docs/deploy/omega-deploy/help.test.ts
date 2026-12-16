// The synopsis and the flags of the `omega deploy` reference page: the synopsis is the lines the built CLI's
// `omega help --all` prints for omega deploy, in its order within each of the two sections that print them (the
// control-plane-only lines are under the hosted section, OME-2603), and every flag those lines or
// `omega deploy --help` name is in the page's flags table.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { OMEGA_CLI } from "./session.ts";

/**
 * The lines `omega help --all` prints for omega deploy, in the page's order; the generated CLI reference shows the same
 * lines. `help --all` prints the control-plane-only ones ({@link hostedOnly}) under {@link HOSTED_HELP_HEADING}, after
 * the others, and each of the two groups in this order.
 */
export const HELP_ALL_LINES: readonly string[] = [
  "omega deploy (--local-docker | --control-plane <url> --token-file <path>) [options]",
  "omega deploy bundle [--project <dir>] --out project.tar.gz [--json]",
  "omega deploy status --local-docker [--project <dir>] [--name <name>] [--env-name <env>] [--json]",
  "omega deploy teardown --local-docker [--project <dir>] [--name <name>] [--env-name <env>] [--yes | --keep-data] [--json]",
  "omega deploy status --control-plane <url> --token-file <path> --name <name> [--json]",
  "omega deploy teardown --control-plane <url> --token-file <path> --name <name> --yes [--json]",
  "omega deploy list --control-plane <url> --token-file <path> [--name <name>] [--json]",
  // Over the help line limit, so `help --all` prints the synopsis; `omega deploy --help` and the page show every flag.
  "omega deploy logs --control-plane <url> --token-file <path> --name <name> [options]",
  "omega deploy revisions --control-plane <url> --token-file <path> --name <name> [--json]",
  "omega deploy rollback <revision> --control-plane <url> --token-file <path> --name <name> --yes [--json]",
  "omega deploy rotate-token --control-plane <url> --token-file <path> --name <name> --yes [--project <dir>] [--json]",
  "omega deploy build --tag <ref> [--project <dir>] [--name <name>] [--json] [--platform <list>] [--push] [--build-arg NAME=VALUE] [--cache-from <ref>]",
  "omega deploy dockerfile [--out <dir>] [--stdout] [--force] [--compose]"
];

/**
 * The heading of the `omega help --all` section that lists the commands that need a Future AGI account or a hosted
 * service, the control-plane-only deploy lines among them (OME-2603, packages/cli/src/hosted-help.ts).
 */
export const HOSTED_HELP_HEADING = "Future AGI platform (needs an account):";

/** A deploy line only a control plane serves: it names `--control-plane` and has no `--local-docker` form. */
const hostedOnly = (line: string): boolean => line.includes("--control-plane") && !line.includes("--local-docker");

/** The usage lines only `omega deploy --help` prints; the page's synopsis shows them after the first line. */
export const DEPLOY_USAGE_LINES: readonly string[] = ["omega deploy import <langgraph.json>", "omega deploy frameworks [--help|-h]"];

/** The local Docker rollback line: `omega deploy --help` prints it and the page shows it after the control-plane rollback line; `help --all` does not. */
export const LOCAL_ROLLBACK_LINE = "omega deploy rollback <revision> --local-docker [--project <dir>] [--name <name>] [--env-name <env>] [--prefix <prefix>] --yes [--json]";

/** The local Docker list line: `omega deploy --help` prints it and the page shows it after the control-plane list line; `help --all` does not. */
export const LOCAL_LIST_LINE = "omega deploy list --local-docker [--project <dir>] [--host] [--name <name>] [--env-name <env>] [--prefix <prefix>] [--json]";

/** The local Docker lifecycle lines: `omega deploy --help` prints them and the page shows them after the local rollback line. */
export const LOCAL_LIFECYCLE_LINES: readonly string[] = [
  "omega deploy stop --local-docker [--project <dir>] [--name <name>] [--env-name <env>] [--emergency] [--reason <text>] --yes [--json]",
  "omega deploy start --local-docker [--project <dir>] [--name <name>] [--env-name <env>] [--reason <text>] [--yes] [--json]",
  "omega deploy restart --local-docker [--project <dir>] [--name <name>] [--env-name <env>] [--prefix <prefix>] [--timeout <seconds>] --yes [--json]"
];

/**
 * The local Docker forms of open and redeploy: `omega deploy --help` prints them, in this order, and the page shows
 * them after the local lifecycle lines; `help --all` does not.
 */
export const LOCAL_MANAGE_LINES: readonly string[] = [
  "omega deploy open --local-docker [--project <dir>] [--name <name>] [--env-name <env>] [--print] [--json]",
  "omega deploy redeploy --local-docker [--project <dir>] [--name <name>] [--env-name <env>] [--prefix <prefix>] [--revision <n>] [--env-file <file>] [--secret NAME]... [--timeout <seconds>] --yes [--json]"
];

/** The local Docker env lines `help --all` prints, after the local teardown line and before the hosted section: env set and unset end in `[options]`. */
export const HELP_ALL_ENV_LINES: readonly string[] = [
  "omega deploy env list --local-docker [--project <dir>] [--name <name>] [--env-name <env>] [--revision <n>] [--json]",
  "omega deploy env set --local-docker (NAME=value | --env NAME=value | --secret NAME)... --yes [options]",
  "omega deploy env unset --local-docker (NAME | --secret NAME)... --yes [options]"
];

/** The local Docker env lines `omega deploy --help` prints, with every flag; the page's synopsis shows these. */
export const LOCAL_ENV_LINES: readonly string[] = [
  "omega deploy env list --local-docker [--project <dir>] [--name <name>] [--env-name <env>] [--revision <n>] [--json]",
  "omega deploy env set --local-docker [--project <dir>] [--name <name>] [--env-name <env>] [--prefix <prefix>] (NAME=value | --env NAME=value | --secret NAME)... --yes [--skip-release-command] [--timeout <seconds>] [--json]",
  "omega deploy env unset --local-docker [--project <dir>] [--name <name>] [--env-name <env>] [--prefix <prefix>] (NAME | --secret NAME)... --yes [--skip-release-command] [--timeout <seconds>] [--json]"
];

/**
 * The local Docker forms of rotate-token, env, scale and sizes: `omega deploy --help` prints them, in this order, and
 * the page shows them after the control-plane rotate-token line.
 */
export const LOCAL_ROTATE_LINES: readonly string[] = [
  "omega deploy rotate-token --local-docker [--project <dir>] [--name <name>] [--env-name <env>] [--prefix <prefix>] [--timeout <seconds>] --yes [--json]",
  ...LOCAL_ENV_LINES,
  "omega deploy scale --local-docker [--project <dir>] [--name <name>] [--env-name <env>] [--prefix <prefix>] [--memory <size>] [--cpus <n>] --yes [--env NAME=value] [--env-file <file>] [--secret <NAME>] [--timeout <seconds>] [--json]",
  "omega deploy sizes --local-docker [--project <dir>] [--name <name>] [--env-name <env>] [--json]"
];

/** The full logs line: `omega deploy --help` prints it, and the page's synopsis shows it where `help --all` shows its synopsis. */
export const LOGS_LINE = "omega deploy logs --control-plane <url> --token-file <path> --name <name> [--build|--runtime] [--follow] [--json] [--revision <n>] [--after <sequence>] [--tail <n>] [--region <name>] [--since <duration|RFC3339>] [--grep <text>]";

/** The local Docker logs line: `omega deploy --help` prints it and the page shows it after the control-plane logs line; `help --all` does not. */
export const LOCAL_LOGS_LINE = "omega deploy logs --local-docker [--project <dir>] [--name <name>] [--env-name <env>] [--revision <n>] [--tail <n>] [--follow] [--json] [--since <duration|RFC3339>] [--grep <text>]";

/**
 * The newer remote management lines, in the form `omega deploy --help` prints them (`help --all` puts rotate-secret's
 * `[--region <name>]` last); the page shows them after the rotate-token line.
 */
export const MANAGEMENT_LINES: readonly string[] = [
  "omega deploy github rotate-secret --control-plane <url> --token-file <path> [--region <name>] --name <name> --yes [--idempotency-key <key>] [--json]",
  "omega deploy events --control-plane <url> --token-file <path> (--name <name> | --id <dep-id>) [--limit <n>] [--json] [--region <name>]",
  "omega deploy run-history --control-plane <url> --token-file <path> --name <name> [--limit <n>] [--cursor <cursor>] [--all] [--json] [--region <name>]"
];

/**
 * What `omega deploy --help` prints that the page states: the remote management forms, the build and dockerfile
 * lines, and where the images build makes are listed.
 */
export const DEPLOY_HELP_LINES: readonly string[] = [
  "omega deploy status --control-plane <url> --token-file <path> --name <name> [--json]",
  "omega deploy teardown --control-plane <url> --token-file <path> --name <name> --yes [--json]",
  "omega deploy list --control-plane <url> --token-file <path> [--name <name>] [--json]",
  LOGS_LINE,
  "omega deploy revisions --control-plane <url> --token-file <path> --name <name> [--json]",
  "omega deploy rollback <revision> --control-plane <url> --token-file <path> --name <name> --yes [--json]",
  LOCAL_ROLLBACK_LINE,
  "omega deploy rotate-token --control-plane <url> --token-file <path> --name <name> --yes [--project <dir>] [--json]",
  "omega deploy build --tag <ref>",
  "omega deploy dockerfile [--out <dir>] [--stdout] [--force]",
  "The image is yours: it is labelled org.omega.deploy.built-from=<name>, not with the deployment's labels,",
  "Its dependency image, <name>-deps:<key>, is yours too. To list what build made, run",
  "docker image ls --filter label=org.omega.deploy.built-from=<name>"
];

const PAGE = new URL("../../../../docs/public-docs/reference/cli/deploy.md", import.meta.url);

function omega(args: readonly string[]): Promise<{ exit: number | null; stdout: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [OMEGA_CLI, ...args], {
      env: { PATH: process.env.PATH ?? "", OMEGA_NO_UPDATE_CHECK: "1", NO_COLOR: "1", NODE_NO_WARNINGS: "1" },
      stdio: ["ignore", "pipe", "pipe"]
    });
    let stdout = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
    child.stderr.resume();
    child.on("error", reject);
    child.on("close", (exit) => { resolve({ exit, stdout }); });
  });
}

/** The page's Synopsis block: the lines of the first ```text fence after `## Synopsis`. */
function synopsis(page: string): string[] {
  const match = /^## Synopsis\n[\s\S]*?^```text\n([\s\S]*?)^```$/m.exec(page);
  return match?.[1]?.trimEnd().split("\n") ?? [];
}

/** The page's `## Flags` section, up to the next `## ` heading. */
function flagsSection(page: string): string {
  const start = page.indexOf("\n## Flags\n");
  if (start < 0) return "";
  const end = page.indexOf("\n## ", start + 1);
  return page.slice(start, end < 0 ? undefined : end);
}

test("omega help --all prints every synopsis line the page shows, in its order, and omega deploy --help the rest", async () => {
  const all = await omega(["help", "--all"]);
  assert.equal(all.exit, 0);
  for (const line of HELP_ALL_LINES) assert.ok(all.stdout.includes(line), `omega help --all does not print: ${line}`);
  // The control-plane-only lines print under the hosted heading, after every other line (OME-2603); each group in its order.
  const hostedAt = all.stdout.indexOf(`\n${HOSTED_HELP_HEADING}\n`);
  assert.ok(hostedAt > 0, `omega help --all has no section ${HOSTED_HELP_HEADING}`);
  for (const [label, hosted] of [["local", false], ["hosted", true]] as const) {
    const order = HELP_ALL_LINES.filter((line) => hostedOnly(line) === hosted).map((line) => all.stdout.indexOf(line));
    assert.ok(order.every((at) => (at > hostedAt) === hosted), `omega help --all prints a ${label} line in the other section: ${order.join(" ")}`);
    assert.deepEqual(order, [...order].sort((left, right) => left - right), `omega help --all prints the ${label} lines in another order`);
  }
  const teardownAt = all.stdout.indexOf("omega deploy teardown --local-docker ");
  const envAt = HELP_ALL_ENV_LINES.map((line) => all.stdout.indexOf(line));
  assert.ok(envAt.every((at, index) => at > teardownAt && at < hostedAt && (index === 0 || at > envAt[index - 1]!)), `omega help --all prints the local env lines elsewhere: ${envAt.join(" ")}`);
  const help = await omega(["deploy", "--help", "--all"]);
  assert.equal(help.exit, 0);
  // `omega deploy --help` wraps lines at the help line limit; compare with the wrapping undone.
  const flat = help.stdout.replace(/\s+/gu, " ");
  for (const line of [...DEPLOY_HELP_LINES, ...MANAGEMENT_LINES, ...DEPLOY_USAGE_LINES, LOCAL_LIST_LINE, LOCAL_LOGS_LINE, ...LOCAL_LIFECYCLE_LINES, ...LOCAL_MANAGE_LINES, ...LOCAL_ROTATE_LINES]) assert.ok(flat.includes(line), `omega deploy --help does not print: ${line}`);
  for (const group of [LOCAL_LIFECYCLE_LINES, LOCAL_MANAGE_LINES, LOCAL_ROTATE_LINES]) {
    const at = group.map((line) => flat.indexOf(line));
    assert.deepEqual(at, [...at].sort((left, right) => left - right), `omega deploy --help prints these lines in another order: ${group.join(" | ")}`);
  }
  const shown = HELP_ALL_LINES.map((line) => line.startsWith("omega deploy logs ") ? LOGS_LINE : line);
  const rollback = shown.findIndex((line) => line.startsWith("omega deploy rollback "));
  const expected = [...shown.slice(0, rollback + 1), LOCAL_ROLLBACK_LINE, ...LOCAL_LIFECYCLE_LINES, ...LOCAL_MANAGE_LINES, ...shown.slice(rollback + 1)];
  const list = expected.findIndex((line) => line.startsWith("omega deploy list --control-plane "));
  expected.splice(list + 1, 0, LOCAL_LIST_LINE);
  const logs = expected.findIndex((line) => line.startsWith("omega deploy logs "));
  expected.splice(logs + 1, 0, LOCAL_LOGS_LINE);
  const rotate = expected.findIndex((line) => line.startsWith("omega deploy rotate-token "));
  expected.splice(rotate + 1, 0, ...LOCAL_ROTATE_LINES, ...MANAGEMENT_LINES);
  assert.deepEqual(synopsis(readFileSync(PAGE, "utf8")), [expected[0], ...DEPLOY_USAGE_LINES, ...expected.slice(1)]);
});

test("the page's flags table has every flag omega deploy --help lists and every flag of the synopsis", async () => {
  const help = await omega(["deploy", "--help", "--all"]);
  const options = help.stdout.slice(help.stdout.indexOf("\nOptions:\n"));
  const listed = [...options.matchAll(/^ {2}(--[a-z-]+)(?:, (-[a-z]))?/gm)].map((match) => match[1] ?? "");
  assert.ok(listed.length >= 20, `read ${listed.length} flags from the help`);
  const named = [...HELP_ALL_LINES, ...LOCAL_MANAGE_LINES, ...LOCAL_ROTATE_LINES].flatMap((line) => [...line.matchAll(/--[a-z][a-z-]*/g)].map((match) => match[0]));
  assert.ok(["--tag", "--stdout", "--force"].every((flag) => named.includes(flag)), named.join(" "));
  const flags = [...new Set([...listed, ...named])];
  const table = flagsSection(readFileSync(PAGE, "utf8"));
  assert.ok(table.length > 10, "the page has no ## Flags section");
  const missing = flags.filter((flag) => !table.includes(`\`${flag}`));
  assert.deepEqual(missing, []);
});
