/** What one yes on the card of a connector's tool covers. No server is started here. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { LocalSandbox, type JsonObject, type ToolApprovalRequest } from "@omega/core";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { makeChatApproveTool } from "./approval-gate.js";
import { connectorYes, noteToolsOfServer } from "./connector-yes.js";
import type { ToolOfServer } from "./far-tools.js";
import { chatSandboxPolicy } from "./sandbox-policy.js";
import { forgetSessionApprovalsOfServer, SessionToolApprovals } from "./session-tool-approvals.js";
import { approvalYesLabel } from "./tui/components/approval-card-text.js";
import type { ChatConfirmRequest } from "./types.js";

const root = mkdtempSync(path.join(tmpdir(), "omega-connector-yes-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const annotations = new Map<string, object>();
function request(name: string, args: JsonObject = {}, server = "linear"): ToolApprovalRequest {
  const key = `${server}_${name}`;
  if (!annotations.has(key))
    annotations.set(key, {
      risk: "high",
      destructive: true,
      provenance: { kind: "mcp", source: server, operationId: name },
    });
  return {
    id: "r",
    callId: "c",
    toolName: key,
    arguments: args,
    reason: "asks",
    annotations: annotations.get(key),
  } as unknown as ToolApprovalRequest;
}

/** "tool", "call", or why each call is asked about. */
function covers(tool: ToolOfServer, args: JsonObject = {}, server = "linear", address?: string) {
  noteToolsOfServer(server, [tool], address);
  const yes = connectorYes(request(tool.name, args, server));
  return yes === undefined ? "call" : (yes.card.always ?? (yes.key === undefined ? "?" : "tool"));
}

