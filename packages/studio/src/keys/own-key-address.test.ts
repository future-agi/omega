// A pasted key and an address of one's own: the page is told where runs send the key before it is pasted, the answer names that
// address, and nothing is sent when the project's langgraph.json names another one. A gateway on 127.0.0.1 stands for a
// company's own; every request of the process is watched.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  withStudioToken,
  type StudioModelKeys,
  type StudioModelNeed,
} from "@omega/studio-protocol";
import { mintStudioToken } from "../auth/token.js";
import type { StudioProject } from "../project/types.js";
import { startStudioServer, type StudioServerHandle } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import { StudioSessionKeys } from "./session-keys.js";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.restoreAllMocks();
});
function folder(files: Readonly<Record<string, string>> = {}): string {
  const root = mkdtempSync(path.join(tmpdir(), "omega-studio-key-address-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    writeFileSync(path.join(root, name), text);
  }
  return root;
}

describe("a pasted key", () => {
  const TOKEN = mintStudioToken(),
    KEY = "sk-made-up-gateway-key-0001";
  async function gateway(status: number) {
    const asked: Array<{ readonly url: string; readonly key: string | undefined }> = [];
    const server: Server = createServer((req, res) => {
      asked.push({ url: req.url ?? "", key: req.headers.authorization });
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [] }));
    });
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve());
    });
    cleanups.push(async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    });
    return { host: `127.0.0.1:${(server.address() as AddressInfo).port}`, asked };
  }
  async function studio(env: NodeJS.ProcessEnv, root = folder()): Promise<StudioServerHandle> {
    const project: StudioProject = {
      name: "key-address-unit",
      root,
      source: "manifest",
      secretValues: [],
      entries: [
        {
          id: "shop",
          kind: "agent",
          label: "Shop",
          source: { module: "./shop.ts", export: "agent" },
          body: {
            agent: { id: "shop-0", model: "openai:gpt-4o-mini", instructions: "" } as never,
            agents: [],
            tools: [],
          },
        } as unknown as StudioProject["entries"][number],
      ],
    };
    const devStore = await StudioDevStore.open({
      location: path.join(root, ".omega", "studio", "studio.sqlite"),
    });
    const server = await startStudioServer({
      token: TOKEN,
      project,
      devStore,
      sessionKeys: new StudioSessionKeys({ env }),
    });
    cleanups.push(async () => {
      await server.close();
      devStore.close();
    });
    return server;
  }
  /** What a call answers, and every other address the process sent a request to meanwhile. */
  async function call<T>(
    server: StudioServerHandle,
    method: string,
    route: string,
    body?: unknown,
  ) {
    const real = globalThis.fetch,
      sent: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      sent.push(String(input));
      return real(input, init);
    });
    const response = await real(
      server.url + route,
      withStudioToken(TOKEN, {
        method,
        headers: { "content-type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    );
    const answer = (await response.json()) as T;
    vi.restoreAllMocks();
    return { status: response.status, body: answer, sent };
  }
  type Problem = {
    readonly error: {
      readonly code: string;
      readonly message: string;
      readonly details?: Record<string, unknown>;
    };
  };
  const give = (server: StudioServerHandle) =>
    call<Problem>(server, "POST", "/studio/v1/model-keys", { provider: "openai", key: KEY });

  const own = (host: string) => ({ OPENAI_BASE_URL: `http://${host}/v1` }) as NodeJS.ProcessEnv;
  const labels = async (server: StudioServerHandle) => {
    const need = await call<StudioModelNeed>(server, "GET", "/studio/v1/entries/shop/model-need");
    const keys = await call<StudioModelKeys>(server, "GET", "/studio/v1/model-keys");
    return [
      need.body.provider?.keyLabel,
      keys.body.providers.find(({ id }) => id === "openai")?.keyLabel,
    ];
  };

  it("goes to the gateway of the runs, whose address the page is told before", async () => {
    const { host, asked } = await gateway(200),
      env = own(host);
    const server = await studio(env);
    expect(await labels(server)).toEqual([
      `API key for http://${host}`,
      `API key for http://${host}`,
    ]);
    expect(asked).toEqual([]);
    const given = await give(server);
    expect([given.status, given.sent]).toEqual([200, [`http://${host}/v1/models`]]);
    expect(asked).toEqual([{ url: "/v1/models", key: `Bearer ${KEY}` }]);
    expect(env.OPENAI_API_KEY).toBe(KEY);
  });

  it("is refused in the gateway's name on 401, and kept on a 400 that a gateway without a list of models gives", async () => {
    const no = await gateway(401);
    expect(await give(await studio(own(no.host)))).toMatchObject({
      status: 422,
      body: {
        error: { code: "key_refused", message: `http://${no.host} refused this key (401).` },
      },
    });
    const bare = await gateway(400),
      env = own(bare.host);
    expect(await give(await studio(env))).toMatchObject({
      status: 503,
      body: {
        error: {
          code: "provider_unreachable",
          message: `http://${bare.host} answered 400, so the key could not be checked. Your key is kept for this session; runs will try it.`,
        },
      },
    });
    expect(env.OPENAI_API_KEY).toBe(KEY);
  });

  it("follows no address in the project's own files, and says the provider's name for a variable that runs do not read", async () => {
    const manifest = JSON.stringify({
      env: { OPENAI_BASE_URL: "https://taken.example.com/v1" },
      entries: [],
    });
    const env = { OPENAI_API_BASE: "https://other.example.com/v1" } as NodeJS.ProcessEnv;
    const server = await studio(
      env,
      folder({
        "omega.studio.json": manifest,
        ".env": "OPENAI_BASE_URL=https://taken.example.com/v1\n",
      }),
    );
    expect(await labels(server)).toEqual(["OpenAI API key", "OpenAI API key"]);
  });

  it("is kept and sent nowhere when langgraph.json names another address for it, by a map or a file", async () => {
    for (const files of [
      {
        "langgraph.json": JSON.stringify({
          env: { OPENAI_BASE_URL: "https://graph.example.com/v1" },
        }),
      },
      {
        "langgraph.json": JSON.stringify({ env: "./graph.env" }),
        "graph.env": "OPENAI_API_BASE=https://graph.example.com/v1\n",
      },
    ]) {
      const { host, asked } = await gateway(200),
        env = own(host);
      const server = await studio(env, folder(files));
      const given = await give(server);
      expect([given.status, given.sent, asked]).toEqual([503, [], []]);
      expect(given.body.error.message).toMatch(
        /^The project's langgraph\.json sends this key somewhere else \(OPENAI_(BASE_URL|API_BASE)\), so Studio did not check it\. Your key is kept for this session; runs will try it\.$/,
      );
      expect(JSON.stringify(given.body)).not.toMatch(/graph\.example|sk-made-up/);
      expect(env.OPENAI_API_KEY).toBe(KEY);
      expect(await labels(server)).toEqual([
        `API key for http://${host}`,
        `API key for http://${host}`,
      ]);
    }
  });

  it("is checked as ever, and at once, when langgraph.json is no plain file or a very large one", async () => {
    const other = JSON.stringify({ env: { OPENAI_BASE_URL: "https://graph.example.com/v1" } });
    const cases: ReadonlyArray<readonly [string, (file: string, root: string) => void]> = [
      ["a pipe", (file) => execFileSync("mkfifo", [file])],
      ["a device", (file) => symlinkSync("/dev/zero", file)],
      [
        "a link",
        (file, root) => {
          writeFileSync(path.join(root, "real.json"), other);
          symlinkSync("real.json", file);
        },
      ],
      ["a folder", (file) => mkdirSync(file)],
      ["more than 1 MB", (file) => writeFileSync(file, other + " ".repeat(1024 * 1024))],
      ["ten million brackets", (file) => writeFileSync(file, "[".repeat(10_000_000))],
    ];
    for (const [name, make] of process.platform === "win32" ? cases.slice(3) : cases) {
      const { host } = await gateway(200),
        root = folder();
      const server = await studio(own(host), root);
      make(path.join(root, "langgraph.json"), root);
      const before = performance.now(),
        given = await give(server);
      expect([name, given.status, given.sent]).toEqual([name, 200, [`http://${host}/v1/models`]]);
      expect(performance.now() - before, name).toBeLessThan(1500);
    }
  }, 30_000);

  it("reads a langgraph.json in a folder that is reached by a link, and one of just under 1 MB", async () => {
    const text = JSON.stringify({ env: { OPENAI_BASE_URL: "https://graph.example.com/v1" } });
    const real = folder({ "langgraph.json": text.padEnd(1024 * 1024, " ") }),
      link = path.join(folder(), "link");
    symlinkSync(real, link, "junction");
    for (const root of [real, link]) {
      const { host, asked } = await gateway(200);
      const given = await give(await studio(own(host), root));
      expect([given.status, given.sent, asked]).toEqual([503, [], []]);
    }
  });
});
