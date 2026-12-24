import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { multiProviderLoginCommand } from "../auth/index.js";
import { authCommand, PromptInterruptedError } from "../auth-command.js";
import { gatewayLoginCommand } from "../gateway-cli-commands.js";
import { mcpCommand } from "../mcp-command.js";
import { setupCommand } from "../setup-command.js";
import { OmegaConnectStore } from "./store.js";
import { interruptibleWait } from "./wait-interrupt.js";

let home = "";
let before: readonly unknown[] = [];
beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), "omega-interrupt-"));
  before = process.rawListeners("SIGINT");
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

const added = (): readonly unknown[] =>
  process.rawListeners("SIGINT").filter((listener) => !before.includes(listener));

/** Ctrl-C, as Omega's own listeners see it (the test runner's are left alone). */
function pressCtrlC(): void {
  const listeners = added();
  expect(listeners).toHaveLength(1);
  for (const listener of listeners) (listener as () => void)();
  expect(added()).toEqual([]); // a second Ctrl-C would end Omega in the usual way
}

function listening(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host: "127.0.0.1", port });
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
  });
}

/** A vendor that never answers, as fetch behaves: only the request's own signal ends the wait. */
const silent = (onRequest: () => void) =>
  ((_url: string, init?: RequestInit) =>
    new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () =>
        reject(new DOMException("aborted", "AbortError")),
      );
      onRequest();
    })) as unknown as typeof fetch;

function shell() {
  const lines: string[] = [];
  const write = {
    write: (text: string) => {
      lines.push(text);
      return true;
    },
  };
  const env = { OMEGA_HOME: home, OMEGA_TELEMETRY: "0" } as NodeJS.ProcessEnv;
  const store = new OmegaConnectStore({ dir: home });
  return {
    io: { stdout: write, stderr: write, env, store, isTty: true },
    store,
    output: () => lines.join(""),
  };
}
const CANCELLED = "Login cancelled; nothing was stored.\n";
const LOGIN = ["login", "--openai", "--oauth", "--accept-subscription-terms"];
// Its browser sign-in listens on any free port; the one of openai needs port 1455, which another test may hold.
const BROWSER_LOGIN = [
  "login",
  "--openrouter",
  "--oauth",
  "--accept-subscription-terms",
  "--browser",
];

