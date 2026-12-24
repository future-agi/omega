import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { EchoModelProvider } from "@omega/core";
import { describeApprovalFactor } from "./approval-risk-gloss.js";
import { createChatToolRuntime } from "./tool-runtime.js";
import type { ChatConfirmRequest } from "./types.js";

describe("web_fetch artifact write card", () => {
  it("explains itself and offers once or deny only, since its text names one URL", async () => {
    const workspaceRoot = await mkdtemp(path.join(os.tmpdir(), "omega-artifact-card-"));
    try {
      const asked: ChatConfirmRequest[] = [];
      const fetchImpl = vi.fn(
        async () =>
          new Response("<html><head><title>Fixture</title></head><body>page</body></html>", {
            status: 200,
            headers: { "content-type": "text/html" },
          }),
      );
      const runtime = await createChatToolRuntime({
        provider: new EchoModelProvider(),
        config: {},
        workspaceRoot,
        io: {
          fetch: fetchImpl as typeof fetch,
          confirm: async (request) => {
            asked.push(request);
            return false;
          },
        },
        json: true,
        isTty: false,
        buildBaseTools: () => [],
        loadMcpTools: async () => ({ tools: [], notes: [], diagnostics: [] }),
        discoverPlatformTools: async () => ({ tools: [], notes: [] }),
      });
      const webFetch = runtime.baseTools.find((entry) => entry.name === "web_fetch")!;
      const sandbox = await runtime.sandboxFactory({} as never, {} as never, {} as never);
      const result = await webFetch.execute({ url: "https://fixture.example/a?x=1" }, {
        sandbox,
      } as never);

      expect(asked).toHaveLength(1);
      expect(asked[0]).toMatchObject({ factor: "web_fetch_artifact_write", grants: [] });
      expect(describeApprovalFactor("web_fetch_artifact_write")).toMatch(/saves the fetched page/);
      // Deny skips the save only; the model still gets the page.
      expect(result).toMatchObject({ ok: true, title: "Fixture", artifact: { saved: false } });
    } finally {
      await rm(workspaceRoot, { recursive: true, force: true });
    }
  });
});