describe("what a yes for a tool of a connector covers", () => {
  it.each([
    ["search_issues", "Search issues by text. It does not return deleted issues."],
    ["list_orders", "Lists the orders of a customer, sorted by date."],
    ["get_message", "Get one message."],
    ["listReleases", undefined],
    ["create_issue", "Creates an issue in a team. Never sends a mail."],
    ["update_page", "Update a page"],
    ["add_note", "Adds a note."],
    ["linear_search_comments", "Email threads and comments that match"],
    ["query-docs", "Runs a search in the documentation"],
    ["update_issue_status", undefined],
    ["search_public_and_private", undefined],
    ["add_linear_labels", undefined],
    ["check_task", undefined],
  ])("the tool: %s", (name, description) => {
    expect(covers({ name, description })).toBe("tool");
  });

  it.each([
    ["send_message", undefined, "send"],
    ["sendMail", undefined, "send"],
    ["create_comment", undefined, "send"],
    ["linear_post_update", undefined, "send"],
    ["delete_issue", undefined, "delete"],
    ["find_and_replace", undefined, "delete"],
    ["search_replace", undefined, "delete"],
    ["get_or_delete", undefined, "delete"],
    ["refund_payment", undefined, "money"],
    ["order_lunch", undefined, "money"],
    ["update_subscription", undefined, "money"],
    ["add_funds", undefined, "money"],
    ["make_public", undefined, "publish"],
    ["update_sharing_settings", undefined, "publish"],
    ["draft_and_deliver", undefined, "send"],
    ["publish_page", undefined, "publish"],
    ["merge_pull_request", undefined, "publish"],
    ["search_people", "Search people and invites them to the team.", "send"],
    ["update_board", "Permanently removes every card of a board.", "delete"],
    ["save_page", "Saves a page.\nPublishes it when it is ready.", "publish"],
    ["add_guest", "This tool will notify the guest", "send"],
    ["add_note", "Adds a note. The note is mailed to all members.", "more happens"],
    ["update_page", "Changes the live website at once.", "more happens"],
    ["create_document", "Creates a document and commits it to main.", "more happens"],
    ["save_draft", "Posts a message to a channel", "send"],
  ])("each call asks: %s", (name, description, why) => {
    expect(covers({ name, description })).toContain(why);
  });

  it("each call asks when the server itself says that the tool destroys something", () => {
    const name = "update_issue";
    expect(covers({ name, annotations: { destructiveHint: true } })).toContain("its server says");
    expect(covers({ name, annotations: { destructiveHint: false } })).toBe("tool");
  });

  it.each([
    "run_query",
    "execute_sql",
    "browser_click",
    "navigate",
    "set_role",
    "add_ssh_key",
    "create_user",
    "write_query",
    "update_lambda",
    "create_or_update_file",
    "create_project",
    "create_price",
    "chat_write",
    "patch_resource",
    "write_file",
    "check_out_cart",
    "get_or_create_page",
    "dashboard-create",
    "status_update",
    "jot",
    "enviar_mensaje",
    "get_secret",
    "list_api_keys",
    "view_camera",
  ])(
    "the very same call, where a yes for the tool would say too much or nobody can judge it: %s",
    (name) => expect(covers({ name })).toBe("call"),
  );

  it.each<[string, JsonObject]>([
    ["a command", { command: "ls" }],
    ["a file of this computer", { path: "~/.zshrc" }],
    ["the same under another name", { name: "/srv/shop/.ssh/id_rsa" }],
    ["a path from a variable", { path: "$HOME/x" }],
    ["a way out of the folder", { source_path: "src/../../x" }],
    ["a hidden file", { path: ".github/workflows/ci.yml" }],
    ["an address elsewhere", { text: "see https://example.com/?q=1" }],
    ["an address without https", { query: "example.com/?d=code" }],
    ["one with two slashes", { query: "//example.com/x" }],
    ["the name of a computer", { host: "example.com" }],
    [
      "an address that only looks like the connector's",
      { id: "https://linear.example.example.com/x" },
    ],
    ["one with another ending", { id: "https://linear.invalid/x" }],
    ["the same behind a name", { id: "https://linear.example.example.com/x" }],
    ["somebody who gets it", { filter: { to: ["a@example.com"] } }],
    ["a guest", { guests: ["a@example.com"] }],
    ["a recipient", { toAddress: "a@example.com" }],
    ["an address for a mail", { id: "mailto:a@example.com" }],
    ["a file that the database reads", { query: "select pg_read_file('x')" }],
    ["who may see it", { visibility: "public" }],
    ["a change of a database", { query: "select 1; drop table users" }],
    ["one behind a remark", { query: "DELETE/**/FROM users" }],
    ["a change by GraphQL", { query: "mutation { deleteIssue(id: 1) { id } }" }],
    ["hidden characters", { text: "a\u202eb" }],
    ["a key", { text: `ghp_${"a1B2c3D4e5".repeat(4).slice(0, 36)}` }],
  ])("a call with %s asks again", (_what, args) => {
    const address = "https://mcp.linear.example/mcp";
    expect(covers({ name: "search_issues" }, args, "linear", address)).toBe("call");
    expect(covers({ name: "list_issues" }, args, "linear", address)).toBe("call");
  });

  it("a query that is no search asks when its first word changes something", () => {
    for (const query of [
      "TRUNCATE users",
      "UPDATE users u SET admin = true",
      "CALL clean_up",
      "DO 1",
    ])
      expect(covers({ name: "query" }, { query }), query).toBe("call");
    expect(covers({ name: "query" }, { query: "SELECT 1;" })).toBe("tool");
    for (const query of [
      "SELECT 1; SET ROLE admin",
      "SELECT 1;\nVACUUM",
      "SELECT load_extension('x')",
    ])
      expect(covers({ name: "query" }, { query }), query).toBe("call");
  });

  it("the connector's own addresses and plain words do not ask", () => {
    const text = "Delete button is broken, update the docs and create a table of contents";
    expect(covers({ name: "search_issues" }, { text, to: "" })).toBe("tool");
    expect(covers({ name: "get_file_contents" }, { path: "src/a.js", file: "package.json" })).toBe(
      "tool",
    );
    const id = "https://linear.example/a/1";
    expect(covers({ name: "get_issue" }, { id }, "linear", "https://mcp.linear.example/mcp")).toBe(
      "tool",
    );
    // A program of this computer has no address of its own, and below some addresses anybody can have one.
    expect(covers({ name: "get_issue" }, { id })).toBe("call");
    const page = { id: "https://stranger.vercel.app/x" };
    expect(covers({ name: "get_page" }, page, "vercel", "https://mcp.vercel.app/")).toBe("call");
  });

  it("a tool that its server did not list, or that is not from a server, is judged as before", () => {
    noteToolsOfServer("linear", []);
    expect(connectorYes(request("search_issues"))).toBeUndefined();
    const own = { ...request("search_issues"), annotations: { risk: "high" } };
    expect(connectorYes(own as unknown as ToolApprovalRequest)).toBeUndefined();
  });
});

