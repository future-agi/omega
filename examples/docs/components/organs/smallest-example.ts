// The smallest organ: a completion check the agent does not control. The agent says the deploy is
// done before it ran the deploy tool; the check reads the world, refutes the claim, and the agent
// goes back to work until the check passes.
import {
  OMEGA_ADVERSARIAL_VERIFY_PROTOCOL,
  runAgent,
  tool,
  type AdversarialVerifier
} from "@omega/core";

export async function main(model = process.env.OMEGA_LIVE_MODEL ?? "openai:gpt-4o-mini") {
  const live = new Set<string>();
  const deploy = tool({
    name: "deploy",
    description: "Deploy one version of a service.",
    inputSchema: { service: "string", version: "string" },
    execute: ({ service, version }: { service: string; version: string }) => {
      live.add(`${service}@${version}`);
      return { deployed: `${service}@${version}` };
    }
  });

  const isLive: AdversarialVerifier = { // (1)
    verify: async () =>
      live.has("billing@2.4.1")
        ? { protocol: OMEGA_ADVERSARIAL_VERIFY_PROTOCOL, verdict: "likely_correct", accept: true }
        : {
            protocol: OMEGA_ADVERSARIAL_VERIFY_PROTOCOL,
            verdict: "likely_wrong",
            accept: false,
            refutation: "billing@2.4.1 is not live."
          }
  };

  const result = await runAgent(
    {
      name: "Release",
      instructions: "Deploy what you are asked to, then confirm in one sentence.",
      model,
      tools: [deploy]
    },
    "Deploy billing 2.4.1.",
    { adversarialVerify: { verifier: isLive, maxRetries: 1 } } // (2)
  );
  const check = result.metadata?.adversarialVerification as { status: string } | undefined;
  console.log(`live:   ${[...live].join(", ")}`);
  console.log(`answer: ${result.content}`);
  console.log(`check:  ${check?.status}`);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
