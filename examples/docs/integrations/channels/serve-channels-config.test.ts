// The `omega serve --channels-config` files on the Slack, Teams, Telegram and WhatsApp pages: each starts the built CLI
// against the agent-server's fixture project. With its variables set the channel's route is mounted: a delivery carrying
// only the deployment token is refused by the channel's own check with its own error, where an unmounted route answers
// 404. With one variable unset, `omega serve` exits 2 naming it. No request is expected to leave the machine (pinned in packages/cli/src/serve-command.channels-config.test.ts).
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const projectPath = fileURLToPath(new URL("../../../../packages/agent-server/fixtures/serve-fixture", import.meta.url));
const cli = fileURLToPath(new URL("../../../../packages/cli/dist/index.js", import.meta.url));
const secret = () => randomBytes(24).toString("hex");

const CHANNELS = [
  {
    kind: "slack", file: "slack-channels.json", firstRef: "signingSecretRef", refusal: "Invalid signature",
    entry: {
      deploymentId: "support-deployment", entryId: "greet", teamId: "T0123ABCD", appId: "A0123ABCD", botUserId: "U0123BOT",
      allowedChannels: ["C0123SUPPORT"], allowedUsers: ["U0123ADA", "U0123GRACE"], allowDirectMessages: true,
      signingSecretRef: { env: "SLACK_SIGNING_SECRET" }, botTokenRef: { env: "SLACK_BOT_TOKEN" }
    },
    values: () => ({ SLACK_SIGNING_SECRET: secret(), SLACK_BOT_TOKEN: `xoxb-${secret()}` })
  },
  {
    kind: "teams", file: "teams-channels.json", firstRef: "appPasswordRef", refusal: "Invalid Teams authentication",
    entry: {
      deploymentId: "support-deployment", entryId: "greet", appId: "00000000-0000-0000-0000-00000000a99c", tenantId: "contoso.onmicrosoft.com",
      allowedTenants: ["11111111-2222-3333-4444-555555555555"], allowedUsers: ["29:1AbCdEfGhIjKlMnOpQrStUvWxYz"],
      appPasswordRef: { env: "TEAMS_APP_PASSWORD" }
    },
    values: () => ({ TEAMS_APP_PASSWORD: secret() })
  },
  {
    kind: "telegram", file: "telegram-channels.json", firstRef: "botTokenRef", refusal: "Invalid Telegram authentication",
    entry: {
      deploymentId: "support-deployment", entryId: "greet", allowedChats: ["123456789", "-1001234567890"],
      botTokenRef: { env: "TELEGRAM_BOT_TOKEN" }, secretTokenRef: { env: "TELEGRAM_WEBHOOK_SECRET" }
    },
    values: () => ({ TELEGRAM_BOT_TOKEN: `123456789:${secret()}`, TELEGRAM_WEBHOOK_SECRET: secret() })
  },
  {
    kind: "whatsapp", file: "whatsapp-channels.json", firstRef: "verifyTokenRef", refusal: "Invalid signature",
    entry: {
      deploymentId: "support-deployment", entryId: "greet", phoneNumberId: "109876543210987", allowedNumbers: ["15550001111"],
      verifyTokenRef: { env: "WHATSAPP_VERIFY_TOKEN" }, appSecretRef: { env: "WHATSAPP_APP_SECRET" }, accessTokenRef: { env: "WHATSAPP_ACCESS_TOKEN" }
    },
    values: () => ({ WHATSAPP_VERIFY_TOKEN: secret(), WHATSAPP_APP_SECRET: secret(), WHATSAPP_ACCESS_TOKEN: secret() })
  }
] as const;

