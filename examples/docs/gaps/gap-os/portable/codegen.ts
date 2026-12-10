// Typed clients from your server's OpenAPI document: plan a TypeScript, Python and Go client, write
// the files, run the generated TypeScript conformance fixtures, then call a running server through
// the generated TypeScript client.
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { createOmegaSdkCodegenPlan, renderOmegaSdkCodegenFiles } from "@omega/core";

export const OPENAPI = {
  openapi: "3.1.0",
  info: { title: "Tickets", version: "1.0.0" },
  components: { securitySchemes: { bearer: { type: "http", scheme: "bearer" } } },
  security: [{ bearer: [] }],
  paths: {
    "/health": {
      get: { operationId: "health", security: [], responses: { "200": { description: "up" } } }
    },
    "/tickets/{ticketId}": {
      get: {
        operationId: "getTicket",
        parameters: [{ name: "ticketId", in: "path", required: true, schema: { type: "string" } }],
        responses: { "200": { description: "the ticket" } }
      }
    }
  }
};

type GeneratedClient = {
  getTicket(input: { path: { ticketId: string } }): Promise<{ status: number; body: unknown }>;
};

export async function main() {
  const plan = createOmegaSdkCodegenPlan({
    languages: ["typescript", "python", "go"],
    openApiDocument: OPENAPI, // (1)
    generatedAt: "2026-09-27T00:00:00.000Z"
  });
  const files = renderOmegaSdkCodegenFiles(plan); // (2)
  const out = await mkdtemp(join(tmpdir(), "omega-sdks-"));
  const server = createServer((request, response) => {
    const authorized = request.headers.authorization === "Bearer docs-example-server-key";
    const ticket = { id: request.url?.split("/").pop(), status: "open" };
    response.writeHead(authorized ? 200 : 401, { "content-type": "application/json" });
    response.end(JSON.stringify(authorized ? ticket : { error: "unauthorized" }));
  });
  try {
    for (const file of files) {
      await mkdir(dirname(join(out, file.path)), { recursive: true });
      await writeFile(join(out, file.path), file.content);
    }
    for (const language of plan.languages) {
      const paths = files.filter((file) => file.language === language).map((file) => file.path);
      const clientFile = paths.find((p) => p.includes("client") && !p.includes("conformance"));
      console.log(`${language}: ${paths.length} files, client ${clientFile}`);
    }
    const routes = plan.routes.map(({ method, path, authRequired }) =>
      `${method} ${path}${authRequired ? " (auth)" : ""}`
    );
    console.log(`routes: ${routes.join(", ")}`);

    const load = (file: string) => import(pathToFileURL(join(out, "typescript", "src", file)).href);
    const conformance = await load("omega-sdk-client-conformance.ts"); // (3)
    const results: { ok: boolean }[] = await conformance.runOmegaSdkClientConformanceTests();
    const passed = results.filter((result) => result.ok).length;
    console.log(`conformance: ${passed}/${results.length} fixtures pass`);

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    const generated = await load("omega-sdk-client-routes.ts");
    const client = new generated.OmegaGeneratedClient({
      baseUrl: `http://127.0.0.1:${port}`,
      apiKey: "docs-example-server-key" // (4)
    }) as GeneratedClient;
    const ticket = await client.getTicket({ path: { ticketId: "T-42" } });
    console.log(`getTicket T-42: ${ticket.status} ${JSON.stringify(ticket.body)}`);
    return { plan, files, results, ticket };
  } finally {
    server.close();
    await rm(out, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) await main();
