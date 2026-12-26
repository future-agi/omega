import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadModelRegistry } from "../../connect/model-registry-overlay.js";
import { setManagedSettingsSystemPathForTests } from "../managed-settings.js";
import {
  askForModels,
  readAddress,
  saveService,
  serviceId,
  type OwnServiceHost,
} from "./own-service.js";

const KEY = "made-up-key-0001";
let home = "";
let servers: http.Server[] = [];
beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), "omega-own-service-"));
});
afterEach(async () => {
  await Promise.all(servers.map((server) => new Promise((done) => server.close(done))));
  servers = [];
  rmSync(home, { recursive: true, force: true });
});
const host = (): OwnServiceHost => ({
  env: { HOME: home, OMEGA_HOME: path.join(home, ".omega") },
  cwd: home,
});

/** A service that has its list below `/v1` and wants {@link KEY}. */
async function service(
  answer: (
    url: string,
    authorization: string | undefined,
  ) => readonly [status: number, body: unknown],
): Promise<{ readonly url: string; readonly asked: string[] }> {
  const asked: string[] = [];
  const server = http.createServer((request, response) => {
    asked.push(`${request.url} ${request.headers.authorization ?? "no key"}`);
    const [status, body] = answer(request.url ?? "", request.headers.authorization);
    response.writeHead(status, { "content-type": "application/json" });
    response.end(JSON.stringify(body));
  });
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, asked };
}
const list = (...ids: readonly string[]) => ({ object: "list", data: ids.map((id) => ({ id })) });
const usual = (url: string, authorization: string | undefined) =>
  url !== "/v1/models"
    ? ([404, {}] as const)
    : authorization === `Bearer ${KEY}`
      ? ([200, list("gpt-6.3-astra", "gpt-5.5")] as const)
      : ([401, {}] as const);

describe("readAddress", () => {
  it.each([
    ["https://api.example.com/v1", "https://api.example.com/v1"],
    ["  https://api.example.com/v1/ ", "https://api.example.com/v1"],
    ["api.example.com/v1", "https://api.example.com/v1"],
    ["localhost:8000", "http://localhost:8000"],
    ["127.0.0.1:18317/v1", "http://127.0.0.1:18317/v1"],
    ["https://api.example.com/v1/chat/completions", "https://api.example.com/v1"],
    ["https://api.example.com/v1/models", "https://api.example.com/v1"],
  ])("%s is %s", (typed, url) => {
    expect(readAddress(typed)).toEqual({ ok: true, url });
  });

  it.each([
    ["", /Type its address/],
    ["api example com", /no spaces/],
    ["http://api.example.com/v1", /begin with https/],
    ["https://me:secret@api.example.com/v1", /Leave the key out/],
    ["https://api.example.com/v1?key=abc", /A key is asked for next/],
    ["hello", /no address/],
  ])("%s is refused in plain words", (typed, why) => {
    const read = readAddress(typed);
    expect(read).toMatchObject({ ok: false, why: expect.stringMatching(why) });
    expect(JSON.stringify(read)).not.toMatch(/URL|query|env var|secret/);
  });
});

