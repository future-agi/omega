import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const SOURCE = fileURLToPath(new URL(".", import.meta.url));
/** The files that start workers or run them. */
const FILES = /^(?:agent-mailbox|code-worker|delegated-work|subagent|swarm|worker)[a-z-]*\.ts$/;
/** An option and the first name of the value it gets in a list: `"--to", context.workerId`. */
const PAIR = /"(--[a-z][a-z-]*)",\s*(`(?:omega:\/\/)?|[A-Za-z][\w.]*\(?)/g;
/** A value that was looked at, a number, or a text that begins with Omega's own word. */
const SAFE = ["forwardedId(", "String(", "`omega://"];
/** The person's own options and lines, Omega's own files, addresses and clock: nothing of a message, a plan or a record. */
const OWN: Readonly<Record<string, readonly string[]>> = {
  // No list for a worker: the names of the two options, for the words at a limit.
  "code-worker-chat-runtime.ts": ["--spend-max-usd tokens"],
  "code-worker-command.ts": [
    "--interactive-session-store storePath",
    "--mailbox-session-id sessionId",
    "--mailbox-store mailboxStorePath",
    "--store storePath",
  ],
  "code-worker-mailbox-run-plan.ts": [
    "--created-at input.now",
    "--mailbox-session-id input.sessionId",
    "--mailbox-store input.transport.mailboxStorePath",
    "--server input.transport.serverUrl",
    "--server-api-key-env serverApiKeyEnv",
  ],
  "code-worker-patch-capture-persistence.ts": ["--numstat diffBase"],
  "code-worker-provider-names.ts": ["--provider typed"],
  "code-worker-repl-command.ts": ["--task freshTask", "--task task"],
  "delegated-work-code-worker-admit-command.ts": [
    "--ack-evidence-ref adapterRecordRef",
    "--adapter-store adapterStorePath",
    "--arg value",
    "--cwd valueAfter(",
    "--mailbox-store mailboxStorePath",
    "--pass-env value",
    "--store delegatedWorkStorePathValue",
    "--subagent-session-store subagentSessionStorePath",
    "--task-delivery valueAfter(",
    "--timeout-ms valueAfter(",
  ],
  "delegated-work-command-runner.ts": ["--file file", "--file modules", "--no-pager `"],
  "delegated-work-dispatch-helpers.ts": [
    "--mailbox-store context.mailboxStorePath",
    "--store context.delegatedWorkStorePath",
    "--subagent-session-store context.subagentSessionStorePath",
  ],
  "delegated-work-native-code-worker.ts": [
    "--mailbox-store context.mailboxStorePath",
    "--mailbox-store context.mailboxStorePath",
    "--store context.delegatedWorkStorePath",
    "--store context.delegatedWorkStorePath",
  ],
  "delegated-work-worker-pool-helpers.ts": [
    "--adapter-store adapterStore",
    "--arg value",
    "--command command",
    "--command worker.command",
    "--cwd worker.cwd",
    "--mailbox-store delegatedWorkWorkerPoolMailboxStorePath(",
    "--server serverUrl",
    "--store delegatedWorkWorkerPoolDelegatedWorkStorePath(",
    "--subagent-session-store delegatedWorkWorkerPoolSubagentSessionStorePath(",
  ],
  "subagent-command.ts": ["--max-concurrent limit", "--max-depth limit"],
};

describe("the lists of options a worker is started with", () => {
  it("take every value that is not the person's or Omega's own through forwardedText or forwardedId", () => {
    const found: Record<string, string[]> = {};
    for (const file of readdirSync(SOURCE).filter(
      (name) => FILES.test(name) && !name.includes(".test"),
    )) {
      const text = readFileSync(`${SOURCE}/${file}`, "utf8").replaceAll(
        /forwardedText\(\s*"--[a-z-]+", /g,
        "forwardedText(",
      );
      for (const [, option, value] of text.matchAll(PAIR)) {
        if (!SAFE.includes(value!)) (found[file] ??= []).push(`${option} ${value}`);
      }
    }
    for (const pairs of Object.values(found)) pairs.sort();
    expect(found).toEqual(OWN);
  });
});
