// The MCP server catalog page's data: vetted vendor and MCP-reference servers, each with the one
// `omega mcp add` line that sets it up and the config entry that line writes. The page's table is
// built from this list, and mcp-catalog.test.ts runs every line through the CLI.
import type { OmegaMcpServerConfig } from "@omega/core";

/** How a catalog entry's package or endpoint was checked. */
export interface McpCatalogVerification {
  /** `npm` or `pypi`: a registry lookup. `omega-catalog`: an entry of `MCP_SERVER_CATALOG`. */
  readonly source: "npm" | "pypi" | "omega-catalog";
  /** The registry package the setup starts. */
  readonly package?: string;
  /** The latest version the registry lookup returned. */
  readonly version?: string;
  /** The source repository the registry records for the package. */
  readonly repository?: string;
  /** The `MCP_SERVER_CATALOG` id the entry matches, when Omega's catalog lists the server. */
  readonly catalogId?: string;
}

/** One vetted MCP server and how to add it to Omega. */
export interface McpCatalogEntry {
  /** The server name; its tools are imported as `<name>_<tool>`. */
  readonly name: string;
  /** Who publishes the server: the vendor, or the MCP project for a reference server. */
  readonly vendor: string;
  /** The page section the entry is listed under. */
  readonly category: McpCatalogCategory;
  /** `stdio` starts a local process; `http` connects to the vendor's hosted endpoint. */
  readonly transport: "stdio" | "http";
  /** What the server offers, in one sentence. */
  readonly summary: string;
  /** The one-line setup: an `omega mcp add` command. */
  readonly setup: string;
  /** The entry `setup` writes to `mcpServers` in `<omega home>/config.json`. */
  readonly config: OmegaMcpServerConfig;
  /** The variables the server needs from your shell, by name only. */
  readonly authEnv: readonly string[];
  /** For an `http` server: which key or token to create for its variable. */
  readonly credential?: string;
  /** `read-write` when any of its tools creates, changes, deletes, sends or deploys something. */
  readonly access: "read" | "read-write";
  /** For a `read-write` server: what to approve, or how to narrow what it can change. */
  readonly approval?: string;
  /** The vendor's setup documentation. */
  readonly docsUrl: string;
  /** How the package or endpoint was checked. */
  readonly verified: McpCatalogVerification;
}

/** The sections of the catalog page, in page order. */
export const MCP_CATALOG_CATEGORIES = [
  "Reference servers",
  "Developer tools",
  "Cloud and hosting",
  "Data and databases",
  "Search and web",
  "Work and productivity",
  "Payments and commerce",
  "Observability"
] as const;

/** A section of the catalog page. */
export type McpCatalogCategory = (typeof MCP_CATALOG_CATEGORIES)[number];

const MCP_REPO = "https://github.com/modelcontextprotocol/servers";

