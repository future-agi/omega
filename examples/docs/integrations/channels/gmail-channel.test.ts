import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { main, mailbox } from "./gmail-channel.ts";

// The agent-server's own fixture project: its `greet` entry is the one the mailbox answers.
const projectPath = fileURLToPath(new URL("../../../../packages/agent-server/fixtures/serve-fixture", import.meta.url));
const secret = () => randomBytes(24).toString("hex");

function captureStderr() {
  const lines: string[] = [];
  const write = process.stderr.write;
  process.stderr.write = ((chunk: unknown, ...rest: unknown[]) => {
    lines.push(String(chunk));
    return (write as (...args: unknown[]) => boolean).call(process.stderr, chunk, ...rest);
  }) as typeof process.stderr.write;
  return { lines, restore: () => { process.stderr.write = write; } };
}

async function until(check: () => boolean, ms = 15_000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out");
    await sleep(25);
  }
}

test("the mailbox route verifies Pub/Sub, and a failed watch logs one fixed line", { timeout: 60_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "omega-docs-gmail-"));
  const credentials = { GMAIL_CLIENT_ID: secret(), GMAIL_CLIENT_SECRET: secret(), GMAIL_REFRESH_TOKEN: secret() };
  const stderr = captureStderr();
  let server: Awaited<ReturnType<typeof main>> | undefined;
  try {
    server = await main({ projectPath, storePath: join(dir, "serve.sqlite"), token: secret(), port: 0,
      env: { ...process.env, ...credentials } });
    // The docs network guard refuses Google, so registering the INBOX watch fails at startup:
    // the server keeps running and prints only the fixed line.
    await until(() => stderr.lines.some((line) => line === "omega serve: Gmail watch failed\n"));

    // Only POST /channels/gmail/<entryId> is open without the deployment bearer, and only to a
    // verified Pub/Sub push. No OIDC token: 401 before any Gmail or Studio call.
    const push = await fetch(`${server.url}/channels/gmail/${mailbox.entryId}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ message: { data: Buffer.from("{}").toString("base64") } })
    });
    assert.equal(push.status, 401);
    assert.deepEqual(await push.json(), { error: "Invalid push authentication" });
  } finally {
    await server?.close();
    stderr.restore();
    await rm(dir, { recursive: true, force: true });
  }
  const gmailLines = stderr.lines.filter((line) => line.includes("Gmail"));
  assert.ok(gmailLines.length >= 1);
  for (const line of gmailLines) assert.equal(line, "omega serve: Gmail watch failed\n");
  const logged = stderr.lines.join("");
  for (const value of [...Object.values(credentials), mailbox.watchTopic!, "mail-agent-123"]) {
    assert.ok(!logged.includes(value), "no credential or topic reaches the log");
  }
});

test("startup refuses a missing credential or a topic that is not fully qualified", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omega-docs-gmail-"));
  try {
    const base = { projectPath, storePath: join(dir, "serve.sqlite"), token: secret(), port: 0 };
    await assert.rejects(main({ ...base, env: { GMAIL_CLIENT_ID: secret(), GMAIL_CLIENT_SECRET: secret() } }),
      /^Error: Gmail channel operation failed$/);
    const original = mailbox.watchTopic;
    Object.assign(mailbox, { watchTopic: "gmail-inbox" });
    try {
      await assert.rejects(main({ ...base, env: { GMAIL_CLIENT_ID: secret(), GMAIL_CLIENT_SECRET: secret(),
        GMAIL_REFRESH_TOKEN: secret() } }), /^Error: Gmail channel operation failed$/);
    } finally {
      Object.assign(mailbox, { watchTopic: original });
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("omega serve --channels-config takes the same mailbox from JSON and refuses an unset credential", async () => {
  const file = fileURLToPath(new URL("./gmail-channels.json", import.meta.url));
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { gmail: [mailbox] });
  const cli = fileURLToPath(new URL("../../../../packages/cli/dist/index.js", import.meta.url));
  const dir = await mkdtemp(join(tmpdir(), "omega-docs-gmail-cli-"));
  try {
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GMAIL_")));
    const run = spawnSync(process.execPath, [cli, "serve", "--project", projectPath, "--store", join(dir, "serve.sqlite"),
      "--channels-config", file], { cwd: dir, encoding: "utf8", timeout: 30_000,
      env: { ...env, HOME: dir, OMEGA_NO_UPDATE_CHECK: "1", NO_COLOR: "1", OMEGA_SERVE_TOKEN: secret() } });
    assert.equal(run.status, 2);
    assert.match(run.stderr, /--channels-config: gmail\[0\]\.clientIdRef\.env names GMAIL_CLIENT_ID, which is not set/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
