import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { apiTools, runAgent } from "./framework.js";
import { NoopSandbox } from "./sandbox.js";
import type { JsonObject, ToolDefinition, ToolExecutionContext } from "./types.js";
import { createVertexGeminiProvider } from "./vertex-auth.js";
import { requireVertexCredentialsPath } from "./vertex-credentials.js";

/**
 * OpenAPI tools against a REAL, published API document and a real server: the Swagger Petstore v3
 * (`swaggerapi/petstore3`). `openapi.test.ts` proves each feature against documents written for the
 * test; only this file shows that a document someone else wrote (`$ref`-heavy, enum query
 * parameters, a relative server URL, OAuth 2 and API-key schemes side by side, XML and JSON bodies)
 * imports and round-trips. Reachability-gated: with no server it SKIPS by name.
 *
 *   docker run -d --name omega-petstore --platform linux/amd64 -m 1g -p 61081:8080 swaggerapi/petstore3:1.0.28
 *   pnpm --filter @omega/core exec vitest run src/openapi-petstore.docker.test.ts
 *
 * The image is published for amd64 only; on an arm64 host Docker runs it under emulation.
 *
 * With OMEGA_LIVE_VERTEX=1 (and OMEGA_VERTEX_CREDS), one more test lets gemini-3.5-flash on Vertex
 * AI choose the calls itself, with an approval handler that records each write it is asked about.
 */

const SERVER = process.env.OMEGA_TEST_PETSTORE_URL ?? "http://127.0.0.1:61081";

async function loadDocument(): Promise<JsonObject | undefined> {
  try {
    const res = await fetch(`${SERVER}/api/v3/openapi.json`, { signal: AbortSignal.timeout(3000) });
    return res.ok ? ((await res.json()) as JsonObject) : undefined;
  } catch {
    return undefined;
  }
}
const document = await loadDocument();

function context(): ToolExecutionContext {
  return {
    runId: "run_petstore",
    traceId: "trace_petstore",
    agent: { id: "agent_petstore", name: "Petstore", instructions: "", model: "echo" },
    sessionId: "session_petstore",
    sandbox: new NoopSandbox(),
    remember: async () => {
      throw new Error("not used");
    },
    learn: async () => undefined
  } as ToolExecutionContext;
}

const CREDENTIALS = { api_key: { value: "special-key" }, petstore_auth: { value: "token-from-your-oauth-flow" } };

/** Delete pets a test added, so later runs on the same server (and the docs example) see the seed data. */
async function removePets(ids: Iterable<number>): Promise<void> {
  const [deletePet] = apiTools(document!, {
    baseUrl: `${SERVER}/api/v3`,
    credentials: CREDENTIALS,
    httpErrors: "return",
    includeOperation: (op) => op.operationId === "deletePet"
  });
  for (const petId of new Set(ids)) {
    try {
      await deletePet!.execute({ path: { petId } }, context());
    } catch {
      // Cleanup must never hide the test's own result.
    }
  }
}

function byName(tools: ToolDefinition[], name: string): ToolDefinition {
  const tool = tools.find((t) => t.name === name);
  if (tool === undefined) throw new Error(`no tool ${name}`);
  return tool;
}

