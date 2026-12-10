// chat/setup-and-login "Smallest working example": omega login stores the key 0600, auth status lists
// every vendor without printing a secret, a chat with no --backend stays offline and names the stored
// vendor, and --backend anthropic resolves its default model with no network call.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main, PLACEHOLDER_KEY } from "./login.ts";

const VENDORS = [
  "anthropic", "openai", "google", "groq", "openrouter", "xai", "deepseek", "mistral", "qwen",
  "moonshot", "zai", "nvidia", "together", "fireworks", "cerebras", "perplexity", "ollama", "lmstudio"
];

test("login, auth status, the offline notice and the resolved model", async (t) => {
  t.mock.method(console, "log", () => {});
  const { lines, loginStatus, connectMode, reply, statusText } = await main();
  assert.equal(loginStatus, 0);
  assert.equal(connectMode, "600");
  const text = lines.join("\n");
  assert.ok(!text.includes(PLACEHOLDER_KEY), "no secret is printed");
  assert.match(text, /^Stored anthropic API key \(secret\(anthropic-apiKey:…<last 4>\)\) in ~\/\.omega\/connect\.json\.$/m);
  assert.match(text, /^Backend ready: anthropic \(claude-sonnet-4-6\)\.$/m);
  for (const vendor of VENDORS) assert.match(statusText, new RegExp(`^  ${vendor}: `, "m"));
  assert.equal(
    reply,
    "Using offline echo (no --backend given). Found a stored anthropic credential: run `omega chat --backend anthropic` to use it.\nEcho: hello"
  );
  assert.match(text, /^    current   : claude-sonnet-4-6$/m);
  assert.match(text, /^    safety    : no model turn \| no network call \| no credential mutation \| no secret output$/m);
});
