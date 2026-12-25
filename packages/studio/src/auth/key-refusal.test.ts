// The 401 a request without this start's key gets (the refusal path of a printed `#t=<key>` link): it says the link
// needs the project's Studio key, names where that key is (.omega/studio.key or OMEGA_STUDIO_TOKEN), and gives one
// shell command that prints a working link with the key. The body carries no key value.
import { request } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { InMemoryWorkflowRunStore, type AgentWorkflow } from "@omega/core";
import { startStudioServer, type StudioServerHandle } from "../server.js";

const workflow: AgentWorkflow = {
  id: "echo", name: "Echo", entryNodeIds: ["input"], outputNodeId: "final",
  nodes: [{ id: "input", kind: "input" }, { id: "final", kind: "output" }], edges: [{ id: "e", source: "input", target: "final" }]
};
let server: StudioServerHandle | undefined;
afterEach(async () => { await server?.close(); server = undefined; });

function raw(port: number, path: string, headers: Record<string, string> = {}): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path, headers }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => { body += chunk; });
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on("error", reject);
    req.end();
  });
}

describe("the Studio key refusal", () => {
  it("names the key file, OMEGA_STUDIO_TOKEN and one command that prints a working link, with no key value", async () => {
    server = await startStudioServer({ fixture: { workflow }, store: new InMemoryWorkflowRunStore() });
    const command = `echo "http://127.0.0.1:${server.port}/#t=$(cat .omega/studio.key)"`;
    for (const headers of [{}, { authorization: `Bearer ${"x".repeat(43)}` }, { authorization: "Bearer <key>" }]) {
      const refused = await raw(server.port, "/studio/v1/info", headers);
      expect(refused.status).toBe(401);
      const error = (JSON.parse(refused.body) as { error: { code: string; message: string; details: unknown } }).error;
      expect(error.code).toBe("unauthorized");
      expect(error.details).toEqual({ expects: "studio_key" });
      expect(error.message).toBe(
        "This request carries no valid Studio key. The link needs this project's Studio key: it is in .omega/studio.key in the project, " +
        "readable only by you, or in OMEGA_STUDIO_TOKEN when omega dev was started with it. " +
        `To print a working link with the key, run this in the project: ${command}`
      );
      expect(refused.body).not.toContain(server.token);
    }
  });

  it("builds the command's link from the address the request used", async () => {
    server = await startStudioServer({ fixture: { workflow }, store: new InMemoryWorkflowRunStore() });
    const refused = await raw(server.port, "/studio/v1/info", { host: `localhost:${server.port}` });
    expect(refused.status).toBe(401);
    expect(refused.body).toContain(`echo \\"http://localhost:${server.port}/#t=$(cat .omega/studio.key)\\"`);
  });
});
