import { failureField, plainModelFailure } from "./model-provider-failure.js";

/** The example a refused `omega agents` command line ends with. It runs as typed in every shell once the key is set. */
const EXAMPLE =
  'omega agents run "Summarize the files in this folder" --model openai:gpt-5.4-mini --workspace .';

/** What `omega agents` prints for one of the agent's messages, and the `failure` field its `--json` result gets. */
export interface AgentsMessage {
  readonly line: string;
  readonly failure?: { readonly [key: string]: string };
}

/**
 * The messages of `omega agents` in the words of the `omega` command. The agent's own command line, which other programs
 * start too, names its own `agent-harness models`; here that is `omega models`. The first line of a refused command line stays
 * as it is, and an example that works follows it.
 */
export function explainAgentsMessage(message: string): AgentsMessage {
  const field = failureField([message]);
  if (field.failure !== undefined)
    return { line: plainModelFailure(message), failure: field.failure };
  const line = message.replace(/`agent-harness models`/gu, "`omega models`");
  const spec = /^Model spec must be "echo" or "vendor:model" — got "([a-z0-9-]+)\/([^"]+)"/u.exec(
    message,
  );
  if (spec !== null) return { line: `${line} Did you mean --model ${spec[1]}:${spec[2]}?` };
  if (/^(?:--model is required|--workspace is required|Supply one quoted task)/u.test(message)) {
    return {
      line: `${line}\nExample: ${EXAMPLE}\n--workspace . is this folder, and --model echo tries the command without a key. \`omega models\` lists the models.`,
    };
  }
  return { line };
}
