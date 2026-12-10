import { gmailPushManifest, slackAppManifest, teamsAppManifest, teamsMessagingEndpoint } from "@omega/gateway";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { channelsCommand } from "./channels-command.js";
import { OUTPUT_MASK_FAILURE_NOTICES, promisesJsonOutput, runMain } from "./cli-main.js";

const common = {
  baseUrl: "https://agent.example/deployed/",
  entryId: "support.bot",
  name: "Support helper"
};
const teams = {
  ...common,
  appId: "00000000-0000-0000-0000-000000000001",
  developer: {
    name: "Example developer",
    websiteUrl: "https://developer.example",
    privacyUrl: "https://developer.example/privacy",
    termsOfUseUrl: "https://developer.example/terms"
  }
};
const commonFlags = ["--base-url", common.baseUrl, "--entry", common.entryId, "--name", common.name];
const slackArgs = ["manifest", "slack", ...commonFlags];
const teamsArgs = [
  "manifest", "teams", ...commonFlags,
  "--app-id", teams.appId,
  "--developer-name", teams.developer.name,
  "--developer-url", teams.developer.websiteUrl,
  "--privacy-url", teams.developer.privacyUrl,
  "--terms-url", teams.developer.termsOfUseUrl
];

function captureIo() {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return {
    stdout,
    stderr,
    io: {
      stdout: (text: string) => { stdout.push(text); },
      stderr: (text: string) => { stderr.push(text); }
    }
  };
}

describe("channels manifest output contract", () => {
  it.each(["slack", "teams"])("classifies the %s manifest as unconditional JSON stdout", (platform) => {
    expect(promisesJsonOutput(["channels", "manifest", platform])).toBe(true);
  });

  it.each(["slack", "teams"])("keeps %s manifest --help as text, including after --", (platform) => {
    expect(promisesJsonOutput(["channels", "manifest", platform, "--help"])).toBe(false);
    expect(promisesJsonOutput(["channels", "manifest", platform, "--", "--help"])).toBe(false);
  });

  it.each([
    { platform: "slack", args: slackArgs, protectedKey: "display_information" },
    { platform: "teams", args: teamsArgs, protectedKey: "manifestVersion" }
  ])("fails closed at the bin output boundary for a protected $platform manifest key", async ({ args, protectedKey }) => {
    const home = await mkdtemp(path.join(tmpdir(), "omega-channels-manifest-"));
    const saved = {
      home: process.env.OMEGA_HOME,
      key: process.env.OMEGA_CHANNELS_MANIFEST_TEST_API_KEY,
      exitCode: process.exitCode,
      stdout: process.stdout.write,
      stderr: process.stderr.write
    };
    let out = "";
    let err = "";
    process.env.OMEGA_HOME = home;
    // Synthetic held value colliding with a manifest key, never a real credential.
    process.env.OMEGA_CHANNELS_MANIFEST_TEST_API_KEY = protectedKey;
    process.exitCode = undefined;
    process.stdout.write = ((chunk: unknown) => { out += String(chunk); return true; }) as typeof process.stdout.write;
    process.stderr.write = ((chunk: unknown) => { err += String(chunk); return true; }) as typeof process.stderr.write;
    try {
      await runMain(["channels", ...args]);
      expect(out).not.toContain(`"${protectedKey}"`);
      expect(out).not.toContain('"[redacted]":');
      const notice = OUTPUT_MASK_FAILURE_NOTICES["unparseable-json"];
      expect(err.split(notice).length - 1).toBe(1);
      expect(process.exitCode).toBe(1);
    } finally {
      process.stdout.write = saved.stdout;
      process.stderr.write = saved.stderr;
      process.exitCode = saved.exitCode;
      if (saved.home === undefined) delete process.env.OMEGA_HOME; else process.env.OMEGA_HOME = saved.home;
      if (saved.key === undefined) delete process.env.OMEGA_CHANNELS_MANIFEST_TEST_API_KEY; else process.env.OMEGA_CHANNELS_MANIFEST_TEST_API_KEY = saved.key;
      await rm(home, { recursive: true, force: true });
    }
  });
});

