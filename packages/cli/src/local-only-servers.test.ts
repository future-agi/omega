import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { LocalOnlyError } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runAttached } from "./account/run-client.js";
import { approvalsCommand } from "./approvals-command.js";
import { assistantsCommand } from "./assistants-command.js";
import { resolveManagedTuiDaemon } from "./chat/tui/entry.js";
import { formatTuiTurnError } from "./chat/tui/turn-error-copy.js";
import { createWorkspaceTuiController } from "./chat/tui/workspace-controller.js";
import { RedactedSecret } from "./connect/redacted-secret.js";
import { cronsCommand } from "./crons-command.js";
import { fetchGatewayModels, searchGatewayTools } from "./gateway-client.js";
import { interruptsCommand } from "./interrupts-command.js";
import {
  fetchOmegaServerOrExplain,
  isOmegaServerTransportError,
} from "./omega-server-unreachable.js";
import { osCommand } from "./os-command.js";
import { promptRemoteCommand } from "./prompt-remote.js";
import { runsCommand } from "./runs-command.js";
import { RemoteError, request } from "./runs-remote.js";
import { sandboxCommand } from "./sandbox-command.js";
import { runSandboxShell } from "./sandbox-shell.js";
import { storeCommand } from "./store-command.js";
import { teamCommand } from "./team-command.js";
import { threadsAdminCommand } from "./threads-admin.js";
import { threadsCommand } from "./threads-command.js";

/**
 * `OMEGA_LOCAL_ONLY=1` against real servers. `first` is the Omega server on this machine a person named; it answers
 * every request with a 307, which makes `fetch` send the same body again to `second`. With the setting on, `second`
 * must hear nothing. With it off, the redirect is followed as before.
 */
let second: Server;
let first: Server;
let base: string;
let heard: string[];

