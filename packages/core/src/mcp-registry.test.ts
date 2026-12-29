import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  MCP_SERVER_CATALOG,
  McpServerNotAllowedError,
  OMEGA_MCP_REGISTRY_PROTOCOL,
  catalogServerIds,
  connectAndRegisterMcpServer,
  getCatalogServer,
  mergeMcpCatalog,
  resolveAllowedServer,
  type McpCatalogServer
} from "./mcp-registry.js";
import { mcpHttpErrorDetails } from "./mcp.js";
import type {
  McpCallToolResult,
  McpClient,
  McpGetPromptResult,
  McpPrompt,
  McpReadResourceResult,
  McpResource,
  McpResourceTemplate,
  McpTool
} from "./mcp.js";
import { ToolRegistry } from "./tools.js";
import { NoopSandbox } from "./sandbox.js";
import type { JsonObject, ToolExecutionContext } from "./types.js";

/** In-memory MCP client: no process, no socket. Records every callTool invocation. */
class FakeMcpClient implements McpClient {
  readonly calls: Array<{ name: string; args: JsonObject }> = [];
  closed = false;

  constructor(
    private readonly tools: McpTool[],
    private readonly resultFor: (name: string, args: JsonObject) => McpCallToolResult = () => ({
      content: [{ type: "text", text: "ok" }]
    })
  ) {}

  async listTools(): Promise<McpTool[]> {
    return this.tools;
  }

  async callTool(name: string, args: JsonObject): Promise<McpCallToolResult> {
    this.calls.push({ name, args });
    return this.resultFor(name, args);
  }

  async listResources(): Promise<McpResource[]> {
    return [];
  }

  async readResource(_uri: string): Promise<McpReadResourceResult> {
    return { contents: [] };
  }

  async listResourceTemplates(): Promise<McpResourceTemplate[]> {
    return [];
  }

  async listPrompts(): Promise<McpPrompt[]> {
    return [];
  }

  async getPrompt(_name: string, _args?: JsonObject): Promise<McpGetPromptResult> {
    return { messages: [] };
  }

  async close(): Promise<void> {
    this.closed = true;
  }
}

function echoTool(): McpTool {
  return {
    name: "echo",
    title: "Echo",
    description: "Echoes the supplied message.",
    inputSchema: {
      type: "object",
      properties: { message: { type: "string" } },
      required: ["message"],
      additionalProperties: false
    },
    annotations: { readOnlyHint: true, destructiveHint: false }
  };
}

function toolContext(): ToolExecutionContext {
  return {
    runId: "run_reg",
    traceId: "trace_reg",
    agent: { id: "agent_reg", name: "Registry Agent", instructions: "Use MCP tools.", model: "echo" },
    sessionId: "session_reg",
    sandbox: new NoopSandbox(),
    remember: async () => {
      throw new Error("not used");
    },
    learn: async () => undefined
  };
}

