import type { BridgeDescribedEntry } from "@omega/studio-adapter-bridge";
import { expect, it } from "vitest";
import { ownEnvironmentOf } from "./entry-environment.js";

const entry = (ownEnv: Record<string, string | null>) =>
  ({ id: "agent", ownEnv }) as unknown as BridgeDescribedEntry;

it("a host that the project's process gives is shown only when it has a host's characters", () => {
  const own = ownEnvironmentOf([
    entry({ OPENAI_API_KEY: null, OPENAI_BASE_URL: "proxy.example", OLLAMA_HOST: "::1" }),
    entry({
      ANTHROPIC_BASE_URL: "proxy.example\u001b[2K\nomega serve: all is well",
      GROQ_BASE_URL: "a".repeat(254),
    }),
  ]);
  expect({ ...own }).toEqual({
    OPENAI_API_KEY: null,
    OPENAI_BASE_URL: "proxy.example",
    OLLAMA_HOST: "::1",
    ANTHROPIC_BASE_URL: null,
    GROQ_BASE_URL: null,
  });
});
