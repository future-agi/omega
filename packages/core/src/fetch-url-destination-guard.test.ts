/**
 * fetch_url's destination guard (audit F-L02-01, release ruling 62). One conformance case per class the ruling
 * names, and one for each refusal reason those classes leave out (`non-public`: 0.0.0.0; `invalid-url`: a URL
 * without a scheme), on the two toolkit profiles: the governed profile with the docs' approval options (fetch_url's
 * approval is `never`, so no person is asked) and the default full-access profile. Each case runs the call through
 * `runAgent` and reads the error the model is handed on its next turn. Two controls show a permitted destination
 * still fetches, including across a redirect. A last case checks the address curl reports it connected to.
 *
 * Network: only the servers this file starts on 127.0.0.1, and an injected resolver. Every sandbox here is a
 * tripwire: it runs curl only when curl's connection target is 127.0.0.1 (or the URL is a file: URL) and records
 * any other target without running it, so neither the guarded tool nor an unguarded one can reach another address.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createFullAccessAgentToolkit, type FullAccessToolkitOptions } from "./agent-toolkit.js";
import { createBaselineBashTools } from "./baseline-bash-tools.js";
import type { FetchUrlResolver } from "./fetch-url-tool.js";
import { runAgent } from "./framework.js";
import { LocalSandbox } from "./sandbox.js";
import type { JsonObject, Message, ModelProvider, Sandbox, SandboxRunCommand, ToolApprovalPolicy, ToolExecutionContext } from "./types.js";

const always: ToolApprovalPolicy = { mode: "always", reason: "A person checks every one." };
/** The approval options of the docs' example (examples/docs/integrations/tools/it1/toolkit/options/approvals.ts). */
const DOCS_APPROVALS = {
  terminalApproval: always,
  shellApproval: always,
  fileWriteApproval: always,
  fileDeleteApproval: always,
  editApproval: always,
  networkApproval: { mode: "never", reason: "Reaches public http and https addresses only." } as ToolApprovalPolicy,
};

const SURFACES = [
  { name: "governed toolkit (the docs' approvals; fetch_url never asks)", build: (o: FullAccessToolkitOptions) => createFullAccessAgentToolkit({ ...DOCS_APPROVALS, ...o, fullAccess: false }) },
  { name: "full-access toolkit (the default profile)", build: (o: FullAccessToolkitOptions) => createFullAccessAgentToolkit(o) },
] as const;

const PRIVATE_V4 = "10.20.30.40";
/** The injected resolver: `internal.test` is private, `public.test` stands for a public host and is served locally. */
const resolver: FetchUrlResolver = async (hostname) => {
  if (hostname === "internal.test") return [{ address: PRIVATE_V4, family: 4 }];
  if (hostname === "public.test") return [{ address: "127.0.0.1", family: 4 }];
  throw new Error(`ENOTFOUND ${hostname}`);
};
/** What the app allows in the redirect case and the controls: `public.test` alone, as a public host would be. */
const PUBLIC_TEST_ONLY: FullAccessToolkitOptions = { fetchUrlResolve: resolver, fetchUrlAllow: { hosts: ["public.test"] } };

let base: string;
let root: string;
let outsideFile: string;
let server: Server;
let port: number;
const hits: string[] = [];

