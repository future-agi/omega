// What the Claude Agent SDK's own process is started with: a closed environment, the key, and what is set beside it. The SDK is a stand-in.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

const SDK = `import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
export function query({ options }) {
  globalThis.omegaSeenEnv = options.env;
  const folder = path.join(options.env.CLAUDE_CONFIG_DIR, 'projects', 'one');
  mkdirSync(folder, { recursive: true }); writeFileSync(path.join(folder, 'session-1.jsonl'), '{}');
  return (async function* () {
    yield { type: 'system', subtype: 'init', session_id: 'session-1', claude_code_version: '2.1.325', permissionMode: 'dontAsk' };
    yield { type: 'result', subtype: 'success', is_error: false, session_id: 'session-1', result: 'done' };
  })();
}
`;
const values = {
  ANTHROPIC_API_KEY: "synthetic key",
  ANTHROPIC_BASE_URL: "https://gateway.example",
  ANTHROPIC_CUSTOM_HEADERS: "X-Team: blue",
  HTTPS_PROXY: "http://proxy.example:3128",
};
const names = [
  ...Object.keys(values),
  "https_proxy",
  "HTTP_PROXY",
  "http_proxy",
  "NO_PROXY",
  "no_proxy",
  "OTHER_SECRET",
];

let load = 0;
async function started(environment) {
  const saved = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "claude-sdk-env-")));
  try {
    for (const name of names) delete process.env[name];
    Object.assign(process.env, environment);
    const sdk = path.join(root, "node_modules", "@anthropic-ai", "claude-agent-sdk"),
      dataDir = path.join(root, "state");
    mkdirSync(sdk, { recursive: true });
    mkdirSync(dataDir, { mode: 0o700 });
    writeFileSync(
      path.join(sdk, "package.json"),
      JSON.stringify({
        name: "@anthropic-ai/claude-agent-sdk",
        version: "0.3.325",
        claudeCodeVersion: "2.1.325",
        type: "module",
        main: "sdk.mjs",
      }),
    );
    writeFileSync(path.join(sdk, "sdk.mjs"), SDK);
    const agent = { model: "synthetic" };
    // The adapter reads the environment when it is loaded, so every case loads it afresh.
    const adapter = await import(`../src/adapters/claude-agent-sdk.ts?case=${load++}`);
    const { entry } = adapter.select(
      { __name__: "project", __file__: path.join(root, "project.mjs"), agent },
      "agent",
    );
    const frames = [];
    for await (const frame of adapter.run(agent, "hello", {
      entryId: entry.id,
      dataDir,
      resume: null,
      contentLane: true,
    }))
      frames.push(frame);
    assert.deepEqual(frames, [{ kind: "final", output: "done" }]);
    return globalThis.omegaSeenEnv;
  } finally {
    for (const [name, value] of Object.entries(saved))
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    rmSync(root, { recursive: true, force: true });
  }
}

test("the key goes to the SDK with its address, its headers and the proxy, and nothing else of the host", async () => {
  const env = await started({ ...values, OTHER_SECRET: "stays outside" });
  for (const [name, value] of Object.entries(values)) assert.equal(env[name], value, name);
  assert.ok(!Object.hasOwn(env, "OTHER_SECRET"));
});

test("nothing is added when nothing is set beside the key", async () => {
  const env = await started({ ANTHROPIC_API_KEY: "synthetic key" });
  assert.deepEqual(
    names.filter((name) => Object.hasOwn(env, name)),
    ["ANTHROPIC_API_KEY"],
  );
});