describe("askForModels", () => {
  it("finds the list below /v1 when the address has no path", async () => {
    const { url, asked } = await service(usual);
    expect(await askForModels(url, KEY, host())).toEqual({
      kind: "models",
      url: `${url}/v1`,
      ids: ["gpt-6.3-astra", "gpt-5.5"],
    });
    expect(asked).toEqual([`/v1/models Bearer ${KEY}`]);
  });

  it("says that the key was not accepted, or that one is needed, and saves nothing", async () => {
    const { url } = await service(usual);
    expect(await askForModels(`${url}/v1`, "another", host())).toMatchObject({
      kind: "key",
      isRefused: true,
      why: expect.stringContaining("did not accept this key"),
    });
    expect(await askForModels(`${url}/v1`, "", host())).toMatchObject({
      kind: "key",
      why: expect.stringContaining("wants a key"),
    });
    expect(loadModelRegistry({ env: host().env, projectRoot: home }).providers).toEqual([]);
  });

  it("asks for a model's name when the service gives no list, and names the address where nothing answers", async () => {
    const { url } = await service(() => [404, {}]);
    expect(await askForModels(`${url}/v1`, "", host())).toEqual({
      kind: "no-list",
      url: `${url}/v1`,
    });
    const gone = servers.pop()!;
    await new Promise((done) => gone.close(done));
    expect(await askForModels(`${url}/v1`, "", host())).toMatchObject({
      kind: "address",
      why: expect.stringContaining("Nothing answers at 127.0.0.1"),
    });
  });

  it("asks the rule of the company before anything is sent", async () => {
    const { url, asked } = await service(usual);
    const policy = path.join(home, "managed.json");
    writeFileSync(policy, JSON.stringify({ auth: { allowedProviders: ["anthropic"] } }));
    setManagedSettingsSystemPathForTests(policy);
    try {
      expect(await askForModels(`${url}/v1`, KEY, host())).toMatchObject({
        kind: "address",
        why: expect.stringMatching(/managed|allowed/u),
      });
    } finally {
      setManagedSettingsSystemPathForTests(undefined);
    }
    expect(asked).toEqual([]);
  });

  it("keeps the key when the service has a problem of its own", async () => {
    const { url } = await service(() => [503, {}]);
    expect(await askForModels(`${url}/v1`, KEY, host())).toMatchObject({
      kind: "key",
      isRefused: false,
      why: expect.stringContaining("503"),
    });
  });

  it("leaves out what the service itself calls no chat model", async () => {
    const { url } = await service(() => [
      200,
      {
        data: [
          { id: "talks", architecture: { output_modalities: ["text"] } },
          { id: "paints", architecture: { output_modalities: ["image"] } },
          { id: "measures", type: "embedding" },
          { id: "listens", capabilities: { completion_chat: false } },
          { id: "says-nothing" },
        ],
      },
    ]);
    expect(await askForModels(`${url}/v1`, "", host())).toMatchObject({
      kind: "models",
      ids: ["talks", "says-nothing"],
    });
  });
});

describe("saveService", () => {
  it("saves the address, the key and the models under a name made from the address, and the key in no other place", async () => {
    const { url } = await service(usual);
    const saved = await saveService(
      { url: `${url}/v1`, key: KEY, ids: ["gpt-6.3-astra", "gpt-5.5"] },
      host(),
    );
    expect(saved).toEqual({
      ok: true,
      id: expect.stringMatching(/^local-\d+$/),
      model: "gpt-6.3-astra",
    });
    const registry = loadModelRegistry({ env: host().env, projectRoot: home });
    expect(registry.providers).toMatchObject([
      { baseUrl: `${url}/v1`, defaultModel: "gpt-6.3-astra" },
    ]);
    expect(registry.models.map(({ id }) => id)).toEqual(["gpt-6.3-astra", "gpt-5.5"]);
    expect(JSON.stringify(registry.providers)).not.toContain(KEY);
    expect(readFileSync(path.join(home, ".omega", "models.json"), "utf8")).not.toContain(KEY);
  });

  it("the same address again takes the new key; another address of the same name gets a name of its own", async () => {
    const { url } = await service(usual);
    const first = await saveService({ url: `${url}/v1`, key: "old", model: "gpt-5.5" }, host());
    expect(serviceId(`${url}/v1`, host())).toMatchObject({
      id: first.ok ? first.id : "",
      replaces: true,
    });
    expect(
      await saveService({ url: `${url}/v1`, key: KEY, ids: ["gpt-6.3-astra"] }, host()),
    ).toMatchObject({ ok: true, id: first.ok ? first.id : "" });
    expect(serviceId(`${url}/other`, host())).toEqual({
      id: `${first.ok ? first.id : ""}-2`,
      replaces: false,
    });
  });

  it("saves one named model for a service without a list and without a key", async () => {
    const { url } = await service(() => [404, {}]);
    expect(
      await saveService({ url: `${url}/v1`, key: "", model: "my-model" }, host()),
    ).toMatchObject({ ok: true, model: "my-model" });
    const registry = loadModelRegistry({ env: host().env, projectRoot: home });
    expect(registry.models.map(({ id }) => id)).toEqual(["my-model"]);
    expect(registry.providers).toMatchObject([{ auth: { none: true }, defaultModel: "my-model" }]);
  });
});
