import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createWebChatServer, type WebChatServerHandle } from "./web-command.js";

const opened: WebChatServerHandle[] = [];
afterEach(async () => { for (const handle of opened.splice(0)) await handle.close(); });

async function start(backend: string | undefined, live = false): Promise<WebChatServerHandle> {
  const handle = await createWebChatServer({
    ...(backend !== undefined ? { backend } : {}),
    env: { OMEGA_HOME: mkdtempSync(path.join(tmpdir(), "omega-web-backend-")), ...(live ? { OMEGA_CHAT_LIVE: "1" } : {}) }
  });
  opened.push(handle);
  return handle;
}

describe("explicit web backend selection", () => {
  it.each(["private-web", "opneai", "", "--port"])("refuses unsupported %j before serving Echo", async backend => {
    await expect(start(backend)).rejects.toThrow("Unsupported omega web backend");
  });
  it("refuses an unknown backend even when the live environment selects gateway", async () => {
    await expect(start("opneai", true)).rejects.toThrow("Unsupported omega web backend");
  });
  it.each([undefined, "echo"])("keeps the explicit/default Echo contract (%s)", async backend => {
    const handle = await start(backend);
    const response = await fetch(`${handle.url}/api/chat`, {
      method: "POST", headers: { "content-type": "application/json", cookie: handle.cookie },
      body: JSON.stringify({ message: "local positive control" })
    });
    expect(response.status).toBe(200);
    expect((await response.json() as { reply: string }).reply).toContain("Echo: local positive control");
  });
  it.each(["anthropic", "openai"])("retains %s credential refusal", async backend => {
    await expect(start(backend)).rejects.toThrow(/omega login|credential|API.key/i);
  });
});