const listen = async (handler: Parameters<typeof createServer>[1]): Promise<Server> => {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return server;
};
const address = (server: Server): string =>
  `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
const bodyOf = async (message: IncomingMessage): Promise<string> => {
  let text = "";
  for await (const chunk of message) text += String(chunk);
  return text;
};

beforeEach(async () => {
  heard = [];
  second = await listen(async (message, response) => {
    heard.push(`${message.method} ${message.url} ${await bodyOf(message)}`);
    response.writeHead(200, { "content-type": "application/json" }).end("{}");
  });
  first = await listen(async (message, response) => {
    await bodyOf(message);
    response.writeHead(307, { location: `${address(second)}${message.url}` }).end();
  });
  base = address(first);
  vi.stubEnv("OMEGA_LOCAL_ONLY", "1");
  for (const name of [
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "ALL_PROXY",
    "http_proxy",
    "https_proxy",
    "all_proxy",
  ])
    vi.stubEnv(name, "");
});
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const server of [first, second])
    await new Promise((resolve) => {
      server.closeAllConnections();
      server.close(resolve);
    });
});

const init = { method: "POST", body: JSON.stringify({ input: "SECRETWORD" }) };
const senders: readonly (readonly [string, (server: string) => Promise<unknown>])[] = [
  [
    "omega account run",
    (server) => runAttached(server, new RedactedSecret("t", "s"), { prompt: "SECRETWORD" }, fetch),
  ],
  [
    "a command that talks to an Omega server",
    (server) => fetchOmegaServerOrExplain(fetch, server, "/runs", init),
  ],
];

describe("local-only mode and Omega servers", () => {
  it.each(senders)("%s does not carry the prompt along a redirect", async (_name, send) => {
    await expect(send(base)).rejects.toThrow(/redirects/u);
    expect(heard).toEqual([]);
  });

  it.each(senders)("%s refuses a server on another machine", async (_name, send) => {
    const error: unknown = await send("https://omega.example").catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(LocalOnlyError);
    expect(String(error)).toContain("OMEGA_LOCAL_ONLY");
  });

  it("follows the redirect as before when the setting is off", async () => {
    vi.stubEnv("OMEGA_LOCAL_ONLY", "0");
    await fetchOmegaServerOrExplain(fetch, base, "/runs", init);
    expect(heard).toEqual([`POST /runs ${init.body}`]);
  });

  it("the full-screen chat on a workspace server does not carry the message along a redirect", async () => {
    const shown = await new Promise<string>((resolve) => {
      const handlers = new Proxy(
        {},
        {
          get: (_target, name) => (message: { role: string; text: string }) => {
            if (name === "onMessage" && message.role === "system") resolve(message.text);
          },
        },
      );
      const controller = createWorkspaceTuiController({ baseUrl: base });
      controller.start(handlers as never);
      controller.submit("SECRETWORD");
    });
    expect(heard).toEqual([]);
    expect(shown).toContain("does not follow redirects");
  });

  it.each([
    { OMEGA_DAEMON_URL: "https://daemon.example" },
    { OMEGA_BASE_URL: "https://daemon.example" },
  ])("the full-screen chat refuses a remote daemon before it contacts it (%o)", (env) => {
    expect(() => resolveManagedTuiDaemon([], { ...env, OMEGA_LOCAL_ONLY: "1" })).toThrow(
      LocalOnlyError,
    );
    expect(resolveManagedTuiDaemon([], env)).toEqual({ baseUrl: "https://daemon.example" });
  });

  it("still takes a daemon on this machine", () => {
    expect(resolveManagedTuiDaemon([], { OMEGA_DAEMON_URL: base, OMEGA_LOCAL_ONLY: "1" })).toEqual({
      baseUrl: base,
    });
  });

  it("is not mistaken for a server that does not answer, and the full screen shows its own text", async () => {
    const error: unknown = await fetchOmegaServerOrExplain(
      fetch,
      "https://omega.example",
      "/",
      init,
    ).catch((caught: unknown) => caught);
    expect(isOmegaServerTransportError(error)).toBe(false);
    expect(formatTuiTurnError(error)).toBe(
      `Message blocked before it was sent.\nWhy: ${(error as Error).message}\n[TUI-TURN-001]`,
    );
  });
});

type Command = (args: readonly string[], io: never) => Promise<number | undefined>;
const RUN = "run_0123456789abcdef";
const studioCalls: readonly (readonly [string, Command, readonly string[]])[] = [
  ["runs create", runsCommand, ["create", "--entry", "e", "--input", '{"q":"SECRETWORD"}']],
  ["runs steer", runsCommand, ["steer", RUN, "SECRETWORD"]],
  ["runs list", runsCommand, ["list"]],
  ["runs stream", runsCommand, ["stream", RUN]],
  ["runs evaluate", runsCommand, ["evaluate", RUN, "--evaluator", "exact"]],
  ["runs feedback", runsCommand, ["feedback", "add", RUN, "--key", "k", "--comment", "SECRETWORD"]],
  ["runs memory", runsCommand, ["memory", "add", RUN, "--value", '{"content":"SECRETWORD"}']],
  ["runs fork", runsCommand, ["fork", RUN, "--checkpoint", "cp_1"]],
  ["prompt pull", promptRemoteCommand, ["pull", "greeting"]],
  ["threads create", threadsAdminCommand, ["create", "--metadata", '{"n":"SECRETWORD"}']],
  ["threads list", threadsCommand, ["list"]],
  [
    "store put",
    storeCommand,
    ["put", "k", "--namespace", '["a"]', "--value", '{"v":"SECRETWORD"}'],
  ],
  ["assistants create", assistantsCommand, ["create", "--entry", "e", "--name", "SECRETWORD"]],
  ["approvals decide", approvalsCommand, ["decide", "ap_1", "--approve"]],
  ["interrupts resolve", interruptsCommand, ["resolve", "in_1", "--answer", '"SECRETWORD"']],
  ["crons list", cronsCommand, ["list"]],
  ["team add", teamCommand, ["add", "ag_1", "--entry", "e"]],
];

describe("local-only mode and the commands of a Studio server", () => {
  const tokenFile = path.join(mkdtempSync(path.join(tmpdir(), "omega-local-only-")), "token");
  writeFileSync(tokenFile, "fixture-token-0123456789\n", { mode: 0o600 });

  it.each(studioCalls)(
    "omega %s names the setting and does not say that a change may have been made",
    async (_name, command, args) => {
      const remote = vi
        .spyOn(globalThis, "fetch")
        .mockImplementation(async () => new Response("{}", { status: 404 }));
      let text = "";
      const write = (chunk: string): void => {
        text += chunk;
      };
      const out = Object.assign(write, { write }); // some commands take a function, some a stream
      const code = await command(
        [...args, "--server", "https://studio.example", "--token-file", tokenFile],
        { stdout: out, stderr: out } as never,
      );
      expect(remote).not.toHaveBeenCalled();
      remote.mockRestore();
      expect(code).toBe(1);
      expect(text).toContain("OMEGA_LOCAL_ONLY=1");
      expect(text).toContain("Nothing was sent.");
      expect(text).not.toMatch(/may have been|check the connection|timed out/u);
    },
  );

  it("omega os names the setting, and not that the outcome is unknown or that a hosted daemon helps", async () => {
    const send = vi.fn();
    let text = "";
    const stream = { write: (chunk: string | Uint8Array) => Boolean((text += String(chunk))) };
    const code = await osCommand(["processes", "pause", "p1", "--url", "https://os.example"], {
      stdout: stream,
      stderr: stream,
      fetch: send as typeof fetch,
    });
    expect([code, send.mock.calls]).toEqual([1, []]);
    expect(text).toMatch(/OMEGA_LOCAL_ONLY=1.*Nothing was sent\.\n$/u);
    expect(text).not.toMatch(/unknown|hosted daemon/u);
  });

  it("a refused request is a plain RemoteError, and every other failure stays as it was", async () => {
    const error: unknown = await request(new URL("https://studio.example/runs"), "t", {
      body: init.body,
    }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(RemoteError);
    expect(String(error)).toContain("OMEGA_LOCAL_ONLY");
    await expect(request(new URL("/runs", base), "t", { body: init.body })).rejects.toThrow(
      /redirects/u,
    );
    expect(heard).toEqual([]);
    const lost = new TypeError("fetch failed");
    vi.stubEnv("OMEGA_LOCAL_ONLY", undefined);
    const remote = vi.spyOn(globalThis, "fetch").mockRejectedValue(lost);
    const other: unknown = await request(new URL("https://studio.example/runs"), "t").catch(
      (caught: unknown) => caught,
    );
    remote.mockRestore();
    expect(other).toBe(lost);
  });
});

const BOX = "sbx_0123456789abcdef01234567";
const sandboxCalls: readonly (readonly [string, readonly string[]])[] = [
  ["files write", ["files", "write", BOX, "a.txt", "--content", "SECRETWORD"]],
  ["files upload", ["files", "upload", BOX, "package.json", "a.json"]],
  ["exec", ["exec", BOX, "--", "echo", "SECRETWORD"]],
  ["exec --json", ["exec", BOX, "--json", "--", "echo", "SECRETWORD"]],
  ["code", ["code", BOX, "--code", "print('SECRETWORD')"]],
  ["shell", ["shell", BOX, "--no-tty", "--cmd", "echo SECRETWORD"]],
];

describe("local-only mode and hosted sandboxes", () => {
  // It answers by itself, so that this test sends nothing out when the check is missing.
  const answeringFetch = () =>
    vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async () => new Response("{}", { status: 404 }));

  const run = async (args: readonly string[], sandboxUrl: string) => {
    let text = "";
    const code = await sandboxCommand(
      [...args.slice(0, 1), "--provider", "omega", ...args.slice(1)],
      {
        env: { FUTUREAGI_OMEGA_API_KEY: "fixture", OMEGA_BASE_URL: sandboxUrl },
        stdout: (chunk) => {
          text += chunk;
        },
      },
    );
    return { code, text };
  };

  it.each(sandboxCalls)(
    "omega sandbox %s sends nothing to another machine",
    async (_name, args) => {
      const remote = answeringFetch();
      const { code, text } = await run(args, "https://sandbox.example");
      expect(remote).not.toHaveBeenCalled();
      remote.mockRestore();
      expect(code).toBe(1);
      expect(text).toContain("A hosted sandbox is off in local-only mode (OMEGA_LOCAL_ONLY=1)");
      expect(text).toContain("Nothing was sent.");
    },
  );

  it("omega sandbox --provider modal sends nothing", async () => {
    const remote = answeringFetch();
    let text = "";
    const code = await sandboxCommand(
      ["exec", "--provider", "modal", "sb-abc123", "--", "echo", "SECRETWORD"],
      {
        env: { MODAL_TOKEN_ID: "ak-fixture", MODAL_TOKEN_SECRET: "as-fixture" },
        stdout: (chunk) => {
          text += chunk;
        },
      },
    );
    expect(remote).not.toHaveBeenCalled();
    remote.mockRestore();
    expect([code, text]).toEqual([1, expect.stringContaining("OMEGA_LOCAL_ONLY=1")]);
  });

  it.each(sandboxCalls)(
    "omega sandbox %s still talks to a sandbox server on this machine, and does not follow its redirect",
    async (_name, args) => {
      expect((await run(args, address(second))).text).not.toContain("OMEGA_LOCAL_ONLY");
      expect(heard.length).toBeGreaterThan(0);
      heard = [];
      expect((await run(args, base)).code).not.toBe(0);
      expect(heard).toEqual([]);
    },
  );

  it("opens no shell socket when the setting is turned on after the token was given out", async () => {
    vi.stubEnv("OMEGA_LOCAL_ONLY", undefined);
    const webSocketFactory = vi.fn();
    await expect(
      runSandboxShell({
        id: BOX,
        base: "https://sandbox.example",
        headers: {},
        writeStdout: () => undefined,
        writeStderr: () => undefined,
        fetchImpl: async () => {
          vi.stubEnv("OMEGA_LOCAL_ONLY", "1");
          return Response.json({
            channel: {
              token: "t",
              url: `/workspace/sandboxes/${BOX}/channel`,
              transport: {
                kind: "websocket-subprotocol",
                protocols: ["omega.channel.v1", "omega.token.t"],
              },
            },
          });
        },
        webSocketFactory,
      }),
    ).rejects.toBeInstanceOf(LocalOnlyError);
    expect(webSocketFactory).not.toHaveBeenCalled();
  });
});

describe("local-only mode and the Gateway catalog", () => {
  const gateway = { gatewayUrl: "https://gateway.example", accessToken: "fixture" };
  it("sends no search words, and the lists still load when the setting is off", async () => {
    const send = vi.fn(async (..._args: Parameters<typeof fetch>) => Response.json({ data: [] }));
    const options = { ...gateway, fetchImpl: send as typeof fetch };
    for (const search of [
      () => searchGatewayTools({ ...options, query: "SECRETWORD" }),
      () => searchGatewayTools(options),
      () => fetchGatewayModels({ ...options, query: "SECRETWORD" }),
    ]) {
      vi.stubEnv("OMEGA_LOCAL_ONLY", "1");
      send.mockClear();
      await expect(search()).rejects.toThrow(/OMEGA_LOCAL_ONLY.*Nothing was sent\./u);
      expect(send).not.toHaveBeenCalled();
      vi.stubEnv("OMEGA_LOCAL_ONLY", undefined);
      await search().catch(() => undefined);
      expect(send).toHaveBeenCalledTimes(1);
    }
    vi.stubEnv("OMEGA_LOCAL_ONLY", "1");
    send.mockClear();
    await fetchGatewayModels(options);
    expect(send).toHaveBeenCalledTimes(1);
  });
});
