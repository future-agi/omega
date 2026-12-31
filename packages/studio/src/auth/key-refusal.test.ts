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
      const error = (JSON.parse(refused.body) as { error: { code: string; message: string } }).error;
      expect(error.code).toBe("unauthorized");
      expect(error.message).toBe(
        "This request carries no valid Studio key. The link needs this project's Studio key: it is in .omega/studio.key in the project, " +
        "readable only by you, or in OMEGA_STUDIO_TOKEN when omega dev was started with it. " +
        `To print a working link with the key, run this in the project: ${command}`
      );
      expect(refused.body).not.toContain(server.token);
    }
  });

  it("tells a LangGraph client to use omega serve, with no key, with the key in LangGraph's header, and with the key itself", async () => {
    server = await startStudioServer({ fixture: { workflow }, store: new InMemoryWorkflowRunStore() });
    const token = server.token;
    for (const path of ["/assistants/search", "/threads", "/threads/t1/runs/stream", "/runs/stream", "/store/items"]) {
      for (const [headers, status, code] of [[{}, 401, "unauthorized"], [{ "x-api-key": token }, 401, "unauthorized"], [{ authorization: `Bearer ${token}` }, 404, "not_found"]] as const) {
        const refused = await raw(server.port, path, { ...headers });
        const error = (JSON.parse(refused.body) as { error: { code: string; message: string } }).error;
        expect([path, refused.status, error.code]).toEqual([path, status, code]);
        expect(error.message).toContain("omega dev does not answer LangGraph clients");
        expect(error.message).toContain("omega serve --token-file .omega/serve/token --create-token-file");
        expect(refused.body).not.toContain(token);
      }
    }
    const other = await raw(server.port, "/assistant", { authorization: `Bearer ${token}` });
    expect([other.status, other.body.includes("LangGraph")]).toEqual([404, false]);
  });

  it("names nothing of omega dev when omega serve runs it behind its own front", async () => {
    server = await startStudioServer({ fixture: { workflow }, store: new InMemoryWorkflowRunStore(), identity: { mode: "serve" } });
    const auth = { authorization: `Bearer ${server.token}` };
    const bodies = [await raw(server.port, "/threads", auth), await raw(server.port, "/threads"),
      await raw(server.port, "/health", { host: "devbox" }), await raw(server.port, "/health", { origin: "https://app.example.com" })].map(({ body }) => body);
    for (const body of bodies) expect(body).not.toMatch(/LangGraph|--tunnel|--allow-origin/);
  });

  it("names the ways that work when Studio is asked under another host name or from another page", async () => {
    server = await startStudioServer({ fixture: { workflow }, store: new InMemoryWorkflowRunStore() });
    const said = async (headers: Record<string, string>) => {
      const refused = await raw(server!.port, "/studio/v1/info", { authorization: `Bearer ${server!.token}`, ...headers });
      const { code, message } = (JSON.parse(refused.body) as { error: { code: string; message: string } }).error;
      return [refused.status, code, message];
    };
    const { port } = server;
    expect(await said({ host: "devbox" })).toEqual([403, "host_forbidden",
      `Host "devbox" is not this local server. Studio answers only as 127.0.0.1 or localhost, on the computer it runs on. From another one, run ssh -L ${port}:127.0.0.1:${port} <this computer> ` +
      `there and open http://127.0.0.1:${port}, or start omega dev with --tunnel.`]);
    const origin = (named: string, shown: string) => [403, "origin_forbidden",
      `Origin ${JSON.stringify(named)} is not this local server or an allowed origin. To let a page of yours there call Studio, start omega dev with --allow-origin ${shown}; it still needs Studio's key.`];
    expect(await said({ origin: "https://app.example.com:8443" })).toEqual(origin("https://app.example.com:8443", "https://app.example.com:8443"));
    // What a page sends is put into a command only when it is a plain web address.
    for (const odd of ["null", "https://a.example;rm", "https://$(id).example"]) expect(await said({ origin: odd })).toEqual(origin(odd, "<its address>"));
  });

  it("builds the command's link from the address the request used", async () => {
    server = await startStudioServer({ fixture: { workflow }, store: new InMemoryWorkflowRunStore() });
    const refused = await raw(server.port, "/studio/v1/info", { host: `localhost:${server.port}` });
    expect(refused.status).toBe(401);
    expect(refused.body).toContain(`echo \\"http://localhost:${server.port}/#t=$(cat .omega/studio.key)\\"`);
  });
});