describe.skipIf(document === undefined)("OpenAPI tools on the Swagger Petstore (real server)", () => {
  it("imports every operation of the published document, with method-based risk", () => {
    const tools = apiTools(document!, { baseUrl: `${SERVER}/api/v3` });
    expect(tools).toHaveLength(19);
    const risk = Object.fromEntries(tools.map((t) => [t.name, t.annotations?.risk]));
    expect(risk["getPetById"]).toBe("low");
    expect(risk["addPet"]).toBe("medium");
    expect(risk["deletePet"]).toBe("high");
    // The enum query parameter reaches the model's schema as an enum.
    const find = byName(tools, "findPetsByStatus").inputSchema as {
      properties: { query: { properties: { status: { enum: string[] } } } };
    };
    expect(find.properties.query.properties.status.enum).toEqual(["available", "pending", "sold"]);
  });

  it("refuses to run with the document's relative server URL and no baseUrl", async () => {
    const [getPet] = apiTools(document!, { includeOperation: (op) => op.operationId === "getPetById" });
    await expect(getPet!.execute({ path: { petId: 1 } }, context())).rejects.toThrow(/absolute baseUrl/);
  });

  it("adds, reads, lists and deletes a pet through the real endpoints", async () => {
    const id = 900_000 + (process.pid % 90_000);
    const requests: string[] = [];
    const tools = apiTools(document!, {
      baseUrl: `${SERVER}/api/v3`,
      credentials: CREDENTIALS,
      fetch: (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        const request = new Request(input, init);
        const auth = request.headers.get("api_key") !== null ? "api_key" : request.headers.get("authorization")?.split(" ")[0] ?? "-";
        requests.push(`${request.method} ${new URL(request.url).pathname} ${auth}`);
        return fetch(request);
      }) as typeof fetch
    });

    let removed = false;
    try {
      const added = (await byName(tools, "addPet").execute(
        { body: { id, name: "Biscuit", photoUrls: [], status: "available" } },
        context()
      )) as { status: number; body: { id: number; name: string } };
      expect(added.status).toBe(200);
      expect(added.body).toMatchObject({ id, name: "Biscuit" });

      const found = (await byName(tools, "getPetById").execute({ path: { petId: id } }, context())) as {
        status: number;
        body: { name: string; status: string };
      };
      expect(found.status).toBe(200);
      expect(found.body).toMatchObject({ name: "Biscuit", status: "available" });

      const listed = (await byName(tools, "findPetsByStatus").execute({ query: { status: "available" } }, context())) as {
        status: number;
        body: { id: number }[];
      };
      expect(listed.status).toBe(200);
      expect(listed.body.some((p) => p.id === id)).toBe(true);

      const deleted = (await byName(tools, "deletePet").execute({ path: { petId: id } }, context())) as { status: number };
      expect(deleted.status).toBe(200);
      removed = true;

      // Each request carries the scheme its operation names: the OAuth 2 token as a Bearer header,
      // and for getPetById, which accepts either scheme, the first one listed (api_key).
      expect(requests).toEqual([
        "POST /api/v3/pet Bearer",
        `GET /api/v3/pet/${id} api_key`,
        "GET /api/v3/pet/findByStatus Bearer",
        `DELETE /api/v3/pet/${id} Bearer`
      ]);
    } finally {
      if (!removed) await removePets([id]);
    }
  }, 60_000);

  it("an operation whose security needs a credential fails closed without one, before any request", async () => {
    let sent = 0;
    const [addPet] = apiTools(document!, {
      baseUrl: `${SERVER}/api/v3`,
      includeOperation: (op) => op.operationId === "addPet",
      fetch: (async () => {
        sent += 1;
        throw new Error("no request expected");
      }) as typeof fetch
    });
    await expect(addPet!.execute({ body: { name: "x", photoUrls: [] } }, context())).rejects.toThrow(
      /Missing OpenAPI credentials for required auth scheme\(s\): petstore_auth/
    );
    expect(sent).toBe(0);
  });

  it("a 404 from the real server fails the call with the status, by default", async () => {
    const [getPet] = apiTools(document!, {
      baseUrl: `${SERVER}/api/v3`,
      credentials: { api_key: { value: "special-key" } },
      includeOperation: (op) => op.operationId === "getPetById"
    });
    await expect(getPet!.execute({ path: { petId: 987_654_321 } }, context())).rejects.toThrow(/HTTP 404/);
  }, 30_000);

  it.skipIf(process.env.OMEGA_LIVE_VERTEX !== "1")("a real model adds a pet and reads it back, asking before the write", async () => {
    const key = JSON.parse(readFileSync(requireVertexCredentialsPath(process.env), "utf8")) as { project_id: string };
    const provider = createVertexGeminiProvider({
      serviceAccount: key as never,
      project: process.env.GOOGLE_CLOUD_PROJECT ?? key.project_id,
      location: "global",
      model: "gemini-3.5-flash",
      reasoningEffort: ""
    });
    const id = 800_000 + (process.pid % 90_000);
    const tools = apiTools(document!, {
      baseUrl: `${SERVER}/api/v3`,
      credentials: CREDENTIALS,
      includeOperation: (op) => ["addPet", "getPetById"].includes(op.operationId)
    });
    const asked: string[] = [];
    // The model adds a pet. Delete it afterwards, by the id asked for and by any id it used, so the
    // server is left as it was and the docs example's count stays true.
    const added = new Set<number>([id]);
    try {
      const result = await runAgent(
        { name: "Pet desk", instructions: "Use the API tools. Answer in one sentence.", model: "vertex:gemini-3.5-flash", tools },
        `Add a pet with id ${id}, name Biscuit, status available and no photo URLs. Then look it up by id and tell me its status.`,
        {
          providerFromModel: () => provider,
          maxTurns: 6,
          approveTool: (request) => {
            asked.push(request.toolName);
            return { approved: true };
          }
        }
      );
      for (const r of result.toolResults) {
        const body = (r.content as { body?: { id?: unknown } } | undefined)?.body;
        if (r.name === "addPet" && typeof body?.id === "number") added.add(body.id);
      }
      expect(asked).toEqual(["addPet"]);
      expect(result.toolResults.map((r) => [r.name, r.ok])).toEqual([["addPet", true], ["getPetById", true]]);
      expect(result.content).toMatch(/available/i);
      console.log(`asked: ${asked.join(", ")}\ncalls: ${result.toolResults.map((r) => `${r.name} -> ${(r.content as { status: number }).status}`).join(", ")}\nanswer: ${result.content}`);
    } finally {
      await removePets(added);
    }
  }, 120_000);
});
