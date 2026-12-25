import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ModelRequest } from "@omega/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { resolveBackendProvider } from "../backend-provider.js";
import { resolveChatBackend } from "./backend-resolution.js";

let home: string;
beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), "omega-prompt-place-"));
});
afterEach(() => {
  vi.unstubAllGlobals();
  rmSync(home, { recursive: true, force: true });
});

// An option a command adds for its provider must not move the system prompt to the place that is billed in full each time.
it.each([
  ["chat", "gpt-6.2-sol", { role: "developer", content: "Be brief." }],
  ["chat", "gpt-4o", { role: "user" }],
  ["run", "gpt-6.2-sol", { role: "developer", content: "Be brief." }],
  ["run", "gpt-4o", { role: "user" }],
])(
  "omega %s on OpenAI's own API starts the input with the right message for %s",
  async (command, model, first) => {
    const sent: { readonly url: string; readonly body: Record<string, any> }[] = [];
    vi.stubGlobal("fetch", async (url: unknown, init?: RequestInit) => {
      if (init?.body === undefined) return Response.json({ data: [] });
      sent.push({ url: String(url), body: JSON.parse(String(init.body)) });
      return Response.json({
        id: "resp_1",
        object: "response",
        status: "completed",
        model,
        output: [
          {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: "ok", annotations: [] }],
          },
        ],
      });
    });
    const env = { HOME: home, OMEGA_HOME: path.join(home, ".omega"), OPENAI_API_KEY: "stub" };
    const args = ["--backend", "openai", "--model", model];
    const found =
      command === "run"
        ? await resolveBackendProvider(args, env)
        : await resolveChatBackend({ env, workspace: home, isTty: false }, args);
    if (!found.ok) throw new Error(found.message);
    const request: ModelRequest = {
      agent: { id: "chat", name: "Chat", instructions: "Be brief.", model },
      messages: [
        { role: "system", content: "Be brief." },
        { role: "user", content: "hi" },
      ],
      tools: [],
      modalities: ["text"],
    };
    await found.provider.generate(request);
    expect(sent.map(({ url }) => url)).toEqual(["https://api.openai.com/v1/responses"]);
    expect(sent[0]!.body.input[0]).toMatchObject(first);
  },
);
