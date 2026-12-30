/** Which model a start takes on a gateway that somebody signed in to before, when nobody named one. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ChatCommandIo } from "../chat-command.js";
import { VENDOR_PROFILES } from "../connect/vendor-metadata.js";
import { saveGatewayAuth } from "../gateway-auth-store.js";
import { resolveChatBackend, resolveGatewayLaunchModel } from "./backend-resolution.js";
import { askGatewayForFirst } from "./gateway-first-model.js";
import { modelSaid } from "./model-name.js";

const FIRST = `openai/${VENDOR_PROFILES.openai.defaultModel}`;

let home: string;
let env: NodeJS.ProcessEnv;
beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), "gateway-start-"));
  env = { HOME: home, OMEGA_HOME: path.join(home, ".omega") };
  signIn();
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

function signIn(defaultModel?: string): void {
  saveGatewayAuth(
    {
      gatewayUrl: "https://gateway.example",
      authMode: "api_key",
      accessToken: "made-up",
      user: { id: "u1", email: "a@example.com", name: "A" },
      org: { id: "o1", name: "Example", plan: "team" },
      ...(defaultModel === undefined ? {} : { defaultModel }),
    },
    env,
  );
}

async function start(
  who: "person" | "script",
  args: readonly string[] = [],
  more: NodeJS.ProcessEnv = {},
  says: (line: string) => void = () => undefined,
) {
  const asked: string[] = [];
  const fetch = vi.fn(async (url: string | URL | Request) => {
    asked.push(new URL(String(url)).pathname);
    return Response.json({ object: "list", data: [{ id: "openai/gpt-5-mini" }, { id: FIRST }] });
  });
  const io = { env: { ...env, ...more }, fetch, stdout: { write: () => true } };
  const started = await resolveChatBackend(
    io as unknown as ChatCommandIo,
    args,
    who === "person" ? { onNotice: says } : {},
  );
  return { model: started.ok ? started.model : started.message, asked };
}

it("the first chat of a person asks the gateway once, and every later chat takes the same model", async () => {
  expect(await start("person")).toEqual({ model: FIRST, asked: ["/v1/models"] });
  expect(await start("person")).toEqual({ model: FIRST, asked: [] });
});

it("a script keeps its model after such a chat, and takes the new one after the next sign-in", async () => {
  const before = await start("script");
  await start("person");
  expect(await start("script")).toEqual(before);
  await askGatewayForFirst({
    gatewayUrl: "https://gateway.example",
    accessToken: "made-up",
    env,
    fetchImpl: async () => Response.json({ object: "list", data: [{ id: FIRST }] }),
  });
  expect(await start("script")).toEqual({ model: FIRST, asked: [] });
});

it("a script does not ask, and a model that somebody named stays", async () => {
  expect((await start("script")).asked).toEqual([]);
  expect(await start("person", [], { OMEGA_MODEL: "team/our-model" })).toEqual({
    model: "team/our-model",
    asked: [],
  });
  signIn("team/saved");
  expect(await start("person")).toEqual({ model: "team/saved", asked: [] });
});

it("the first chat says once that it answers with another model, and that scripts keep theirs", async () => {
  const kept = modelSaid(String((await start("script")).model));
  const said: string[] = [];
  const line = (text: string) => said.push(text);
  await start("person", [], {}, line);
  expect(said).toEqual([
    `${modelSaid(FIRST)} answers now. Your scripts keep ${kept}. /model changes them too.`,
  ]);
  await start("person", [], {}, line);
  expect(said).toHaveLength(1);
});

it("the first frame of a signed-in chat names the model that chat starts on", async () => {
  expect(await start("person")).toEqual({ model: FIRST, asked: ["/v1/models"] });
  expect(resolveGatewayLaunchModel([], env)).toBe(FIRST);
});
