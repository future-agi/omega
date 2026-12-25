// omega doctor says before the server is started which host a provider's key goes to when it goes without the address that is set for it.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { DOCTOR_PROVIDER_ADDRESS_ID, withProviderAddressRow } from "./provider-address.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function project(manifest?: unknown): string {
  const root = mkdtempSync(path.join(tmpdir(), "doctor-provider-address-"));
  roots.push(root);
  if (manifest !== undefined)
    writeFileSync(
      path.join(root, "omega.studio.json"),
      typeof manifest === "string" ? manifest : JSON.stringify(manifest),
    );
  return root;
}
const bridge = (...env: string[]) => ({ bridge: { command: ["python3", "agent.py"], env } });
const shell = { OPENAI_API_KEY: "synthetic", OPENAI_BASE_URL: "https://gateway.example/v1" };

it("names a key that bridge.env gives without its address, and both ways out", () => {
  const [row, ...rest] = withProviderAddressRow([], shell, project(bridge("OPENAI_API_KEY")));
  expect(rest).toEqual([]);
  expect(row).toMatchObject({ id: DOCTOR_PROVIDER_ADDRESS_ID, group: "project", status: "warn" });
  expect(row!.measured).toBe(
    "omega serve: OPENAI_API_KEY and the prompts go to api.openai.com, unless the project sets an address of its own: bridge.env names the key but not OPENAI_BASE_URL, which is set here.",
  );
  expect(row!.fixHint).toBe(
    'To use that address, name it too: "env": ["OPENAI_API_KEY", "OPENAI_BASE_URL"] in omega.studio.json. If api.openai.com is meant, start omega serve with OPENAI_BASE_URL= (empty).',
  );
});

it("names a key on the operator's list without its address", () => {
  const env = { ...shell, OMEGA_BRIDGE_ENV_PASSTHROUGH: "DATABASE_URL,OPENAI_API_KEY" };
  const [row] = withProviderAddressRow([], env, project());
  expect(row!.fixHint).toBe(
    "To use that address, name it too: OMEGA_BRIDGE_ENV_PASSTHROUGH=DATABASE_URL,OPENAI_API_KEY,OPENAI_BASE_URL. If api.openai.com is meant, start omega serve with OPENAI_BASE_URL= (empty).",
  );
});

it("adds no row when there is nothing to say", () => {
  const both = "OPENAI_API_KEY,OPENAI_BASE_URL";
  for (const [env, root] of [
    [shell, project()],
    [shell, project("not json")],
    [shell, project({ bridge: { env: "OPENAI_API_KEY" } })],
    [shell, project(bridge("OPENAI_API_KEY", "OPENAI_BASE_URL"))],
    [{ ...shell, OPENAI_BASE_URL: "" }, project(bridge("OPENAI_API_KEY"))],
    [{ ...shell, OPENAI_BASE_URL: "https://api.openai.com/v1" }, project(bridge("OPENAI_API_KEY"))],
    [{ ...shell, OMEGA_BRIDGE_ENV_PASSTHROUGH: "OTHER" }, project(bridge("OPENAI_API_KEY"))],
    [{ ...shell, OMEGA_BRIDGE_ENV_PASSTHROUGH: both }, project()],
    [
      {
        ...shell,
        GROQ_API_KEY: "synthetic",
        GROQ_BASE_URL: "https://gateway.example",
        OMEGA_BRIDGE_ENV_PASSTHROUGH: `${both},GROQ_API_KEY`,
      },
      project(bridge("OPENAI_API_KEY", "OPENAI_BASE_URL")),
    ],
  ] as const)
    expect(withProviderAddressRow([], env, root)).toEqual([]);
});
