/** The list of the models an account can call on Bedrock. No request leaves the process. */
import { describe, expect, it } from "vitest";
import { listBedrockModels, type ListBedrockModelsOptions } from "./bedrock-models.js";

const model = (modelId: string, more: object = {}) => ({
  modelId,
  modelName: modelId,
  providerName: "Vendor",
  inputModalities: ["TEXT"],
  outputModalities: ["TEXT"],
  inferenceTypesSupported: ["ON_DEMAND"],
  modelLifecycle: { status: "ACTIVE" },
  ...more,
});
const profile = (inferenceProfileId: string, of: string, more: object = {}) => ({
  inferenceProfileId,
  inferenceProfileName: `Name of ${inferenceProfileId}`,
  status: "ACTIVE",
  type: "SYSTEM_DEFINED",
  inferenceProfileArn: `arn:aws:bedrock:us-east-1:1:inference-profile/${inferenceProfileId}`,
  models: [{ modelArn: `arn:aws:bedrock:us-east-1::foundation-model/${of}` }],
  ...more,
});

function account(answer: (url: URL) => Response, more: Partial<ListBedrockModelsOptions> = {}) {
  const asked: { readonly url: URL; readonly headers: Record<string, string> }[] = [];
  const options: ListBedrockModelsOptions = {
    env: {
      HOME: "/none",
      AWS_REGION: "us-east-1",
      AWS_ACCESS_KEY_ID: "AKID",
      AWS_SECRET_ACCESS_KEY: "s",
    },
    readFile: async () => undefined,
    fetch: (async (url: string, init: RequestInit) => {
      asked.push({ url: new URL(url), headers: init.headers as Record<string, string> });
      return answer(new URL(url));
    }) as typeof fetch,
    ...more,
  };
  return { asked, options };
}
const models = [
  model("amazon.nova-lite-v1:0", { inputModalities: ["TEXT", "IMAGE"], providerName: "Amazon" }),
  model("amazon.titan-embed-text-v2:0", { outputModalities: ["EMBEDDING"] }),
  model("anthropic.only-by-profile-v1:0", {
    inferenceTypesSupported: ["INFERENCE_PROFILE"],
    providerName: "Anthropic",
  }),
  model("meta.old-v1:0", { modelLifecycle: { status: "LEGACY" } }),
];

describe("listBedrockModels", () => {
  it("lists what can be called: models by their id, others by their inference profile", async () => {
    const { asked, options } = account((url) =>
      url.pathname === "/foundation-models"
        ? Response.json({ modelSummaries: models })
        : url.searchParams.has("nextToken")
          ? Response.json({
              inferenceProfileSummaries: [
                profile("us.amazon.embed", "amazon.titan-embed-text-v2:0"),
                profile("us.gone", "amazon.nova-lite-v1:0", { status: "DELETED" }),
                profile("app1", "amazon.nova-lite-v1:0", { type: "APPLICATION" }),
                profile("eu.unknown", "vendor.not-in-this-region"),
              ],
            })
          : Response.json({
              inferenceProfileSummaries: [
                profile("us.anthropic.only-by-profile-v1:0", "anthropic.only-by-profile-v1:0"),
              ],
              nextToken: "more",
            }),
    );
    const list = await listBedrockModels(options);
    expect(list.region).toBe("us-east-1");
    expect(list.incomplete).toBeUndefined();
    expect(list.models.map(({ id }) => id)).toEqual([
      "amazon.nova-lite-v1:0",
      "arn:aws:bedrock:us-east-1:1:inference-profile/app1",
      "eu.unknown",
      "meta.old-v1:0",
      "us.anthropic.only-by-profile-v1:0",
    ]);
    expect(list.models[0]).toEqual({
      id: "amazon.nova-lite-v1:0",
      name: "amazon.nova-lite-v1:0",
      kind: "model",
      vendor: "Amazon",
      input: ["text", "image"],
    });
    expect(list.models[3]).toMatchObject({ legacy: true });
    expect(list.models[4]).toMatchObject({ kind: "inference-profile", vendor: "Anthropic" });
    expect(new Set(asked.map(({ url }) => url.host))).toEqual(
      new Set(["bedrock.us-east-1.amazonaws.com"]),
    );
    expect(asked[0]!.headers.authorization).toMatch(
      /Credential=AKID\/\d+\/us-east-1\/bedrock\/aws4_request/u,
    );
  });

  it("asks at the control plane's own private endpoint, with an API key when there is one", async () => {
    const { asked, options } = account(() => Response.json({}), {
      env: {
        HOME: "/none",
        AWS_REGION: "eu-west-1",
        AWS_BEARER_TOKEN_BEDROCK: "key",
        AWS_ENDPOINT_URL_BEDROCK: "https://vpce-2.bedrock.eu-west-1.vpce.amazonaws.com",
        AWS_ENDPOINT_URL_BEDROCK_RUNTIME: "https://vpce-1.example",
      },
    });
    expect((await listBedrockModels(options)).models).toEqual([]);
    expect(asked.map(({ url }) => url.host)).toEqual([
      "vpce-2.bedrock.eu-west-1.vpce.amazonaws.com",
      "vpce-2.bedrock.eu-west-1.vpce.amazonaws.com",
    ]);
    expect(asked[0]!.headers.authorization).toBe("Bearer key");
  });

  it("gives the list that came and says why the other did not", async () => {
    const { options } = account((url) =>
      url.pathname === "/foundation-models"
        ? Response.json({ modelSummaries: models })
        : Response.json(
            { message: "not authorized" },
            { status: 403, headers: { "x-amzn-errortype": "AccessDeniedException:http://x" } },
          ),
    );
    const list = await listBedrockModels(options);
    expect(list.models.map(({ id }) => id)).toEqual(["amazon.nova-lite-v1:0", "meta.old-v1:0"]);
    expect(list.incomplete).toMatch(
      /403 AccessDeniedException: not authorized\. It needs bedrock:ListFoundationModels/,
    );
  });

  it("says that the runtime endpoint does not serve the list when nothing answers", async () => {
    const { options } = account(() => {
      throw new TypeError("fetch failed");
    });
    await expect(listBedrockModels(options)).rejects.toThrow(
      /did not come from bedrock\.us-east-1\.amazonaws\.com.*AWS_ENDPOINT_URL_BEDROCK/,
    );
  });

  it("ends when an endpoint always names a next page", async () => {
    let page = 0;
    const { asked, options } = account((url) =>
      Response.json(url.pathname === "/foundation-models" ? {} : { nextToken: `t${(page += 1)}` }),
    );
    await listBedrockModels(options);
    expect(asked.length).toBeLessThan(60);
  });
});
