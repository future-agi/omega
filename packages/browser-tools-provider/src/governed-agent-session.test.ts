import { describe, expect, it } from "vitest";
import {
  InMemoryThreadStore,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse
} from "@omega/core";
import {
  createGovernedBrowserAgent,
  type GovernedBrowserRunOptions
} from "./governed-agent.js";

function recordingProvider(replies: readonly string[]): {
  provider: ModelProvider;
  requests: ModelRequest[];
} {
  const requests: ModelRequest[] = [];
  let turn = 0;
  const provider: ModelProvider = {
    id: "session-test-model",
    supports: ["text"],
    async generate(request: ModelRequest): Promise<ModelResponse> {
      requests.push(request);
      const reply = replies[turn] ?? `reply-${turn + 1}`;
      turn += 1;
      return { content: reply };
    }
  };
  return { provider, requests };
}

function makeBrowserAgent() {
  return createGovernedBrowserAgent({
    model: "session-test-model",
    allowedDomains: ["127.0.0.1"],
    browser: { screenshot: false }
  });
}

describe("governed browser agent top-level sessionId handling", () => {
  it("honours a top-level sessionId as run.sessionId and replays stored thread history on a second run", async () => {
    const threadStore = new InMemoryThreadStore();
    const { provider, requests } = recordingProvider([
      "Noted: your favorite tea is sencha.",
      "Your favorite tea is sencha."
    ]);
    const browserAgent = makeBrowserAgent();
    try {
      const first = await browserAgent.run(
        "My favorite tea is sencha.",
        { providers: [provider], threadStore, sessionId: "support-42" } as GovernedBrowserRunOptions
      );
      expect(first.sessionId).toBe("support-42");

      const second = await browserAgent.run(
        "What is my favorite tea?",
        { providers: [provider], threadStore, sessionId: "support-42" } as GovernedBrowserRunOptions
      );
      expect(second.sessionId).toBe("support-42");
      expect(requests).toHaveLength(2);
      const secondMessages = requests[1]!.messages.map((m) => ({ role: m.role, content: m.content }));
      expect(secondMessages).toEqual(
        expect.arrayContaining([
          { role: "user", content: "My favorite tea is sencha." },
          { role: "assistant", content: "Noted: your favorite tea is sencha." }
        ])
      );
      const stored = await threadStore.load("support-42");
      expect(stored).toHaveLength(4);
    } finally {
      await browserAgent.close();
    }
  });

  it("merges a top-level sessionId with existing run fields when run.sessionId is absent", async () => {
    const threadStore = new InMemoryThreadStore();
    const { provider } = recordingProvider(["Recorded under merged session."]);
    const browserAgent = makeBrowserAgent();
    try {
      const result = await browserAgent.run(
        "Store this turn.",
        {
          providers: [provider],
          threadStore,
          sessionId: "merged-17",
          run: { userId: "ada" }
        } as GovernedBrowserRunOptions
      );
      expect(result.sessionId).toBe("merged-17");
      const stored = await threadStore.load("merged-17");
      expect(stored).toHaveLength(2);
    } finally {
      await browserAgent.close();
    }
  });

  it("accepts matching top-level sessionId and run.sessionId", async () => {
    const threadStore = new InMemoryThreadStore();
    const { provider, requests } = recordingProvider(["Turn one ack.", "Turn two ack."]);
    const browserAgent = makeBrowserAgent();
    try {
      const first = await browserAgent.run(
        "Turn one.",
        {
          providers: [provider],
          threadStore,
          sessionId: "same-9",
          run: { sessionId: "same-9" }
        } as GovernedBrowserRunOptions
      );
      const second = await browserAgent.run(
        "Turn two.",
        {
          providers: [provider],
          threadStore,
          sessionId: "same-9",
          run: { sessionId: "same-9" }
        } as GovernedBrowserRunOptions
      );
      expect(first.sessionId).toBe("same-9");
      expect(second.sessionId).toBe("same-9");
      expect(requests[1]!.messages.some((m) => m.role === "user" && m.content === "Turn one.")).toBe(true);
    } finally {
      await browserAgent.close();
    }
  });

  it("refuses conflicting top-level sessionId and run.sessionId with a TypeError naming run: { sessionId }", async () => {
    const threadStore = new InMemoryThreadStore();
    const { provider, requests } = recordingProvider(["Should not execute."]);
    const browserAgent = makeBrowserAgent();
    try {
      await expect(
        browserAgent.run(
          "Conflict check.",
          {
            providers: [provider],
            threadStore,
            sessionId: "top-1",
            run: { sessionId: "nested-2" }
          } as GovernedBrowserRunOptions
        )
      ).rejects.toThrow(TypeError);
      await expect(
        browserAgent.run(
          "Conflict check.",
          {
            providers: [provider],
            threadStore,
            sessionId: "top-1",
            run: { sessionId: "nested-2" }
          } as GovernedBrowserRunOptions
        )
      ).rejects.toThrow(/run:\s*\{\s*sessionId\s*\}/);
      expect(requests).toHaveLength(0);
    } finally {
      await browserAgent.close();
    }
  });

  it("refuses non-string and empty top-level sessionId values with a TypeError naming run: { sessionId }", async () => {
    const threadStore = new InMemoryThreadStore();
    const { provider, requests } = recordingProvider(["Should not execute."]);
    const browserAgent = makeBrowserAgent();
    try {
      for (const invalid of [123, null, true, { id: "x" }, "", "   ", undefined]) {
        const opts = {
          providers: [provider],
          threadStore,
          sessionId: invalid
        } as unknown as GovernedBrowserRunOptions;
        await expect(browserAgent.run("Invalid check.", opts)).rejects.toThrow(TypeError);
        await expect(browserAgent.run("Invalid check.", opts)).rejects.toThrow(/run:\s*\{\s*sessionId\s*\}/);
      }
      expect(requests).toHaveLength(0);
    } finally {
      await browserAgent.close();
    }
  });

  it("keeps current behaviour when only run.sessionId is provided", async () => {
    const threadStore = new InMemoryThreadStore();
    const { provider, requests } = recordingProvider(["First canonical reply.", "Second canonical reply."]);
    const browserAgent = makeBrowserAgent();
    try {
      const first = await browserAgent.run(
        "Canonical turn one.",
        { providers: [provider], threadStore, run: { sessionId: "canonical-7" } }
      );
      const second = await browserAgent.run(
        "Canonical turn two.",
        { providers: [provider], threadStore, run: { sessionId: "canonical-7" } }
      );
      expect(first.sessionId).toBe("canonical-7");
      expect(second.sessionId).toBe("canonical-7");
      expect(requests[1]!.messages.some((m) => m.role === "user" && m.content === "Canonical turn one.")).toBe(true);
    } finally {
      await browserAgent.close();
    }
  });

  it("ignores an inherited sessionId on the options prototype", async () => {
    const threadStore = new InMemoryThreadStore();
    const { provider } = recordingProvider(["Prototype check reply."]);
    const browserAgent = makeBrowserAgent();
    try {
      const optionsWithProto = Object.assign(
        Object.create({ sessionId: "inherited-proto" }),
        { providers: [provider], threadStore }
      ) as GovernedBrowserRunOptions;
      const result = await browserAgent.run("Prototype check.", optionsWithProto);
      expect(result.sessionId).not.toBe("inherited-proto");
      expect(result.sessionId).toMatch(/^session_/);
    } finally {
      await browserAgent.close();
    }
  });

  it("forwards the aliased run.sessionId to the completion-repair run", async () => {
    const threadStore = new InMemoryThreadStore();
    const { provider } = recordingProvider([
      "Only one line.",
      "1) Checked step one.\n2) Checked step two."
    ]);
    const browserAgent = makeBrowserAgent();
    try {
      const result = await browserAgent.run(
        "1) Check step one.\n2) Check step two.",
        { providers: [provider], threadStore, sessionId: "repair-11" } as GovernedBrowserRunOptions
      );
      expect(result.sessionId).toBe("repair-11");
      expect(result.content).toBe("1) Checked step one.\n2) Checked step two.");
      const stored = await threadStore.load("repair-11");
      expect(stored).toHaveLength(4);
    } finally {
      await browserAgent.close();
    }
  });
});
