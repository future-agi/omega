import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { connect, RemoteAgentError } from "./index.js";

const BASE = "https://agent.example/team";
const item = (id: string) => ({ id, workflowId: "w", status: "failed", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z", lastCheckpointId: null, threadId: null, entryId: "a" });

function setup(pages: Array<{ runs: unknown[]; total: number; nextOffset: number | null }> = [{ runs: [], total: 0, nextOffset: null }], status = 200) {
  const calls: string[] = [];
  let index = 0;
  const client = connect(BASE, { token: "test-token", fetch: async (url) => {
    calls.push(url);
    const page = pages[Math.min(index, pages.length - 1)]!; index += 1;
    return new Response(JSON.stringify(status === 200 ? page : { error: { code: status === 401 ? "unauthorized" : "not_found", message: "no" } }), { status });
  } });
  return { client, calls };
}
// Runtime-shaped calls: the typed options are new, so the call goes through a wide type.
type Wide = (options: Record<string, unknown>) => Promise<unknown>;
const list = (client: ReturnType<typeof setup>["client"]): Wide => (options) => (client.runs.list as unknown as Wide)(options);
const iterate = (client: ReturnType<typeof setup>["client"], options: Record<string, unknown>) =>
  ((client.runs as unknown as { iterate: (o: Record<string, unknown>) => AsyncIterable<{ id: string }> }).iterate)(options);

describe("runs.list typed filters", () => {
  it("sends project and a feedback key with its value as the server's query names", async () => {
    const { client, calls } = setup();
    await list(client)({ project: "proj-1", feedback: { key: "thumbs", value: "up" }, status: "failed", limit: 5 });
    const params = new URL(calls[0]!).searchParams;
    expect(params.get("project")).toBe("proj-1");
    expect(params.get("feedbackKey")).toBe("thumbs");
    expect(params.get("feedbackValue")).toBe("up");
    expect(params.get("status")).toBe("failed");
  });

  it("sends a feedback key alone", async () => {
    const { client, calls } = setup();
    await list(client)({ feedback: { key: "thumbs" } });
    const params = new URL(calls[0]!).searchParams;
    expect(params.get("feedbackKey")).toBe("thumbs");
    expect(params.has("feedbackValue")).toBe(false);
  });

  it("refuses the page-wide filters by name before any request and points to runs.iterate", async () => {
    const { client, calls } = setup();
    for (const name of ["entryId", "since", "before"]) {
      const error = await list(client)({ [name]: name === "entryId" ? "x" : "2026-01-01T00:00:00Z" }).catch((e: unknown) => e);
      expect(error, name).toBeInstanceOf(RemoteAgentError);
      expect((error as RemoteAgentError).code).toBe("invalid_request");
      expect((error as Error).message).toContain(name);
      expect((error as Error).message).toContain("runs.iterate");
      expect((error as Error).message).toContain("omega runs search");
    }
    expect(calls).toEqual([]);
  });

  it("refuses tags and metadata by name, since run list items do not carry them", async () => {
    const { client, calls } = setup();
    for (const name of ["tags", "metadata"]) {
      const error = await list(client)({ [name]: { team: "a" } }).catch((e: unknown) => e);
      expect(error, name).toBeInstanceOf(RemoteAgentError);
      expect((error as RemoteAgentError).code).toBe("invalid_request");
      expect((error as Error).message).toContain(name);
      expect((error as Error).message).toContain("omega runs search");
    }
    expect(calls).toEqual([]);
  });

  it("sends errorOnly as status failed and refuses it beside a status", async () => {
    const { client, calls } = setup();
    await list(client)({ errorOnly: true });
    expect(new URL(calls[0]!).searchParams.get("status")).toBe("failed");
    for (const options of [{ errorOnly: true, status: "succeeded" }, { errorOnly: "yes" }]) {
      const error = await list(client)(options).catch((e: unknown) => e);
      expect(error, JSON.stringify(options)).toBeInstanceOf(RemoteAgentError);
    }
    expect(calls).toHaveLength(1);
  });

  it("refuses project and feedback on a thread's run list, which takes status, limit and offset only", async () => {
    const { client, calls } = setup();
    for (const options of [{ threadId: "t1", project: "p" }, { threadId: "t1", feedback: { key: "k" } }]) {
      const error = await list(client)(options).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(RemoteAgentError);
      expect((error as Error).message).toContain("threadId");
    }
    expect(calls).toEqual([]);
  });

  it("refuses a malformed project or feedback before any request", async () => {
    const { client, calls } = setup();
    for (const options of [{ project: "" }, { project: 3 }, { feedback: {} }, { feedback: { key: "" } }, { feedback: { value: "up" } }, { feedback: "thumbs" }]) {
      const error = await list(client)(options).catch((e: unknown) => e);
      expect(error, JSON.stringify(options)).toBeInstanceOf(RemoteAgentError);
    }
    expect(calls).toEqual([]);
  });

  it("maps 401 and 404 to typed errors that say what to do and carry no token", async () => {
    for (const status of [401, 404]) {
      const { client } = setup(undefined, status);
      const error = await list(client)({ project: "p" }).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(RemoteAgentError);
      expect((error as RemoteAgentError).status).toBe(status);
      expect((error as Error).message).not.toContain("test-token");
    }
  });
});

describe("runs.list 401", () => {
  it("names the method, the route and the next step, and echoes no token", async () => {
    const { client } = setup(undefined, 401);
    const error = await list(client)({}).catch((e: unknown) => e) as RemoteAgentError;
    expect(error.message).toBe(
      "The agent server refused the token for GET /studio/v1/runs (401 unauthorized). Pass the bearer token this server was started with: connect(url, { token })."
    );
  });
});

describe("runs.iterate", () => {
  it("walks every page by nextOffset and yields each run once, in order", async () => {
    const { client, calls } = setup([
      { runs: [item("r1"), item("r2")], total: 3, nextOffset: 2 },
      { runs: [item("r3")], total: 3, nextOffset: null }
    ]);
    const seen: string[] = [];
    for await (const run of iterate(client, { status: "failed", limit: 2 })) seen.push(run.id);
    expect(seen).toEqual(["r1", "r2", "r3"]);
    expect(calls.map(url => new URL(url).searchParams.get("offset"))).toEqual(["0", "2"]);
    expect(calls.every(url => new URL(url).searchParams.get("status") === "failed")).toBe(true);
  });

  it("yields each run once when a run created during the walk shifts the offsets", async () => {
    // A new run lands at the head of the newest-first list after page one: page two then starts with a run already read.
    const { client } = setup([
      { runs: [item("r5"), item("r4")], total: 5, nextOffset: 2 },
      { runs: [item("r4"), item("r3")], total: 6, nextOffset: 4 },
      { runs: [item("r2"), item("r1")], total: 6, nextOffset: null }
    ]);
    const seen: string[] = [];
    for await (const run of iterate(client, { limit: 2 })) seen.push(run.id);
    expect(seen).toEqual(["r5", "r4", "r3", "r2", "r1"]);
  });

  it("stops early without fetching further pages when the loop breaks", async () => {
    const { client, calls } = setup([
      { runs: [item("r1"), item("r2")], total: 4, nextOffset: 2 },
      { runs: [item("r3"), item("r4")], total: 4, nextOffset: null }
    ]);
    for await (const run of iterate(client, { limit: 2 })) { if (run.id === "r1") break; }
    expect(calls).toHaveLength(1);
  });

  it("applies entryId as a glob and since/before as a created-at range to every page", async () => {
    const run = (id: string, entryId: string | null, createdAt: string) => ({ ...item(id), entryId, createdAt });
    const { client, calls } = setup([
      { runs: [run("r1", "support-bot", "2026-01-03T00:00:00Z"), run("r2", "billing", "2026-01-02T12:00:00Z")], total: 4, nextOffset: 2 },
      { runs: [run("r3", "support-faq", "2026-01-02T00:00:00Z"), run("r4", null, "2026-01-02T06:00:00Z")], total: 4, nextOffset: null }
    ]);
    const seen: string[] = [];
    for await (const r of iterate(client, { entryId: "support-*", since: "2026-01-02T00:00:00Z", before: new Date("2026-01-03T00:00:00Z"), limit: 2 })) seen.push(r.id);
    expect(seen).toEqual(["r3"]);
    expect(calls).toHaveLength(2);
    for (const url of calls) for (const name of ["entryId", "since", "before"]) expect(new URL(url).searchParams.has(name)).toBe(false);
  });

  it("refuses tags, metadata and a malformed time when iteration starts, naming it", async () => {
    const { client, calls } = setup();
    for (const [options, name] of [[{ tags: ["a"] }, "tags"], [{ metadata: { a: 1 } }, "metadata"], [{ since: "yesterday" }, "since"], [{ entryId: "" }, "entryId"]] as const) {
      await expect((async () => { for await (const _ of iterate(client, options)) { /* none */ } })()).rejects.toThrow(new RegExp(name));
    }
    expect(calls).toEqual([]);
  });
});

describe("entry glob", () => {
  // The rule of `omega runs search`'s entry: term (globMatch in packages/cli/src/runs-query.ts).
  it.each([["support-*", "support-bot", true], ["support-*", "billing", false], ["a?c", "abc", true], ["a?c", "ac", false],
    ["*", "", true], ["*bot", "support-bot", true], ["abc", "abd", false], ["a*b*c", "aXbYc", true]] as const)("%s against %s is %s", async (pattern, entry, expected) => {
    const run = { ...item("r"), entryId: entry };
    const { client } = setup([{ runs: [run], total: 1, nextOffset: null }]);
    const seen: string[] = [];
    for await (const r of iterate(client, { entryId: pattern })) seen.push(r.id);
    expect(seen.length === 1).toBe(expected);
  });
});

// The Python client in this repository, run in isolated mode from its source: it refuses a status before any request.
const PYTHON_CLIENT = fileURLToPath(new URL("../../../../sdks/python/omega_client/src", import.meta.url));
const PYTHON_REFUSALS = [
  "import json, sys",
  "sys.path.insert(0, sys.argv[1])",
  "from omega_client import RemoteAgentError, connect",
  "client = connect('http://127.0.0.1:9', token='parity-token')",
  "out = []",
  "for status in json.load(sys.stdin):",
  "    try:",
  "        client.runs.list(status=status)",
  "        out.append(None)",
  "    except RemoteAgentError as error:",
  "        out.append(str(error))",
  "print(json.dumps(out))"
].join("\n");

describe("status refusal parity", () => {
  it("refuses an unknown status with the same sentence in the TypeScript and Python clients", async () => {
    const cases: unknown[] = ["bogus", "timeout", "failed,cancelled", [], ["failed", "failed"], ["success", "succeeded"], ["failed", 5], 5];
    const { client, calls } = setup();
    const typescript: Array<string | null> = [];
    for (const status of cases) {
      const error = await list(client)({ status }).catch((e: unknown) => e);
      typescript.push(error instanceof RemoteAgentError ? error.message : null);
    }
    expect(calls).toEqual([]);
    const python = spawnSync("python3", ["-I", "-B", "-c", PYTHON_REFUSALS, PYTHON_CLIENT], { input: JSON.stringify(cases), encoding: "utf8" });
    expect(python.error).toBeUndefined();
    expect(python.stderr).toBe("");
    expect(python.status).toBe(0);
    expect(typescript.every((message) => typeof message === "string")).toBe(true);
    expect(JSON.parse(python.stdout)).toEqual(typescript);
  });
});
