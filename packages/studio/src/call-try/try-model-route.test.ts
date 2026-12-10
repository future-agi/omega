// @vitest-environment node
// Route attribution only: synthetic providers and runtime-built credentials; no live traffic.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createProviderFromModel, describeModelRoute, type ModelProvider, type ModelRequest } from "@omega/core";
import { ONE_KEY_PROVIDER, oneKeyTryRoute } from "../keys/one-key.js";
import { checkStudioKey } from "../keys/key-check.js";
import type { StudioWorkflowFixture } from "../server.js";
import { studioTryModel, type StudioTryModelRequest } from "./try-model.js";

vi.mock("@omega/core", async (original) => ({
  ...await original<typeof import("@omega/core")>(), createProviderFromModel: vi.fn(), describeModelRoute: vi.fn()
}));
vi.mock("../keys/one-key.js", async (original) => ({
  ...await original<typeof import("../keys/one-key.js")>(), oneKeyTryRoute: vi.fn()
}));

vi.mock("../keys/key-check.js", async (original) => ({
  ...await original<typeof import("../keys/key-check.js")>(), checkStudioKey: vi.fn()
}));

const MODEL = "openai:synthetic-try-model";
/** A made-up vendor credential, built at run time. */
const OWN = ["vendor", "synthetic", "try"].join("-");
const request: StudioTryModelRequest = {
  entryId: "entry", model: MODEL, agent: { id: "try-agent", model: MODEL } as StudioTryModelRequest["agent"],
  messages: [{ role: "user", content: "Synthetic prompt" }], tools: [], timeoutMs: 1000
};
const provider = (id: string) => ({
  id, supports: ["text"] as const,
  generate: vi.fn(async (_request: ModelRequest) => ({ content: "Synthetic reply" }))
} satisfies ModelProvider);
const registry = (chosen: ModelProvider, present = true) => ({
  has: vi.fn((id: string) => present && id === MODEL), get: vi.fn((_id: string) => chosen)
});
const fixture = (app: object) => ({ app } as unknown as StudioWorkflowFixture);

beforeEach(async () => {
  const actual = await vi.importActual<typeof import("@omega/core")>("@omega/core");
  vi.mocked(createProviderFromModel).mockReset();
  vi.mocked(describeModelRoute).mockReset().mockImplementation(actual.describeModelRoute);
  vi.mocked(oneKeyTryRoute).mockReset();
  vi.mocked(checkStudioKey).mockReset();
});

