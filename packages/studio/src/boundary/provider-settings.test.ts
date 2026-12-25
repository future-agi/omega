// A key and the address and settings that belong to it: one list, read by the loader, `omega deploy` and every adapter's test here.
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { providerSettingSecrets } from "./provider-setting-secrets.js";
import {
  PROVIDER_KEY_SETTINGS,
  keysWithoutTheirSettings,
  otherHostOf,
  providerSettingsBeside,
} from "./provider-settings.js";

const at = (relative: string): string =>
  fileURLToPath(new URL(`../../../../${relative}`, import.meta.url));
const values =
  (from: Readonly<Record<string, string>>) =>
  (name: string): string | undefined =>
    Object.hasOwn(from, name) ? from[name] : undefined;

/** Every adapter's own source, in both languages. A new one is in here without being named. */
const ADAPTERS = ["sdks/python/omega_bridge/adapters", "packages/bridge-runtime-node/src/adapters"]
  .flatMap((folder) =>
    readdirSync(at(folder))
      .filter((file) => /^[^_].*\.(?:py|ts|mjs)$/u.test(file))
      .map((file) => `${folder}/${file}`),
  )
  .map((file) => ({ file, source: readFileSync(at(file), "utf8") }));

it("is the same file in each package that uses it", () => {
  const own = readFileSync(at("packages/studio/src/boundary/provider-settings.ts"), "utf8");
  for (const copy of ["packages/agent-server/src/serve/auth", "packages/cli/src"])
    expect(readFileSync(at(`${copy}/provider-settings.ts`), "utf8"), copy).toBe(own);
});

