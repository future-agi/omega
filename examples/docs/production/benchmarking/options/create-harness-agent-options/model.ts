// CreateHarnessAgentOptions: which model the benchmark agent runs on. `model` is a spec string that
// is resolved when the agent is created; `provider` replaces it; `apiKey` and `env` are where the
// key comes from. Nothing here calls a model.
import { createHarnessAgent, leanProfile } from "@omega/agent-harness";
import type { ModelProvider } from "@omega/core";

export function main(provider: ModelProvider, env: NodeJS.ProcessEnv, apiKey: string) {
  const offline = createHarnessAgent({ model: "echo", sandboxKind: "local" }); // (1)
  const fromEnv = createHarnessAgent({ model: "openai:gpt-6-luna", env, sandboxKind: "local" }); // (2)
  const explicitKey = createHarnessAgent({ model: "openai:gpt-6-luna", apiKey, env: {}, sandboxKind: "local" }); // (3)
  const injected = createHarnessAgent({
    model: "openai:gpt-6-luna",
    provider, // (4)
    profile: leanProfile(),
    sandboxKind: "local"
  });
  return { offline, fromEnv, explicitKey, injected };
}

export function refusals() {
  const attempt = (create: () => unknown) => {
    try {
      create();
      return "created";
    } catch (error) {
      return (error as Error).message;
    }
  };
  return {
    noKey: attempt(() => createHarnessAgent({ model: "openai:gpt-6-luna", env: {}, sandboxKind: "local" })), // (5)
    defaultModel: attempt(() => createHarnessAgent({ env: {}, sandboxKind: "local" })), // (6)
    badSpec: attempt(() => createHarnessAgent({ model: "gpt-6-luna", sandboxKind: "local" }))
  };
}
