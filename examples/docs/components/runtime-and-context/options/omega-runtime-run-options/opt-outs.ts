// OmegaRuntimeRunOptions: the per-run opt-outs. One runtime has embodiment, curiosity and an
// adversarial verifier; a call with the three flags turns their effects off for that call only.
import {
  InMemoryTraceSink,
  OMEGA_ADVERSARIAL_VERIFY_PROTOCOL,
  OmegaRuntime,
  ProviderRegistry,
  RuntimeCuriosity,
  ToolRegistry,
  createEmbodimentProfile,
  createProviderFromModel,
  tool,
  type OmegaRuntimeRunOptions
} from "@omega/core";

export async function main() {
  let verifierCalls = 0;
  const fetchStatus = tool({
    name: "fetch_status",
    description: "Fetch the service status.",
    inputSchema: {},
    execute: () => ({ up: true })
  });
  const provider = createProviderFromModel("openai:gpt-4o-mini");
  const trace = new InMemoryTraceSink();
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(provider),
    tools: new ToolRegistry({ validateInput: true }).register(fetchStatus),
    trace,
    embodiment: createEmbodimentProfile({ enabled: true })!,
    curiosity: new RuntimeCuriosity({ baseSeed: 7 }),
    adversarialVerify: {
      verifier: {
        verify: async () => {
          verifierCalls += 1;
          const protocol = OMEGA_ADVERSARIAL_VERIFY_PROTOCOL;
          return { protocol, verdict: "likely_correct", accept: true };
        }
      }
    }
  });
  const agent = {
    id: "ops",
    name: "Ops",
    instructions: "Check the status.",
    model: provider.id,
    tools: ["fetch_status"]
  };
  const optOut: OmegaRuntimeRunOptions = {
    suppressEmbodimentEpisodeWrites: true, // (1)
    suppressAdaptiveToolObservations: true, // (2)
    skipAdversarialVerify: true // (3)
  };
  const lines: string[] = [];
  for (const [label, options] of [["default", {}], ["opted out", optOut]] as const) {
    const before = verifierCalls;
    const run = await runtime.run(agent, { input: "Is the status service up?" }, options);
    const events = trace.events.filter((event) => event.runId === run.id);
    const remembered = events.find((event) => event.kind === "embodiment.remembered");
    lines.push(
      `${label.padEnd(9)} episode written: ${remembered?.data.rememberId !== null}, ` +
        `curiosity observed: ${events.some((event) => event.kind === "curiosity.observed")}, ` +
        `verifier calls: ${verifierCalls - before}, ` +
        `skip traced: ${events.some((event) => event.kind === "model.adversarial_verify.skipped")}`
    );
  }
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();
