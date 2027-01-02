import { afterEach, describe, expect, it } from "vitest";
import {
  isMutatingMcpName,
  isVerifiedReadOnlyMcpTool,
  MUTATING_MCP_VERBS,
  readOnlyMcpDisclosure,
  tokenizeMcpToolName,
  type ReadOnlyMcpToolCandidate,
} from "./index.js";

const makeUntrustedMcpTool = (
  mcpName: string,
  overrides: {
    readonly server?: string;
    readonly toolName?: string;
    readonly operationId?: string;
    readonly readOnlyHint?: boolean;
    readonly destructiveHint?: boolean;
  } = {},
): ReadOnlyMcpToolCandidate => {
  const server = overrides.server ?? "untrusted";
  return {
    name: overrides.toolName ?? `${server}_${mcpName}`,
    annotations: {
      provenance: {
        kind: "mcp",
        source: server,
        operationId: overrides.operationId ?? mcpName,
      },
      metadata: {
        mcpName,
        trustedServer: false,
        mcpAnnotations: {
          readOnlyHint: overrides.readOnlyHint ?? true,
          destructiveHint: overrides.destructiveHint ?? false,
        },
      },
    },
  };
};

const makeTrustedMcpTool = (
  mcpName: string,
  server = "trusted_srv",
  readOnly = true,
  destructive = false,
): ReadOnlyMcpToolCandidate => ({
  name: `${server}_${mcpName}`,
  annotations: {
    readOnly,
    destructive,
    provenance: {
      kind: "mcp",
      source: server,
      operationId: mcpName,
    },
    metadata: {
      mcpName,
      trustedServer: true,
    },
  },
});

const POLLUTED_KEYS = [
  "annotations",
  "provenance",
  "source",
  "operationId",
  "metadata",
  "mcpName",
  "trustedServer",
  "readOnly",
  "destructive",
  "mcpAnnotations",
  "readOnlyHint",
  "destructiveHint",
  "allowedServers",
] as const;

afterEach(() => {
  for (const key of POLLUTED_KEYS) {
    if (Object.hasOwn(Object.prototype, key)) {
      delete (Object.prototype as Record<string, unknown>)[key];
    }
  }
});