describe("every adapter", () => {
  it("names only keys whose address is known", () => {
    expect(ADAPTERS.length).toBeGreaterThanOrEqual(12);
    const known = new Set(PROVIDER_KEY_SETTINGS.flatMap(({ keys }) => keys));
    for (const { file, source } of ADAPTERS)
      for (const [, key] of source.matchAll(/["'.]([A-Z][A-Z0-9_]*_(?:API_KEY|TOKEN|SECRET))\b/gu))
        expect(known, `${file} asks for ${key}: add its address to provider-settings.ts`).toContain(
          key,
        );
  });
});

describe("what goes along with a key", () => {
  const environment = values({
    OPENAI_API_KEY: "k",
    OPENAI_BASE_URL: "https://gateway.example/v1",
    OPENAI_ORG_ID: "org",
    OPENAI_CUSTOM_HEADERS: "   ",
    ANTHROPIC_BASE_URL: "https://gateway.example",
    MY_OPENAI_BASE_URL: "https://other.example",
  });
  it("is what is set beside it, and nothing that belongs to another key", () => {
    expect(providerSettingsBeside(["OPENAI_API_KEY"], environment)).toEqual([
      "OPENAI_BASE_URL",
      "OPENAI_ORG_ID",
    ]);
    expect(providerSettingsBeside(["DATABASE_URL"], environment)).toEqual([]);
    expect(providerSettingsBeside(["OPENAI_API_KEY"], values({ OPENAI_API_KEY: "k" }))).toEqual([]);
  });

  const missing = (given: Record<string, string>, set: Record<string, string>) =>
    keysWithoutTheirSettings(Object.keys(given), values(given), values({ ...given, ...set }));
  const key = { OPENAI_API_KEY: "k" };
  const gateway = { OPENAI_BASE_URL: "https://gateway.example/v1" };

  const lost = { name: "OPENAI_BASE_URL", home: "api.openai.com" };
  it("names a key that would go to the provider's own host although another one is set", () => {
    expect(missing(key, { ...gateway, OPENAI_ORG_ID: "org" })).toEqual([
      { key: "OPENAI_API_KEY", address: lost, settings: ["OPENAI_ORG_ID"] },
    ]);
    // Two keys of one provider, and addresses that only a framework or a router reads.
    const google = { GOOGLE_API_KEY: "k", GEMINI_API_KEY: "k" };
    expect(
      missing(google, { GOOGLE_GEMINI_BASE_URL: "https://gateway.example" }).map(
        (item) => item.key,
      ),
    ).toEqual(["GOOGLE_API_KEY", "GEMINI_API_KEY"]);
    for (const [name, address] of [
      ["GROQ_API_KEY", "GROQ_API_BASE"],
      ["DEEPSEEK_API_KEY", "DEEPSEEK_API_BASE"],
      ["MISTRAL_API_KEY", "MISTRAL_BASE_URL"],
      ["CO_API_KEY", "CO_API_URL"],
    ] as const)
      expect(
        missing({ [name]: "k" }, { [address]: "https://gateway.example" })[0]?.address?.name,
      ).toBe(address);
  });

  it("takes one address for enough, except where the provider's own library does not read it", () => {
    const base = { OPENAI_API_BASE: "https://gateway.example/v1" };
    // The same gateway under a second name changes nothing; another one is named, and the agent still starts.
    expect(missing({ ...key, ...gateway }, base)).toEqual([]);
    expect(
      missing({ ...key, ...gateway }, { OPENAI_WEBSOCKET_BASE_URL: "wss://gateway.example/v1" }),
    ).toEqual([]);
    expect(missing({ ...key, ...gateway }, { OPENAI_API_BASE: "https://second.example" })).toEqual([
      { key: "OPENAI_API_KEY", settings: ["OPENAI_API_BASE"] },
    ]);
    // OpenAI's library reads the first name only.
    expect(missing({ ...key, ...base }, gateway)).toEqual([
      { key: "OPENAI_API_KEY", settings: ["OPENAI_BASE_URL"], libraryReads: "OPENAI_BASE_URL" },
    ]);
    expect(missing({ ...key, OPENAI_API_BASE: "https://second.example" }, gateway)).toEqual([
      { key: "OPENAI_API_KEY", address: lost, settings: [] },
    ]);
  });

  it("names nothing when nothing changes for the key", () => {
    expect(missing(key, {})).toEqual([]);
    expect(missing(key, { OPENAI_BASE_URL: "https://API.openai.com/v1" })).toEqual([]);
    expect(missing({ OPENAI_API_KEY: "" }, gateway)).toEqual([]);
    expect(missing({ OTHER_KEY: "k" }, gateway)).toEqual([]);
    expect(missing({ ...key, ...gateway }, gateway)).toEqual([]);
  });

  it("names a setting that is no address without a host", () => {
    expect(missing(key, { OPENAI_ORG_ID: "org" })).toEqual([
      { key: "OPENAI_API_KEY", settings: ["OPENAI_ORG_ID"] },
    ]);
    // Azure has no address of its own: without the endpoint a call fails, and the key goes nowhere.
    expect(
      missing({ AZURE_OPENAI_API_KEY: "k" }, { AZURE_OPENAI_ENDPOINT: "https://mine.example" }),
    ).toEqual([{ key: "AZURE_OPENAI_API_KEY", settings: ["AZURE_OPENAI_ENDPOINT"] }]);
  });

  it("gives the host of an address that is not the provider's own", () => {
    expect(otherHostOf("OPENAI_BASE_URL", "https://me:pass@gateway.example:8443/v1")).toBe(
      "gateway.example",
    );
    expect(otherHostOf("OPENAI_BASE_URL", "https://api.openai.com/v1")).toBeUndefined();
    expect(otherHostOf("OPENAI_ORG_ID", "https://gateway.example")).toBeUndefined();
    expect(otherHostOf("OPENAI_BASE_URL", " ")).toBeUndefined();
  });

  it("knows which part of a value is a secret of its own", () => {
    const password = ["pass", "word", "01"].join("-");
    expect(
      providerSettingSecrets("OPENAI_PROXY", `http://me:${password}@proxy.example:3128`),
    ).toEqual([password]);
    expect(providerSettingSecrets("OPENAI_BASE_URL", "https://gateway.example/v1")).toEqual([]);
    expect(
      providerSettingSecrets(
        "OPENAI_CUSTOM_HEADERS",
        `X-Team: blue\nAuthorization: Bearer ${password}`,
      ),
    ).toEqual(["blue", `Bearer ${password}`, password]);
    expect(
      providerSettingSecrets("GOOGLE_GENAI_DEFAULT_HEADERS", JSON.stringify({ "x-key": password })),
    ).toEqual([password]);
    expect(providerSettingSecrets("OTHER", `http://me:${password}@proxy.example`)).toEqual([]);
  });
});