/** The vetted servers, in page order within each category. */
export const MCP_CATALOG: readonly McpCatalogEntry[] = [
  {
    name: "filesystem",
    vendor: "MCP reference",
    category: "Reference servers",
    transport: "stdio",
    summary: "Read, write and search files inside the folders you pass it.",
    setup: "omega mcp add filesystem npx -y @modelcontextprotocol/server-filesystem /path/to/folder",
    config: {
      name: "filesystem",
      command: "npx",
      args: ["-y", "@modelcontextprotocol/server-filesystem", "/path/to/folder"]
    },
    authEnv: [],
    access: "read-write",
    approval: "Pass only the folders the agent may change.",
    docsUrl: `${MCP_REPO}/tree/main/src/filesystem`,
    verified: {
      source: "npm",
      package: "@modelcontextprotocol/server-filesystem",
      version: "2.4.0",
      repository: MCP_REPO,
      catalogId: "filesystem"
    }
  },
  {
    name: "git",
    vendor: "MCP reference",
    category: "Reference servers",
    transport: "stdio",
    summary: "Status, diff, log, branches and commits of local git repositories.",
    setup: "omega mcp add git uvx mcp-server-git",
    config: { name: "git", command: "uvx", args: ["mcp-server-git"] },
    authEnv: [],
    access: "read-write",
    approval: "Approve commits, resets and branch changes one by one.",
    docsUrl: `${MCP_REPO}/tree/main/src/git`,
    verified: { source: "pypi", package: "mcp-server-git", version: "2026.11.18", repository: MCP_REPO, catalogId: "git" }
  },
  {
    name: "memory",
    vendor: "MCP reference",
    category: "Reference servers",
    transport: "stdio",
    summary: "A knowledge graph of entities and relations kept in a local file.",
    setup: "omega mcp add memory npx -y @modelcontextprotocol/server-memory",
    config: { name: "memory", command: "npx", args: ["-y", "@modelcontextprotocol/server-memory"] },
    authEnv: [],
    access: "read-write",
    approval: "Its writes and deletes change only its own graph file.",
    docsUrl: `${MCP_REPO}/tree/main/src/memory`,
    verified: {
      source: "npm",
      package: "@modelcontextprotocol/server-memory",
      version: "2.2.1",
      repository: MCP_REPO,
      catalogId: "memory"
    }
  },
  {
    name: "fetch",
    vendor: "MCP reference",
    category: "Reference servers",
    transport: "stdio",
    summary: "Fetch a URL and return the page as text or Markdown.",
    setup: "omega mcp add fetch uvx mcp-server-fetch",
    config: { name: "fetch", command: "uvx", args: ["mcp-server-fetch"] },
    authEnv: [],
    access: "read",
    docsUrl: `${MCP_REPO}/tree/main/src/fetch`,
    verified: { source: "pypi", package: "mcp-server-fetch", version: "2026.11.18", repository: MCP_REPO, catalogId: "fetch" }
  },
  {
    name: "time",
    vendor: "MCP reference",
    category: "Reference servers",
    transport: "stdio",
    summary: "The current time, and conversions between time zones.",
    setup: "omega mcp add time uvx mcp-server-time",
    config: { name: "time", command: "uvx", args: ["mcp-server-time"] },
    authEnv: [],
    access: "read",
    docsUrl: `${MCP_REPO}/tree/main/src/time`,
    verified: { source: "pypi", package: "mcp-server-time", version: "2026.11.18", repository: MCP_REPO, catalogId: "time" }
  },
  {
    name: "sequential-thinking",
    vendor: "MCP reference",
    category: "Reference servers",
    transport: "stdio",
    summary: "One tool for step-by-step reasoning that can revise and branch its own steps.",
    setup: "omega mcp add sequential-thinking npx -y @modelcontextprotocol/server-sequential-thinking",
    config: {
      name: "sequential-thinking",
      command: "npx",
      args: ["-y", "@modelcontextprotocol/server-sequential-thinking"]
    },
    authEnv: [],
    access: "read",
    docsUrl: `${MCP_REPO}/tree/main/src/sequentialthinking`,
    verified: {
      source: "npm",
      package: "@modelcontextprotocol/server-sequential-thinking",
      version: "2.2.0",
      repository: MCP_REPO
    }
  },
  {
    name: "github",
    vendor: "GitHub",
    category: "Developer tools",
    transport: "http",
    summary: "Issues, pull requests and code in your repositories, on GitHub's hosted server.",
    setup: "omega mcp add github --url https://api.githubcopilot.com/mcp/ --auth-token-env GITHUB_PERSONAL_ACCESS_TOKEN",
    config: { name: "github", url: "https://api.githubcopilot.com/mcp/", authTokenEnv: "GITHUB_PERSONAL_ACCESS_TOKEN" },
    authEnv: ["GITHUB_PERSONAL_ACCESS_TOKEN"],
    credential: "A GitHub personal access token with only the permissions the agent needs.",
    access: "read-write",
    approval: "A fine-grained token with read-only repository access keeps it read-only.",
    docsUrl: "https://github.com/github/github-mcp-server",
    verified: { source: "omega-catalog", catalogId: "github-remote" }
  },
  {
    name: "linear",
    vendor: "Linear",
    category: "Developer tools",
    transport: "http",
    summary: "Issues, projects and cycles in Linear.",
    setup: "omega mcp add linear --url https://mcp.linear.app/mcp --auth-token-env LINEAR_API_KEY",
    config: { name: "linear", url: "https://mcp.linear.app/mcp", authTokenEnv: "LINEAR_API_KEY" },
    authEnv: ["LINEAR_API_KEY"],
    credential: "A Linear API key; a key with only the Read permission gives read-only access.",
    access: "read-write",
    approval: "A key with only the Read permission gives read-only access.",
    docsUrl: "https://linear.app/docs/mcp",
    verified: { source: "omega-catalog", catalogId: "linear" }
  },
  {
    name: "sentry",
    vendor: "Sentry",
    category: "Developer tools",
    transport: "stdio",
    summary: "Issues, events, projects and organizations on sentry.io.",
    setup: "omega mcp add sentry npx -y @sentry/mcp-server --env SENTRY_AUTH_TOKEN=",
    config: { name: "sentry", command: "npx", args: ["-y", "@sentry/mcp-server"], env: { SENTRY_AUTH_TOKEN: "" } },
    authEnv: ["SENTRY_AUTH_TOKEN"],
    access: "read-write",
    approval: "Approve issue updates and new projects, teams or keys.",
    docsUrl: "https://github.com/getsentry/toolkit",
    verified: {
      source: "npm",
      package: "@sentry/mcp-server",
      version: "0.49.0",
      repository: "https://github.com/getsentry/toolkit"
    }
  },
  {
    name: "circleci",
    vendor: "CircleCI",
    category: "Developer tools",
    transport: "http",
    summary: "Pipeline status, failed builds and flaky tests; run or rerun workflows.",
    setup: "omega mcp add circleci --url https://mcp.circleci.com/v1/mcp --auth-token-env CIRCLECI_API_KEY",
    config: { name: "circleci", url: "https://mcp.circleci.com/v1/mcp", authTokenEnv: "CIRCLECI_API_KEY" },
    authEnv: ["CIRCLECI_API_KEY"],
    credential: "A CircleCI personal API token from User Settings, without the Bearer prefix.",
    access: "read-write",
    approval: "Approve each workflow run or rerun.",
    docsUrl: "https://circleci.com/docs/guides/toolkit/connecting-to-the-circleci-mcp-server/",
    verified: { source: "omega-catalog", catalogId: "circleci" }
  },
  {
    name: "semgrep",
    vendor: "Semgrep",
    category: "Developer tools",
    transport: "http",
    summary: "AppSec findings, triage, fixes, scans and policies in Semgrep AppSec Platform.",
    setup: "omega mcp add semgrep --url https://semgrep.dev/api/mcp --auth-token-env SEMGREP_APP_TOKEN",
    config: { name: "semgrep", url: "https://semgrep.dev/api/mcp", authTokenEnv: "SEMGREP_APP_TOKEN" },
    authEnv: ["SEMGREP_APP_TOKEN"],
    credential: "A Semgrep Web API token or Read-only token from Settings > Tokens; member tokens do not work.",
    access: "read-write",
    approval: "Approve triage changes and policy edits.",
    docsUrl: "https://docs.semgrep.dev/mcp/overview",
    verified: { source: "omega-catalog", catalogId: "semgrep" }
  },
  {
    name: "postman",
    vendor: "Postman",
    category: "Developer tools",
    transport: "stdio",
    summary: "Collections, workspaces, environments, specs and comments in Postman.",
    setup: "omega mcp add postman npx -y @postman/postman-mcp-server --env POSTMAN_API_KEY=",
    config: { name: "postman", command: "npx", args: ["-y", "@postman/postman-mcp-server"], env: { POSTMAN_API_KEY: "" } },
    authEnv: ["POSTMAN_API_KEY"],
    access: "read-write",
    approval: "Approve changes to collections, environments and their variables.",
    docsUrl: "https://www.postman.com/product/mcp-server/",
    verified: {
      source: "npm",
      package: "@postman/postman-mcp-server",
      version: "2.15.0",
      repository: "https://github.com/postmanlabs/postman-mcp-server"
    }
  },
  {
    name: "playwright",
    vendor: "Microsoft",
    category: "Developer tools",
    transport: "stdio",
    summary: "Drive a real browser: navigate, click, type, fill forms and read page snapshots.",
    setup: "omega mcp add playwright npx -y @playwright/mcp@latest",
    config: { name: "playwright", command: "npx", args: ["-y", "@playwright/mcp@latest"] },
    authEnv: [],
    access: "read-write",
    approval: "A click or a form it submits acts on the open site as you.",
    docsUrl: "https://github.com/microsoft/playwright-mcp",
    verified: {
      source: "npm",
      package: "@playwright/mcp",
      version: "0.0.85",
      repository: "https://github.com/microsoft/playwright-mcp",
      catalogId: "playwright"
    }
  },
  {
    name: "context7",
    vendor: "Upstash",
    category: "Developer tools",
    transport: "stdio",
    summary: "Current, version-specific library documentation and code examples.",
    setup: "omega mcp add context7 npx -y @upstash/context7-mcp --env CONTEXT7_API_KEY=",
    config: { name: "context7", command: "npx", args: ["-y", "@upstash/context7-mcp"], env: { CONTEXT7_API_KEY: "" } },
    authEnv: ["CONTEXT7_API_KEY"],
    access: "read",
    docsUrl: "https://context7.com/docs/resources/all-clients",
    verified: {
      source: "npm",
      package: "@upstash/context7-mcp",
      version: "4.7.3",
      repository: "https://github.com/upstash/context7",
      catalogId: "context7"
    }
  },
  {
    name: "azure",
    vendor: "Microsoft",
    category: "Cloud and hosting",
    transport: "stdio",
    summary: "Azure resources through Microsoft's local MCP server.",
    setup:
      "omega mcp add azure npx -y @azure/mcp@latest server start --env AZURE_SUBSCRIPTION_ID= --env AZURE_TOKEN_CREDENTIALS=",
    config: {
      name: "azure",
      command: "npx",
      args: ["-y", "@azure/mcp@latest", "server", "start"],
      env: { AZURE_SUBSCRIPTION_ID: "", AZURE_TOKEN_CREDENTIALS: "" }
    },
    authEnv: ["AZURE_SUBSCRIPTION_ID", "AZURE_TOKEN_CREDENTIALS"],
    access: "read-write",
    approval: "Use a credential whose role allows only what the agent should change.",
    docsUrl: "https://learn.microsoft.com/en-us/azure/developer/azure-mcp-server/overview",
    verified: {
      source: "npm",
      package: "@azure/mcp",
      version: "4.0.0-beta.9",
      repository: "https://github.com/microsoft/mcp",
      catalogId: "microsoft-azure"
    }
  },
  {
    name: "aws",
    vendor: "Amazon Web Services",
    category: "Cloud and hosting",
    transport: "stdio",
    summary: "AWS services through AWS's hosted MCP server and a local SigV4-signing proxy.",
    setup:
      "omega mcp add aws uvx mcp-proxy-for-aws-cli@latest https://aws-mcp.us-east-1.api.aws/mcp --env AWS_PROFILE= --env AWS_REGION=",
    config: {
      name: "aws",
      command: "uvx",
      args: ["mcp-proxy-for-aws-cli@latest", "https://aws-mcp.us-east-1.api.aws/mcp"],
      env: { AWS_PROFILE: "", AWS_REGION: "" }
    },
    authEnv: ["AWS_PROFILE", "AWS_REGION"],
    access: "read-write",
    approval: "Use a profile whose IAM policy allows only what the agent should change.",
    docsUrl: "https://docs.aws.amazon.com/agent-toolkit/latest/userguide/getting-started-aws-mcp-server.html",
    verified: {
      source: "pypi",
      package: "mcp-proxy-for-aws-cli",
      version: "1.8.0",
      repository: "https://github.com/aws/mcp-proxy-for-aws",
      catalogId: "aws"
    }
  },
  {
    name: "aws-documentation",
    vendor: "Amazon Web Services",
    category: "Cloud and hosting",
    transport: "stdio",
    summary: "Search, read and get recommendations from AWS documentation, as Markdown.",
    setup: "omega mcp add aws-documentation uvx awslabs.aws-documentation-mcp-server@latest",
    config: { name: "aws-documentation", command: "uvx", args: ["awslabs.aws-documentation-mcp-server@latest"] },
    authEnv: [],
    access: "read",
    docsUrl: "https://awslabs.github.io/mcp/servers/aws-documentation-mcp-server",
    verified: {
      source: "pypi",
      package: "awslabs.aws-documentation-mcp-server",
      version: "1.2.6",
      repository: "https://github.com/awslabs/mcp"
    }
  },
  {
    name: "cloudflare",
    vendor: "Cloudflare",
    category: "Cloud and hosting",
    transport: "http",
    summary: "The Cloudflare API through search and execute tools, and Cloudflare's developer docs.",
    setup: "omega mcp add cloudflare --url https://mcp.cloudflare.com/mcp --auth-token-env CLOUDFLARE_API_TOKEN",
    config: { name: "cloudflare", url: "https://mcp.cloudflare.com/mcp", authTokenEnv: "CLOUDFLARE_API_TOKEN" },
    authEnv: ["CLOUDFLARE_API_TOKEN"],
    credential: "A Cloudflare user or account API token, not the legacy Global API Key.",
    access: "read-write",
    approval: "Give the API token only the permissions the agent needs.",
    docsUrl: "https://developers.cloudflare.com/agents/model-context-protocol/cloudflare/servers-for-cloudflare/",
    verified: { source: "omega-catalog", catalogId: "cloudflare" }
  },
  {
    name: "heroku",
    vendor: "Heroku",
    category: "Cloud and hosting",
    transport: "stdio",
    summary: "Read, deploy and scale Heroku apps, dynos, add-ons, pipelines and Postgres databases.",
    setup: "omega mcp add heroku npx -y @heroku/mcp-server --env HEROKU_API_KEY=",
    config: { name: "heroku", command: "npx", args: ["-y", "@heroku/mcp-server"], env: { HEROKU_API_KEY: "" } },
    authEnv: ["HEROKU_API_KEY"],
    access: "read-write",
    approval: "Approve each deploy, scale and new app or add-on.",
    docsUrl: "https://github.com/heroku/heroku-mcp-server",
    verified: {
      source: "npm",
      package: "@heroku/mcp-server",
      version: "1.2.14",
      repository: "https://github.com/heroku/heroku-mcp-server"
    }
  },
  {
    name: "netlify",
    vendor: "Netlify",
    category: "Cloud and hosting",
    transport: "stdio",
    summary: "Create, deploy and manage Netlify projects, access controls, extensions and variables.",
    setup: "omega mcp add netlify npx -y @netlify/mcp --env NETLIFY_PERSONAL_ACCESS_TOKEN=",
    config: { name: "netlify", command: "npx", args: ["-y", "@netlify/mcp"], env: { NETLIFY_PERSONAL_ACCESS_TOKEN: "" } },
    authEnv: ["NETLIFY_PERSONAL_ACCESS_TOKEN"],
    access: "read-write",
    approval: "Approve each deploy and every change to access controls.",
    docsUrl: "https://docs.netlify.com/build/build-with-ai/agent-setup-guides/agent-setup-overview/#mcp-server-support",
    verified: {
      source: "npm",
      package: "@netlify/mcp",
      version: "1.22.1",
      repository: "https://github.com/netlify/netlify-mcp"
    }
  },
  {
    name: "hugging-face",
    vendor: "Hugging Face",
    category: "Cloud and hosting",
    transport: "http",
    summary: "Search models and datasets, inspect Hub repositories, and use the Spaces you configure.",
    setup: "omega mcp add hugging-face --url https://huggingface.co/mcp --auth-token-env HF_TOKEN",
    config: { name: "hugging-face", url: "https://huggingface.co/mcp", authTokenEnv: "HF_TOKEN" },
    authEnv: ["HF_TOKEN"],
    credential: "A Hugging Face user access token (a read token for read-only; fine-grained recommended).",
    access: "read-write",
    approval: "A Space it runs can use your compute quota.",
    docsUrl: "https://github.com/huggingface/hf-mcp-server",
    verified: { source: "omega-catalog", catalogId: "hugging-face" }
  },
  {
    name: "neon",
    vendor: "Neon",
    category: "Data and databases",
    transport: "http",
    summary: "Neon Postgres projects, branches, SQL queries and schema changes.",
    setup: "omega mcp add neon --url https://mcp.neon.tech/mcp --auth-token-env NEON_API_KEY",
    config: { name: "neon", url: "https://mcp.neon.tech/mcp", authTokenEnv: "NEON_API_KEY" },
    authEnv: ["NEON_API_KEY"],
    credential: "A Neon API key; Neon recommends its server for development and test databases only.",
    access: "read-write",
    approval: "Approve SQL and schema changes; try them on a branch first.",
    docsUrl: "https://neon.com/docs/ai/neon-mcp-server",
    verified: { source: "omega-catalog", catalogId: "neon" }
  },
  {
    name: "planetscale",
    vendor: "PlanetScale",
    category: "Data and databases",
    transport: "http",
    summary: "Databases, branches and query insights on PlanetScale, and SQL against them.",
    setup: "omega mcp add planetscale --url https://mcp.pscale.dev/mcp/planetscale --auth-token-env PLANETSCALE_API_TOKEN",
    config: { name: "planetscale", url: "https://mcp.pscale.dev/mcp/planetscale", authTokenEnv: "PLANETSCALE_API_TOKEN" },
    authEnv: ["PLANETSCALE_API_TOKEN"],
    credential: "The secret of a PlanetScale service token from your organization settings.",
    access: "read-write",
    approval: "Approve each SQL statement that changes data or schema.",
    docsUrl: "https://planetscale.com/docs/mcp-server",
    verified: { source: "omega-catalog", catalogId: "planetscale" }
  },
  {
    name: "motherduck",
    vendor: "MotherDuck",
    category: "Data and databases",
    transport: "http",
    summary: "MotherDuck databases and shares: schemas and SQL queries.",
    setup: "omega mcp add motherduck --url https://api.motherduck.com/mcp --auth-token-env MOTHERDUCK_TOKEN",
    config: { name: "motherduck", url: "https://api.motherduck.com/mcp", authTokenEnv: "MOTHERDUCK_TOKEN" },
    authEnv: ["MOTHERDUCK_TOKEN"],
    credential:
      "A MotherDuck access token; a read scaling token keeps SQL queries read-only, but not every MCP operation: review its Guide, Dive, Flight, sharing and delete tools separately.",
    access: "read-write",
    approval: "Approve each SQL statement that changes data.",
    docsUrl: "https://motherduck.com/docs/key-tasks/ai-and-motherduck/mcp-workflows/mcp-setup/",
    verified: { source: "omega-catalog", catalogId: "motherduck" }
  },
  {
    name: "clickhouse",
    vendor: "ClickHouse",
    category: "Data and databases",
    transport: "stdio",
    summary: "SQL queries, databases and tables on a ClickHouse server, read-only unless you allow writes.",
    setup:
      "omega mcp add clickhouse uvx mcp-clickhouse --env CLICKHOUSE_HOST= --env CLICKHOUSE_USER= --env CLICKHOUSE_PASSWORD=",
    config: {
      name: "clickhouse",
      command: "uvx",
      args: ["mcp-clickhouse"],
      env: { CLICKHOUSE_HOST: "", CLICKHOUSE_USER: "", CLICKHOUSE_PASSWORD: "" }
    },
    authEnv: ["CLICKHOUSE_HOST", "CLICKHOUSE_USER", "CLICKHOUSE_PASSWORD"],
    access: "read-write",
    approval: "The line does not pass CLICKHOUSE_ALLOW_WRITE_ACCESS, so queries stay read-only; to allow writes, add `--env CLICKHOUSE_ALLOW_WRITE_ACCESS=` to the line and set it to true in your shell, and for DROP, TRUNCATE, DELETE and UPDATE also add `--env CLICKHOUSE_ALLOW_DROP=` and set it to true.",
    docsUrl: "https://github.com/ClickHouse/mcp-clickhouse",
    verified: {
      source: "pypi",
      package: "mcp-clickhouse",
      version: "0.7.0",
      repository: "https://github.com/ClickHouse/mcp-clickhouse"
    }
  },
  {
    name: "redis",
    vendor: "Redis",
    category: "Data and databases",
    transport: "stdio",
    summary: "Store, query and search Redis data, including JSON, streams and vector search.",
    setup:
      "omega mcp add redis uvx redis-mcp-server --env REDIS_HOST= --env REDIS_PORT= --env REDIS_USERNAME= --env REDIS_PWD=",
    config: {
      name: "redis",
      command: "uvx",
      args: ["redis-mcp-server"],
      env: { REDIS_HOST: "", REDIS_PORT: "", REDIS_USERNAME: "", REDIS_PWD: "" }
    },
    authEnv: ["REDIS_HOST", "REDIS_PORT", "REDIS_USERNAME", "REDIS_PWD"],
    access: "read-write",
    approval: "Use a Redis user whose ACL allows only the commands the agent needs.",
    docsUrl: "https://github.com/redis/mcp-redis",
    verified: {
      source: "pypi",
      package: "redis-mcp-server",
      version: "0.5.1",
      repository: "https://github.com/redis/mcp-redis"
    }
  },
  {
    name: "pinecone",
    vendor: "Pinecone",
    category: "Data and databases",
    transport: "stdio",
    summary: "Search Pinecone's docs, and create, upsert into and query your indexes.",
    setup: "omega mcp add pinecone npx -y @pinecone-database/mcp --env PINECONE_API_KEY=",
    config: { name: "pinecone", command: "npx", args: ["-y", "@pinecone-database/mcp"], env: { PINECONE_API_KEY: "" } },
    authEnv: ["PINECONE_API_KEY"],
    access: "read-write",
    approval: "Approve new indexes and every upsert.",
    docsUrl: "https://docs.pinecone.io/guides/agents/mcp-server",
    verified: {
      source: "npm",
      package: "@pinecone-database/mcp",
      version: "0.4.0",
      repository: "https://github.com/pinecone-io/pinecone-mcp"
    }
  },
  {
    name: "chroma",
    vendor: "Chroma",
    category: "Data and databases",
    transport: "stdio",
    summary: "Collections and documents in a Chroma database kept in a local folder, searched by vector, text and metadata.",
    setup: "omega mcp add chroma uvx chroma-mcp -- --client-type persistent --data-dir /path/to/chroma-data",
    config: {
      name: "chroma",
      command: "uvx",
      args: ["chroma-mcp", "--client-type", "persistent", "--data-dir", "/path/to/chroma-data"]
    },
    authEnv: [],
    access: "read-write",
    approval: "Approve collection and document deletes.",
    docsUrl: "https://github.com/chroma-core/chroma-mcp",
    verified: {
      source: "pypi",
      package: "chroma-mcp",
      version: "0.2.6",
      repository: "https://github.com/chroma-core/chroma-mcp"
    }
  },
  {
    name: "brave-search",
    vendor: "Brave",
    category: "Search and web",
    transport: "stdio",
    summary: "Web, news, image and local search over the Brave Search API.",
    setup: "omega mcp add brave-search npx -y @brave/brave-search-mcp-server --env BRAVE_API_KEY= -- --transport stdio",
    config: {
      name: "brave-search",
      command: "npx",
      args: ["-y", "@brave/brave-search-mcp-server", "--transport", "stdio"],
      env: { BRAVE_API_KEY: "" }
    },
    authEnv: ["BRAVE_API_KEY"],
    access: "read",
    docsUrl: "https://github.com/brave/brave-search-mcp-server",
    verified: {
      source: "npm",
      package: "@brave/brave-search-mcp-server",
      version: "2.1.5",
      repository: "https://github.com/brave/brave-search-mcp-server",
      catalogId: "brave-search"
    }
  },
  {
    name: "tavily",
    vendor: "Tavily",
    category: "Search and web",
    transport: "stdio",
    summary: "Web search, page extraction, site maps and site crawls from Tavily.",
    setup: "omega mcp add tavily npx -y tavily-mcp --env TAVILY_API_KEY=",
    config: { name: "tavily", command: "npx", args: ["-y", "tavily-mcp"], env: { TAVILY_API_KEY: "" } },
    authEnv: ["TAVILY_API_KEY"],
    access: "read",
    docsUrl: "https://github.com/tavily-ai/tavily-mcp",
    verified: { source: "npm", package: "tavily-mcp", version: "0.2.22", repository: "https://github.com/tavily-ai/tavily-mcp" }
  },
  {
    name: "perplexity",
    vendor: "Perplexity",
    category: "Search and web",
    transport: "http",
    summary: "Web search, answers, deep research and reasoning from Perplexity.",
    setup: "omega mcp add perplexity --url https://api.perplexity.ai/mcp --auth-token-env PERPLEXITY_API_KEY",
    config: { name: "perplexity", url: "https://api.perplexity.ai/mcp", authTokenEnv: "PERPLEXITY_API_KEY" },
    authEnv: ["PERPLEXITY_API_KEY"],
    credential: "A Perplexity API key; calls are billed to it.",
    access: "read",
    docsUrl: "https://docs.perplexity.ai/docs/getting-started/integrations/mcp-server",
    verified: { source: "omega-catalog", catalogId: "perplexity" }
  },
  {
    name: "firecrawl",
    vendor: "Firecrawl",
    category: "Search and web",
    transport: "http",
    summary: "Web search, page scraping and document parsing, plus browser interaction and page monitors.",
    setup: "omega mcp add firecrawl --url https://mcp.firecrawl.dev/v2/mcp --auth-token-env FIRECRAWL_API_KEY",
    config: { name: "firecrawl", url: "https://mcp.firecrawl.dev/v2/mcp", authTokenEnv: "FIRECRAWL_API_KEY" },
    authEnv: ["FIRECRAWL_API_KEY"],
    credential: "A Firecrawl API key; what it can reach is subject to plan and team policy.",
    access: "read-write",
    approval: "firecrawl_interact clicks, types and fills forms on live pages, and monitors and feedback create records; approve each call.",
    docsUrl: "https://docs.firecrawl.dev/mcp-server",
    verified: { source: "omega-catalog", catalogId: "firecrawl" }
  },
  {
    name: "mapbox",
    vendor: "Mapbox",
    category: "Search and web",
    transport: "stdio",
    summary: "Geocoding, place search, routing, travel times, isochrones and map images.",
    setup: "omega mcp add mapbox npx -y @mapbox/mcp-server --env MAPBOX_ACCESS_TOKEN=",
    config: { name: "mapbox", command: "npx", args: ["-y", "@mapbox/mcp-server"], env: { MAPBOX_ACCESS_TOKEN: "" } },
    authEnv: ["MAPBOX_ACCESS_TOKEN"],
    access: "read-write",
    approval: "feedback_tool files feedback under your account and report_tool sends a report to Mapbox; approve each call.",
    docsUrl: "https://github.com/mapbox/mcp-server",
    verified: {
      source: "npm",
      package: "@mapbox/mcp-server",
      version: "0.18.1",
      repository: "https://github.com/mapbox/mcp-server"
    }
  },
  {
    name: "atlassian",
    vendor: "Atlassian",
    category: "Work and productivity",
    transport: "http",
    summary: "Jira issues and Confluence pages.",
    setup: "omega mcp add atlassian --url 'https://mcp.atlassian.com/v2/mcp?tools=all' --auth-token-env ATLASSIAN_API_KEY",
    config: { name: "atlassian", url: "https://mcp.atlassian.com/v2/mcp?tools=all", authTokenEnv: "ATLASSIAN_API_KEY" },
    authEnv: ["ATLASSIAN_API_KEY"],
    credential: "An Atlassian service account's API key, after an admin enables API token authentication for Rovo MCP.",
    access: "read-write",
    approval: "Approve issue and page edits.",
    docsUrl: "https://developer.atlassian.com/cloud/rovo-mcp/",
    verified: { source: "omega-catalog", catalogId: "atlassian" }
  },
  {
    name: "notion",
    vendor: "Notion",
    category: "Work and productivity",
    transport: "http",
    summary: "Search, read and write pages and databases in a Notion workspace, on Notion's hosted server.",
    setup: "omega mcp add notion --url https://mcp.notion.com/mcp --auth-token-env NOTION_MCP_TOKEN",
    config: { name: "notion", url: "https://mcp.notion.com/mcp", authTokenEnv: "NOTION_MCP_TOKEN" },
    authEnv: ["NOTION_MCP_TOKEN"],
    credential:
      "A Notion MCP token, which a workspace owner creates with New MCP token in the Notion Developer portal; Business and Enterprise plans only, and what the token can reach and whether it expires are not documented.",
    access: "read-write",
    approval:
      "Approve each page, database, comment and calendar event it creates, edits, moves or deletes (such as notion-delete-pages and notion-calendar-create-events), and each Custom Agent session notion-spawn-session starts; calendar invites notify attendees.",
    docsUrl: "https://developers.notion.com/guides/mcp/get-started-with-mcp",
    verified: { source: "omega-catalog", catalogId: "notion" }
  },
  {
    name: "todoist",
    vendor: "Todoist",
    category: "Work and productivity",
    transport: "stdio",
    summary: "Tasks, projects, labels and filters in Todoist.",
    setup: "omega mcp add todoist npx -p @todoist/mcp todoist-mcp --env TODOIST_API_KEY=",
    config: { name: "todoist", command: "npx", args: ["-p", "@todoist/mcp", "todoist-mcp"], env: { TODOIST_API_KEY: "" } },
    authEnv: ["TODOIST_API_KEY"],
    access: "read-write",
    approval: "Approve task deletes and project changes.",
    docsUrl: "https://github.com/todoist/todoist-mcp",
    verified: {
      source: "npm",
      package: "@todoist/mcp",
      version: "16.1.0",
      repository: "https://github.com/todoist/todoist-mcp",
      catalogId: "todoist-local"
    }
  },
  {
    name: "zapier",
    vendor: "Zapier",
    category: "Work and productivity",
    transport: "http",
    summary: "Run actions in the apps you connect to a Zapier MCP server.",
    setup: "omega mcp add zapier --url https://mcp.zapier.com/api/v1/connect --auth-token-env ZAPIER_MCP_TOKEN",
    config: { name: "zapier", url: "https://mcp.zapier.com/api/v1/connect", authTokenEnv: "ZAPIER_MCP_TOKEN" },
    authEnv: ["ZAPIER_MCP_TOKEN"],
    credential: "A Zapier MCP connection token, generated for your server at mcp.zapier.com with Other as the client.",
    access: "read-write",
    approval: "Enable only the actions the agent needs in your Zapier MCP server.",
    docsUrl: "https://docs.zapier.com/mcp/home",
    verified: { source: "omega-catalog", catalogId: "zapier" }
  },
  {
    name: "stripe",
    vendor: "Stripe",
    category: "Payments and commerce",
    transport: "http",
    summary: "Stripe customers, invoices, products and balances.",
    setup: "omega mcp add stripe --url https://mcp.stripe.com --auth-token-env STRIPE_API_KEY",
    config: { name: "stripe", url: "https://mcp.stripe.com", authTokenEnv: "STRIPE_API_KEY" },
    authEnv: ["STRIPE_API_KEY"],
    credential: "A Stripe agent API key.",
    access: "read-write",
    approval: "Use a Stripe agent API key; from December 2026 Stripe MCP refuses other secret and restricted keys.",
    docsUrl: "https://docs.stripe.com/mcp",
    verified: { source: "omega-catalog", catalogId: "stripe" }
  },
  {
    name: "paypal",
    vendor: "PayPal",
    category: "Payments and commerce",
    transport: "stdio",
    summary: "Payments for web and mobile apps through PayPal's APIs.",
    setup:
      "omega mcp add paypal npx -y @paypal/mcp --env PAYPAL_ACCESS_TOKEN= --env PAYPAL_ENVIRONMENT= -- --tools=all",
    config: {
      name: "paypal",
      command: "npx",
      args: ["-y", "@paypal/mcp", "--tools=all"],
      env: { PAYPAL_ACCESS_TOKEN: "", PAYPAL_ENVIRONMENT: "" }
    },
    authEnv: ["PAYPAL_ACCESS_TOKEN", "PAYPAL_ENVIRONMENT"],
    access: "read-write",
    approval: "Set PAYPAL_ENVIRONMENT to SANDBOX until you trust the agent with money.",
    docsUrl: "https://developer.paypal.com/ai-tools/mcp-server",
    verified: { source: "npm", package: "@paypal/mcp", version: "1.8.1", catalogId: "paypal" }
  },
  {
    name: "klaviyo",
    vendor: "Klaviyo",
    category: "Payments and commerce",
    transport: "stdio",
    summary: "Klaviyo campaigns, profiles, segments and performance reports.",
    setup:
      "omega mcp add klaviyo uvx klaviyo-mcp-server@latest --env ALLOW_USER_GENERATED_CONTENT= --env PRIVATE_API_KEY= --env READ_ONLY=",
    config: {
      name: "klaviyo",
      command: "uvx",
      args: ["klaviyo-mcp-server@latest"],
      env: { ALLOW_USER_GENERATED_CONTENT: "", PRIVATE_API_KEY: "", READ_ONLY: "" }
    },
    authEnv: ["ALLOW_USER_GENERATED_CONTENT", "PRIVATE_API_KEY", "READ_ONLY"],
    access: "read-write",
    approval: "Set READ_ONLY to true in your shell to keep it read-only.",
    docsUrl: "https://developers.klaviyo.com/en/docs/connect_to_the_klaviyo_mcp_server",
    verified: { source: "pypi", package: "klaviyo-mcp-server", version: "0.4.2", catalogId: "klaviyo" }
  },
  {
    name: "posthog",
    vendor: "PostHog",
    category: "Observability",
    transport: "http",
    summary: "Product analytics, feature flags, insights, dashboards and SQL in PostHog.",
    setup: "omega mcp add posthog --url https://mcp.posthog.com/mcp --auth-token-env POSTHOG_API_KEY",
    config: { name: "posthog", url: "https://mcp.posthog.com/mcp", authTokenEnv: "POSTHOG_API_KEY" },
    authEnv: ["POSTHOG_API_KEY"],
    credential: "A PostHog personal API key made with the MCP Server preset.",
    access: "read-write",
    approval: "Approve feature flag changes one by one.",
    docsUrl: "https://posthog.com/docs/model-context-protocol",
    verified: { source: "omega-catalog", catalogId: "posthog" }
  },
  {
    name: "google-analytics",
    vendor: "Google",
    category: "Observability",
    transport: "stdio",
    summary: "Google Analytics reports, realtime metrics and reporting metadata.",
    setup:
      "omega mcp add google-analytics pipx run analytics-mcp --env ANALYTICS_MCP_ALLOW_WRITE= --env GOOGLE_APPLICATION_CREDENTIALS= --env GOOGLE_CLOUD_PROJECT=",
    config: {
      name: "google-analytics",
      command: "pipx",
      args: ["run", "analytics-mcp"],
      env: { ANALYTICS_MCP_ALLOW_WRITE: "", GOOGLE_APPLICATION_CREDENTIALS: "", GOOGLE_CLOUD_PROJECT: "" }
    },
    authEnv: ["ANALYTICS_MCP_ALLOW_WRITE", "GOOGLE_APPLICATION_CREDENTIALS", "GOOGLE_CLOUD_PROJECT"],
    access: "read-write",
    approval: "Leave ANALYTICS_MCP_ALLOW_WRITE unset in your shell to keep it read-only.",
    docsUrl: "https://github.com/googleanalytics/google-analytics-mcp",
    verified: {
      source: "pypi",
      package: "analytics-mcp",
      version: "1.1.0",
      repository: "https://github.com/googleanalytics/google-analytics-mcp",
      catalogId: "google-analytics-local"
    }
  },
  {
    name: "grafana",
    vendor: "Grafana Labs",
    category: "Observability",
    transport: "stdio",
    summary: "Grafana dashboards, data sources, Prometheus and Loki queries, alerting and incidents.",
    setup: "omega mcp add grafana uvx mcp-grafana --env GRAFANA_URL= --env GRAFANA_SERVICE_ACCOUNT_TOKEN=",
    config: {
      name: "grafana",
      command: "uvx",
      args: ["mcp-grafana"],
      env: { GRAFANA_URL: "", GRAFANA_SERVICE_ACCOUNT_TOKEN: "" }
    },
    authEnv: ["GRAFANA_URL", "GRAFANA_SERVICE_ACCOUNT_TOKEN"],
    access: "read-write",
    approval: "Add `-- --disable-write` to the end of the line to turn off its write tools.",
    docsUrl: "https://github.com/grafana/mcp-grafana",
    verified: {
      source: "pypi",
      package: "mcp-grafana",
      version: "2.2.0",
      repository: "https://github.com/grafana/mcp-grafana"
    }
  },
  {
    name: "honeycomb",
    vendor: "Honeycomb",
    category: "Observability",
    transport: "http",
    summary: "Query telemetry, inspect traces, and manage Boards and alerts in Honeycomb.",
    setup: "omega mcp add honeycomb --url https://mcp.honeycomb.io/mcp --auth-token-env HONEYCOMB_API_KEY",
    config: { name: "honeycomb", url: "https://mcp.honeycomb.io/mcp", authTokenEnv: "HONEYCOMB_API_KEY" },
    authEnv: ["HONEYCOMB_API_KEY"],
    credential: "A Honeycomb Management API key, entered as KEY_ID:SECRET_KEY; the endpoint serves the US region.",
    access: "read-write",
    approval: "Approve Board and alert changes.",
    docsUrl: "https://docs.honeycomb.io/integrations/mcp/configuration-guide",
    verified: { source: "omega-catalog", catalogId: "honeycomb" }
  },
  {
    name: "incident-io",
    vendor: "incident.io",
    category: "Observability",
    transport: "http",
    summary: "Incidents, alerts, escalations, on-call and post-mortems in incident.io.",
    setup: "omega mcp add incident-io --url https://mcp.incident.io/mcp --auth-token-env INCIDENT_IO_API_KEY",
    config: { name: "incident-io", url: "https://mcp.incident.io/mcp", authTokenEnv: "INCIDENT_IO_API_KEY" },
    authEnv: ["INCIDENT_IO_API_KEY"],
    credential: "An incident.io API key with the scopes the agent needs.",
    access: "read-write",
    approval: "Approve each escalation and incident update.",
    docsUrl: "https://docs.incident.io/ai/remote-mcp",
    verified: { source: "omega-catalog", catalogId: "incident-io" }
  }
];

/** The setup lines, one per server, in page order. */
export async function main(): Promise<string[]> {
  const lines = MCP_CATALOG.map((entry) => entry.setup);
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();
