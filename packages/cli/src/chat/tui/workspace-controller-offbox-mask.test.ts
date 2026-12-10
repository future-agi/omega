import { afterEach, describe, expect, it, vi } from "vitest";
import { createWorkspaceTuiController } from "./workspace-controller.js";

// Synthetic, intentionally unrelated values: the controller key is never put in env.
const ENV_SECRET = "syntheticFw121EnvironmentCredentialA19";
const OWN_KEY = "syntheticFw121ControllerCredentialB27";
const sources = ["environment", "controller API key"] as const;

interface CapturedRequest {
  readonly path: string;
  readonly method: string;
  readonly body: string;
  readonly authorization: string | null;
}

function captureTransport(options: { readonly title?: string; readonly apiKey?: string } = {}) {
  const calls: CapturedRequest[] = [];
  const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const path = new URL(String(url)).pathname;
    if (init?.body !== undefined) {
      expect(typeof init.body).toBe("string");
      calls.push({
        path,
        method: init.method ?? "GET",
        body: init.body as string,
        authorization: new Headers(init.headers).get("authorization")
      });
    }
    if (path.endsWith("/events")) {
      return new Response("", { headers: { "content-type": "text/event-stream" } });
    }
    return new Response(JSON.stringify(
      path === "/workspace/conversations" ? { conversation: { id: "mask-conversation" } } : {}
    ), { headers: { "content-type": "application/json" } });
  });
  const controller = createWorkspaceTuiController({
    baseUrl: "http://127.0.0.1:8787",
    ...options,
    fetch: fetchMock as unknown as typeof fetch
  });
  return { controller, calls };
}

function credential(source: typeof sources[number]): string {
  if (source === "environment") {
    vi.stubEnv("OMEGA_FW121_TEST_API_KEY", ENV_SECRET);
    return ENV_SECRET;
  }
  return OWN_KEY;
}

afterEach(() => vi.unstubAllEnvs());

describe("workspace controller off-box credential masking", () => {
  it.each(sources)("masks %s in the posted conversation title", async (source) => {
    const value = credential(source);
    const { controller, calls } = captureTransport({
      title: `Review ${value} safely`,
      ...(source === "controller API key" ? { apiKey: OWN_KEY } : {})
    });
    try {
      controller.submit("A benign prompt");
      await vi.waitFor(() => expect(calls).toHaveLength(1));
      expect(calls[0]).toMatchObject({ path: "/workspace/conversations", method: "POST" });
      expect(JSON.parse(calls[0]!.body)).toEqual({ input: "A benign prompt", title: "Review [redacted] safely" });
      expect(calls[0]!.body).not.toContain(value);
      expect(calls[0]!.authorization).toBe(source === "controller API key" ? `Bearer ${OWN_KEY}` : null);
    } finally {
      controller.stop();
    }
  });

  for (const { method, action, path, confirm } of [
    { method: "POST", action: "start", path: "/os/connectors/example/oauth/start", confirm: "" },
    { method: "DELETE", action: "disconnect", path: "/os/connectors/example/oauth", confirm: " --confirm" }
  ]) {
    it.each(sources)(`masks %s in the managed ${method} body`, async (source) => {
      const value = credential(source);
      const { controller, calls } = captureTransport(source === "controller API key" ? { apiKey: OWN_KEY } : {});
      try {
        controller.dispatchSlash!(`/connectors oauth ${action} example --agent review-${value}${confirm}`);
        await vi.waitFor(() => expect(calls).toHaveLength(1));
        expect(calls[0]).toMatchObject({ method, path });
        expect(JSON.parse(calls[0]!.body)).toEqual({ agentId: "review-[redacted]" });
        expect(calls[0]!.body).not.toContain(value);
        expect(calls[0]!.authorization).toBe(source === "controller API key" ? `Bearer ${OWN_KEY}` : null);
      } finally {
        controller.stop();
      }
    });

    it(`preserves benign managed ${method} bodies`, async () => {
      vi.stubEnv("OMEGA_FW121_TEST_API_KEY", ENV_SECRET);
      const { controller, calls } = captureTransport({ apiKey: OWN_KEY });
      try {
        controller.dispatchSlash!(`/connectors oauth ${action} example --agent reviewer${confirm}`);
        await vi.waitFor(() => expect(calls).toHaveLength(1));
        expect(calls[0]).toMatchObject({ method, path, body: '{"agentId":"reviewer"}' });
      } finally {
        controller.stop();
      }
    });
  }

  it("preserves a benign title while credentials are known", async () => {
    vi.stubEnv("OMEGA_FW121_TEST_API_KEY", ENV_SECRET);
    const { controller, calls } = captureTransport({ title: "Launch review", apiKey: OWN_KEY });
    try {
      controller.submit("A benign prompt");
      await vi.waitFor(() => expect(calls).toHaveLength(1));
      expect(calls[0]!.body).toBe('{"input":"A benign prompt","title":"Launch review"}');
    } finally {
      controller.stop();
    }
  });

  it.each(["create", "messages"] as const)("preserves credential-bearing %s input byte-for-byte", async (endpoint) => {
    vi.stubEnv("OMEGA_FW121_TEST_API_KEY", ENV_SECRET);
    // No leading/trailing whitespace: submit's existing trim is outside the masker contract.
    const input = `Discuss "${ENV_SECRET}"\n\tand ${OWN_KEY}; café \\ done`;
    const { controller, calls } = captureTransport({ apiKey: OWN_KEY });
    try {
      if (endpoint === "messages") controller.submit("Initial prompt");
      controller.submit(input);
      const count = endpoint === "messages" ? 2 : 1;
      await vi.waitFor(() => expect(calls).toHaveLength(count));
      const sent = calls[count - 1]!;
      expect(sent.path).toBe(endpoint === "create" ? "/workspace/conversations" : "/workspace/conversations/mask-conversation/messages");
      expect(sent.method).toBe("POST");
      expect(sent.body).toBe(JSON.stringify({ input }));
      expect(Buffer.from(JSON.parse(sent.body).input, "utf8")).toEqual(Buffer.from(input, "utf8"));
    } finally {
      controller.stop();
    }
  });
});
