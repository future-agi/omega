import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { connect, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { runStandardOAuthPkceFlow } from "./auth/oauth.js";
import { loginMcpServer } from "./chat/mcp-oauth.js";
import { runOAuthLogin } from "./connect/oauth-flow.js";
import { createWebChatServer, type WebChatServerHandle } from "./web-command.js";
import { createWebConversations } from "./web-conversations.js";
import { eachAlone } from "./web-request.js";

let home: string;
let web: WebChatServerHandle | undefined;

beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), "omega-bad-requests-"));
});
afterEach(async () => {
  await web?.close();
  web = undefined;
  rmSync(home, { recursive: true, force: true });
});

const UNREADABLE = ["//", "/\\", "http://[", "http://a:b@c:99999/", "//:99999/"];

/** Sends one request with `address` exactly as it stands; gives everything that came back. */
function ask(port: number, address: string, more = ""): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, "127.0.0.1");
    let text = "";
    socket.setTimeout(10_000, () => {
      socket.destroy();
      reject(new Error(`no answer to ${address}`));
    });
    socket.on("data", (chunk) => {
      text += chunk.toString("latin1");
    });
    socket.on("error", () => undefined);
    socket.on("close", () => resolve(text));
    socket.write(
      `GET ${address} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n${more}Connection: close\r\n\r\n`,
    );
  });
}

describe("omega web", () => {
  it("answers 400 to an address that cannot be read, and goes on", async () => {
    web = await createWebChatServer({ port: 0, workspace: home, env: { OMEGA_HOME: home } });
    for (const address of UNREADABLE)
      expect(await ask(web.port, address), address).toMatch(/^HTTP\/1\.1 400 /);
    expect(await ask(web.port, "/")).toMatch(/^HTTP\/1\.1 200 /);
  });

  it("answers 400 to a body that is JSON but no object", async () => {
    web = await createWebChatServer({ port: 0, workspace: home, env: { OMEGA_HOME: home } });
    for (const address of ["/api/chat", "/api/chat/stream", "/api/eval", "/api/conversation"]) {
      const answer = await fetch(`http://127.0.0.1:${web.port}${address}`, {
        method: "POST",
        headers: { cookie: web.cookie },
        body: "null",
      });
      expect(answer.status, address).toBe(400);
      expect(((await answer.json()) as { error: string }).error, address).toContain(
        "invalid JSON body",
      );
    }
  });

  it("answers 500 when the work of one request fails, and goes on", async () => {
    web = await createWebChatServer({
      port: 0,
      workspace: home,
      env: { OMEGA_HOME: home },
      mindCapabilities: {
        recall: async () => {
          throw new Error("the inner reason");
        },
      } as never,
    });
    const said = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    const answer = await ask(web.port, "/api/capabilities", `Cookie: ${web.cookie}\r\n`);
    const words = said.mock.calls.map(([text]) => String(text)).join("");
    said.mockRestore();
    expect(words).toBe("omega web: a request failed: the inner reason\n");
    expect(answer).toMatch(/^HTTP\/1\.1 500 /);
    expect(answer).not.toContain("the inner reason");
    expect(await ask(web.port, "/")).toMatch(/^HTTP\/1\.1 200 /);
  });
});

describe("the conversations of the page", () => {
  it("end a request alone, whatever fails behind it", async () => {
    const ask = async (
      options: Partial<Parameters<typeof createWebConversations>[0]>,
    ): Promise<number[]> => {
      const conversations = createWebConversations({
        run: async () => ({ answer: "yes", notes: [] }),
        loginOf: () => ({ nameOf: (id: string) => id }),
        work: () => ({ signal: new AbortController().signal, end: () => undefined }),
        failure: () => "failed",
        isSignedIn: () => true,
        ...options,
      });
      const server = createServer(
        eachAlone((req, res) => {
          if (!conversations.answer(req, new URL(`http://127.0.0.1${req.url ?? "/"}`), res))
            res.writeHead(404).end();
        }),
      );
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      try {
        const write = await fetch(`${base}/api/conversation`, {
          method: "POST",
          body: JSON.stringify({ id: "a-conversation", message: "hello" }),
        });
        await write.text();
        return [write.status, (await fetch(`${base}/other`)).status];
      } finally {
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
      }
    };
    const fails = (): never => {
      throw new Error("the inner reason");
    };
    expect(await ask({})).toEqual([202, 404]);
    expect(await ask({ loginOf: fails })).toEqual([500, 404]);
    expect(await ask({ loginOf: () => ({ nameOf: fails }) })).toEqual([500, 404]);
    expect(await ask({ run: fails, failure: fails })).toEqual([202, 404]);
    expect(
      await ask({ work: () => ({ signal: new AbortController().signal, end: fails }) }),
    ).toEqual([202, 404]);
  });
});

