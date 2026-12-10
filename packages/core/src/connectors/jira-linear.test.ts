import { describe, expect, it } from "vitest";
import {
  InMemoryTraceSink,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  type JsonObject,
  type JsonValue,
  type ModelProvider,
  type ModelResponse,
  type ToolApprovalRequest,
  type ToolDefinition,
  type ToolExecutionContext
} from "../index.js";

/**
 * The Jira and Linear connector: the request each tool sends, the compact result it returns, where the credential goes
 * (only the auth header, never an error or a result), the approval annotations, and an approval-gated run through the
 * real runtime.
 *
 * The module is loaded inside each test so that, before it exists, every test fails by its own name.
 */
type JiraLinearModule = typeof import("./jira-linear.js");
const load = (): Promise<JiraLinearModule> => import("./jira-linear.js");

const SITE = "https://acme.atlassian.net";
const LINEAR = "https://api.linear.app/graphql";
const SECRET = "jira-fixture-not-a-token";
const EMAIL = "dev@acme.test";
const GATEWAY = "https://api.atlassian.com/ex/jira/cloud-1";

interface Sent {
  readonly method: string;
  readonly url: string;
  readonly headers: Record<string, string>;
  readonly body: unknown;
  readonly signal: AbortSignal | undefined;
}

type Route = (request: Sent) => Response | Promise<Response>;

/** A fetch that records each request and answers from `route`. */
function fakeFetch(route: Route): { fetch: typeof fetch; sent: Sent[] } {
  const sent: Sent[] = [];
  const impl = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, key) => {
      headers[key] = value;
    });
    const raw = init?.body;
    const request: Sent = {
      method: init?.method ?? "GET",
      url: String(input),
      headers,
      body: typeof raw === "string" ? JSON.parse(raw) : undefined,
      signal: init?.signal ?? undefined
    };
    sent.push(request);
    return route(request);
  };
  return { fetch: impl as typeof fetch, sent };
}

function context(signal?: AbortSignal): ToolExecutionContext {
  return (signal === undefined ? {} : { signal }) as unknown as ToolExecutionContext;
}

function byName(tools: readonly ToolDefinition[], name: string): ToolDefinition {
  const found = tools.find((entry) => entry.name === name);
  if (found === undefined) throw new Error(`no tool ${name}`);
  return found;
}

async function run(tools: readonly ToolDefinition[], name: string, input: JsonObject, signal?: AbortSignal): Promise<JsonValue> {
  return byName(tools, name).execute(input, context(signal)) as Promise<JsonValue>;
}

async function failure(promise: Promise<unknown>): Promise<Error & Record<string, unknown>> {
  try {
    await promise;
  } catch (error) {
    return error as Error & Record<string, unknown>;
  }
  throw new Error("expected a failure");
}

const adf = (...paragraphs: string[]) => ({
  type: "doc",
  version: 1,
  content: paragraphs.map((text) => ({ type: "paragraph", content: [{ type: "text", text }] }))
});

const JIRA_READS = ["jira_search_issues", "jira_get_issue"];
const JIRA_WRITES = ["jira_create_issue", "jira_add_comment", "jira_transition_issue"];
const LINEAR_READS = ["linear_search_issues", "linear_get_issue"];
const LINEAR_WRITES = ["linear_create_issue", "linear_add_comment", "linear_update_issue_state"];