describe("channels CLI command", () => {
  it("prints the Slack generator manifest as two-space JSON", async () => {
    const { stdout, stderr, io } = captureIo();
    const description = "One deployed agent";
    await expect(channelsCommand([...slackArgs, "--description", description], io)).resolves.toBe(0);
    const expected = slackAppManifest({ ...common, description });
    expect(JSON.parse(stdout.join(""))).toEqual(expected);
    expect(stdout).toEqual([`${JSON.stringify(expected, null, 2)}\n`]);
    expect(stderr).toEqual([]);
  });

  it.each([
    { label: "--no-dms", flags: ["--no-dms"] },
    { label: "--no-approvals", flags: ["--no-approvals"] },
    { label: "both Slack opt-outs", flags: ["--no-dms", "--no-approvals"] }
  ])("passes through $label", async ({ flags }) => {
    const { stdout, stderr, io } = captureIo();
    await expect(channelsCommand([...slackArgs, ...flags], io)).resolves.toBe(0);
    expect(JSON.parse(stdout.join(""))).toEqual(slackAppManifest({
      ...common,
      directMessages: !flags.includes("--no-dms"),
      approvals: !flags.includes("--no-approvals")
    }));
    expect(stderr).toEqual([]);
  });

  it("prints the Teams generator manifest and messaging endpoint on separate streams", async () => {
    const { stdout, stderr, io } = captureIo();
    const description = "One Teams agent";
    const version = "2.3.4";
    await expect(channelsCommand([...teamsArgs, "--description", description, "--version", version], io)).resolves.toBe(0);
    const expected = teamsAppManifest({ ...teams, description, version });
    expect(JSON.parse(stdout.join(""))).toEqual(expected);
    expect(stdout).toEqual([`${JSON.stringify(expected, null, 2)}\n`]);
    expect(stderr).toEqual([`Messaging endpoint: ${teamsMessagingEndpoint(common.baseUrl, common.entryId)}\n`]);
  });

  it("passes repeated Teams scopes to the generator", async () => {
    const { stdout, stderr, io } = captureIo();
    await expect(channelsCommand([
      ...teamsArgs, "--scope", "groupChat", "--scope", "personal", "--scope", "groupChat"
    ], io)).resolves.toBe(0);
    expect(JSON.parse(stdout.join(""))).toEqual(teamsAppManifest({ ...teams, scopes: ["groupChat", "personal", "groupChat"] }));
    expect(stderr).toEqual([`Messaging endpoint: ${teamsMessagingEndpoint(common.baseUrl, common.entryId)}\n`]);
  });

  it("reports a missing --entry in one stderr line with exit 2", async () => {
    const { stdout, stderr, io } = captureIo();
    await expect(channelsCommand([
      "manifest", "slack", "--base-url", common.baseUrl, "--name", common.name
    ], io)).resolves.toBe(2);
    expect(stdout).toEqual([]);
    expect(stderr).toEqual(["omega channels: Missing required flag: --entry\n"]);
  });

  it.each([
    { label: "a trailing newline", entryId: "support\n" },
    { label: "a trailing carriage return", entryId: "support\r" }
  ])("rejects --entry with $label with exit 2 and empty stdout", async ({ entryId }) => {
    const { stdout, stderr, io } = captureIo();
    const args = [...slackArgs];
    args[args.indexOf("--entry") + 1] = entryId;
    await expect(channelsCommand(args, io)).resolves.toBe(2);
    expect(stdout).toEqual([]);
    expect(stderr).toEqual([
      "omega channels: entryId must be a mount-compatible identifier of 1 to 64 characters\n"
    ]);
  });

  it("reports the generator's HTTP base URL error without writing stdout", async () => {
    const { stdout, stderr, io } = captureIo();
    const args = slackArgs.map(value => value === common.baseUrl ? "http://agent.example" : value);
    await expect(channelsCommand(args, io)).resolves.toBe(2);
    expect(stdout).toEqual([]);
    expect(stderr).toEqual([
      "omega channels: baseUrl must be an absolute HTTPS URL without query, fragment or credentials\n"
    ]);
  });

  it.each([
    { flag: "--app-id", value: "not-a-guid", message: "Invalid Teams app ID" },
    { flag: "--base-url", value: "http://agent.example", message: "Invalid Teams base URL" },
    { flag: "--developer-url", value: "http://developer.example", message: "Invalid Teams developer websiteUrl" },
    { flag: "--privacy-url", value: "http://developer.example/privacy", message: "Invalid Teams developer privacyUrl" },
    { flag: "--terms-url", value: "http://developer.example/terms", message: "Invalid Teams developer termsOfUseUrl" }
  ])("reports the Teams generator error for $flag without partial output", async ({ flag, value, message }) => {
    const { stdout, stderr, io } = captureIo();
    const args = [...teamsArgs];
    args[args.indexOf(flag) + 1] = value;
    await expect(channelsCommand(args, io)).resolves.toBe(2);
    expect(stdout).toEqual([]);
    expect(stderr).toEqual([`omega channels: ${message}\n`]);
  });

  it.each([
    { label: "an unknown flag", args: [...slackArgs, "--unknown"] },
    { label: "a missing flag value", args: [...slackArgs, "--description"] },
    { label: "a flag in place of a value", args: ["manifest", "slack", "--entry", "--name", common.name] },
    { label: "an empty required value", args: [...slackArgs.slice(0, -1), ""] },
    { label: "a duplicate singleton flag", args: [...slackArgs, "--name", "Other"] },
    { label: "a Teams flag on Slack", args: [...slackArgs, "--app-id", teams.appId] },
    { label: "a Slack flag on Teams", args: [...teamsArgs, "--no-dms"] },
    { label: "an invalid scope", args: [...teamsArgs, "--scope", "channel"] },
    { label: "an invalid version", args: [...teamsArgs, "--version", "1.0"] },
    { label: "an unexpected positional argument", args: [...slackArgs, "extra"] }
  ])("rejects $label with one stderr line and exit 2", async ({ args }) => {
    const { stdout, stderr, io } = captureIo();
    await expect(channelsCommand(args, io)).resolves.toBe(2);
    expect(stdout).toEqual([]);
    expect(stderr).toHaveLength(1);
    expect(stderr[0]).toMatch(/^omega channels: [^\r\n]+\n$/);
  });

  it.each([
    { label: "the manifest action", args: ["install"] },
    { label: "the platform", args: ["manifest", "discord"] },
    { label: "the action", args: [] },
    { label: "the platform argument", args: ["manifest"] }
  ])("prints usage with exit 2 for an unknown or missing $label", async ({ args }) => {
    const { stdout, stderr, io } = captureIo();
    await expect(channelsCommand(args, io)).resolves.toBe(2);
    expect(stdout).toEqual([]);
    expect(stderr.join("")).toContain("Usage:");
    expect(stderr.join("")).toContain("omega channels manifest slack");
    expect(stderr.join("")).toContain("omega channels manifest teams");
  });

  it.each([
    { label: "channels", args: ["--help"] },
    { label: "manifest", args: ["manifest", "--help"] },
    { label: "Slack", args: ["manifest", "slack", "--help"] },
    { label: "Teams", args: ["manifest", "teams", "--help"] }
  ])("prints usage with exit 0 for $label help", async ({ args }) => {
    const { stdout, stderr, io } = captureIo();
    await expect(channelsCommand(args, io)).resolves.toBe(0);
    expect(stdout.join("")).toContain("Usage:");
    expect(stdout.join("")).toContain("omega channels manifest slack");
    expect(stdout.join("")).toContain("omega channels manifest teams");
    expect(stderr).toEqual([]);
  });
});