describe("Try reports who supplied the selected provider", () => {
  it.each(["app", "runtime"] as const)("returns the provider id from the %s registry, not a vendor inferred from the model", async (where) => {
    const chosen = provider("project-relay");
    const providers = registry(chosen);
    const app = where === "app" ? { providers } : { runtime: { providers } };
    const reply = await studioTryModel(fixture(app), request, { env: {}, oneKeyRoute: true });
    expect(reply).toMatchObject({ ok: true, content: "Synthetic reply", route: { kind: "project-provider", providerId: chosen.id } });
    expect(providers.has).toHaveBeenCalledWith(MODEL);
    expect(providers.get).toHaveBeenCalledTimes(1);
    expect(providers.get).toHaveBeenCalledWith(MODEL);
    expect(chosen.generate).toHaveBeenCalledTimes(1);
    expect(chosen.generate.mock.calls[0]![0]).toMatchObject({ agent: { model: MODEL }, messages: request.messages, tools: [] });
    expect(oneKeyTryRoute).not.toHaveBeenCalled();
    expect(createProviderFromModel).not.toHaveBeenCalled();
    expect(describeModelRoute).not.toHaveBeenCalled();
    expect(checkStudioKey).not.toHaveBeenCalled();
  });

  it("still prefers the app's provider over the runtime's provider", async () => {
    const first = provider("app-provider");
    const second = provider("runtime-provider");
    const providers = registry(first);
    const runtimeProviders = registry(second);
    const reply = await studioTryModel(fixture({ providers, runtime: { providers: runtimeProviders } }), request, { env: {} });
    expect(reply).toMatchObject({ ok: true, route: { kind: "project-provider", providerId: first.id } });
    expect(first.generate).toHaveBeenCalledTimes(1);
    expect(second.generate).not.toHaveBeenCalled();
    expect(runtimeProviders.has).not.toHaveBeenCalled();
    expect(runtimeProviders.get).not.toHaveBeenCalled();
  });

  it("labels a registered provider whose own billingSource is managed as one-key", async () => {
    const chosen = Object.assign(provider("futureagi:synthetic-model"), { billingSource: "managed" as const });
    const reply = await studioTryModel(fixture({ providers: registry(chosen) }), request, { env: {} });
    expect(reply).toMatchObject({ ok: true, route: { kind: "one-key" } });
    // A billingSource that is only inherited is not the provider's own statement.
    const inherited: ModelProvider = Object.assign(Object.create({ billingSource: "managed" }) as object, provider("inherited-relay")) as ModelProvider;
    const second = await studioTryModel(fixture({ providers: registry(inherited) }), request, { env: {} });
    expect(second).toMatchObject({ ok: true, route: { kind: "project-provider", providerId: "inherited-relay" } });
  });

  it("falls through an app registry miss to the runtime registry", async () => {
    const absent = registry(provider("not-selected"), false);
    const chosen = provider("runtime-provider");
    const reply = await studioTryModel(fixture({ providers: absent, runtime: { providers: registry(chosen) } }), request, { env: {} });
    expect(reply).toMatchObject({ ok: true, route: { kind: "project-provider", providerId: chosen.id } });
    expect(absent.get).not.toHaveBeenCalled();
    expect(chosen.generate).toHaveBeenCalledTimes(1);
    expect(createProviderFromModel).not.toHaveBeenCalled();
  });

  it("describes the direct fallback from Core with a vendor credential present", async () => {
    const chosen = provider("project-relay");
    vi.mocked(createProviderFromModel).mockReturnValue(chosen);
    // The vendor's credential is in the environment, so the direct provider is built (no credential: see the next test).
    const env = { OPENAI_API_KEY: OWN };
    const reply = await studioTryModel(undefined, request, { env, oneKeyRoute: false });
    expect(reply).toMatchObject({ ok: true, content: "Synthetic reply" });
    if (!reply.ok) throw new Error("expected a successful direct reply");
    expect(reply.route).toEqual({ kind: "studio-direct", vendor: "openai", host: "api.openai.com" });
    expect(createProviderFromModel).toHaveBeenCalledWith(MODEL, expect.objectContaining({ env, oneKey: false }));
    expect(describeModelRoute).toHaveBeenLastCalledWith(MODEL, expect.objectContaining({ env, oneKey: false }));
    expect(JSON.stringify(reply.route)).not.toContain(OWN);
    expect(JSON.stringify(reply.route)).not.toContain("OPENAI_API_KEY");
    expect(oneKeyTryRoute).not.toHaveBeenCalled();
    expect(chosen.generate).toHaveBeenCalledTimes(1);
  });

  it("uses the described vendor and only the hostname, never URL credentials, port, path, query or env names", async () => {
    const chosen = provider("not-the-vendor");
    vi.mocked(createProviderFromModel).mockReturnValue(chosen);
    vi.mocked(describeModelRoute).mockReturnValue({
      vendor: "described-vendor", model: "wire-model", source: "omega",
      requestUrl: `https://user:${OWN}@api.example.test:8443/private/path?token=${OWN}#fragment`,
      requiredEnv: [["SYNTHETIC_PRIVATE_ENV"]]
    });
    const send = vi.fn<typeof fetch>();
    const env = { OPENAI_API_KEY: OWN, SYNTHETIC_PRIVATE_ENV: OWN };
    const reply = await studioTryModel(undefined, request, { env, fetch: send, oneKeyRoute: true });
    if (!reply.ok) throw new Error("expected a successful direct reply");
    expect(reply.route).toEqual({ kind: "studio-direct", vendor: "described-vendor", host: "api.example.test" });
    // Route on: Core chooses its own leg, so Studio forces no oneKey option (the vendor's own key still wins).
    expect(describeModelRoute).toHaveBeenCalledWith(MODEL, expect.objectContaining({ env }));
    expect(createProviderFromModel).toHaveBeenCalledWith(MODEL, expect.objectContaining({ env, fetch: send }));
    expect(vi.mocked(createProviderFromModel).mock.calls[0]![1]).not.toHaveProperty("oneKey");
    expect(chosen.generate).toHaveBeenCalledTimes(1);
    expect(send).not.toHaveBeenCalled();
    for (const privateText of [OWN, "SYNTHETIC_PRIVATE_ENV", "requiredEnv", "requestUrl", "8443", "private/path", "token=", "fragment", "user:"]) {
      expect(JSON.stringify(reply.route)).not.toContain(privateText);
    }
  });

  const noHostCases: ReadonlyArray<{ readonly name: string; readonly requestUrl?: string }> = [
    { name: "absent" }, { name: "invalid", requestUrl: "not a URL" },
    { name: "empty", requestUrl: "" }, { name: "hostless", requestUrl: "mailto:synthetic@example.test" }
  ];
  it.each(noHostCases)("keeps the direct vendor with no host when requestUrl is $name", async ({ requestUrl }) => {
    const chosen = provider("direct-control");
    vi.mocked(createProviderFromModel).mockReturnValue(chosen);
    vi.mocked(describeModelRoute).mockReturnValue({
      vendor: "openai", model: "wire-model", source: "omega", requiredEnv: [["OPENAI_API_KEY"]],
      ...(requestUrl === undefined ? {} : { requestUrl })
    });
    const reply = await studioTryModel(undefined, request, { env: { OPENAI_API_KEY: OWN }, oneKeyRoute: false });
    if (!reply.ok) throw new Error("expected a successful direct reply");
    expect(reply.route).toEqual({ kind: "studio-direct", vendor: "openai" });
    expect(reply.route).not.toHaveProperty("host");
    expect(chosen.generate).toHaveBeenCalledTimes(1);
  });

  it("keeps the same successful reply and request without a route when describeModelRoute throws", async () => {
    const chosen = provider("direct-control");
    vi.mocked(createProviderFromModel).mockReturnValue(chosen);
    vi.mocked(describeModelRoute).mockImplementation(() => { throw new Error(`synthetic description failure ${OWN}`); });
    const env = { OPENAI_API_KEY: OWN };
    const reply = await studioTryModel(undefined, { ...request, temperature: 0.25 }, { env, oneKeyRoute: false });
    expect(reply).toMatchObject({ ok: true, content: "Synthetic reply", toolCalls: [], usage: null });
    expect(reply).not.toHaveProperty("route");
    expect(JSON.stringify(reply)).not.toContain(OWN);
    expect(createProviderFromModel).toHaveBeenCalledTimes(1);
    expect(createProviderFromModel).toHaveBeenCalledWith(MODEL, expect.objectContaining({ env, oneKey: false }));
    expect(chosen.generate).toHaveBeenCalledTimes(1);
    expect(chosen.generate.mock.calls[0]![0]).toEqual({
      agent: { ...request.agent, model: MODEL, temperature: 0.25 }, messages: request.messages,
      tools: request.tools, modalities: ["text"], temperature: 0.25, signal: expect.any(AbortSignal)
    });
  });

  it.each([{}, { OPENAI_API_KEY: "" }, { AGENTCC_API_KEY: ["sk", "agentcc", "synthetic", "unit"].join("-") }])(
    "builds no direct provider for a vendor model whose credential is absent (%j)", async (env) => {
      const chosen = provider("project-relay");
      vi.mocked(createProviderFromModel).mockReturnValue(chosen);
      const reply = await studioTryModel(undefined, request, { env, oneKeyRoute: false });
      expect(reply).toEqual({ ok: false, reason: "no-provider", message: `No credential for ${MODEL}: set OPENAI_API_KEY.` });
      expect(createProviderFromModel).not.toHaveBeenCalled();
      expect(oneKeyTryRoute).not.toHaveBeenCalled();
      expect(chosen.generate).not.toHaveBeenCalled();
    }
  );

  it("answers a provider that refuses for want of a credential as no-provider, not as a failed call", async () => {
    const refusing = provider("project-relay");
    const refusal = Object.assign(new Error(`No credential for ${MODEL}: set OPENAI_API_KEY.`), { code: "STUDIO_NO_VENDOR_CREDENTIAL" });
    refusing.generate.mockRejectedValue(refusal);
    const reply = await studioTryModel(fixture({ providers: registry(refusing) }), request, { env: {} });
    expect(reply).toEqual({ ok: false, reason: "no-provider", message: refusal.message });
    expect(refusing.generate).toHaveBeenCalledTimes(1);
    expect(createProviderFromModel).not.toHaveBeenCalled();
  });

  it("still answers any other error from a provider as a failed call", async () => {
    const broken = provider("project-relay");
    broken.generate.mockRejectedValue(new Error("upstream said no"));
    const reply = await studioTryModel(fixture({ providers: registry(broken) }), request, { env: {} });
    expect(reply).toEqual({ ok: false, reason: "failed", message: "upstream said no" });
  });

  it("labels the already-selected Studio gateway as one-key without describing a direct vendor", async () => {
    const chosen = provider("project-relay");
    // Stub the already-selected gateway; this checks attribution, not catalogue admission.
    vi.mocked(oneKeyTryRoute).mockReturnValue({ kind: "call", provider: chosen, failure: () => "Synthetic error" });
    const reply = await studioTryModel(undefined, { ...request, model: "futureagi:synthetic-model" }, { env: {}, oneKeyRoute: true });
    expect(reply).toMatchObject({ ok: true, content: "Synthetic reply" });
    if (!reply.ok) throw new Error("expected a successful gateway reply");
    expect(reply.route).toEqual({ kind: "one-key" });
    expect(describeModelRoute).not.toHaveBeenCalled();
    expect(checkStudioKey).not.toHaveBeenCalled();
    expect(oneKeyTryRoute).toHaveBeenCalledTimes(1);
    expect(oneKeyTryRoute).toHaveBeenCalledWith("futureagi:synthetic-model", {}, undefined);
    expect(createProviderFromModel).not.toHaveBeenCalled();
    expect(chosen.generate).toHaveBeenCalledTimes(1);
  });

  it("labels a catalogue-admitted Studio gateway as one-key without changing admission or generation", async () => {
    const chosen = provider("gateway-control");
    const model = "futureagi:synthetic-model";
    const key = ["sk", "agentcc", "synthetic", "route"].join("-");
    const env = { AGENTCC_API_KEY: key };
    const send = vi.fn<typeof fetch>();
    const catalogue = ["synthetic-model"];
    vi.mocked(oneKeyTryRoute).mockReturnValueOnce({ kind: "catalogue" })
      .mockReturnValueOnce({ kind: "call", provider: chosen, failure: () => "Synthetic error" });
    vi.mocked(checkStudioKey).mockResolvedValue({ outcome: "ok", catalogue });
    const reply = await studioTryModel(undefined, { ...request, model }, { env, fetch: send, oneKeyRoute: true });
    if (!reply.ok) throw new Error("expected a successful admitted reply");
    expect(reply.route).toEqual({ kind: "one-key" });
    expect(checkStudioKey).toHaveBeenCalledTimes(1);
    expect(checkStudioKey).toHaveBeenCalledWith(ONE_KEY_PROVIDER, key, { env, timeoutMs: 1000, fetch: send });
    expect(oneKeyTryRoute).toHaveBeenCalledTimes(2);
    expect(oneKeyTryRoute).toHaveBeenNthCalledWith(1, model, env, send);
    expect(oneKeyTryRoute).toHaveBeenNthCalledWith(2, model, env, send, catalogue);
    expect(chosen.generate).toHaveBeenCalledTimes(1);
    expect(chosen.generate.mock.calls[0]![0]).toMatchObject({ agent: { model }, messages: request.messages, tools: request.tools });
    expect(createProviderFromModel).not.toHaveBeenCalled();
    expect(describeModelRoute).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect(JSON.stringify(reply)).not.toContain(key);
  });

  it.each([false, true])("preserves gateway refusal without a route (catalogue checked: %s)", async (checked) => {
    const refused = { kind: "refused" as const, message: "Synthetic gateway refusal" };
    if (checked) {
      vi.mocked(oneKeyTryRoute).mockReturnValueOnce({ kind: "catalogue" }).mockReturnValueOnce(refused);
      vi.mocked(checkStudioKey).mockResolvedValue({ outcome: "ok", catalogue: ["synthetic-model"] });
    } else {
      vi.mocked(oneKeyTryRoute).mockReturnValue(refused);
    }
    const reply = await studioTryModel(undefined, { ...request, model: "futureagi:synthetic-model" }, { env: {}, oneKeyRoute: true });
    expect(reply).toEqual({ ok: false, reason: "no-provider", message: refused.message });
    expect(createProviderFromModel).not.toHaveBeenCalled();
    expect(describeModelRoute).not.toHaveBeenCalled();
    expect(checkStudioKey).toHaveBeenCalledTimes(checked ? 1 : 0);
  });
});