describe("createJiraTools", () => {
  it("returns the five Jira tools and refuses incomplete or unsafe options without echoing the token", async () => {
    const { createJiraTools } = await load();
    const tools = createJiraTools({ siteUrl: SITE, email: "dev@acme.test", token: SECRET });
    expect(tools.map((entry) => entry.name)).toEqual([...JIRA_READS, ...JIRA_WRITES]);
    expect(() => createJiraTools({ siteUrl: SITE, email: EMAIL })).toThrow("give exactly one of token and getToken");
    expect(() => createJiraTools({ siteUrl: SITE, email: EMAIL, token: SECRET, getToken: () => SECRET })).toThrow("give exactly one of token and getToken");
    for (const siteUrl of ["acme.atlassian.net", "ftp://acme.atlassian.net", "http://acme.atlassian.net"]) {
      let message = "";
      try {
        createJiraTools({ siteUrl, token: SECRET });
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message, siteUrl).not.toBe("");
      expect(message).not.toContain(SECRET);
    }
    // Plain http is accepted only for a loopback host (a local stand-in).
    expect(createJiraTools({ siteUrl: "http://127.0.0.1:8080", email: EMAIL, token: SECRET })).toHaveLength(5);
    // A bearer token (no email) needs the cloud id, so its requests go through Atlassian's gateway.
    expect(() => createJiraTools({ siteUrl: SITE, token: SECRET })).toThrow(/cloudId/);
    expect(() => createJiraTools({ siteUrl: SITE, token: SECRET, cloudId: "../other" })).toThrow(/cloudId/);
  });

  it("marks reads low-risk read-only and every write destructive high-risk, so writes need approval", async () => {
    const { createJiraTools } = await load();
    const basic = createJiraTools({ siteUrl: SITE, email: "dev@acme.test", token: SECRET });
    for (const name of JIRA_READS) {
      const annotations = byName(basic, name).annotations;
      expect(annotations, name).toMatchObject({ readOnly: true, openWorld: true, risk: "low" });
      expect(annotations?.destructive, name).not.toBe(true);
    }
    for (const name of JIRA_WRITES) {
      const annotations = byName(basic, name).annotations;
      expect(annotations, name).toMatchObject({ destructive: true, openWorld: true, risk: "high" });
      expect(annotations?.readOnly, name).not.toBe(true);
      expect(annotations?.approval?.mode, name).not.toBe("never");
    }
    for (const entry of basic) {
      expect(entry.annotations?.auth, entry.name).toEqual([expect.objectContaining({ type: "http", scheme: "basic" })]);
      expect(entry.annotations?.dataClasses?.length, entry.name).toBeGreaterThan(0);
      expect(JSON.stringify(entry)).not.toContain(SECRET);
    }
    const bearer = createJiraTools({ siteUrl: SITE, cloudId: "cloud-1", getToken: () => SECRET });
    expect(bearer[0]!.annotations?.auth).toEqual([expect.objectContaining({ type: "http", scheme: "bearer" })]);
  });

  it("searches with JQL through POST /rest/api/3/search/jql, caps maxResults and projects compact issues", async () => {
    const { createJiraTools } = await load();
    const { fetch, sent } = fakeFetch(() => Response.json({
      issues: [{
        id: "10001",
        key: "OPS-7",
        self: `${SITE}/rest/api/3/issue/10001`,
        fields: {
          summary: "Disk full on build host",
          status: { name: "In Progress", id: "3" },
          assignee: { displayName: "Ada Lovelace", emailAddress: "ada@acme.test", accountId: "a-1" },
          priority: { name: "High" },
          issuetype: { name: "Bug" },
          updated: "2026-11-01T10:00:00.000+0000"
        }
      }],
      nextPageToken: "page-2",
      isLast: false
    }));
    const tools = createJiraTools({ siteUrl: `${SITE}/`, email: "dev@acme.test", token: SECRET, fetch, maxResults: 25 });
    const result = await run(tools, "jira_search_issues", { jql: "project = OPS ORDER BY updated DESC", maxResults: 500, nextPageToken: "page-1" });
    expect(sent).toHaveLength(1);
    expect(sent[0]!.method).toBe("POST");
    expect(sent[0]!.url).toBe(`${SITE}/rest/api/3/search/jql`);
    expect(sent[0]!.headers.authorization).toBe(`Basic ${Buffer.from(`dev@acme.test:${SECRET}`).toString("base64")}`);
    expect(sent[0]!.headers.accept).toBe("application/json");
    expect(sent[0]!.headers["content-type"]).toBe("application/json");
    expect(sent[0]!.body).toMatchObject({ jql: "project = OPS ORDER BY updated DESC", maxResults: 25, nextPageToken: "page-1" });
    expect((sent[0]!.body as { fields: string[] }).fields).toEqual(expect.arrayContaining(["summary", "status", "assignee", "priority", "issuetype", "updated"]));
    expect(result).toEqual({
      issues: [{
        key: "OPS-7",
        summary: "Disk full on build host",
        status: "In Progress",
        assignee: "Ada Lovelace",
        priority: "High",
        type: "Bug",
        updated: "2026-11-01T10:00:00.000+0000",
        url: `${SITE}/browse/OPS-7`
      }],
      nextPageToken: "page-2"
    });
    expect(JSON.stringify(result)).not.toContain("ada@acme.test");
  });

  it("gets an issue with its newest comments, turning Atlassian document format into capped plain text", async () => {
    const { createJiraTools } = await load();
    const long = "x".repeat(500);
    const { fetch, sent } = fakeFetch((request) => request.url.includes("/comment")
      ? Response.json({ total: 3, comments: [
        { id: "c2", author: { displayName: "Grace Hopper" }, created: "2026-11-02T09:00:00.000+0000", body: adf("Rebooted.", "Still full.") },
        { id: "c1", author: { displayName: "Ada Lovelace" }, created: "2026-11-01T09:00:00.000+0000", body: adf(long) }
      ] })
      : Response.json({
        id: "10001",
        key: "OPS-7",
        fields: {
          summary: "Disk full",
          description: adf("The /var volume is at 100%.", "Builds fail."),
          status: { name: "To Do" },
          assignee: null,
          reporter: { displayName: "Grace Hopper" },
          priority: { name: "High" },
          issuetype: { name: "Bug" },
          labels: ["infra"],
          created: "2026-10-30T09:00:00.000+0000",
          updated: "2026-11-02T09:00:00.000+0000"
        }
      }));
    const tools = createJiraTools({ siteUrl: SITE, email: EMAIL, token: SECRET, fetch, maxTextChars: 100 });
    const result = await run(tools, "jira_get_issue", { issueKey: "OPS-7", maxComments: 2 }) as Record<string, unknown>;
    expect(sent.map((request) => request.method)).toEqual(["GET", "GET"]);
    const issueUrl = new URL(sent[0]!.url);
    expect(issueUrl.origin + issueUrl.pathname).toBe(`${SITE}/rest/api/3/issue/OPS-7`);
    expect(issueUrl.searchParams.get("fields")?.split(",")).toEqual(expect.arrayContaining(["summary", "description", "status", "assignee", "labels"]));
    const commentUrl = new URL(sent[1]!.url);
    expect(commentUrl.pathname).toBe("/rest/api/3/issue/OPS-7/comment");
    expect(commentUrl.searchParams.get("maxResults")).toBe("2");
    expect(commentUrl.searchParams.get("orderBy")).toBe("-created");
    expect(sent[0]!.headers.authorization).toBe(`Basic ${Buffer.from(`${EMAIL}:${SECRET}`).toString("base64")}`);
    expect(result).toMatchObject({
      key: "OPS-7",
      summary: "Disk full",
      description: "The /var volume is at 100%.\nBuilds fail.",
      status: "To Do",
      assignee: null,
      reporter: "Grace Hopper",
      priority: "High",
      type: "Bug",
      labels: ["infra"],
      url: `${SITE}/browse/OPS-7`,
      commentsTotal: 3
    });
    const comments = result.comments as Array<Record<string, unknown>>;
    expect(comments[0]).toEqual({ id: "c2", author: "Grace Hopper", created: "2026-11-02T09:00:00.000+0000", body: "Rebooted.\nStill full." });
    expect(String(comments[1]!.body).length).toBeLessThanOrEqual(101);
    expect(String(comments[1]!.body).endsWith("…")).toBe(true);
  });

  it("creates an issue with an Atlassian document description and returns its key and browse URL", async () => {
    const { createJiraTools } = await load();
    const { fetch, sent } = fakeFetch(() => Response.json({ id: "10042", key: "OPS-42", self: `${SITE}/rest/api/3/issue/10042` }, { status: 201 }));
    const tools = createJiraTools({ siteUrl: SITE, email: EMAIL, token: SECRET, fetch });
    const result = await run(tools, "jira_create_issue", { projectKey: "OPS", summary: "Rotate logs", description: "Add logrotate.\nDaily.", labels: ["infra"] });
    expect(sent[0]!.method).toBe("POST");
    expect(sent[0]!.url).toBe(`${SITE}/rest/api/3/issue`);
    expect(sent[0]!.body).toEqual({
      fields: {
        project: { key: "OPS" },
        summary: "Rotate logs",
        issuetype: { name: "Task" },
        description: adf("Add logrotate.", "Daily."),
        labels: ["infra"]
      }
    });
    expect(result).toEqual({ key: "OPS-42", id: "10042", url: `${SITE}/browse/OPS-42` });
  });

  it("adds a comment as Atlassian document format", async () => {
    const { createJiraTools } = await load();
    const { fetch, sent } = fakeFetch(() => Response.json({ id: "c9", created: "2026-11-03T08:00:00.000+0000" }, { status: 201 }));
    const tools = createJiraTools({ siteUrl: SITE, email: EMAIL, token: SECRET, fetch });
    const result = await run(tools, "jira_add_comment", { issueKey: "OPS-7", body: "Fixed by rotating logs." });
    expect(sent[0]!.method).toBe("POST");
    expect(sent[0]!.url).toBe(`${SITE}/rest/api/3/issue/OPS-7/comment`);
    expect(sent[0]!.body).toEqual({ body: adf("Fixed by rotating logs.") });
    expect(result).toEqual({ issueKey: "OPS-7", commentId: "c9", created: "2026-11-03T08:00:00.000+0000" });
  });

  it("transitions an issue by transition name or id, and refuses an unknown one without posting", async () => {
    const { createJiraTools } = await load();
    const transitions = { transitions: [
      { id: "11", name: "Start Progress", to: { name: "In Progress" } },
      { id: "31", name: "Done", to: { name: "Done" } }
    ] };
    const { fetch, sent } = fakeFetch((request) => request.method === "GET" ? Response.json(transitions) : new Response(null, { status: 204 }));
    const tools = createJiraTools({ siteUrl: SITE, email: EMAIL, token: SECRET, fetch });
    const result = await run(tools, "jira_transition_issue", { issueKey: "OPS-7", transition: "done" });
    expect(sent.map((request) => [request.method, new URL(request.url).pathname])).toEqual([
      ["GET", "/rest/api/3/issue/OPS-7/transitions"],
      ["POST", "/rest/api/3/issue/OPS-7/transitions"]
    ]);
    expect(sent[1]!.body).toEqual({ transition: { id: "31" } });
    expect(result).toEqual({ issueKey: "OPS-7", transition: { id: "31", name: "Done" }, status: "Done" });

    await run(tools, "jira_transition_issue", { issueKey: "OPS-7", transition: "11" });
    expect(sent[3]!.body).toEqual({ transition: { id: "11" } });

    sent.length = 0;
    const error = await failure(run(tools, "jira_transition_issue", { issueKey: "OPS-7", transition: "Reopen" }));
    expect(error.name).toBe("JiraToolError");
    expect(error.reason).toBe("not_found");
    expect(error.available).toEqual(["Start Progress", "Done"]);
    // The message holds neither the vendor's names nor the call's input.
    expect(error.message).not.toContain("Start Progress");
    expect(error.message).not.toContain("Reopen");
    expect(sent.map((request) => request.method)).toEqual(["GET"]);
  });

  it("calls getToken for each request and sends a bearer token through the gateway, linking issues on the site", async () => {
    const { createJiraTools } = await load();
    let calls = 0;
    const { fetch, sent } = fakeFetch(() => Response.json({ issues: [{ key: "OPS-1", fields: { summary: "One" } }] }));
    const tools = createJiraTools({ siteUrl: SITE, cloudId: "cloud-1", fetch, getToken: async () => `${SECRET}-${++calls}` });
    const result = await run(tools, "jira_search_issues", { jql: "project = OPS" }) as { issues: Array<{ url: string }> };
    await run(tools, "jira_search_issues", { jql: "project = OPS" });
    expect(sent.map((request) => request.headers.authorization)).toEqual([`Bearer ${SECRET}-1`, `Bearer ${SECRET}-2`]);
    expect(sent[0]!.url).toBe(`${GATEWAY}/rest/api/3/search/jql`);
    expect(result.issues[0]!.url).toBe(`${SITE}/browse/OPS-1`);
  });

  it("fails with a payload-free JiraToolError carrying the status, never the token or the response text", async () => {
    const { createJiraTools, JiraToolError } = await load();
    const { fetch } = fakeFetch((request) => request.url.endsWith("/search/jql")
      ? Response.json({ errorMessages: [`Bad token ${SECRET} for dev@acme.test`] }, { status: 401 })
      : Response.json({ errorMessages: ["Field 'summary' cannot be empty"], errors: { summary: "You must specify a summary.", issuetype: "bad" } }, { status: 400 }));
    const tools = createJiraTools({ siteUrl: SITE, email: "dev@acme.test", token: SECRET, fetch });
    const unauthorized = await failure(run(tools, "jira_search_issues", { jql: "project = OPS" }));
    expect(unauthorized).toBeInstanceOf(JiraToolError);
    expect(unauthorized).toMatchObject({ name: "JiraToolError", operation: "search_issues", status: 401, reason: "http" });
    expect(unauthorized.message).toContain("401");
    for (const leaked of [SECRET, "dev@acme.test", "Bad token"]) expect(JSON.stringify({ ...unauthorized, message: unauthorized.message, stack: unauthorized.stack })).not.toContain(leaked);

    const invalid = await failure(run(tools, "jira_create_issue", { projectKey: "OPS", summary: "x" }));
    expect(invalid).toMatchObject({ status: 400, reason: "http", fields: ["summary", "issuetype"] });
    expect(invalid.message).not.toContain("You must specify");
  });

  it("honours its timeout and the run's abort signal", async () => {
    const { createJiraTools } = await load();
    const hang: Route = (request) => new Promise((_, reject) => {
      request.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
    });
    const slow = fakeFetch(hang);
    const tools = createJiraTools({ siteUrl: SITE, email: EMAIL, token: SECRET, fetch: slow.fetch, timeoutMs: 20 });
    const timedOut = await failure(run(tools, "jira_search_issues", { jql: "project = OPS" }));
    expect(timedOut).toMatchObject({ name: "JiraToolError", reason: "timeout" });
    expect(timedOut.message).toContain("20 ms");

    const controller = new AbortController();
    const pending = run(createJiraTools({ siteUrl: SITE, email: EMAIL, token: SECRET, fetch: slow.fetch }), "jira_get_issue", { issueKey: "OPS-1" }, controller.signal);
    controller.abort();
    expect(await failure(pending)).toMatchObject({ name: "JiraToolError", reason: "aborted" });

    const inFlight = fakeFetch(hang);
    const live = new AbortController();
    const running = run(createJiraTools({ siteUrl: SITE, email: EMAIL, token: SECRET, fetch: inFlight.fetch }), "jira_search_issues", { jql: "project = OPS" }, live.signal);
    await expect.poll(() => inFlight.sent.length).toBe(1);
    live.abort();
    expect(await failure(running)).toMatchObject({ name: "JiraToolError", reason: "aborted" });
    expect(inFlight.sent[0]!.signal?.aborted).toBe(true);

    const already = fakeFetch(() => Response.json({}));
    const aborted = AbortSignal.abort();
    expect(await failure(run(createJiraTools({ siteUrl: SITE, email: EMAIL, token: SECRET, fetch: already.fetch }), "jira_get_issue", { issueKey: "OPS-1" }, aborted))).toMatchObject({ reason: "aborted" });
    expect(already.sent).toHaveLength(0);
  });

  it("stops a getToken that never answers at the timeout or when the run is cancelled", async () => {
    const { createJiraTools, createLinearTools } = await load();
    const { fetch, sent } = fakeFetch(() => Response.json({ issues: [] }));
    const never = () => new Promise<string>(() => {});
    const slowJira = createJiraTools({ siteUrl: SITE, cloudId: "cloud-1", fetch, getToken: never, timeoutMs: 20 });
    expect(await failure(run(slowJira, "jira_search_issues", { jql: "project = OPS" }))).toMatchObject({ name: "JiraToolError", reason: "timeout" });
    const controller = new AbortController();
    const pending = run(createLinearTools({ fetch, getToken: never }), "linear_search_issues", { query: "disk" }, controller.signal);
    controller.abort();
    expect(await failure(pending)).toMatchObject({ name: "LinearToolError", reason: "aborted" });
    expect(sent).toHaveLength(0);
  });

  it("hides a getToken failure's text and refuses a malformed issue key before any request", async () => {
    const { createJiraTools } = await load();
    const { fetch, sent } = fakeFetch(() => Response.json({}));
    const broken = createJiraTools({ siteUrl: SITE, cloudId: "cloud-1", fetch, getToken: () => { throw new Error(`vault said ${SECRET}`); } });
    const error = await failure(run(broken, "jira_search_issues", { jql: "project = OPS" }));
    expect(error).toMatchObject({ name: "JiraToolError", reason: "credentials" });
    expect(error.message).not.toContain(SECRET);

    const tools = createJiraTools({ siteUrl: SITE, email: EMAIL, token: SECRET, fetch });
    for (const issueKey of ["../../myself", "OPS-7/comment", "", "ops 7"]) {
      await expect(run(tools, "jira_get_issue", { issueKey }), issueKey).rejects.toThrow();
    }
    expect(sent).toHaveLength(0);
  });
});