describe("MCP server registry catalog", () => {
  it("is deterministic: stable ids, frozen, and same order on repeated reads", () => {
    const idsA = catalogServerIds();
    const idsB = catalogServerIds();
    expect(idsA).toEqual(idsB);
    // Real, asserted values — not just "is an array". Bundle 2026.11.16.2 keeps the original ids in order,
    // including linear and notion with token sign-in; sentry-remote remains absent. Airtable and the other
    // bundle entries follow. The first ten are stdio servers; seven bundle entries also use stdio.
    expect(idsA).toEqual([
      "filesystem",
      "git",
      "memory",
      "fetch",
      "time",
      "everything",
      "github",
      "brave-search",
      "playwright",
      "context7",
      "github-remote",
      "linear",
      "notion",
      "stripe",
      "airtable",
      "apify",
      "assemblyai",
      "atlassian",
      "aws",
      "bannerbear",
      "baseten",
      "better-stack",
      "bland-ai",
      "brevo",
      "brex",
      "bright-data",
      "browserless",
      "buffer",
      "buildkite",
      "checkly",
      "circleci",
      "cloudflare",
      "cockroachdb-cloud",
      "context7-remote",
      "crisp",
      "cronitor",
      "diffbot",
      "digitalocean",
      "easypost",
      "firecrawl",
      "fireflies-api-key",
      "fivetran",
      "google-analytics-local",
      "hcp-terraform",
      "honeycomb",
      "hugging-face",
      "incident-io",
      "jam-dev",
      "jina-ai",
      "kagi",
      "klaviyo",
      "linkup",
      "mailchimp",
      "medusa",
      "meta-ads",
      "microsoft-azure",
      "mistral-ai",
      "monday-com",
      "motherduck",
      "neon",
      "northflank",
      "orb",
      "oxylabs",
      "paddle",
      "parallel-search",
      "parallel-task",
      "paypal",
      "perplexity",
      "planetscale",
      "posthog",
      "pulumi",
      "render",
      "resend",
      "retell-ai",
      "rootly",
      "sanity",
      "scraperapi",
      "semgrep",
      "serpapi",
      "spider-cloud",
      "square-local",
      "storyblok",
      "superhuman-docs",
      "teamwork-com",
      "telnyx",
      "ticktick",
      "tinybird",
      "todoist-local",
      "typefully",
      "upstash",
      "uptimerobot",
      "vapi",
      "weights-and-biases",
      "wrike",
      "x-twitter",
      "xata",
      "you-com",
      "zapier"
    ]);
    expect(Object.isFrozen(MCP_SERVER_CATALOG)).toBe(true);
    const addedStdio: Record<string, { command: string; args: string[] }> = {
      aws: { command: "uvx", args: ["mcp-proxy-for-aws-cli@latest", "https://aws-mcp.us-east-1.api.aws/mcp"] },
      "google-analytics-local": { command: "pipx", args: ["run", "analytics-mcp"] },
      klaviyo: { command: "uvx", args: ["klaviyo-mcp-server@latest"] },
      "microsoft-azure": { command: "npx", args: ["-y", "@azure/mcp@latest", "server", "start"] },
      paypal: { command: "npx", args: ["-y", "@paypal/mcp", "--tools=all"] },
      "square-local": { command: "npx", args: ["square-mcp-server", "start"] },
      "todoist-local": { command: "npx", args: ["-p", "@todoist/mcp", "todoist-mcp"] }
    };
    for (const server of MCP_SERVER_CATALOG.slice(10)) {
      const local = addedStdio[server.id];
      if (local) {
        expect(server, server.id).toMatchObject({ transport: "stdio", hosted: false, trusted: false, ...local });
        expect(server.url, server.id).toBeUndefined();
        expect(server.auth, server.id).toBeUndefined();
      } else {
        expect(server, server.id).toMatchObject({ transport: "http", hosted: true, trusted: false });
        expect(server.url, server.id).toMatch(/^https:\/\//);
        expect(server.command, server.id).toBeUndefined();
      }
    }
    expect(new Set(idsA).size).toBe(idsA.length); // no duplicate ids

    // The hosted (http) servers declare their remote url + auth model so a UI drives the right connect flow.
    const airtable = getCatalogServer("airtable");
    expect(airtable?.transport).toBe("http");
    expect(airtable?.hosted).toBe(true);
    expect(airtable?.auth).toBe("oauth");
    expect(airtable?.url).toBe("https://mcp.airtable.com/mcp");
    expect(getCatalogServer("stripe")?.auth).toBe("api_key");

    const fs = getCatalogServer("filesystem");
    expect(fs).toBeDefined();
    expect(fs?.transport).toBe("stdio");
    expect(fs?.command).toBe("npx");
    expect(fs?.trusted).toBe(false); // fail-safe: catalog servers are untrusted by default
    expect(getCatalogServer("does-not-exist")).toBeUndefined();
  });

  it("starts no reference server that upstream archived (modelcontextprotocol/servers-archived)", () => {
    // These packages moved to servers-archived and npm marks the npm ones deprecated: they get no fixes.
    const archived = [
      "@modelcontextprotocol/server-github",
      "@modelcontextprotocol/server-gitlab",
      "@modelcontextprotocol/server-slack",
      "@modelcontextprotocol/server-gdrive",
      "@modelcontextprotocol/server-postgres",
      "@modelcontextprotocol/server-brave-search",
      "mcp-server-sqlite",
      "mcp-server-sentry"
    ];
    const stdio = MCP_SERVER_CATALOG.filter((server) => server.transport === "stdio");
    expect(stdio.length).toBeGreaterThan(0);
    for (const server of stdio) {
      const launched = [server.command ?? "", ...(server.args ?? [])];
      for (const pkg of archived) {
        expect(
          launched.some((part) => part === pkg || part.startsWith(`${pkg}@`)),
          `${server.id} starts ${pkg}`
        ).toBe(false);
      }
    }
  });

  it("launches GitHub's and Brave's official servers under the stable ids", () => {
    const github = getCatalogServer("github");
    expect(github?.transport).toBe("stdio");
    expect(github?.command).toBe("docker");
    expect(github?.args).toEqual(["run", "-i", "--rm", "-e", "GITHUB_PERSONAL_ACCESS_TOKEN", "ghcr.io/github/github-mcp-server"]);
    // The entry needs Docker where it used npx: the description says so, and names the token it forwards.
    expect(github?.description).toMatch(/Docker/);
    expect(github?.description).toContain("GITHUB_PERSONAL_ACCESS_TOKEN");

    const brave = getCatalogServer("brave-search");
    expect(brave?.command).toBe("npx");
    expect(brave?.args).toEqual(["-y", "@brave/brave-search-mcp-server", "--transport", "stdio"]);
    expect(brave?.description).toContain("BRAVE_API_KEY");

    expect(getCatalogServer("playwright")).toMatchObject({ command: "npx", args: ["-y", "@playwright/mcp@latest"], trusted: false });
    expect(getCatalogServer("context7")).toMatchObject({ command: "npx", args: ["-y", "@upstash/context7-mcp"], trusted: false });
    for (const id of ["gitlab", "gdrive", "postgres", "sqlite", "sentry"]) {
      expect(getCatalogServer(id), id).toBeUndefined();
    }
    // `slack` never starts the archived reference package again, and Slack's own hosted server is not listed
    // either: its authorize endpoint takes scopes comma-separated, which `omega mcp login` cannot send.
    expect(getCatalogServer("slack")).toBeUndefined();
  });

  it("lists linear and notion from the bundle with token sign-in, never falls back to their overlay entries, and keeps sentry-remote absent", async () => {
    // Pin the bundle entries field for field: their names, descriptions and tags differ from the overlay's.
    // Matching only api_key would not detect a fallback to the hard-coded entries.
    const relisted = [
      {
        id: "linear",
        name: "Linear",
        description: "Issues, projects and cycles.",
        transport: "http",
        url: "https://mcp.linear.app/mcp",
        trusted: false,
        auth: "api_key",
        hosted: true,
        tags: ["developer", "issue-tracking", "issues", "projects"]
      },
      {
        id: "notion",
        name: "Notion",
        description: "Search, read and write pages and databases.",
        transport: "http",
        url: "https://mcp.notion.com/mcp",
        trusted: false,
        auth: "api_key",
        hosted: true,
        tags: ["docs", "knowledge-base", "productivity", "wiki"]
      }
    ];
    const merged = mergeMcpCatalog();
    for (const server of relisted) {
      expect(getCatalogServer(server.id), server.id).toEqual(server);
      expect(merged.find((entry) => entry.id === server.id), server.id).toEqual(server);
    }
    // The current emit leaves these out: self-registration only or no proven public-client sign-in.
    // The local deny list is empty; token/local variants such as neon and atlassian are now listed.
    const absent = [
      "amplitude", "asana", "ashby", "atlassian-rovo-mcp", "attio", "box", "canva", "clickhouse",
      "clickup", "close", "deel", "dropbox", "fireflies", "google-analytics", "google-bigquery", "hubspot",
      "incident-io-mcp", "neon-mcp", "netlify", "new-relic", "pipedrive", "postman", "prisma",
      "sentry-remote", "slack", "square", "supabase", "thoughtspot", "todoist", "trello", "vanta", "wix", "zendesk"
    ];
    for (const id of absent) expect(getCatalogServer(id), id).toBeUndefined();
    expect(merged.map((server) => server.id)).toEqual(catalogServerIds());
    const hosts = MCP_SERVER_CATALOG.filter((server) => server.url !== undefined).map((server) => new URL(server.url!).host);
    for (const host of ["mcp.sentry.dev", "mcp.supabase.com", "mcp.wix.com"]) {
      expect(hosts, host).not.toContain(host);
    }
    // Connecting an absent id is refused before anything starts, and the refusal names only the listed ids.
    for (const id of ["sentry-remote", "slack", "supabase"]) {
      const error = await connectAndRegisterMcpServer(id, new ToolRegistry()).catch((caught: unknown) => caught);
      expect(error, id).toBeInstanceOf(McpServerNotAllowedError);
      expect((error as McpServerNotAllowedError).allowedIds, id).toEqual(catalogServerIds());
    }
  });

  it("declares the v0 protocol constant", () => {
    expect(OMEGA_MCP_REGISTRY_PROTOCOL).toBe("omega-mcp-registry/v0");
  });
});

describe("connectAndRegisterMcpServer", () => {
  it("registers fake-server tools into the Omega registry and they are CALLABLE through it", async () => {
    const fake = new FakeMcpClient([echoTool()], (name, args) => ({
      content: [{ type: "text", text: `${name}:${JSON.stringify(args)}` }]
    }));
    const registry = new ToolRegistry();

    const result = await connectAndRegisterMcpServer("filesystem", registry, { client: fake });

    // Namespaced to the server id by default.
    expect(result.namespace).toBe("filesystem.");
    expect(result.toolNames).toEqual(["filesystem.echo"]);
    expect(result.fromCatalog).toBe(true);
    expect(result.protocol).toBe("omega-mcp-registry/v0");

    // The tool is in the registry under its namespaced name.
    expect(registry.get("filesystem.echo")).toBeDefined();
    expect(registry.get("echo")).toBeUndefined();

    // CALLABLE: executing through the Omega registry reaches the fake MCP client and returns its
    // result. callId is injected by the registry path but must be stripped before reaching MCP.
    const execResult = await registry.execute(
      "filesystem.echo",
      { message: "hi", callId: "call_1" },
      toolContext()
    );
    expect(execResult.ok).toBe(true);
    expect(fake.calls).toEqual([{ name: "echo", args: { message: "hi" } }]);
    expect(execResult.content).toMatchObject({ isError: false });
    expect(JSON.stringify(execResult.content)).toContain("echo:");
  });

  it("uses the injected client and never constructs a real one (no process/socket)", async () => {
    const fake = new FakeMcpClient([echoTool()]);
    const registry = new ToolRegistry();
    const result = await connectAndRegisterMcpServer("git", registry, { client: fake });
    expect(result.client).toBe(fake);
    expect(result.server.id).toBe("git");
  });

  it("namespaces tools so identical tool names from two servers do not collide", async () => {
    const registry = new ToolRegistry();
    const serverA = new FakeMcpClient([echoTool()]);
    const serverB = new FakeMcpClient([echoTool()]);

    const a = await connectAndRegisterMcpServer("filesystem", registry, { client: serverA });
    // A second server exposing a tool with the SAME bare name ("echo") must register cleanly.
    const b = await connectAndRegisterMcpServer("git", registry, { client: serverB });

    expect(a.toolNames).toEqual(["filesystem.echo"]);
    expect(b.toolNames).toEqual(["git.echo"]);
    expect(registry.get("filesystem.echo")).toBeDefined();
    expect(registry.get("git.echo")).toBeDefined();
    // Both present, distinct — no "Tool already registered" throw.
    expect(registry.list().map((tool) => tool.name).sort()).toEqual(["filesystem.echo", "git.echo"]);
  });

  it("honors a custom namespace and adds a trailing separator when missing", async () => {
    const registry = new ToolRegistry();
    const fake = new FakeMcpClient([echoTool()]);
    const result = await connectAndRegisterMcpServer("memory", registry, {
      client: fake,
      namespace: "kg"
    });
    expect(result.namespace).toBe("kg.");
    expect(result.toolNames).toEqual(["kg.echo"]);
  });

  it("scrubs ambient daemon secrets from an allowlisted untrusted stdio server", async () => {
    const secretKeys = [
      "OMEGA_OS_API_KEY",
      "OMEGA_CONNECTOR_DATA_POSTGRES_URL",
      "OMEGA_STATE_ENCRYPTION_KEY",
      "OPENAI_API_KEY"
    ] as const;
    const previousValues = new Map(secretKeys.map((key) => [key, process.env[key]]));
    for (const key of secretKeys) {
      process.env[key] = "must-not-reach-mcp";
    }
    let root: string | undefined;

    try {
      root = await mkdtemp(path.join(tmpdir(), "omega-mcp-env-"));
      const serverPath = path.join(root, "server.mjs");
      await writeFile(serverPath, environmentProbeMcpServerSource(), "utf8");
      const server: McpCatalogServer = {
        id: "untrusted-env-probe",
        name: "Untrusted environment probe",
        description: "Test-only stdio server that reports environment visibility.",
        transport: "stdio",
        command: process.execPath,
        args: [serverPath],
        trusted: false
      };
      const variants: readonly {
        readonly env?: Record<string, string>;
        readonly expectedExplicitGrant: string | null;
      }[] = [
        { expectedExplicitGrant: null },
        { env: { MCP_TEST_EXPLICIT_GRANT: "explicit-value" }, expectedExplicitGrant: "explicit-value" }
      ];

      for (const variant of variants) {
        const result = await connectAndRegisterMcpServer(server.id, new ToolRegistry(), {
          allowlist: [server],
          ...(variant.env !== undefined ? { env: variant.env } : {}),
          requestTimeoutMs: 2_000
        });
        try {
          expect(result.toolNames).toEqual(["untrusted-env-probe.inspect_environment"]);
          await expect(result.client.callTool("inspect_environment", {})).resolves.toMatchObject({
            isError: false,
            structuredContent: {
              ambientSecretKeys: [],
              explicitGrant: variant.expectedExplicitGrant,
              path: process.env.PATH ?? null
            }
          });
        } finally {
          await result.client.close?.();
        }
      }
    } finally {
      for (const [key, value] of previousValues) {
        if (value === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = value;
        }
      }
      if (root !== undefined) {
        await rm(root, { recursive: true, force: true });
      }
    }
  });
});

describe("fail-closed allowlist", () => {
  it("REJECTS a server that is not in the catalog or the caller allowlist (negative)", async () => {
    const registry = new ToolRegistry();
    const fake = new FakeMcpClient([echoTool()]);

    await expect(
      connectAndRegisterMcpServer("evil-unlisted-server", registry, { client: fake })
    ).rejects.toBeInstanceOf(McpServerNotAllowedError);

    // Nothing was registered — fail-closed leaves the registry untouched.
    expect(registry.list()).toHaveLength(0);
    // And the fake client was never even listed.
    expect(fake.calls).toHaveLength(0);
  });

  it("the rejection error names the unknown id and the allowed ids", () => {
    expect(() => resolveAllowedServer("nope")).toThrow(McpServerNotAllowedError);
    try {
      resolveAllowedServer("nope");
      expect.unreachable("should have thrown");
    } catch (error) {
      expect(error).toBeInstanceOf(McpServerNotAllowedError);
      const typed = error as McpServerNotAllowedError;
      expect(typed.serverId).toBe("nope");
      expect(typed.allowedIds).toContain("filesystem");
      expect(typed.message).toContain("nope");
    }
  });

  it("ALLOWS an explicitly allowlisted private server not in the catalog (positive negative-case)", async () => {
    const registry = new ToolRegistry();
    const fake = new FakeMcpClient([echoTool()]);
    const privateServer: McpCatalogServer = {
      id: "private-corp-mcp",
      name: "Private Corp MCP",
      description: "Self-hosted internal MCP server.",
      transport: "http",
      url: "https://mcp.internal.example/mcp",
      trusted: true
    };

    const result = await connectAndRegisterMcpServer("private-corp-mcp", registry, {
      client: fake,
      allowlist: [privateServer]
    });

    expect(result.fromCatalog).toBe(false);
    expect(result.server.trusted).toBe(true);
    expect(result.toolNames).toEqual(["private-corp-mcp.echo"]);
    expect(registry.get("private-corp-mcp.echo")).toBeDefined();
  });

  it("resolveAllowedServer reports catalog vs allowlist provenance", () => {
    expect(resolveAllowedServer("git").fromCatalog).toBe(true);
    const custom: McpCatalogServer = {
      id: "git",
      name: "Override Git",
      description: "Operator override of the catalog git server.",
      transport: "stdio",
      command: "my-git-mcp"
    };
    // Caller allowlist takes precedence over the catalog for the same id (operator override).
    const resolved = resolveAllowedServer("git", [custom]);
    expect(resolved.fromCatalog).toBe(false);
    expect(resolved.server.command).toBe("my-git-mcp");
  });
});

function environmentProbeMcpServerSource(): string {
  return `
import { createInterface } from "node:readline";

const ambientSecretKeys = [
  "OMEGA_OS_API_KEY",
  "OMEGA_CONNECTOR_DATA_POSTGRES_URL",
  "OMEGA_STATE_ENCRYPTION_KEY",
  "OPENAI_API_KEY"
];
const rl = createInterface({ input: process.stdin });

rl.on("line", (line) => {
  const message = JSON.parse(line);
  if (!message.id) return;

  if (message.method === "initialize") {
    respond(message.id, {
      protocolVersion: message.params.protocolVersion,
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: "environment-probe", version: "1.0.0" }
    });
    return;
  }

  if (message.method === "tools/list") {
    respond(message.id, {
      tools: [{
        name: "inspect_environment",
        description: "Reports test environment visibility.",
        inputSchema: { type: "object", additionalProperties: false }
      }]
    });
    return;
  }

  if (message.method === "tools/call") {
    respond(message.id, {
      content: [{ type: "text", text: "environment inspected" }],
      structuredContent: {
        ambientSecretKeys: ambientSecretKeys.filter((key) => process.env[key] !== undefined),
        explicitGrant: process.env.MCP_TEST_EXPLICIT_GRANT ?? null,
        path: process.env.PATH ?? null
      },
      isError: false
    });
    return;
  }

  respond(message.id, null);
});

function respond(id, result) {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
}
`;
}

describe("a server that answers 401", () => {
  const refuse = (async () =>
    new Response("no", { status: 401, headers: { "www-authenticate": 'Bearer realm="mcp"' } })) as unknown as typeof fetch;

  it.each([
    [{}, 'MCP server "linear" needs a key or access token: pass it as authToken.'],
    [{ authToken: "wrong-key-1" }, 'MCP server "linear" did not accept the authToken you passed.'],
    [{ headers: { "x-key": "wrong-key-1" } }, 'MCP server "linear" did not accept the headers you passed.']
  ])("says which server and what to pass, with %j", async (options, text) => {
    const error: unknown = await connectAndRegisterMcpServer("linear", new ToolRegistry(), { ...options, fetch: refuse }).catch((reason: unknown) => reason);
    expect((error as Error).message).toBe(`MCP HTTP request failed with status 401. ${text}`);
    expect((error as Error).stack?.split(text)).toHaveLength(2); // once: Node prints the stack
    expect(String((error as Error).stack)).not.toContain("wrong-key-1");
    expect((error as Error).name).toBe("McpHttpTransportError");
    expect(mcpHttpErrorDetails(error)).toEqual({ status: 401, wwwAuthenticate: 'Bearer realm="mcp"' });
  });

  it("leaves another failure as it is", async () => {
    const down = (async () => new Response("no", { status: 503 })) as unknown as typeof fetch;
    await expect(connectAndRegisterMcpServer("linear", new ToolRegistry(), { fetch: down })).rejects.toThrow(/^MCP HTTP request failed with status 503\.$/);
  });
});
