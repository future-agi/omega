// StartBrowserSessionInput: a per-session browser container that a person watches over noVNC and an
// agent drives over the Chrome DevTools Protocol. Each field overrides one flag of its `docker run`.
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createContainerSandboxProvider, type StartBrowserSessionInput } from "@omega/core";

export const SESSIONS: Record<string, StartBrowserSessionInput> = {
  defaults: { sessionId: "review-1" }, // (1)
  overrides: {
    sessionId: "review-2",
    image: "registry.example.com/browser:1.4", // (2)
    memory: "1g",
    pidsLimit: 512,
    shmSize: "512m",
    novncPort: 6081, // (3)
    cdpPort: 9223,
    env: { START_URL: "https://example.com/checkout" }, // (4)
    startTimeoutMs: 30_000
  }
};

export async function main(binaryPath = "docker") {
  const base = await realpath(await mkdtemp(join(tmpdir(), "omega-browser-")));
  const provider = createContainerSandboxProvider({ binaryPath, baseDir: join(base, "workspaces") });
  const outcomes: Record<string, string> = {};
  try {
    for (const [label, input] of Object.entries(SESSIONS)) {
      try {
        const session = await provider.startBrowserSession(input);
        outcomes[label] = `noVNC ${session.host}:${session.novncPort}, CDP ${session.host}:${session.cdpPort}`; // (5)
        await provider.stopBrowserSession(session);
      } catch (error) {
        outcomes[label] = (error as { code?: string }).code ?? (error as Error).message;
      }
    }
  } finally {
    await rm(base, { recursive: true, force: true });
  }
  return outcomes;
}