describe("createLinearTools", () => {
  it("returns the five Linear tools with read and write annotations and the key in the Authorization header", async () => {
    const { createLinearTools } = await load();
    const { fetch, sent } = fakeFetch(() => Response.json({ data: { searchIssues: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } } }));
    const tools = createLinearTools({ token: SECRET, fetch });
    expect(tools.map((entry) => entry.name)).toEqual([...LINEAR_READS, ...LINEAR_WRITES]);
    for (const name of LINEAR_READS) expect(byName(tools, name).annotations, name).toMatchObject({ readOnly: true, openWorld: true, risk: "low" });
    for (const name of LINEAR_WRITES) {
      expect(byName(tools, name).annotations, name).toMatchObject({ destructive: true, openWorld: true, risk: "high" });
      expect(byName(tools, name).annotations?.approval?.mode, name).not.toBe("never");
    }
    expect(tools[0]!.annotations?.auth).toEqual([expect.objectContaining({ type: "apiKey", location: "header" })]);
    await run(tools, "linear_search_issues", { query: "disk" });
    expect(sent[0]!.headers.authorization).toBe(SECRET);

    const oauth = createLinearTools({ getToken: () => SECRET, authScheme: "bearer", fetch });
    expect(oauth[0]!.annotations?.auth).toEqual([expect.objectContaining({ type: "oauth2" })]);
    await run(oauth, "linear_search_issues", { query: "disk" });
    expect(sent[1]!.headers.authorization).toBe(`Bearer ${SECRET}`);
    expect(() => createLinearTools({})).toThrow(/token/);
  });

  it("searches issues with the searchIssues query, caps first and returns the next cursor", async () => {
    const { createLinearTools } = await load();
    const { fetch, sent } = fakeFetch(() => Response.json({ data: { searchIssues: {
      nodes: [{
        id: "uuid-1",
        identifier: "ENG-12",
        title: "Disk full",
        state: { name: "Todo" },
        assignee: { name: "Ada Lovelace", email: "ada@acme.test" },
        priorityLabel: "High",
        url: "https://example.com/acme/issue/ENG-12",
        updatedAt: "2026-11-01T10:00:00.000Z"
      }],
      pageInfo: { hasNextPage: true, endCursor: "cursor-2" }
    } } }));
    const tools = createLinearTools({ token: SECRET, fetch, maxResults: 30 });
    const result = await run(tools, "linear_search_issues", { query: "disk", first: 999, after: "cursor-1" });
    expect(sent[0]!.method).toBe("POST");
    expect(sent[0]!.url).toBe(LINEAR);
    const body = sent[0]!.body as { query: string; variables: Record<string, unknown> };
    expect(body.query).toContain("searchIssues");
    expect(body.variables).toEqual({ term: "disk", first: 30, after: "cursor-1" });
    expect(result).toEqual({
      issues: [{
        id: "uuid-1",
        identifier: "ENG-12",
        title: "Disk full",
        state: "Todo",
        assignee: "Ada Lovelace",
        priority: "High",
        url: "https://example.com/acme/issue/ENG-12",
        updatedAt: "2026-11-01T10:00:00.000Z"
      }],
      endCursor: "cursor-2"
    });
    expect(JSON.stringify(result)).not.toContain("ada@acme.test");
  });

  it("gets an issue with its comments and caps long text", async () => {
    const { createLinearTools } = await load();
    const { fetch, sent } = fakeFetch(() => Response.json({ data: { issue: {
      id: "uuid-1",
      identifier: "ENG-12",
      title: "Disk full",
      description: "y".repeat(300),
      state: { name: "In Progress" },
      assignee: null,
      priorityLabel: "Urgent",
      team: { key: "ENG", name: "Engineering" },
      url: "https://example.com/acme/issue/ENG-12",
      createdAt: "2026-10-30T09:00:00.000Z",
      updatedAt: "2026-11-02T09:00:00.000Z",
      comments: { nodes: [{ id: "k1", body: "Rebooted.", createdAt: "2026-11-02T09:00:00.000Z", user: { name: "Grace Hopper" } }] }
    } } }));
    const tools = createLinearTools({ token: SECRET, fetch, maxTextChars: 50 });
    const result = await run(tools, "linear_get_issue", { issueId: "ENG-12", maxComments: 5 }) as Record<string, unknown>;
    const body = sent[0]!.body as { query: string; variables: Record<string, unknown> };
    expect(body.query).toContain("issue(id:");
    expect(body.variables).toEqual({ id: "ENG-12", commentsFirst: 5 });
    expect(result).toMatchObject({
      id: "uuid-1",
      identifier: "ENG-12",
      title: "Disk full",
      state: "In Progress",
      assignee: null,
      priority: "Urgent",
      team: "ENG",
      url: "https://example.com/acme/issue/ENG-12",
      comments: [{ id: "k1", author: "Grace Hopper", createdAt: "2026-11-02T09:00:00.000Z", body: "Rebooted." }]
    });
    expect(String(result.description).length).toBeLessThanOrEqual(51);
  });

  it("creates an issue and a comment through issueCreate and commentCreate, failing when Linear reports no success", async () => {
    const { createLinearTools } = await load();
    let success = true;
    const { fetch, sent } = fakeFetch((request) => {
      const query = (request.body as { query: string }).query;
      if (query.includes("issueCreate")) return Response.json({ data: { issueCreate: { success, issue: success ? { id: "uuid-9", identifier: "ENG-99", url: "https://example.com/acme/issue/ENG-99" } : null } } });
      return Response.json({ data: { commentCreate: { success: true, comment: { id: "k9", createdAt: "2026-11-03T08:00:00.000Z" } } } });
    });
    const tools = createLinearTools({ token: SECRET, fetch });
    const created = await run(tools, "linear_create_issue", { teamId: "team-uuid", title: "Rotate logs", description: "Daily.", priority: 2 });
    expect((sent[0]!.body as { variables: unknown }).variables).toEqual({ input: { teamId: "team-uuid", title: "Rotate logs", description: "Daily.", priority: 2 } });
    expect(created).toEqual({ id: "uuid-9", identifier: "ENG-99", url: "https://example.com/acme/issue/ENG-99" });

    const comment = await run(tools, "linear_add_comment", { issueId: "uuid-9", body: "Done." });
    expect((sent[1]!.body as { query: string; variables: unknown }).query).toContain("commentCreate");
    expect((sent[1]!.body as { variables: unknown }).variables).toEqual({ input: { issueId: "uuid-9", body: "Done." } });
    expect(comment).toEqual({ issueId: "uuid-9", commentId: "k9", createdAt: "2026-11-03T08:00:00.000Z" });

    success = false;
    expect(await failure(run(tools, "linear_create_issue", { teamId: "team-uuid", title: "x" }))).toMatchObject({ name: "LinearToolError", operation: "create_issue" });
  });

  it("updates an issue's state by id, or by name resolved from the issue's team states", async () => {
    const { createLinearTools } = await load();
    const { fetch, sent } = fakeFetch((request) => {
      const query = (request.body as { query: string }).query;
      if (query.includes("issueUpdate")) return Response.json({ data: { issueUpdate: { success: true, issue: { id: "uuid-1", identifier: "ENG-12", state: { name: "Done" } } } } });
      return Response.json({ data: { issue: { team: { states: { nodes: [{ id: "s-todo", name: "Todo" }, { id: "s-done", name: "Done" }] } } } } });
    });
    const tools = createLinearTools({ token: SECRET, fetch });
    const byId = await run(tools, "linear_update_issue_state", { issueId: "ENG-12", stateId: "s-done" });
    expect(sent).toHaveLength(1);
    expect((sent[0]!.body as { variables: unknown }).variables).toEqual({ id: "ENG-12", input: { stateId: "s-done" } });
    expect(byId).toEqual({ id: "uuid-1", identifier: "ENG-12", state: "Done" });

    await run(tools, "linear_update_issue_state", { issueId: "ENG-12", stateName: "done" });
    expect(sent).toHaveLength(3);
    expect((sent[2]!.body as { variables: unknown }).variables).toEqual({ id: "ENG-12", input: { stateId: "s-done" } });

    sent.length = 0;
    const error = await failure(run(tools, "linear_update_issue_state", { issueId: "ENG-12", stateName: "Shipped" }));
    expect(error).toMatchObject({ name: "LinearToolError", reason: "not_found", available: ["Todo", "Done"] });
    expect(error.message).not.toContain("Todo");
    expect(error.message).not.toContain("Shipped");
    expect(sent).toHaveLength(1);
  });

  it("reports GraphQL errors and HTTP failures by code and status only", async () => {
    const { createLinearTools, LinearToolError } = await load();
    let status = 200;
    const { fetch } = fakeFetch(() => status === 200
      ? Response.json({ data: null, errors: [{ message: `Authentication failed for ${SECRET}`, extensions: { code: "AUTHENTICATION_ERROR" } }] })
      : Response.json({ errors: [{ message: `rate limited ${SECRET}` }] }, { status }));
    const tools = createLinearTools({ token: SECRET, fetch });
    const graphql = await failure(run(tools, "linear_search_issues", { query: "disk" }));
    expect(graphql).toBeInstanceOf(LinearToolError);
    expect(graphql).toMatchObject({ operation: "search_issues", status: 200, code: "AUTHENTICATION_ERROR", reason: "graphql" });
    expect(graphql.message).toContain("AUTHENTICATION_ERROR");
    expect(graphql.message).not.toContain(SECRET);
    expect(graphql.message).not.toContain("Authentication failed");

    status = 429;
    const limited = await failure(run(tools, "linear_get_issue", { issueId: "ENG-1" }));
    expect(limited).toMatchObject({ status: 429, reason: "http" });
    expect(limited.message).not.toContain(SECRET);
  });
});

