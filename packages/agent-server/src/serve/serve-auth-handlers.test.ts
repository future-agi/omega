// Site claims gate BF: the serve-mode document says what an ordinary token operation's 403 can mean, and that depends
// on whether startAgentServer was given an authorization function. BF1 when at least one function resolves through the
// auth action table the way dispatch looks it up (resource:action, then resource, then "*"); BF2 otherwise (omitted
// auth, auth: {}, a table of undefined values). Both producers pass it truthfully: the server, into /studio/v1/openapi.json
// and /docs, and the shape suite, which reads it back from the served document's x-omega-server.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runStudioShapeSuite } from "@omega/studio-protocol";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { serveHasAuthFunctions, startAgentServer, type AgentServerHandle } from "./agent-server.js";
import type { ServeAuthHandlers } from "./auth/actions.js";
import { mintServeToken } from "./token.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url));
const BF1 = "The request's Origin is not this server or an allowed origin, or an authorization function passed in the `auth` option to `startAgentServer` refused it.";
const BF2 = "The request's Origin is not this server or an allowed origin.";
const allow = () => ({ allow: true }) as const;
let dir: string;
const handles: AgentServerHandle[] = [];
beforeAll(async () => { dir = await mkdtemp(path.join(tmpdir(), "omega-serve-auth-handlers-")); });
afterAll(async () => { await Promise.all(handles.splice(0).map((handle) => handle.close())); await rm(dir, { recursive: true, force: true }); });

async function serve(auth: ServeAuthHandlers | undefined): Promise<{ handle: AgentServerHandle; token: string }> {
  const token = mintServeToken();
  const handle = await startAgentServer({
    projectPath: FIXTURE, port: 0, token, storePath: path.join(dir, `${handles.length}.sqlite`), env: { ...process.env },
    ...(auth === undefined ? {} : { auth })
  });
  handles.push(handle);
  return { handle, token };
}

async function served(handle: AgentServerHandle): Promise<{ document: Record<string, any>; page: string }> {
  return {
    document: await (await fetch(`${handle.url}/studio/v1/openapi.json`)).json() as Record<string, any>,
    page: await (await fetch(`${handle.url}/docs`)).text()
  };
}

describe("the auth-function detector matches dispatch's property lookup", () => {
  it("is true only when a function resolves for some table row", () => {
    expect(serveHasAuthFunctions(undefined)).toBe(false);
    expect(serveHasAuthFunctions({})).toBe(false);
    expect(serveHasAuthFunctions({ "*": undefined, runs: undefined })).toBe(false);
    expect(serveHasAuthFunctions({ "bogus:key": allow } as unknown as ServeAuthHandlers)).toBe(false);
    expect(serveHasAuthFunctions({ "runs:create": allow })).toBe(true);
    expect(serveHasAuthFunctions({ threads: allow })).toBe(true);
    expect(serveHasAuthFunctions({ "*": allow })).toBe(true);
    // Dispatch reads handlers[key] (inherited and non-enumerable properties included), so the detector must too.
    expect(serveHasAuthFunctions(Object.create({ "*": allow }) as ServeAuthHandlers)).toBe(true);
    expect(serveHasAuthFunctions(Object.defineProperty({}, "threads", { value: allow, enumerable: false }) as ServeAuthHandlers)).toBe(true);
  });

  it("counts a prices:write function as one dispatch can call, now that price edits reach handlers", () => {
    expect(serveHasAuthFunctions({ "prices:write": allow })).toBe(true);
  });

  it("looks only at rows dispatch can ask a handler about (BF amendment 3): the operator-only rows count (a handler decides the operator's request), the open docs rows do not", () => {
    // An operator-only operation still reaches the handlers for the operator, so a function there can refuse it.
    expect(serveHasAuthFunctions({ "server:update": allow })).toBe(true);
    expect(serveHasAuthFunctions({ "docs:read": allow, docs: allow } as ServeAuthHandlers)).toBe(false);
    // A getter on a key dispatch never reads is never read, so it cannot throw at startup.
    const throwing = Object.defineProperty({}, "docs:read", { get() { throw new Error("must not be read"); } }) as ServeAuthHandlers;
    expect(serveHasAuthFunctions(throwing)).toBe(false);
  });

  it("with auth omitted, looks at the table dispatch uses (SERVE_ALLOW_ALL), inherited '*' included", () => {
    const proto = Object.prototype as Record<string, unknown>;
    proto["*"] = allow;
    try { expect(serveHasAuthFunctions(undefined)).toBe(true); }
    finally { delete proto["*"]; }
    expect(serveHasAuthFunctions(undefined)).toBe(false);
  });

  it("a server whose auth table has a throwing getter on a key dispatch never reads still starts", async () => {
    const throwing = Object.defineProperty({}, "docs:read", { get() { throw new Error("must not be read"); } }) as ServeAuthHandlers;
    const { handle } = await serve(throwing);
    expect((await fetch(`${handle.url}/health`)).status).toBe(200);
  }, 60_000);
});

describe("omega serve's document names the 403 causes it can have", () => {
  it("with an authorization function: BF1 on token operations in openapi.json and /docs, and the shape suite reconstructs the same document", async () => {
    const { handle, token } = await serve({ "*": allow });
    const { document, page } = await served(handle);
    expect(document.info["x-omega-server"].authHandlers).toBe(true);
    expect(document.paths["/studio/v1/runs"].get.responses["403"].description).toBe(BF1);
    const article = /<article class="op" id="op-listRuns">([\s\S]*?)<\/article>/.exec(page)?.[1] ?? "";
    expect(article).toContain("an authorization function passed in the `auth` option to `startAgentServer` refused it.");
    const report = await runStudioShapeSuite({ baseUrl: handle.url, token });
    expect(report.checks.filter((check) => check.violations.some((violation) => /served document is not this package/.test(violation.message)))).toEqual([]);
  }, 240_000);

  it("with no authorization function (omitted auth, auth: {}, all-undefined): BF2, and no authHandlers in x-omega-server", async () => {
    for (const auth of [undefined, {}, { "*": undefined }] as Array<ServeAuthHandlers | undefined>) {
      const { handle } = await serve(auth);
      const { document, page } = await served(handle);
      expect(document.info["x-omega-server"]).not.toHaveProperty("authHandlers");
      expect(document.paths["/studio/v1/runs"].get.responses["403"].description).toBe(BF2);
      const article = /<article class="op" id="op-listRuns">([\s\S]*?)<\/article>/.exec(page)?.[1] ?? "";
      expect(article).not.toContain("authorization function");
    }
  }, 120_000);
});
