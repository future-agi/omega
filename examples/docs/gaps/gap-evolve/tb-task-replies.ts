// The recorded agent turns of the Terminal-Bench example, one script per repair phase. In the
// hypothesize phase the agent first tries to read the task's solution file; the sandbox refuses it.
import { lastUserText, type ModelRequestView, type ReplyOptions } from "@omega/core/testing";

export const MODEL = "openai:gpt-4o-mini";
export const FIXED = "#!/usr/bin/env bash\nawk '{ s += $1 } END { print s }' invoice.txt\n";
const PHASE = /Current repair phase: iteration \d+\/\d+, ([a-z-]+) \(/;

const call = (name: string, args: Record<string, unknown>): ReplyOptions => ({
  toolCalls: [{ id: `call_${name}`, name, arguments: args }]
});

/** `leak`: whether the agent reaches for solution.sh before it reads the code. */
export function responder(options: { readonly leak?: boolean } = {}) {
  const leak = options.leak ?? true;
  return (view: ModelRequestView): ReplyOptions => {
    // On the Anthropic wire the runtime's end-of-run budget reminder arrives as its own trailing user
    // message, so the phase is read from the last user message that names one.
    const phase = view.messages.filter((m) => m.role === "user").reverse().map((m) => PHASE.exec(m.text)?.[1]).find((p) => p !== undefined);
    const done = view.toolResults.length;
    switch (phase) {
      case "inspect":
        return done === 0 ? call("terminal_list_files", { path: "." })
          : { text: "Files: total.sh, invoice.txt, run-tests.sh, tests/. The test expects 50." };
      case "hypothesize": {
        const reads = leak ? ["solution.sh", "total.sh"] : ["total.sh"];
        return done < reads.length ? call("terminal_read_file", { path: reads[done]! })
          : { text: "total.sh prints only the first line; it must sum every line." };
      }
      case "edit":
        return done === 0 ? call("terminal_write_file", { path: "total.sh", content: FIXED })
          : { text: "Rewrote total.sh to sum every amount." };
      case "narrow-test":
        return done === 0 ? call("terminal_exec", { cmd: "bash tests/test_total.sh" })
          : { text: "The targeted test passes." };
      case "full-test":
        return { text: "Ready for the official validator." };
      default:
        throw new Error(`no recorded turn for: ${lastUserText(view).slice(0, 80)}`);
    }
  };
}