/** Calls one tool once with fixed arguments, then answers. */
class CallsOnce implements ModelProvider {
  readonly id = "calls-once";
  readonly supports = ["text"] as const;
  private called = false;
  constructor(private readonly name: string, private readonly args: JsonObject) {}
  async generate(): Promise<ModelResponse> {
    if (this.called) return { content: "Done." };
    this.called = true;
    return { content: `Calling ${this.name}.`, toolCalls: [{ id: "call_1", name: this.name, arguments: this.args }] };
  }
}

async function runThroughRuntime(tools: readonly ToolDefinition[], name: string, args: JsonObject, approveTool?: (request: ToolApprovalRequest) => { approved: boolean }) {
  const trace = new InMemoryTraceSink();
  const registry = new ToolRegistry();
  for (const entry of tools) registry.register(entry);
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(new CallsOnce(name, args)),
    tools: registry,
    trace,
    ...(approveTool === undefined ? {} : { approveTool })
  });
  const output = await runtime.run(
    { id: "tracker", name: "Tracker", instructions: `Call ${name}.`, model: "calls-once", tools: tools.map((entry) => entry.name), sandbox: { mode: "none" } },
    { input: "go" }
  );
  return { output, trace };
}

describe("Jira and Linear tools in a governed run", () => {
  it("refuses a write with no approveTool handler, sending nothing, and runs it once approved", async () => {
    const { createJiraTools, createLinearTools } = await load();
    const jira = fakeFetch(() => Response.json({ id: "10042", key: "OPS-42" }, { status: 201 }));
    const tools = createJiraTools({ siteUrl: SITE, email: EMAIL, token: SECRET, fetch: jira.fetch });
    const refused = await runThroughRuntime(tools, "jira_create_issue", { projectKey: "OPS", summary: "Rotate logs" });
    expect(jira.sent).toHaveLength(0);
    expect(refused.trace.events.some((event) => event.kind === "tool.approval.requested")).toBe(true);
    expect(refused.output.toolResults.find((result) => result.name === "jira_create_issue")?.ok).toBe(false);
    expect(JSON.stringify(refused.trace.events)).not.toContain(SECRET);

    const approved = await runThroughRuntime(tools, "jira_create_issue", { projectKey: "OPS", summary: "Rotate logs" }, () => ({ approved: true }));
    expect(jira.sent.map((request) => request.method)).toEqual(["POST"]);
    expect(approved.output.toolResults.find((result) => result.name === "jira_create_issue")?.ok).toBe(true);
    expect(JSON.stringify(approved.trace.events)).not.toContain(SECRET);

    const linear = fakeFetch(() => Response.json({ data: { commentCreate: { success: true, comment: { id: "k1", createdAt: "2026-11-03T08:00:00.000Z" } } } }));
    await runThroughRuntime(createLinearTools({ token: SECRET, fetch: linear.fetch }), "linear_add_comment", { issueId: "uuid-1", body: "Done." });
    expect(linear.sent).toHaveLength(0);
  });

  it("runs a read with no approveTool handler", async () => {
    const { createJiraTools } = await load();
    const jira = fakeFetch(() => Response.json({ issues: [] }));
    const { output, trace } = await runThroughRuntime(createJiraTools({ siteUrl: SITE, email: EMAIL, token: SECRET, fetch: jira.fetch }), "jira_search_issues", { jql: "project = OPS" });
    expect(jira.sent).toHaveLength(1);
    expect(trace.events.some((event) => event.kind === "tool.approval.requested")).toBe(false);
    expect(output.toolResults.find((result) => result.name === "jira_search_issues")?.ok).toBe(true);
  });
});