/** The environment without any variable a docs file names, so only what a test sets is seen. */
function baseEnv(dir: string, token = randomBytes(32).toString("base64url")): Record<string, string> {
  const names = new Set(CHANNELS.flatMap(channel => Object.keys(channel.values())));
  const env = Object.fromEntries(Object.entries(process.env).filter((pair): pair is [string, string] => pair[1] !== undefined && !names.has(pair[0])));
  return { ...env, HOME: dir, OMEGA_NO_UPDATE_CHECK: "1", NO_COLOR: "1", OMEGA_SERVE_TOKEN: token };
}

for (const channel of CHANNELS) {
  const file = fileURLToPath(new URL(`./${channel.file}`, import.meta.url));

  test(`${channel.file} holds the ${channel.kind} entry the page describes`, () => {
    assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { [channel.kind]: [channel.entry] });
  });

  test(`omega serve --channels-config ${channel.file} mounts /channels/${channel.kind}/greet`, { timeout: 60_000 }, async () => {
    const dir = await mkdtemp(join(tmpdir(), `omega-docs-${channel.kind}-cli-`));
    const values = channel.values(), token = randomBytes(32).toString("base64url");
    const child = spawn(process.execPath, [cli, "serve", "--project", projectPath, "--port", "0", "--store", join(dir, "serve.sqlite"),
      "--grace-ms", "0", "--channels-config", file], { cwd: dir, env: { ...baseEnv(dir, token), ...values }, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout.on("data", (chunk: Buffer) => { output += chunk.toString("utf8"); });
    child.stderr.on("data", (chunk: Buffer) => { output += chunk.toString("utf8"); });
    const exited = new Promise<number | null>(resolve => child.on("exit", code => resolve(code)));
    let code: number | null;
    try {
      const deadline = Date.now() + 45_000;
      let base: string | undefined;
      while (base === undefined) {
        base = /URL {5}(http:\/\/127\.0\.0\.1:\d+)/.exec(output)?.[1];
        if (base !== undefined) break;
        if (child.exitCode !== null || Date.now() > deadline) assert.fail(`omega serve did not start:\n${output}`);
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      // With the deployment token, an unmounted route is Studio's 404; the channel's route answers with its own refusal.
      const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
      const unmounted = await fetch(`${base}/channels/${channel.kind}/not-in-the-file`, { method: "POST", headers, body: "{}" });
      await unmounted.body?.cancel();
      assert.equal(unmounted.status, 404);
      const unsigned = await fetch(`${base}/channels/${channel.kind}/greet`, { method: "POST", headers, body: "{}" });
      assert.deepEqual([unsigned.status, await unsigned.json()], [401, { error: channel.refusal }]);
      if (channel.kind === "whatsapp") {
        const verifyToken = (values as Record<string, string>).WHATSAPP_VERIFY_TOKEN;
        const challenge = await fetch(`${base}/channels/whatsapp/greet?hub.mode=subscribe&hub.verify_token=${verifyToken}&hub.challenge=4242`);
        assert.deepEqual([challenge.status, await challenge.text()], [200, "4242"]);
      }
    } finally {
      child.kill("SIGTERM");
      code = await exited;
      await rm(dir, { recursive: true, force: true });
    }
    assert.equal(code, 0, output);
    for (const value of Object.values(values)) assert.ok(!output.includes(value), "no credential value is printed");
  });

  test(`omega serve --channels-config ${channel.file} exits 2 naming an unset variable`, async () => {
    const dir = await mkdtemp(join(tmpdir(), `omega-docs-${channel.kind}-cli-`));
    try {
      const run = spawnSync(process.execPath, [cli, "serve", "--project", projectPath, "--port", "0", "--store", join(dir, "serve.sqlite"),
        "--channels-config", file], { cwd: dir, encoding: "utf8", timeout: 30_000, env: baseEnv(dir) });
      assert.equal(run.status, 2);
      const name = (channel.entry as unknown as Record<string, { env: string }>)[channel.firstRef]!.env;
      assert.match(run.stderr, new RegExp(`--channels-config: ${channel.kind}\\[0\\]\\.${channel.firstRef}\\.env names ${name}, which is not set`));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
}