describe("a sign-in that waits for the browser", () => {
  /** Broken requests first, and then the browser that says no. */
  const visit = async (authorizeUrl: string): Promise<void> => {
    const asked = new URL(authorizeUrl).searchParams;
    const redirect = new URL(asked.get("redirect_uri")!);
    for (const address of UNREADABLE)
      expect(await ask(Number(redirect.port), address), address).toMatch(/^HTTP\/1\.1 400 /);
    expect(await ask(Number(redirect.port), "/other")).toMatch(/^HTTP\/1\.1 404 /);
    void ask(
      Number(redirect.port),
      `${redirect.pathname}?error=access_denied&state=${encodeURIComponent(asked.get("state") ?? "")}`,
    );
  };
  const never = (async () => {
    throw new Error("no token request is expected");
  }) as unknown as typeof fetch;

  it("goes on waiting after addresses that cannot be read", async () => {
    await expect(
      runStandardOAuthPkceFlow({
        provider: "openrouter",
        authorizeUrl: "https://auth.example.test/a",
        tokenUrl: "https://auth.example.test/t",
        clientId: "c",
        env: { OMEGA_HOME: home },
        fetchImpl: never,
        openBrowser: visit,
      }),
    ).rejects.toThrow(/cancelled or declined in the browser/);
    await expect(
      runOAuthLogin({
        provider: {
          vendor: "openrouter",
          clientId: "c",
          authorizeUrl: "https://auth.example.test/a",
          tokenUrl: "https://auth.example.test/t",
          deviceAuthorizationUrl: "https://auth.example.test/d",
          verificationUri: "https://auth.example.test/v",
          scopes: ["r"],
          confidence: "high",
        },
        openBrowser: (url) => {
          void visit(url);
        },
        fetch: never,
      }),
    ).rejects.toThrow(/access_denied|declined|cancelled|refused/);
    await expect(
      loginMcpServer({
        server: "demo",
        env: { OMEGA_HOME: home },
        fetch: never,
        provider: {
          authorizeUrl: "https://auth.example.test/a",
          tokenUrl: "https://auth.example.test/t",
          clientId: "c",
          scopes: ["r"],
        } as never,
        openBrowser: (url) => {
          setTimeout(() => void visit(url), 50);
        },
      }),
    ).rejects.toThrow(/access_denied|declined|cancelled|refused|denied/);
  });
});

describe("the sources of Omega's servers", () => {
  // `new URL(req.url, base)` throws on some addresses that node:http lets through, and an error in a request listener ends
  // the process. `URL.parse` gives null for them, and null gets 400. These places keep `new URL` and catch what it throws.
  const CAUGHT_THERE: readonly string[] = [
    "integrations/vscode/src/ideBridgeServer.ts",
    "packages/agent-server/src/serve/memory-store.ts",
    "packages/agent-server/src/serve/mounts/a2a.ts",
    "packages/agent-server/src/serve/mounts/langgraph/mount.ts",
    "packages/studio/src/http/server.ts",
    "packages/workflow-local-provider/src/index.ts",
  ];
  const READS_AN_ADDRESS =
    /new URL\(\s*\(?(?:Object\.hasOwn\([^()]*\)\s*\?\s*)?(?:\w+\.)*(?:req|request|incoming|message|msg)\.url\b(?!\))[^;\n]*,/u;

  it("read the address of a request with URL.parse", () => {
    for (const line of [
      'new URL(req.url ?? "/", "http://x")',
      "new URL(request.url!, base)",
      'new URL((Object.hasOwn(c.req, "url") ? c.req.url : undefined) ?? "/", base)',
    ]) {
      expect(READS_AN_ADDRESS.test(line), line).toBe(true);
    }
    expect(READS_AN_ADDRESS.test("host: new URL(req.url).hostname,")).toBe(false); // a request that goes out
    const root = fileURLToPath(new URL("../../../", import.meta.url));
    const listed = spawnSync(
      "git",
      ["-C", root, "ls-files", "-z", "--", "packages", "hub", "integrations"],
      { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
    );
    expect(listed.status, listed.stderr).toBe(0);
    const files = listed.stdout
      .split("\0")
      .filter(
        (file) =>
          /\.(?:[cm]?[jt]s|tsx)$/u.test(file) &&
          !/\.test[.-]|\.spec\.|fixture|(?:^|\/)(?:e2e|tests?|scripts)\/|-test-server\./u.test(
            file,
          ),
      );
    expect(files.length).toBeGreaterThan(1000);
    const found = files.filter((file) =>
      READS_AN_ADDRESS.test(readFileSync(path.join(root, file), "utf8")),
    );
    expect(found.sort()).toEqual([...CAUGHT_THERE]);
  });
});