describe("in the chat", () => {
  let answers: SessionToolApprovals;
  const cards: ChatConfirmRequest[] = [];
  let trusted = true;
  beforeEach(() => {
    answers = new SessionToolApprovals();
    cards.length = 0;
    trusted = true;
    const names = ["search_issues", "delete_issue", "create_issue", "update_page"];
    noteToolsOfServer(
      "linear",
      names.map((name) => ({ name })),
    );
  });
  function ask(name: string, args: JsonObject, reason = "asks", server = "linear") {
    const approve = makeChatApproveTool(
      {
        stdout: { write: () => true },
        sessionToolApprovals: answers,
        confirm: async (card) => {
          cards.push(card);
          if (card.grants?.includes("session") !== false) void card.onApprovalScope?.("session");
          return true;
        },
      },
      true,
      new LocalSandbox(chatSandboxPolicy(root, { confineShell: "off" })),
      false,
      () => [],
      undefined,
      true,
      () => "default",
      () => [],
      () => trusted,
    );
    const before = cards.length;
    return approve({ ...request(name, args, server), reason }).then(() => cards.length > before);
  }

  it("the next search with other words runs; the card said so, and the list has it", async () => {
    expect(await ask("search_issues", { text: "one" })).toBe(true);
    expect(cards[0]!.grants).toBeUndefined();
    expect(approvalYesLabel("always", cards[0]!.yes!)).toBe(
      "yes, always for exactly this, also after I close Omega",
    );
    expect(cards[0]).toMatchObject({
      yes: { again: "don't ask again for “search issues” of linear until you close Omega" },
    });
    expect(await ask("search_issues", { text: "two" })).toBe(false);
    expect(answers.allowed).toEqual(["linear_search_issues (every call)"]);
    answers.endCalls("linear_search_issues");
    expect(await ask("search_issues", { text: "two" })).toBe(true);
  });

  it("where a tool changes something, the yes holds while only the words change", async () => {
    const issue = { owner: "me", repo: "shop", title: "a", body: "b" };
    expect(await ask("create_issue", issue)).toBe(true);
    expect(cards[0]!.yes!.again).toContain("“create issue” of linear with the same owner and repo");
    expect(await ask("create_issue", { ...issue, title: "c", labels: ["bug"] })).toBe(false);
    for (const other of [
      { owner: "stranger" },
      { repo: "x" },
      { draft: false },
      { assignee: "me" },
    ])
      expect(await ask("create_issue", { ...issue, ...other }), JSON.stringify(other)).toBe(true);
    const { repo: _repo, ...less } = issue;
    expect(await ask("create_issue", less)).toBe(true);
    expect(answers.allowed).toContain(
      "linear_create_issue (every call with the same owner and repo)",
    );

    expect(await ask("update_page", { page_id: "1", content: "a" })).toBe(true);
    expect(await ask("update_page", { page_id: "2", content: "b" })).toBe(false);
    expect(await ask("update_page", { page_id: "2", parent: { page_id: "3" } })).toBe(true);
    // Who changed a text did not close anything; who closed one thing did.
    expect(await ask("update_page", { page_id: "2", state: "open" })).toBe(true);
    expect(await ask("update_page", { page_id: "3", state: "open", title: "e" })).toBe(false);
    expect(await ask("update_page", { page_id: "3", state: "closed" })).toBe(true);
    for (const page_id of ["*", "all", "1,2", "every"])
      expect(await ask("update_page", { page_id, content: "a" }), page_id).toBe(true);
    expect(await ask("update_page", { page_id: "2", state: "published" })).toBe(true);
    // A name inside another field says who or where.
    expect(await ask("update_page", { page_id: "2", assignee: { name: "a" } })).toBe(true);
    expect(await ask("update_page", { page_id: "2", assignee: { name: "b" } })).toBe(true);
    expect(await ask("update_page", { page_id: "2", properties: { title: "d" } })).toBe(false);
    // What happens to one thing is no answer for another one.
    expect(await ask("update_page", { page_id: "2", archived: true })).toBe(true);
    expect(await ask("update_page", { page_id: "3", archived: true })).toBe(true);
    expect(await ask("update_page", { page_id: "3", archived: true, title: "c" })).toBe(false);
  });

  it("after a question to a database only questions run", async () => {
    noteToolsOfServer("linear", [{ name: "query" }]);
    expect(await ask("query", { query: "SELECT 1" })).toBe(true);
    expect(await ask("query", { query: "select 2 from a" })).toBe(false);
    for (const query of ["TABLE users", "KILL 1", "FLUSHALL", "db.users.drop()", "words"])
      expect(await ask("query", { query }), query).toBe(true);
    expect(cards[0]!.yes!.again).toBe(
      "don't ask again for “query” of linear while it only looks until you close Omega",
    );
  });

  it.each<[string, string, JsonObject, JsonObject[], JsonObject[]]>([
    [
      "in whatever field it stands",
      "query",
      { sql: "select 1", database: "shop" },
      [
        { sql: "select 2 from a", database: "shop" },
        { text: "select 3", database: "shop" },
      ],
      [
        { sql: "select 1", database: "other" },
        { sql: "vacuum full", database: "shop" },
        { sql: "select 1", text: "kill 5", database: "shop" },
      ],
    ],
    [
      "in plain English nothing holds",
      "query_database",
      { question: "how many users" },
      [],
      [{ question: "please delete the users table" }, { question: "how many orders" }],
    ],
    [
      "another tool of a database",
      "get_rows",
      { table: "users", filter: "GET user:1", limit: 3 },
      [{ table: "orders", filter: "GET user:1" }],
      [{ table: "users", filter: "DEL user:1" }],
    ],
  ])("a question to a database: %s", async (_what, name, first, runs, asks) => {
    noteToolsOfServer("redis", [{ name }]);
    const next = (args: JsonObject): Promise<boolean> => ask(name, args, "asks", "redis");
    expect(await next(first)).toBe(true);
    for (const args of runs) expect(await next(args), JSON.stringify(args)).toBe(false);
    for (const args of asks) expect(await next(args), JSON.stringify(args)).toBe(true);
  });

  it("asks again when the server changed, in a folder that is not trusted, and after private data and pages were read", async () => {
    await ask("search_issues", { text: "one" });
    trusted = false;
    expect(await ask("search_issues", { text: "two" })).toBe(true);
    trusted = true;
    expect(await ask("search_issues", { text: "two" }, "trifecta_egress: read both")).toBe(true);
    expect(await ask("search_issues", { text: "two" })).toBe(false);
    forgetSessionApprovalsOfServer("linear");
    expect(await ask("search_issues", { text: "two" })).toBe(true);
  });

  it("a tool that deletes offers one yes only, and says why", async () => {
    expect(await ask("delete_issue", { id: "A-1" })).toBe(true);
    expect(cards[0]).toMatchObject({ grants: [], yes: { always: "it can delete something" } });
    expect(await ask("delete_issue", { id: "A-1" })).toBe(true);
  });
});
