// The CLI entries on the models-and-keys page: `omega run --backend <x>` refuses before any request
// when it cannot build the backend (exit 2 for a name no command knows), and a spec model with no
// backend is blocked by the contract.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./cli.ts";

const RUN = '$ omega run --spec agent.json --input "What is the capital of Portugal?"';

test("a vendor backend with no credential names every place a key can come from", async () => {
  const { transcript, runs } = await main("no-credential");
  assert.equal(runs[0]?.status, 1);
  assert.equal(
    transcript,
    `${RUN} \\\n    --backend openai\nNo API key for openai. Set OPENAI_API_KEY and run again. ` +
      "See https://docs.futureagi.com/docs/omega/help/troubleshooting/models-and-keys#no-api-key. Run with --debug for the full error.\n(exit status 1)"
  );
});

test("the gateway and vertex backends refuse without their settings; an unknown name is refused", async () => {
  const gateway = await main("gateway");
  assert.match(gateway.transcript, /Provider unavailable: The gateway backend needs an OpenAI-compatible endpoint: set OMEGA_MODEL_BASE_URL/);
  const vertex = await main("vertex");
  assert.match(vertex.transcript, /Provider unavailable: No Vertex service-account credential found\. Set one of OMEGA_VERTEX_CREDS, OMEGA_VERTEX_SA, GOOGLE_APPLICATION_CREDENTIALS/);
  // A name no command knows is a usage error (exit 2) that names the closest backend; the gateway and vertex rows stay 1.
  const unknown = await main("unknown-backend");
  assert.match(unknown.transcript, /Provider unavailable: no backend "opneai" \(--backend\), so nothing was run\. Closest: openai\. Known: echo, gateway, vertex, /);
  assert.match(unknown.transcript, /A vendor Omega routes natively \(cohere, bedrock, azure, \.\.\.\) also needs --model <id>\.\n\(exit status 2\)$/);
  for (const run of [...gateway.runs, ...vertex.runs]) assert.equal(run.status, 1);
  for (const run of unknown.runs) assert.equal(run.status, 2);
});

test("without --backend only the echo model is registered; --backend echo runs the spec", async () => {
  const { transcript, runs } = await main("no-provider");
  assert.deepEqual(runs.map((run) => run.status), [1, 0]);
  assert.match(transcript, /omega run: no provider for model vertex:gemini-3\.5-flash; pass --backend vertex --model gemini-3\.5-flash, or set the spec's model to echo for a local check\./);
  assert.match(transcript, /Echo: What is the capital of Portugal\?$/m);
});

test("with OMEGA_MODEL_BASE_URL and OMEGA_MODEL set, the gateway backend reaches the endpoint", async () => {
  const { transcript, runs } = await main("gateway-set");
  assert.equal(runs[0]?.status, 0);
  assert.match(transcript, /--backend gateway\nLisbon is the capital of Portugal\.$/m);
});

test("a stored keyless ollama account resolves through the account, with no key", async () => {
  const stored = await main("keyless");
  assert.deepEqual(stored.runs.map((run) => run.status), [0, 0]);
  assert.match(
    stored.transcript,
    /\$ omega providers check ollama\/qwen2\.5:7b-instruct\nkey found  ollama\/api\/qwen2\.5:7b-instruct  transport=chat-completions  credential=account  account=acct_ollama_<id>  \(not checked with ollama\)$/
  );
  assert.doesNotMatch(stored.transcript, /keyless_account_unsupported/);
});

test("with a Vertex AI key in the environment and no backend, chat says it bills that project", async () => {
  const { transcript, runs } = await main("vertex-notice");
  assert.equal(
    transcript,
    "$ GOOGLE_APPLICATION_CREDENTIALS=~/keys/omega-sa.json omega chat --no-tui\n" +
      "omega: no --backend given, so chat is using Vertex AI (gemini-3.5-flash) because GOOGLE_APPLICATION_CREDENTIALS " +
      'is set; this bills Google Cloud project "my-project". Pass --backend echo to stay offline.\n' +
      "omega chat: this directory is running REDUCED (directory trust), so commands and network tools ask before they run, and nobody here can answer, so the run stops at the first one. To trust it, run `omega permissions trust-directory trusted` in ..\n" +
      'omega chat: no prompt was given, because the input was empty. Pass one as an argument (omega chat "<question>") or pipe it in.'
  );
  const [chat, echo] = runs;
  assert.equal(chat?.status, 0);
  assert.equal(echo?.status, 0);
  assert.doesNotMatch(echo?.stderr ?? "", /using Vertex AI/, "with --backend echo there is no Vertex billing notice");
  for (const run of runs) assert.doesNotMatch(run.stderr, /\[no-network\]/, "no request left the machine");
});

test("memory recall embeds on Vertex AI only with OMEGA_SEMANTIC_RECALL=1, says so, and how to keep recall lexical", async () => {
  const { runs } = await main("memory-notice");
  assert.deepEqual(runs.map((run) => run.status), [0, 0, 0]);
  assert.equal(runs[0]?.stderr, "", "storing a record sends nothing");
  assert.match(
    runs[1]?.stderr ?? "",
    /^omega: memory recall is embedding text with Vertex \S+ \(us-central1\) using GOOGLE_APPLICATION_CREDENTIALS; this bills Google Cloud project "my-project"\. To keep recall lexical, unset OMEGA_SEMANTIC_RECALL or set OMEGA_OFFLINE=1\.\n$/
  );
  assert.match(runs[1]?.stdout ?? "", /Production requires two approvals/, "recall still answers");
  assert.equal(runs[2]?.stderr, "", "the key alone embeds nothing and prints no notice");
  assert.match(runs[2]?.stdout ?? "", /Production requires two approvals/, "lexical recall still answers");
});
