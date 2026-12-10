// A local deploy's Studio link carries no token. `omega deploy --local-docker` returned
// the Studio page with the deployment's bearer token in its fragment (`<url>/#t=<token>`), so the token reached
// scrollback, CI logs and every --json consumer. The link is the bare page now: it loads without a token, the page's
// existing key field takes the token file's contents (the deploy prints that file's path, never its contents), and a
// server holding only the token's digest, as the container does, admits that key. A scripted docker (no Docker
// needed) and a fixed fake token: no real credential is minted, printed or written down.

import { cp, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { STUDIO_TOKEN_PATTERN } from "@omega/studio-protocol";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startAgentServer, type AgentServerHandle } from "../serve/agent-server.js";
import { SERVE_TOKEN_ENV, serveTokenDigest, writeServeTokenFile } from "../serve/token.js";
import type { DockerCallOptions, DockerResult, DockerRunner } from "./docker-runner.js";
import { DEFAULT_RUNTIME_IMAGE, RUNTIME_CONTRACT, RUNTIME_CONTRACT_LABEL, RUNTIME_IMAGE_LABEL } from "./dockerfile.js";
import { deployLocalDocker } from "./local-docker.js";
import { tokenFileOf } from "./local-record.js";
import { controlExecFake } from "./testing/control-exec-fake.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url));
/** A fixed fake deployment token in the Studio token form (43 base64url characters). Never a real credential. */
const FAKE_TOKEN = "cli18-fake-deploy-token-for-tests-only-0000";
const OK: DockerResult = { code: 0, stdout: "", stderr: "" };
const SBOM = { format: "omega-sbom/1", node: "22.23.3", runtime: [{ name: "@omega/cli", version: "0.0.1", license: null }], project: [] };
const RUNTIME_INSPECT = [{ Id: "sha256:runtime", RepoTags: [], Config: { Env: [], Labels: { [RUNTIME_IMAGE_LABEL]: "serve", [RUNTIME_CONTRACT_LABEL]: RUNTIME_CONTRACT } } }];

interface Call { readonly args: readonly string[]; readonly env: Readonly<Record<string, string>> }

/** A docker that answers what a first deploy asks: the runtime image is current, the container runs, the SBOM reads. */
function scriptedDocker(calls: Call[]): DockerRunner {
  return controlExecFake().wrap(async (args: readonly string[], options: DockerCallOptions = {}) => {
    calls.push({ args: [...args], env: { ...(options.env ?? {}) } });
    if (args[0] === "image" && args[1] === "inspect" && args.length === 3 && args[2] === DEFAULT_RUNTIME_IMAGE) return { ...OK, stdout: `${JSON.stringify(RUNTIME_INSPECT)}\n` };
    if (args[0] === "container" && args[1] === "inspect") return { ...OK, stdout: "true 0\n" };
    if (args[0] === "run" && args.includes("--rm") && args.includes("cat")) return { ...OK, stdout: `${JSON.stringify(SBOM)}\n` };
    return OK;
  });
}

let root: string;
let fake: Server;
let port: number;
const servers: AgentServerHandle[] = [];

beforeEach(async () => {
  root = path.join(await mkdtemp(path.join(tmpdir(), "omega-cli18-")), "project");
  await cp(FIXTURE, root, { recursive: true });
  // The deployed server as the deployer sees it on 127.0.0.1: healthy at revision 1, no entries.
  fake = createServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(req.url === "/health" ? JSON.stringify({ status: "ok", worker: "ready", deployment: { name: "fixture", revision: 1 } }) : JSON.stringify({ entries: [] }));
  });
  await new Promise<void>((resolve) => fake.listen(0, "127.0.0.1", resolve));
  port = (fake.address() as AddressInfo).port;
});

afterEach(async () => {
  await Promise.all(servers.splice(0).map((handle) => handle.close()));
  await new Promise((resolve) => fake.close(resolve));
  await rm(path.dirname(root), { recursive: true, force: true });
});

describe("omega deploy --local-docker's Studio link (CLI-18)", () => {
  it("is the bare page: no token bytes and no #t= in the link or anywhere in the deploy result", async () => {
    expect(FAKE_TOKEN).toMatch(STUDIO_TOKEN_PATTERN);
    const tokenFile = tokenFileOf(root, "fixture");
    writeServeTokenFile(tokenFile, FAKE_TOKEN);
    const calls: Call[] = [];
    const deployed = await deployLocalDocker({ projectPath: root, name: "fixture", prefix: "cli18", port, docker: scriptedDocker(calls) });
    // The deploy reused the fake token: it is the one the container was given the digest of.
    const run = calls.find((call) => call.args[0] === "run" && call.args.includes("--detach"))!;
    expect(run.env[SERVE_TOKEN_ENV]).toBe(serveTokenDigest(FAKE_TOKEN));

    expect(deployed.studioUrl).toBe(`${deployed.url}/`);
    const link = new URL(deployed.studioUrl!);
    expect(link.hash).toBe("");
    expect(link.search).toBe("");
    const result = JSON.stringify(deployed);
    expect(result).not.toContain(FAKE_TOKEN);
    expect(result).not.toContain("#t=");

    // The token file stays where it was, owner-only, and holds the token; the result names its path only.
    expect(deployed.tokenFile).toBe(tokenFile);
    expect((await stat(tokenFile)).mode & 0o777).toBe(0o600);
    expect((await readFile(tokenFile, "utf8")).trim()).toBe(FAKE_TOKEN);
  });

  it("still opens Studio: the bare page loads with no token and the key from the token file signs it in", async () => {
    writeServeTokenFile(tokenFileOf(root, "fixture"), FAKE_TOKEN);
    const calls: Call[] = [];
    const deployed = await deployLocalDocker({ projectPath: root, name: "fixture", prefix: "cli18", port, docker: scriptedDocker(calls) });
    const link = new URL(deployed.studioUrl!);
    expect(`${link.origin}${link.pathname}`).toBe(deployed.studioUrl);
    // A served project given exactly what the container was given: the token's digest, never the token, with the page.
    const digest = calls.find((call) => call.args[0] === "run" && call.args.includes("--detach"))!.env[SERVE_TOKEN_ENV]!;
    const served = await startAgentServer({
      projectPath: FIXTURE, port: 0, token: digest, studio: true, storePath: path.join(path.dirname(root), "store.sqlite")
    });
    servers.push(served);
    const page = await fetch(`${served.url}${link.pathname}`);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("<html");
    // With no key the page's first request is refused, which is what shows the page's key field (studio-ui gate.ts).
    expect((await fetch(`${served.url}/studio/v1/info`)).status).toBe(401);
    // The key field takes a bare key (studio-ui connection/token.ts tokenFromPaste: trimmed, STUDIO_TOKEN_PATTERN).
    const pasted = (await readFile(deployed.tokenFile, "utf8")).trim();
    expect(pasted).toMatch(STUDIO_TOKEN_PATTERN);
    const info = await fetch(`${served.url}/studio/v1/info`, { headers: { authorization: `Bearer ${pasted}` } });
    expect(info.status).toBe(200);
  });
});
