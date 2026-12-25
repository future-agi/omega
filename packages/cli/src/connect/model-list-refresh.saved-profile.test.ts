import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { createProfile, setActiveProfile } from "../chat/profiles.js";
import { refreshModelList } from "./model-list-refresh.js";
import { RedactedSecret } from "./redacted-secret.js";
import { OmegaConnectStore } from "./store.js";

const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});
const KEY = (name: string): string => ["sk", "made", "up", name, "0123456789abcdef"].join("-");
type Where = "store" | "file" | "none";

async function put(home: string, name: string, where: Where): Promise<void> {
  if (where === "file") writeFileSync(path.join(home, "openai.key"), KEY(name), { mode: 0o600 });
  if (where === "store") {
    const secret = new RedactedSecret(KEY(name));
    await new OmegaConnectStore({ dir: home }).setCredential({
      vendor: "openai",
      authMode: "apiKey",
      secret,
    });
  }
}

it.each([
  ["store", "store", "work"],
  ["file", "store", "work"],
  ["store", "file", "work"],
  ["file", "none", "work"],
  ["none", "store", "base"],
  ["none", "file", "base"],
] as const)(
  "asks for the models with the key a chat uses: profile %s, base home %s",
  async (own, other, sent) => {
    const base = mkdtempSync(path.join(tmpdir(), "omega-model-list-home-"));
    folders.push(base);
    const env: NodeJS.ProcessEnv = { HOME: base, OMEGA_HOME: base };
    createProfile({ name: "work", env });
    setActiveProfile(env, "work");
    await put(path.join(base, "profiles", "work"), "work", own);
    await put(base, "base", other);
    const keys = new Set<string>();
    const fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const key = new Headers(init?.headers).get("authorization");
      if (key !== null) keys.add(key.replace("Bearer ", ""));
      return new Response("{}", { status: 400 });
    }) as typeof globalThis.fetch;
    await refreshModelList({ env, fetch, trigger: "manual" });
    expect([...keys]).toEqual([KEY(sent)]);
  },
);
