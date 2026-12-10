import { expect, it } from "vitest";
import { piiRedactionMiddleware } from "./prebuilt-middleware.js";
import type { ModelResponse } from "./types.js";

class Reply { get content(): string { return "write to person@example.com"; } }

it("transforms getter-backed response content at the output boundary", async () => {
  const middleware = piiRedactionMiddleware({ applyTo: ["output"] });
  const out = await middleware.afterModel!(new Reply() as unknown as ModelResponse, {} as never) as ModelResponse | undefined;
  expect(out?.content).toBe("write to [REDACTED_EMAIL]");
});

it("never reads options inherited from Object.prototype", async () => {
  const proto = Object.prototype as Record<string, unknown>;
  try {
    proto.strategy = "block";
    const middleware = piiRedactionMiddleware({ applyTo: ["output"] });
    const out = await middleware.afterModel!({ content: "person@example.com" } as ModelResponse, {} as never) as ModelResponse | undefined;
    expect(out?.content).toBe("[REDACTED_EMAIL]");
  } finally { delete proto.strategy; }
});
