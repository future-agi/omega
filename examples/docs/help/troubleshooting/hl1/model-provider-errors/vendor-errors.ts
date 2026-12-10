/**
 * Plumbing for the model-provider-errors page: one vendor refusal per entry, in the vendor's own wire
 * format (the status and error type the vendor documents; the message text is an example, shortened
 * where the vendor's is long), and two failures with no HTTP reply at all (a server that never
 * answers, and a port where nothing listens). The page quotes what the real provider code makes of
 * each.
 */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { ReplayFixture } from "@omega/core/testing";

const OPENAI = "https://api.openai.com/v1/responses";
const ANTHROPIC = "https://api.anthropic.com/v1/messages";

export interface VendorRefusal {
  /** The `vendor:model` string of the agent that meets this refusal. */
  readonly model: string;
  readonly status: number;
  readonly body: unknown;
}

/** The refusals, keyed by the case name the page's `what-you-see.ts <case>` commands use. */
export const REFUSALS = {
  "invalid-key": {
    model: "openai:gpt-4o-mini",
    status: 401,
    body: {
      error: {
        message: "Incorrect API key provided. You can find your API key at https://platform.openai.com/account/api-keys.",
        type: "invalid_request_error",
        param: null,
        code: "invalid_api_key"
      }
    }
  },
  "anthropic-key": {
    model: "anthropic:claude-sonnet-4-6",
    status: 401,
    body: { type: "error", error: { type: "authentication_error", message: "invalid x-api-key" } }
  },
  forbidden: {
    model: "anthropic:claude-sonnet-4-6",
    status: 403,
    body: {
      type: "error",
      error: { type: "permission_error", message: "Your API key does not have permission to use the specified resource." }
    }
  },
  "model-not-found": {
    model: "openai:gpt-4o-mini",
    status: 404,
    body: {
      error: {
        message: "The model `gpt-4o-mini` does not exist or you do not have access to it.",
        type: "invalid_request_error",
        param: null,
        code: "model_not_found"
      }
    }
  },
  "rate-limit": {
    model: "openai:gpt-4o-mini",
    status: 429,
    body: { error: { message: "Rate limit reached for gpt-4o-mini.", type: "requests", code: "rate_limit_exceeded" } }
  },
  quota: {
    model: "openai:gpt-4o-mini",
    status: 429,
    body: {
      error: {
        message: "You exceeded your current quota, please check your plan and billing details.",
        type: "insufficient_quota",
        param: null,
        code: "insufficient_quota"
      }
    }
  },
  "context-length": {
    model: "openai:gpt-4o-mini",
    status: 400,
    body: {
      error: {
        message: "This model's maximum context length is 128000 tokens.",
        type: "invalid_request_error",
        param: "input",
        code: "context_length_exceeded"
      }
    }
  },
  "prompt-too-long": {
    model: "anthropic:claude-sonnet-4-6",
    status: 400,
    body: {
      type: "error",
      error: { type: "invalid_request_error", message: "prompt is too long: 215402 tokens > 200000 maximum" }
    }
  },
  overloaded: {
    model: "anthropic:claude-sonnet-4-6",
    status: 529,
    body: { type: "error", error: { type: "overloaded_error", message: "Overloaded" } }
  }
} as const satisfies Record<string, VendorRefusal>;

export type RefusalCase = keyof typeof REFUSALS;

/** A fixture whose one exchange answers the agent's first request with the refusal. */
export function refusalFixture(name: RefusalCase): ReplayFixture {
  const refusal: VendorRefusal = REFUSALS[name];
  const url = refusal.model.startsWith("anthropic:") ? ANTHROPIC : OPENAI;
  return { exchanges: [{ request: { method: "POST", url }, response: { status: refusal.status, json: refusal.body } }] };
}

/** A loopback server that accepts every request and never answers it. */
export async function silentServer(): Promise<{ readonly baseUrl: string; close(): Promise<void> }> {
  const server: Server = createServer(() => {});
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      })
  };
}

/** A loopback base URL where nothing listens: a port that was free a moment ago. */
export async function deadBaseUrl(): Promise<string> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return `http://127.0.0.1:${port}/v1`;
}
