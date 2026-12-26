import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ModelRequest } from "@omega/core";
import { markTestFetch } from "@omega/core/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loginCommand } from "./auth-command.js";
import { resolveChatBackend } from "./chat/backend-resolution.js";
import { augmentArgsWithConfig, loadChatConfig } from "./chat/config.js";
import { CONNECT_VENDORS, DEFAULT_MODELS } from "./connect/backend.js";
import { OmegaConnectStore } from "./connect/store.js";

const FIXTURE_KEY = ["fixture", "login", "then", "chat"].join("-");

/** Need more than a key (a resource, an account or a project), or no key at all: a login alone sends nothing. */
const NOT_BY_KEY_ALONE: ReadonlySet<string> = new Set([
  "azure",
  "snowflake-cortex",
  "vertex",
  "ollama",
  "lmstudio",
]);

describe("omega login <vendor> --api-key, then omega chat", () => {
  let home: string;
  beforeEach(() => {
    home = mkdtempSync(path.join(tmpdir(), "omega-login-then-chat-"));
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    rmSync(home, { recursive: true, force: true });
  });

  it.each(CONNECT_VENDORS.filter((vendor) => !NOT_BY_KEY_ALONE.has(vendor)))(
    "sends %s its default model as the vendor names it",
    async (vendor) => {
      const sent: unknown[] = [];
      const fetchImpl = markTestFetch((async (_url: unknown, init?: RequestInit) => {
        const model =
          typeof init?.body === "string"
            ? (JSON.parse(init.body) as { model?: unknown }).model
            : undefined;
        if (model !== undefined) sent.push(model);
        // `token` and `headers` are what GitLab answers when it is asked for its short-lived token first.
        return Response.json({
          choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
          token: "fixture",
          headers: {},
        });
      }) as unknown as typeof fetch);
      vi.stubGlobal("fetch", fetchImpl);
      const env = { HOME: home, OMEGA_HOME: home } as NodeJS.ProcessEnv;

      const stdout = { write: () => true };
      const code = await loginCommand([vendor, "--api-key", "--key", FIXTURE_KEY], {
        stdout,
        stderr: stdout,
        env,
        store: new OmegaConnectStore({ dir: home }),
        isTty: false,
        fetch: fetchImpl,
      });
      expect(code).toBe(0);
      sent.length = 0;

      const config = loadChatConfig(home, env);
      const resolved = await resolveChatBackend(
        { env, fetch: fetchImpl },
        augmentArgsWithConfig([], config),
        { config },
      );
      if (!resolved.ok) throw new Error(resolved.message);
      // Only what is sent counts here: the answer above is a Chat Completions one, which not every vendor speaks.
      await resolved.provider
        .generate({
          agent: { id: "a", name: "A", instructions: "", model: "m" },
          messages: [{ role: "user", content: "hi" }],
          tools: [],
          modalities: ["text"],
        } as unknown as ModelRequest)
        .catch(() => undefined);
      expect(sent).toEqual([DEFAULT_MODELS[vendor]]);
    },
  );
});
