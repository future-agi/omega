// RunAgentOptions: `executedVerifierSandboxFactory`. The sandbox the executed-spec verifier works
// in, built apart from the agent's own. It is built only when that verifier is on.
import { InMemoryTraceSink, LocalSandbox, runAgent } from "@omega/core";

export async function main(workspace: string, verify = true) {
  const built: string[] = [];
  const trace = new InMemoryTraceSink();
  const support = {
    name: "Support",
    instructions: "Answer in one sentence.",
    model: "openai:gpt-4o-mini"
  };
  const input = { input: "Where is order A-1042?", sessionId: "task-7" };
  const verifier = { mode: "executed_spec", isolationUnavailable: "abstain" } as const; // (1)
  const result = await runAgent(support, input, {
    trace,
    ...(verify ? { adversarialVerify: verifier } : {}),
    executedVerifierSandboxFactory: (_agent, runInput) => {
      built.push(runInput.sessionId ?? ""); // (2)
      return new LocalSandbox(workspace);
    }
  });
  const verdicts = trace.events
    .filter((event) => event.kind.startsWith("model.adversarial_verify."))
    .map((event) => ({ kind: event.kind, ...event.data })); // (3)
  return { result, built, verdicts };
}

if (process.argv[1] === import.meta.filename) await main(process.cwd());