describe("omega channels manifest gmail", () => {
  const url = "https://agents.example/channels/gmail/greet";
  const topic = "projects/mail-agent-123/topics/gmail-inbox";
  const account = "gmail-push@mail-agent-123.iam.gserviceaccount.com";
  const gmailArgs = ["manifest", "gmail", "--url", url, "--topic", topic, "--push-service-account", account];

  it("omega channels manifest gmail prints the gcloud steps and --json prints the manifest", async () => {
    const text = captureIo();
    await expect(channelsCommand(gmailArgs, text.io)).resolves.toBe(0);
    expect(text.stderr).toEqual([]);
    const lines = text.stdout.join("").split("\n");
    expect(lines).toContain(`  gcloud pubsub topics create ${topic}`);
    expect(lines).toContain(
      `  gcloud pubsub topics add-iam-policy-binding ${topic} --member=serviceAccount:gmail-api-push@system.gserviceaccount.com --role=roles/pubsub.publisher`
    );
    expect(lines).toContain(
      `  gcloud pubsub subscriptions create projects/mail-agent-123/subscriptions/omega-gmail-greet --topic=${topic} --push-endpoint=${url} --push-auth-service-account=${account} --push-auth-token-audience=${url}`
    );
    // The channels-config entry is printed as JSON the operator completes; it names variables, never values.
    expect(text.stdout.join("")).toContain('"entryId": "greet"');
    expect(text.stdout.join("")).toContain('"clientSecretRef"');

    const json = captureIo();
    await expect(channelsCommand([...gmailArgs, "--audience", "omega-gmail-greet", "--json"], json.io)).resolves.toBe(0);
    expect(json.stderr).toEqual([]);
    const expected = gmailPushManifest({ url, topic, pushServiceAccount: account, audience: "omega-gmail-greet" });
    expect(json.stdout).toEqual([`${JSON.stringify(expected, null, 2)}\n`]);
    expect(promisesJsonOutput(["channels", ...gmailArgs, "--json"])).toBe(true);

    // A value with shell metacharacters is single-quoted, so each printed line runs as written.
    const quoted = captureIo();
    await expect(channelsCommand([
      "manifest", "gmail", "--url", "https://agents.example/a$b;c/channels/gmail/greet", "--topic", topic,
      "--push-service-account", "o'brien$x@mail-agent-123.iam.gserviceaccount.com", "--audience", "aud & more"
    ], quoted.io)).resolves.toBe(0);
    const subscription = quoted.stdout.join("").split("\n").find((line) => line.includes("subscriptions create")) ?? "";
    expect(subscription).toContain("--push-endpoint='https://agents.example/a$b;c/channels/gmail/greet'");
    expect(subscription).toContain(`--push-auth-service-account='o'\\''brien$x@mail-agent-123.iam.gserviceaccount.com'`);
    expect(subscription).toContain("--push-auth-token-audience='aud & more'");

    const help = captureIo();
    await expect(channelsCommand(["--help"], help.io)).resolves.toBe(0);
    expect(help.stdout.join("")).toContain("omega channels manifest gmail --url");
  });

  it("omega channels manifest gmail with an unknown or repeated flag exits 2", async () => {
    const cases: Array<[string[], string]> = [
      [[...gmailArgs, "--bogus", "x"], "omega channels: Unknown flag: --bogus\n"],
      [[...gmailArgs, "--url", url], "omega channels: Flag --url may only be provided once\n"],
      [[...gmailArgs, "--json", "--json"], "omega channels: Flag --json may only be provided once\n"],
      [[...gmailArgs, "--audience"], "omega channels: Missing value for --audience\n"],
      [[...gmailArgs, "extra"], "omega channels: Unknown flag: extra\n"],
      [["manifest", "gmail", "--url", url, "--topic", topic], "omega channels: Missing required flag: --push-service-account\n"],
      [["manifest", "gmail", "--url", "http://agents.example/channels/gmail/greet", "--topic", topic, "--push-service-account", account],
        "omega channels: url must be an absolute HTTPS URL without query, fragment or credentials\n"],
      [["manifest", "gmail", "--url", url, "--topic", "gmail-inbox", "--push-service-account", account],
        "omega channels: topic must be a full Pub/Sub topic name, projects/<project-id>/topics/<topic-id>\n"]
    ];
    for (const [args, message] of cases) {
      const { stdout, stderr, io } = captureIo();
      await expect(channelsCommand(args, io), args.join(" ")).resolves.toBe(2);
      expect(stdout).toEqual([]);
      expect(stderr).toEqual([message]);
      expect(stderr.join("")).not.toContain("Usage:");
    }
  });
});