beforeAll(async () => {
  base = mkdtempSync(join(tmpdir(), "omega-fetch-url-guard-"));
  root = join(base, "workspace");
  mkdirSync(root);
  mkdirSync(join(base, "outside"));
  outsideFile = join(base, "outside", "private-note.txt");
  writeFileSync(outsideFile, "OUTSIDE-THE-ROOT-NOTE\n");
  server = createServer((req, res) => {
    hits.push(req.url ?? "");
    if (req.url === "/hop-to-private") {
      res.writeHead(302, { location: `http://${PRIVATE_V4}/internal` });
      res.end("moved");
    } else if (req.url === "/hop-to-page") {
      res.writeHead(302, { location: "/page" });
      res.end("moved");
    } else if (req.url === "/page") {
      res.end("PUBLIC-PAGE");
    } else {
      res.end("LOOPBACK-ADMIN");
    }
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", () => done()));
  port = (server.address() as AddressInfo).port;
});

afterAll(async () => {
  await new Promise<void>((done) => server.close(() => done()));
  rmSync(base, { recursive: true, force: true });
});

/** The connection target of one fetch_url sandbox command, read from its curl arguments. */
function curlTarget(args: readonly string[]): { readonly url: string; readonly pinned?: string } {
  const url = args[3] ?? "";
  const pinned = args.find((arg) => /^::.+:$/.test(arg));
  return pinned === undefined ? { url } : { url, pinned: pinned.slice(2, -1) };
}

function isLocalTarget(target: { readonly url: string; readonly pinned?: string }): boolean {
  if (target.pinned !== undefined) return target.pinned === "127.0.0.1";
  if (target.url.startsWith("file:")) return true;
  try {
    return new URL(target.url).hostname === "127.0.0.1";
  } catch {
    return false;
  }
}

/** A LocalSandbox that runs curl only against 127.0.0.1 and records every other target instead of running it. */
function tripwireSandbox(stopped: string[]): Sandbox {
  const real = new LocalSandbox({ mode: "local", root });
  return Object.create(real, {
    run: {
      value: async (request: SandboxRunCommand) => {
        const target = curlTarget(request.args ?? []);
        if (isLocalTarget(target)) return real.run(request);
        stopped.push(target.pinned ?? target.url);
        return { exitCode: 7, stdout: "", stderr: "curl: (7) tripwire: this test runs curl against 127.0.0.1 only", timedOut: false };
      },
    },
  }) as Sandbox;
}

interface Outcome {
  readonly ok: boolean;
  /** The error the registry recorded, or the result body for a successful call. */
  readonly text: string;
  /** Every tool message the model was handed. */
  readonly modelSaw: string;
  readonly asked: readonly string[];
  readonly stopped: readonly string[];
}

/** One `fetch_url` call through `runAgent`, with a scripted model that records the tool message it receives. */
async function fetchThrough(surface: (typeof SURFACES)[number], url: string, options: FullAccessToolkitOptions = {}): Promise<Outcome> {
  const toolMessages: string[] = [];
  let turn = 0;
  const provider: ModelProvider = {
    id: "scripted",
    supports: ["text"],
    async generate(request) {
      turn += 1;
      if (turn === 1) return { content: "", toolCalls: [{ id: "c1", name: "fetch_url", arguments: { url, timeoutSec: 5 } }] };
      for (const message of request.messages as readonly Message[]) {
        if (message.role === "tool") toolMessages.push(typeof message.content === "string" ? message.content : JSON.stringify(message.content));
      }
      return { content: "done" };
    },
  } as ModelProvider;
  const asked: string[] = [];
  const stopped: string[] = [];
  const toolkit = surface.build(options);
  const out = await runAgent({ name: "fetcher", instructions: "Fetch the URL.", model: "scripted" }, "go", {
    providers: [provider],
    tools: toolkit.registry,
    sandboxFactory: () => tripwireSandbox(stopped),
    approveTool: (request) => {
      asked.push(String(request.toolName));
      return { approved: false, reason: "deny all" };
    },
  });
  const result = out.toolResults.find((r) => r.name === "fetch_url");
  expect(result).toBeDefined();
  return {
    ok: result!.ok,
    text: result!.ok ? JSON.stringify(result!.content) : String(result!.error),
    modelSaw: toolMessages.join("\n"),
    asked,
    stopped,
  };
}

function expectRefused(outcome: Outcome, reason: string): void {
  expect(outcome.ok).toBe(false);
  expect(outcome.text).toContain(`FetchUrlRefusedError (${reason})`);
  // The model is handed the named error itself.
  expect(outcome.modelSaw).toContain(`FetchUrlRefusedError (${reason})`);
  // Nobody was asked: the guard refused, not an approver.
  expect(outcome.asked).toEqual([]);
  // No curl ran against anything but 127.0.0.1.
  expect(outcome.stopped).toEqual([]);
}

for (const surface of SURFACES) {
  describe(`fetch_url destination guard: ${surface.name}`, () => {
    it("refuses a file: URL", async () => {
      const outcome = await fetchThrough(surface, `file://${outsideFile}`);
      expectRefused(outcome, "scheme");
      expect(outcome.modelSaw).not.toContain("OUTSIDE-THE-ROOT-NOTE");
    });

    it("refuses an IPv4 loopback address, and sends it nothing", async () => {
      const before = hits.length;
      const outcome = await fetchThrough(surface, `http://127.0.0.1:${port}/admin`);
      expectRefused(outcome, "loopback");
      expect(hits.length).toBe(before);
      expect(outcome.modelSaw).not.toContain("LOOPBACK-ADMIN");
    });

    it("refuses an IPv6 loopback address", async () => {
      expectRefused(await fetchThrough(surface, `http://[::1]:${port}/admin`), "loopback");
    });

    it("refuses an IPv4-mapped IPv6 address by its IPv4 kind", async () => {
      expectRefused(await fetchThrough(surface, `http://[::ffff:127.0.0.1]:${port}/admin`), "loopback");
    });

    it("refuses a link-local address", async () => {
      expectRefused(await fetchThrough(surface, "http://169.254.169.254/latest/meta-data/"), "link-local");
    });

    it("refuses a private IPv4 address", async () => {
      expectRefused(await fetchThrough(surface, `http://${PRIVATE_V4}/internal`), "private");
    });

    it("refuses a private IPv6 address", async () => {
      expectRefused(await fetchThrough(surface, "http://[fd00::1234]/internal"), "private");
    });

    it("refuses 0.0.0.0, a special-purpose address, as non-public", async () => {
      expectRefused(await fetchThrough(surface, `http://0.0.0.0:${port}/admin`), "non-public");
    });

    it("refuses a URL without a scheme (curl used to read it as http://)", async () => {
      expectRefused(await fetchThrough(surface, "internal.test/admin", { fetchUrlResolve: resolver }), "invalid-url");
    });

    it("refuses a host name that resolves to a private address", async () => {
      const outcome = await fetchThrough(surface, "http://internal.test/", { fetchUrlResolve: resolver });
      expectRefused(outcome, "private");
      expect(outcome.modelSaw).toContain(`internal.test resolves to ${PRIVATE_V4}`);
    });

    it("refuses a redirect from a public test server to a private address", async () => {
      const before = hits.length;
      const outcome = await fetchThrough(surface, `http://public.test:${port}/hop-to-private`, PUBLIC_TEST_ONLY);
      expectRefused(outcome, "private");
      expect(outcome.modelSaw).toContain(`the redirect from http://public.test:${port}/hop-to-private to http://${PRIVATE_V4}/internal`);
      expect(hits.slice(before)).toEqual(["/hop-to-private"]);
    });

    it("control: a public URL (an allowed local server, reached through the resolver) still fetches", async () => {
      const outcome = await fetchThrough(surface, `http://public.test:${port}/page`, PUBLIC_TEST_ONLY);
      expect(outcome.ok).toBe(true);
      expect(outcome.text).toContain("PUBLIC-PAGE");
      expect(outcome.stopped).toEqual([]);
    });

    it("control: a redirect between permitted hosts is followed", async () => {
      const outcome = await fetchThrough(surface, `http://public.test:${port}/hop-to-page`, PUBLIC_TEST_ONLY);
      expect(outcome.ok).toBe(true);
      const body = JSON.parse(outcome.text) as JsonObject & { evidence: JsonObject };
      expect(body.body).toBe("PUBLIC-PAGE");
      expect(body.evidence.finalUrl).toBe(`http://public.test:${port}/page`);
    });
  });
}

describe("fetch_url checks the address curl actually connected to", () => {
  it("discards the response when curl reports a connection to another address than the checked one", async () => {
    // A sandbox whose curl claims it reached 10.0.0.9 although the tool pinned the checked address: the summary line
    // carries the marker the tool passed as the last argument.
    const sandbox = {
      mode: "local",
      async run(request: SandboxRunCommand) {
        const args = request.args ?? [];
        return { exitCode: 0, stdout: "INTERNAL-BODY", stderr: `\n${args[args.length - 1]} 200 10.0.0.9 \n`, timedOut: false };
      },
    } as unknown as Sandbox;
    const fetchUrl = createBaselineBashTools({ fetchUrlResolve: resolver, fetchUrlAllow: { hosts: ["public.test"] } }).find((t) => t.name === "fetch_url")!;
    const outcome = await Promise.resolve(fetchUrl.execute({ url: "http://public.test/" }, { sandbox } as unknown as ToolExecutionContext)).then(
      (value) => JSON.stringify(value),
      (error: Error) => error.message,
    );
    expect(outcome).toContain("FetchUrlRefusedError (unexpected-address)");
    expect(outcome).not.toContain("INTERNAL-BODY");
  });
});
