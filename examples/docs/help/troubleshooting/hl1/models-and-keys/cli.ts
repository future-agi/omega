// The CLI entries on the models-and-keys page: `omega run` with a backend it cannot use, a stored
// keyless account, and `omega chat` choosing Vertex AI on its own, each in a fresh home directory
// with no stored credentials and no key variables.
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file> <case>
import { CliSession } from "../omega-cli.ts";
import { chatServer } from "./chat-server.ts";

/**
 * A service-account key file that parses but can sign nothing. With `cli.noNetwork()` preloaded, every
 * fetch fails too, so these transcripts cannot reach Google Cloud or bill anyone.
 */
const PLACEHOLDER_SERVICE_ACCOUNT = {
  type: "service_account",
  project_id: "my-project",
  client_email: "omega@my-project.iam.gserviceaccount.com",
  private_key: "placeholder, not a key"
};
const LOCAL_MODEL = "ollama/qwen2.5:7b-instruct";

const AGENT = { id: "helper", name: "Helper", instructions: "Answer in one sentence.", model: "echo" };
const VERTEX_AGENT = { ...AGENT, model: "vertex:gemini-3.5-flash" };
const RUN = ["run", "--spec", "agent.json", "--input", "What is the capital of Portugal?"];

export const CASES = [
  "no-credential",
  "gateway",
  "gateway-set",
  "vertex",
  "unknown-backend",
  "no-provider",
  "keyless",
  "vertex-notice",
  "memory-notice"
] as const;

/** `omega providers add ollama`, and the id of the account it stored (a keyless, auth=none account). */
function addKeylessAccount(cli: CliSession, hidden: boolean): string {
  const added = cli.run(["providers", "add", "ollama"], { hidden });
  const id = /acct_ollama_[0-9a-f]{8}/.exec(added.stdout)?.[0];
  if (id === undefined) throw new Error(`providers add printed no account id: ${added.stdout}${added.stderr}`);
  return id;
}

/** Store the placeholder key under the session's home, and return the variable that names it. */
function placeholderKey(cli: CliSession): Record<string, string> {
  const file = cli.writeFile("~/keys/omega-sa.json", JSON.stringify(PLACEHOLDER_SERVICE_ACCOUNT, null, 2));
  return { GOOGLE_APPLICATION_CREDENTIALS: file };
}

export async function main(name = "no-credential") {
  const cli = new CliSession();
  try {
    cli.writeFile("agent.json", JSON.stringify(name === "no-provider" ? VERTEX_AGENT : AGENT, null, 2));
    if (name === "no-credential") cli.run([...RUN, "--backend", "openai"]);
    else if (name === "gateway") cli.run([...RUN, "--backend", "gateway"]);
    else if (name === "gateway-set") {
      // A loopback server stands in for Ollama, LM Studio or vLLM.
      const server = await chatServer("Lisbon is the capital of Portugal.");
      try {
        const env = { OMEGA_MODEL_BASE_URL: server.baseUrl, OMEGA_MODEL: "qwen2.5:7b-instruct" };
        await cli.runAsync([...RUN, "--backend", "gateway"], { env });
      } finally {
        await server.close();
      }
    }
    else if (name === "vertex") cli.run([...RUN, "--backend", "vertex"]);
    else if (name === "unknown-backend") cli.run([...RUN, "--backend", "opneai"]);
    else if (name === "no-provider") {
      cli.run(RUN);
      cli.run([...RUN, "--backend", "echo"]);
    } else if (name === "keyless") {
      addKeylessAccount(cli, false);
      cli.run(["providers", "check", LOCAL_MODEL]);
    } else if (name === "vertex-notice") {
      // Standard input is empty, so the chat session ends at once, with 0 turns and no request.
      const env = placeholderKey(cli);
      const hiddenEnv = cli.noNetwork();
      cli.run(["chat", "--no-tui"], { env, hiddenEnv, stderrOnly: true });
      // The fix, checked by the test: with a backend named, no notice.
      cli.run(["chat", "--no-tui", "--backend", "echo"], { env, hiddenEnv, hidden: true });
    } else if (name === "memory-notice") {
      // Semantic recall is opt-in: the key plus OMEGA_SEMANTIC_RECALL=1.
      const key = placeholderKey(cli);
      const env = { ...key, OMEGA_SEMANTIC_RECALL: "1" };
      // The session sets OMEGA_OFFLINE=1, which keeps recall lexical; clear it, and block the network instead.
      const hiddenEnv = { ...cli.noNetwork(), OMEGA_OFFLINE: "" };
      const store = ["--content", "Production requires two approvals", "--importance", "0.8", "--workspace-id", "acme"];
      const search = ["memory", "search", "--query", "approvals", "--workspace-id", "acme"];
      cli.run(["memory", "put", ...store], { env, hiddenEnv });
      cli.run(search, { env, hiddenEnv });
      // The key alone embeds nothing: recall stays lexical, with no notice.
      cli.run(search, { env: key, hiddenEnv, hidden: true });
    } else throw new RangeError(`Unknown case ${name}. Cases: ${CASES.join(", ")}.`);
    return { transcript: cli.transcript, runs: cli.runs };
  } finally {
    cli.dispose();
  }
}

if (process.argv[1] === import.meta.filename) console.log((await main(process.argv[2])).transcript);
