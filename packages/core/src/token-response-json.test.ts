import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createSapAiCoreTokenSource, createSapOrchestrationDeploymentLookup } from "./sap-ai-core-auth.js";
import { createIbmIamTokenSource } from "./watsonx-iam.js";

/**
 * A 2xx token (or deployment list) answer whose body does not parse: the thrown message is fixed text, carrying no
 * body characters and no parser message (whose V8 form quotes the body), and no cause. Local stubs only.
 */

/** A short non-JSON body holding a marker made at run time, so the parser would quote all of it. */
function nonJsonBody(): { body: string; marker: string } {
  const marker = `mk${randomBytes(8).toString("hex")}`;
  return { body: `<${marker}>`, marker };
}

function stubFetch(status: number, body: string): typeof fetch {
  return (async () => new Response(body, { status, headers: { "content-type": "application/json" } })) as unknown as typeof fetch;
}

/** Every 6-character run of `body` is absent from `message`. */
function expectNoBodyRun(message: string, body: string): void {
  for (let i = 0; i + 6 <= body.length; i += 1) {
    expect(message).not.toContain(body.slice(i, i + 6));
  }
}

async function caught(run: () => Promise<unknown>): Promise<Error> {
  try {
    await run();
  } catch (error) {
    return error as Error;
  }
  throw new Error("expected a rejection");
}

function sapServiceKey(): { clientid: string; clientsecret: string; url: string; serviceurls: { AI_API_URL: string } } {
  return {
    clientid: "client-id",
    clientsecret: `${randomBytes(12).toString("hex")}Ab/+=`,
    url: "https://auth.example.test",
    serviceurls: { AI_API_URL: "https://api.example.test" }
  };
}

describe("token response JSON parse failure", () => {
  it("watsonx IAM: a 200 non-JSON answer throws fixed text with no body characters", async () => {
    const { body, marker } = nonJsonBody();
    const source = createIbmIamTokenSource({ apiKey: randomBytes(12).toString("hex"), providerId: "watsonx:m", fetch: stubFetch(200, body), timeoutMs: 0 });
    const error = await caught(() => source.get());
    expect(error.message).toBe("Model provider watsonx:m got an IBM Cloud IAM answer that is not JSON.");
    expect(error.message).not.toContain(marker);
    expectNoBodyRun(error.message, body);
    expect(error.cause).toBeUndefined();
  });

  it("SAP AI Core OAuth: a 200 non-JSON answer throws fixed text with no body characters", async () => {
    const { body, marker } = nonJsonBody();
    const source = createSapAiCoreTokenSource({ serviceKey: sapServiceKey(), providerId: "sap-ai-core:m", fetch: stubFetch(200, body), timeoutMs: 0 });
    const error = await caught(() => source.get());
    expect(error.message).toBe("Model provider sap-ai-core:m got an SAP AI Core OAuth answer that is not JSON.");
    expect(error.message).not.toContain(marker);
    expectNoBodyRun(error.message, body);
    expect(error.cause).toBeUndefined();
  });

  it("SAP AI Core deployment list: a 200 non-JSON answer throws fixed text with no body characters", async () => {
    const { body, marker } = nonJsonBody();
    const lookup = createSapOrchestrationDeploymentLookup({
      apiUrl: "https://api.example.test",
      resourceGroup: "default",
      bearer: () => "t",
      providerId: "sap-ai-core:m",
      fetch: stubFetch(200, body),
      timeoutMs: 0
    });
    const error = await caught(() => lookup());
    expect(error.message).toBe("Model provider sap-ai-core:m got an SAP AI Core deployment list that is not JSON.");
    expect(error.message).not.toContain(marker);
    expectNoBodyRun(error.message, body);
    expect(error.cause).toBeUndefined();
  });

  it("control: valid JSON 200 answers still yield the token and the deployment id", async () => {
    const token = `tok${randomBytes(8).toString("hex")}`;
    const tokenBody = JSON.stringify({ access_token: token, expires_in: 3600 });
    const iam = createIbmIamTokenSource({ apiKey: randomBytes(12).toString("hex"), providerId: "watsonx:m", fetch: stubFetch(200, tokenBody), timeoutMs: 0 });
    await expect(iam.get()).resolves.toBe(token);
    const sap = createSapAiCoreTokenSource({ serviceKey: sapServiceKey(), providerId: "sap-ai-core:m", fetch: stubFetch(200, tokenBody), timeoutMs: 0 });
    await expect(sap.get()).resolves.toBe(token);
    const lookup = createSapOrchestrationDeploymentLookup({
      apiUrl: "https://api.example.test",
      resourceGroup: "default",
      bearer: () => "t",
      providerId: "sap-ai-core:m",
      fetch: stubFetch(200, JSON.stringify({ resources: [{ id: "dep-1" }] })),
      timeoutMs: 0
    });
    await expect(lookup()).resolves.toBe("dep-1");
  });
});
