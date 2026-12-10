// SDK codegen, keyless: the real planner and renderer; the generated TypeScript client is imported
// and run against a server on 127.0.0.1.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./codegen.ts";

test("the generated TypeScript client passes its fixtures and calls a real server", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const result = await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "typescript: 6 files, client typescript/src/omega-sdk-client-routes.ts",
    "python: 6 files, client python/omega_generated_sdk/generated_client.py",
    "go: 5 files, client go/omega/generated_client.go",
    "routes: GET /health, GET /tickets/{ticketId} (auth)",
    "conformance: 2/2 fixtures pass",
    'getTicket T-42: 200 {"id":"T-42","status":"open"}'
  ]);
  assert.deepEqual(result.plan.clientConformanceFixtures.map((fixture) => fixture.id), [
    "sdk_client_request_001_health",
    "sdk_client_request_002_getTicket"
  ]);
  assert.ok(result.files.some((file) => file.path === "omega-sdk-client-conformance.json"));
});

test("without a key, the generated client sends no Authorization header and the server refuses", async () => {
  const { mkdir, mkdtemp, rm, writeFile } = await import("node:fs/promises");
  const { createServer } = await import("node:http");
  const { tmpdir } = await import("node:os");
  const { dirname, join } = await import("node:path");
  const { pathToFileURL } = await import("node:url");
  const { createOmegaSdkCodegenPlan, renderOmegaSdkCodegenFiles } = await import("@omega/core");
  const { OPENAPI } = await import("./codegen.ts");
  const out = await mkdtemp(join(tmpdir(), "omega-sdk-nokey-"));
  let seen: string | undefined = "unset";
  const server = createServer((request, response) => {
    seen = request.headers.authorization;
    response.writeHead(seen === undefined ? 401 : 200).end("{}");
  });
  try {
    const files = renderOmegaSdkCodegenFiles(createOmegaSdkCodegenPlan({ languages: ["typescript"], openApiDocument: OPENAPI }));
    for (const file of files) {
      await mkdir(dirname(join(out, file.path)), { recursive: true });
      await writeFile(join(out, file.path), file.content);
    }
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as { port: number };
    const generated = await import(pathToFileURL(join(out, "typescript", "src", "omega-sdk-client-routes.ts")).href);
    const client = new generated.OmegaGeneratedClient({ baseUrl: `http://127.0.0.1:${port}` });
    const response = await client.getTicket({ path: { ticketId: "T-1" } });
    assert.equal(seen, undefined);
    assert.equal(response.status, 401);
  } finally {
    server.close();
    await rm(out, { recursive: true, force: true });
  }
});