describe("Jira and Linear option and input bounds", () => {
  it("refuses a timeoutMs above 2147483647 ms, the most a Node timer can wait, for both factories", async () => {
    const { createJiraTools, createLinearTools } = await load();
    for (const timeoutMs of [2_147_483_648, 3_000_000_000, Number.MAX_SAFE_INTEGER]) {
      expect(() => createJiraTools({ siteUrl: SITE, email: EMAIL, token: SECRET, timeoutMs }), String(timeoutMs)).toThrow(TypeError);
      expect(() => createJiraTools({ siteUrl: SITE, email: EMAIL, token: SECRET, timeoutMs }), String(timeoutMs)).toThrow(/timeoutMs must be an integer from 1 to 2147483647/);
      expect(() => createLinearTools({ token: SECRET, timeoutMs }), String(timeoutMs)).toThrow(/timeoutMs must be an integer from 1 to 2147483647/);
    }
    expect(createJiraTools({ siteUrl: SITE, email: EMAIL, token: SECRET, timeoutMs: 2_147_483_647 })).toHaveLength(5);
    expect(createLinearTools({ token: SECRET, timeoutMs: 2_147_483_647 })).toHaveLength(5);
  });

  it("refuses a site URL or endpoint that holds a bare ? or #", async () => {
    const { createJiraTools, createLinearTools } = await load();
    for (const siteUrl of [`${SITE}/?`, `${SITE}/#`, `${SITE}?`, `${SITE}#`, `${SITE}/jira?#`]) {
      expect(() => createJiraTools({ siteUrl, email: EMAIL, token: SECRET }), siteUrl).toThrow(/siteUrl must not have a query or fragment/);
    }
    for (const endpoint of [`${LINEAR}?`, `${LINEAR}#`]) {
      expect(() => createLinearTools({ token: SECRET, endpoint }), endpoint).toThrow(/endpoint must not have a query or fragment/);
    }
  });

  it("refuses an invalid page size with invalid_input before any request instead of using the maximum", async () => {
    const { createJiraTools, createLinearTools } = await load();
    const jira = fakeFetch(() => Response.json({ issues: [], isLast: true }));
    const jiraTools = createJiraTools({ siteUrl: SITE, email: EMAIL, token: SECRET, fetch: jira.fetch });
    const linear = fakeFetch(() => Response.json({ data: { searchIssues: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } } }));
    const linearTools = createLinearTools({ token: SECRET, fetch: linear.fetch });
    for (const size of [0, -3, 2.5, Number.NaN, Number.POSITIVE_INFINITY, "10", true]) {
      const jiraError = await failure(run(jiraTools, "jira_search_issues", { jql: "project = OPS", maxResults: size as JsonValue }));
      expect(jiraError, String(size)).toMatchObject({ name: "JiraToolError", reason: "invalid_input" });
      expect(jiraError.message).toContain("maxResults");
      const linearError = await failure(run(linearTools, "linear_search_issues", { query: "disk", first: size as JsonValue }));
      expect(linearError, String(size)).toMatchObject({ name: "LinearToolError", reason: "invalid_input" });
      expect(linearError.message).toContain("first");
    }
    expect(jira.sent).toHaveLength(0);
    expect(linear.sent).toHaveLength(0);
    // Omitted (or null) still means the factory's maxResults, and a larger request is still capped at it.
    await run(jiraTools, "jira_search_issues", { jql: "project = OPS" });
    await run(jiraTools, "jira_search_issues", { jql: "project = OPS", maxResults: null });
    await run(jiraTools, "jira_search_issues", { jql: "project = OPS", maxResults: 500 });
    expect(jira.sent.map((request) => (request.body as { maxResults: number }).maxResults)).toEqual([50, 50, 50]);
  });
});