describe("Ctrl-C while a sign-in waits", () => {
  it("ends the wait for the browser with one line and exit 130, and closes the listener", async () => {
    const { io, store, output } = shell();
    let port = 0;
    const code = await authCommand(BROWSER_LOGIN, {
      ...io,
      openBrowser: async (url: string) => {
        port = Number(new URL(new URL(url).searchParams.get("callback_url")!).port);
        expect(await listening(port)).toBe(true);
        setTimeout(pressCtrlC, 20);
      },
    });
    expect(code).toBe(130);
    expect(output().endsWith(CANCELLED)).toBe(true);
    expect(output()).not.toContain("OAuth login failed");
    await expect.poll(() => listening(port)).toBe(false);
    expect((await store.load()).credentials.openrouter).toBeUndefined();
    expect(added()).toEqual([]);
  });

  it("does the same from `omega setup`", async () => {
    const { io, output } = shell();
    const code = await setupCommand(
      ["--provider", "openrouter", "--oauth", "--accept-subscription-terms", "--browser"],
      {
        ...io,
        prompt: async () => {
          throw new Error("nothing is asked");
        },
        openBrowser: () => void setTimeout(pressCtrlC, 20),
      } as Parameters<typeof setupCommand>[1],
    );
    expect(code).toBe(130);
    expect(output().endsWith(CANCELLED)).toBe(true);
    expect(added()).toEqual([]);
  });

  it("ends a device sign-in, also while the vendor does not answer", async () => {
    const { io, output } = shell();
    const code = await authCommand([...LOGIN, "--device"], {
      ...io,
      fetch: silent(() => void setTimeout(pressCtrlC, 20)),
    });
    expect(code).toBe(130);
    expect(output().endsWith(CANCELLED)).toBe(true);
  });

  it("ends the pause between two questions of a device sign-in without waiting for it", async () => {
    const { io, output } = shell();
    const started = Date.now();
    let requests = 0;
    const code = await authCommand([...LOGIN, "--device"], {
      ...io,
      fetch: (async () => {
        requests += 1;
        if (requests === 1)
          return Response.json({
            device_auth_id: "test-device",
            user_code: "TEST",
            interval: 60,
            expires_in: 900,
          });
        setTimeout(pressCtrlC, 20);
        return new Response("", { status: 403 });
      }) as unknown as typeof fetch,
    });
    expect(code).toBe(130);
    expect(output().endsWith(CANCELLED)).toBe(true);
    expect(Date.now() - started).toBeLessThan(30_000);
  });

  it("ends the exchange of a code the vendor does not answer", async () => {
    const { io, store, output } = shell();
    const code = await authCommand(BROWSER_LOGIN, {
      ...io,
      openBrowser: () => undefined,
      autoCallback: (url: string) => ({
        code: "test-code",
        state: new URL(url).searchParams.get("state") ?? "",
      }),
      fetch: silent(() => void setTimeout(pressCtrlC, 20)),
    });
    expect(code).toBe(130);
    expect(output().endsWith(CANCELLED)).toBe(true);
    expect((await store.load()).credentials.openrouter).toBeUndefined();
  });

  it("says the same when the pasted code is asked for", async () => {
    const { io, output } = shell();
    const code = await authCommand(
      ["login", "--openrouter", "--oauth", "--accept-subscription-terms", "--headless"],
      {
        ...io,
        prompt: async () => {
          throw new PromptInterruptedError("SIGINT");
        },
      },
    );
    expect(code).toBe(130);
    expect(output().endsWith(CANCELLED)).toBe(true);
    expect(added()).toEqual([]);
  });

  it("leaves Ctrl-C alone once the sign-in is over", async () => {
    const { io } = shell();
    const code = await authCommand(BROWSER_LOGIN, {
      ...io,
      openBrowser: () => undefined,
      autoCallback: () => ({ code: "test-code", state: "wrong" }),
    });
    expect(code).toBe(1);
    expect(added()).toEqual([]);
  });

  it.each([
    ["the browser", []],
    ["the pasted code", ["--paste"]],
  ] as const)("ends an MCP server's sign-in that waits for %s", async (_name, flags) => {
    let output = "";
    const io = {
      cwd: home,
      stdout: (text: string) => {
        output += text;
      },
      env: { ...process.env, OMEGA_HOME: home } as NodeJS.ProcessEnv,
      openBrowser: () => void setTimeout(pressCtrlC, 20),
      readPaste: () => {
        setTimeout(pressCtrlC, 20);
        return new Promise<string>(() => undefined);
      },
    } as unknown as Parameters<typeof mcpCommand>[1];
    expect(
      await mcpCommand(
        [
          "add",
          "notes",
          "--scope",
          "project",
          "--url",
          "https://mcp.example.test/",
          "--oauth-authorize",
          "https://auth.example.test/authorize",
          "--oauth-token",
          "https://auth.example.test/token",
          "--oauth-client-id",
          "test-client",
        ],
        io,
      ),
    ).toBe(0);
    output = "";
    expect(await mcpCommand(["login", "notes", "--scope", "project", ...flags], io)).toBe(130);
    expect(output.endsWith("Login cancelled for 'notes'; no sign-in was stored.\n")).toBe(true);
    expect(existsSync(path.join(home, "mcp-tokens.json"))).toBe(false);
    expect(added()).toEqual([]);
  });

  const provider = [
    "--provider",
    "openrouter",
    "--client-id",
    "test-client",
    "--authorize-url",
    "https://auth.example.test/authorize",
    "--device-url",
    "https://auth.example.test/device",
    "--token-url",
    "https://auth.example.test/token",
  ];
  const started = {
    device_code: "test-device",
    user_code: "TEST",
    verification_uri: "https://auth.example.test/activate",
    deviceCode: "test-device",
    userCode: "TEST",
    verificationUri: "https://auth.example.test/activate",
    interval: 60,
    expires_in: 900,
    expiresIn: 900,
  };
  /** A device sign-in that is waiting: started, asked once, and the person has not approved it yet. */
  const waiting = () => {
    let asked = 0;
    return (async () => {
      asked += 1;
      if (asked === 1) return Response.json(started);
      setTimeout(pressCtrlC, 20);
      return Response.json({ error: "authorization_pending" }, { status: 202 });
    }) as unknown as typeof fetch;
  };
  const answered = () => (async () => Response.json(started)) as unknown as typeof fetch;

  it.each([
    [
      "a provider account in the browser",
      () => ({ onAuthorizeUrl: () => void setTimeout(pressCtrlC, 20), fetchImpl: answered() }),
      (io) => multiProviderLoginCommand([...provider, "--oauth"], io),
    ],
    [
      "a provider account with a device code",
      () => ({ fetchImpl: waiting() }),
      (io) => multiProviderLoginCommand([...provider, "--device"], io),
    ],
    [
      "a provider account that does not answer",
      () => ({ fetchImpl: silent(() => void setTimeout(pressCtrlC, 20)) }),
      (io) => multiProviderLoginCommand([...provider, "--device"], io),
    ],
    [
      "the gateway with a device code",
      () => ({ fetchImpl: waiting() }),
      (io) => gatewayLoginCommand(["--device", "--gateway-url", "https://gw.example.test"], io),
    ],
  ] as const satisfies readonly (readonly [
    string,
    () => object,
    (io: Parameters<typeof multiProviderLoginCommand>[1]) => Promise<number>,
  ])[])("ends the sign-in of %s", async (_name, seams, run) => {
    const { io, output } = shell();
    const begun = Date.now();
    expect(await run({ ...io, ...seams(), isTty: false })).toBe(130);
    expect(output().endsWith(CANCELLED)).toBe(true);
    expect(Date.now() - begun).toBeLessThan(10_000);
    expect(existsSync(path.join(home, "auth.json"))).toBe(false);
    expect(added()).toEqual([]);
  });

  it("aborts at the first Ctrl-C only, and not after release", () => {
    const proc = new EventEmitter() as unknown as NodeJS.Process;
    const first = interruptibleWait(proc);
    proc.emit("SIGINT", "SIGINT");
    expect(first.signal.aborted).toBe(true);
    expect(proc.listenerCount("SIGINT")).toBe(0);
    const second = interruptibleWait(proc);
    second.release();
    second.release();
    expect(proc.listenerCount("SIGINT")).toBe(0);
    expect(second.signal.aborted).toBe(false);
  });
});