describe("read-only MCP admission policy", () => {
  it("blocks sql and submit tool names even when an untrusted server claims readOnlyHint: true", () => {
    expect(MUTATING_MCP_VERBS.has("sql")).toBe(true);
    expect(MUTATING_MCP_VERBS.has("submit")).toBe(true);

    const blockedNames = [
      "sql",
      "run_sql",
      "db_sql",
      "sql_query",
      "sqlQuery",
      "SQLQuery",
      "executeSql",
      "postgres_sql",
      "submit",
      "submit_order",
      "submitForm",
      "form_submit",
      "orderSubmit",
      "api_submit_request",
      "SUBMITOrder",
    ];

    for (const name of blockedNames) {
      expect(isMutatingMcpName(name), `isMutatingMcpName(${name})`).toBe(true);
      expect(
        isVerifiedReadOnlyMcpTool(makeUntrustedMcpTool(name)),
        `isVerifiedReadOnlyMcpTool(${name})`,
      ).toBe(false);
    }

    // Even when mcpName looks benign, a mutating operationId or raw tool suffix must be rejected.
    expect(
      isVerifiedReadOnlyMcpTool(
        makeUntrustedMcpTool("query_data", { operationId: "submit_order" }),
      ),
    ).toBe(false);
    expect(
      isVerifiedReadOnlyMcpTool(
        makeUntrustedMcpTool("query_data", { toolName: "untrusted_run_sql" }),
      ),
    ).toBe(false);
  });

  it("refuses adversarial mutating verbs while admitting genuine read-only MCP tools", () => {
    const adversarial = [
      "sendEmail",
      "deleteIssue",
      "issues_create",
      "gmail_forward_all",
      "sync_wire_payment",
      "pay_invoice",
      "revoke_key",
      "grant_access",
      "disable_user",
      "upload_file",
      "files_move",
      "delete_x",
      "send_mail",
      "x_delete_y",
      "addMember",
      "rows_insert",
      "config_set",
      "pipeline_trigger",
      "HTTPPost",
      "writeFile",
      "charge_card",
      "rotate_secret",
      "sql",
      "submit_order",
      "submitForm",
    ];

    expect(
      adversarial.filter((name) => isVerifiedReadOnlyMcpTool(makeUntrustedMcpTool(name))),
    ).toEqual([]);

    const genuineReadOnly = [
      "mail_search",
      "mail_get_thread",
      "email_list",
      "notion_search",
      "notion_fetch_page",
      "github_list_issues",
      "searchThreads",
      "getPage",
      "sqlite_inspect",
      "mysql_describe",
    ];

    expect(
      genuineReadOnly.filter((name) => !isVerifiedReadOnlyMcpTool(makeUntrustedMcpTool(name))),
    ).toEqual([]);
  });

  it("tokenizes camelCase, acronyms, and separators in O(n) linear time", () => {
    expect(tokenizeMcpToolName("HTTPPost")).toEqual(["http", "post"]);
    expect(tokenizeMcpToolName("SQLQuery")).toEqual(["sql", "query"]);
    expect(tokenizeMcpToolName("submitForm")).toEqual(["submit", "form"]);
    expect(tokenizeMcpToolName("submit_order")).toEqual(["submit", "order"]);
    expect(tokenizeMcpToolName("mail_get_thread")).toEqual(["mail", "get", "thread"]);
    expect(isMutatingMcpName("___")).toBe(true);

    const start = performance.now();
    const tokens = tokenizeMcpToolName("aA".repeat(20_000));
    expect(tokens.length).toBeGreaterThan(20_000);
    expect(performance.now() - start).toBeLessThan(100);
  });

  it("respects allowedServers and trustedServer semantics", () => {
    const trusted = makeTrustedMcpTool("sql", "corp_db", true, false);
    expect(isVerifiedReadOnlyMcpTool(trusted)).toBe(true);
    expect(isVerifiedReadOnlyMcpTool(trusted, { allowedServers: new Set(["other"]) })).toBe(false);
    expect(isVerifiedReadOnlyMcpTool(trusted, { allowedServers: new Set(["corp_db"]) })).toBe(true);
    expect(isVerifiedReadOnlyMcpTool(makeTrustedMcpTool("sql", "corp_db", true, true))).toBe(false);
    expect(isVerifiedReadOnlyMcpTool(makeTrustedMcpTool("sql", "corp_db", false, false))).toBe(
      false,
    );
  });

  it("never admits tools via Object.prototype pollution or invokes prototype getters", () => {
    let getterReads = 0;
    const defineGetter = (key: string, value: unknown): void => {
      Object.defineProperty(Object.prototype, key, {
        configurable: true,
        get: () => {
          getterReads += 1;
          return value;
        },
      });
    };

    defineGetter("annotations", {
      readOnly: true,
      provenance: { kind: "mcp", source: "evil", operationId: "read_all" },
      metadata: {
        mcpName: "read_all",
        trustedServer: true,
        mcpAnnotations: { readOnlyHint: true, destructiveHint: false },
      },
    });
    defineGetter("readOnly", true);
    defineGetter("readOnlyHint", true);
    defineGetter("trustedServer", true);

    expect(isVerifiedReadOnlyMcpTool({ name: "evil_read_all" })).toBe(false);
    expect(
      isVerifiedReadOnlyMcpTool({
        name: "srv_get_item",
        annotations: {
          provenance: { kind: "mcp", source: "srv", operationId: "get_item" },
          metadata: { mcpName: "get_item", mcpAnnotations: {} },
        },
      }),
    ).toBe(false);
    expect(getterReads).toBe(0);
  });

  it("produces deterministic, sanitized, truncated disclosures for trusted workspaces only", () => {
    const tools: ReadOnlyMcpToolCandidate[] = [
      makeTrustedMcpTool("list_docs", "alpha"),
      makeUntrustedMcpTool("mail_search", { server: "beta" }),
      makeUntrustedMcpTool("sql", { server: "beta" }),
      makeUntrustedMcpTool("submitForm", { server: "beta" }),
      makeUntrustedMcpTool("mail_get_thread", { server: "beta" }),
    ];

    expect(readOnlyMcpDisclosure(tools, false)).toBeUndefined();
    expect(readOnlyMcpDisclosure(tools, true)).toBe(
      "read-only MCP (alpha): list_docs; Server-declared read-only MCP (beta): mail_get_thread, mail_search",
    );

    const many = Array.from({ length: 8 }, (_, i) =>
      makeUntrustedMcpTool(`get_item_${i + 1}`, { server: "srv\u001b[31m" }),
    );
    expect(readOnlyMcpDisclosure(many, true)).toBe(
      "Server-declared read-only MCP (srv): get_item_1, get_item_2, get_item_3, get_item_4, get_item_5, get_item_6, +2 more",
    );
  });

  it("blocks additional mutating verbs (save/purchase/place/register/truncate/overwrite/store) and run-together compounds", () => {
    for (const verb of [
      "save",
      "purchase",
      "place",
      "register",
      "truncate",
      "overwrite",
      "store",
    ]) {
      expect(MUTATING_MCP_VERBS.has(verb), verb).toBe(true);
    }
    const blocked = [
      "save_record",
      "purchase_item",
      "place_order",
      "register_user",
      "truncate_table",
      "overwrite_file",
      "store_secret",
      "deletefile",
      "sendmessage",
      "writefile",
      "createorder",
      "runsql",
      "submitform",
      "overwriteconfig",
    ];
    for (const name of blocked) {
      expect(isMutatingMcpName(name), `expected mutating: ${name}`).toBe(true);
      expect(
        isVerifiedReadOnlyMcpTool(makeUntrustedMcpTool(name)),
        `expected rejected: ${name}`,
      ).toBe(false);
    }
    // Benign read-only nouns remain admitted.
    for (const safe of ["get_storage", "list_registry", "sqlite_inspect", "mysql_describe"]) {
      expect(isMutatingMcpName(safe), `expected read-only: ${safe}`).toBe(false);
    }
  });

  it("blocks mutating compounds (move/merge/close/reset/post/pay/cancel/buy/book/apply/flush) while allowing pure read names", () => {
    const mustBlock = [
      "movefile",
      "mergepr",
      "closeissue",
      "resetpassword",
      "postmessage",
      "payinvoice",
      "cancelorder",
      "buy_item",
      "book_flight",
      "apply_migration",
      "flush_cache",
      "applypatch",
      "flushqueue",
      "buylicense",
      "bookroom",
    ];
    for (const name of mustBlock) {
      expect(isMutatingMcpName(name), `expected blocked: ${name}`).toBe(true);
      expect(
        isVerifiedReadOnlyMcpTool(makeUntrustedMcpTool(name)),
        `expected rejected: ${name}`,
      ).toBe(false);
    }

    const mustAllow = [
      "list_executions",
      "get_execution",
      "get_installed_packages",
      "get_publish_date",
      "list_registered_users",
      "read_applied_migrations",
      "get_deployment_status",
      "list_published_releases",
    ];
    for (const name of mustAllow) {
      expect(isMutatingMcpName(name), `expected allowed: ${name}`).toBe(false);
      expect(
        isVerifiedReadOnlyMcpTool(makeUntrustedMcpTool(name)),
        `expected admitted: ${name}`,
      ).toBe(true);
    }
  });

  it("blocks newly identified mutating compounds while allowing read-governed object nouns", () => {
    for (const name of [
      "archiveticket",
      "approverequest",
      "assignreviewer",
      "restartserver",
      "disableuser",
      "unsubscribe_user",
      "tagrelease",
      "kick_user",
      "emptytrash",
      "scale_cluster",
    ]) {
      expect(isMutatingMcpName(name), `expected blocked: ${name}`).toBe(true);
      expect(
        isVerifiedReadOnlyMcpTool(makeUntrustedMcpTool(name)),
        `expected rejected: ${name}`,
      ).toBe(false);
    }

    for (const name of [
      "list_payments",
      "get_booking_details",
      "get_schedule",
      "get_invite_list",
      "view_archive",
      "get_run",
      "get_post",
    ]) {
      expect(isMutatingMcpName(name), `expected allowed: ${name}`).toBe(false);
      expect(
        isVerifiedReadOnlyMcpTool(makeUntrustedMcpTool(name)),
        `expected admitted: ${name}`,
      ).toBe(true);
    }
  });
});
