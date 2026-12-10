import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { generateBashCompletion, generateFishCompletion, generateZshCompletion } from "./completions-templates.js";
import { deployCommand, deployHelp, parseDeployArgs } from "./deploy-command.js";
import { OPTION_SOURCES } from "./help-option-sources-data.js";

// Loopback control-plane fetch fixture: no daemon, Docker or external network. The contract read here is EE's
// changeWorkspaceDeploymentEnv (POST /workspace/deployments/{id}/revisions/{revision}/env, 200 replay or 202) and
// GetWorkspaceDeploymentResponse (revisions[].env and revisions[].secretRefs), which carry setting values and names.
const BASE = "http://127.0.0.1:43124/omega";
const ID = "dep-0123456789abcdef";
const VALUE = "sk-live-value-that-must-never-print";
const OTHER_VALUE = "another-plain-value-not-shown";
const directories: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(directories.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function capture(env: NodeJS.ProcessEnv = {}) {
  const out: string[] = [], err: string[] = [];
  return { out, err, io: { print: (line: string) => { out.push(line); }, printError: (line: string) => { err.push(line); }, env } };
}

async function tokenFile(): Promise<{ token: string; file: string; dir: string }> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-deploy-env-"));
  directories.push(dir);
  const file = path.join(dir, "token"), token = randomUUID();
  await writeFile(file, `${token}\n`, { mode: 0o600 });
  return { token, file, dir };
}

async function remote(verb: "list" | "set" | "unset", extra: readonly string[] = []) {
  const credential = await tokenFile();
  return { ...credential, args: ["env", verb, "--control-plane", BASE, "--token-file", credential.file, "--name", "sample", ...extra] };
}

const DETAIL = {
  schemaVersion: "omega-workspace-deployments/v1", id: ID, name: "sample", revision: 3, status: "live", url: "http://127.0.0.1:9000", studioUrl: null,
  message: null, kind: "project", liveRevision: 3, revisionCount: 3, createdAt: "2026-11-01T00:00:00.000Z", updatedAt: "2026-11-02T00:00:00.000Z",
  revisions: [
    { revision: 3, status: "live", message: null, changeMessage: null, createdAt: "2026-11-01T00:00:00.000Z", env: { ZETA: VALUE, ALPHA: OTHER_VALUE }, secretRefs: ["VAULT_B", "VAULT_A"], studio: true },
    { revision: 2, status: "superseded", message: null, changeMessage: null, createdAt: "2026-11-01T00:00:00.000Z", env: { OLD_ONLY: "old" }, secretRefs: [], studio: true }
  ]
};

const ACCEPTED = {
  schemaVersion: "omega-workspace-deployments/v1", id: ID, name: "sample", revision: 4, status: "queued", url: "http://127.0.0.1:9000", studioUrl: null,
  // A control plane that echoes a value in free text: it must still never reach the output.
  message: `queued with ${VALUE}`, kind: "project", liveRevision: 3, revisionCount: 4
};

interface Recorded { readonly url: URL; readonly init: RequestInit | undefined }

/** The control plane: list, get, and the env change answering `change` (status and body). */
function stub(change: { status: number; body: unknown } = { status: 202, body: ACCEPTED }, detail: unknown = DETAIL) {
  const requests: Recorded[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(String(input)); requests.push({ url, init });
    if (url.origin !== new URL(BASE).origin) throw new Error("Unexpected fixture origin");
    const reply = (value: unknown, code = 200) => new Response(JSON.stringify(value), { status: code, headers: { "content-type": "application/json" } });
    const root = `${new URL(BASE).pathname}/workspace/deployments`;
    if (url.pathname === root && init?.method === "GET") {
      return reply({ deployments: [{ id: ID, name: "sample", revision: 3, status: "live", url: null, studioUrl: null, message: null, liveRevision: 3 }] });
    }
    if (url.pathname === `${root}/${ID}` && init?.method === "GET") return reply(detail);
    if (url.pathname === `${root}/${ID}/revisions/3/env` && init?.method === "POST") return reply(change.body, change.status);
    throw new Error(`Unexpected fixture request ${init?.method ?? "GET"} ${url.pathname}`);
  });
  return requests;
}

function posts(requests: readonly Recorded[]): Recorded[] {
  return requests.filter((request) => request.init?.method === "POST");
}

function bodyOf(request: Recorded | undefined): unknown {
  return JSON.parse(String(request?.init?.body));
}

function printed(run: ReturnType<typeof capture>): string {
  return [...run.out, ...run.err].join("\n");
}

describe("omega deploy env: arguments and help", () => {
  const FLAGS = ["--control-plane", BASE, "--token-file", "/fixed/token", "--name", "sample"];

  it("parses list, set and unset with their positional arguments", () => {
    expect(parseDeployArgs(["env", "list", ...FLAGS])).toMatchObject({ action: "env", envAction: "list", target: "control-plane" });
    const set = parseDeployArgs(["env", "set", "ALPHA=1", "BETA=two=2", ...FLAGS, "--secret", "VAULT_C", "--yes"]);
    expect(set).toMatchObject({ action: "env", envAction: "set", env: { ALPHA: "1", BETA: "two=2" }, secrets: ["VAULT_C"], yes: true });
    const unset = parseDeployArgs(["env", "unset", "ALPHA", "BETA", ...FLAGS, "--yes", "--idempotency-key", "retry-1"]);
    expect(unset).toMatchObject({ action: "env", envAction: "unset", envUnset: ["ALPHA", "BETA"], idempotencyKey: "retry-1" });
  });

  it("refuses a missing or unknown env verb, and arguments the verb does not take", () => {
    expect(() => parseDeployArgs(["env", ...FLAGS])).toThrow("omega deploy env takes list, pull, set or unset");
    expect(() => parseDeployArgs(["env", "show", ...FLAGS])).toThrow("omega deploy env takes list, pull, set or unset");
    expect(() => parseDeployArgs(["env", "list", "ALPHA", ...FLAGS])).toThrow("env list takes no NAME arguments");
    expect(() => parseDeployArgs(["env", "set", "ALPHA", ...FLAGS, "--yes"])).toThrow("env set takes NAME=value");
    expect(() => parseDeployArgs(["env", "unset", "ALPHA=1", ...FLAGS, "--yes"])).toThrow("env unset takes setting NAMEs");
    expect(() => parseDeployArgs(["env", "set", ...FLAGS, "--yes"])).toThrow("needs at least one");
    expect(() => parseDeployArgs(["env", "unset", ...FLAGS, "--yes"])).toThrow("needs at least one");
    expect(() => parseDeployArgs(["env", "list", ...FLAGS, "--env-file", "/x/.env.deploy"])).toThrow("--env-file is for omega deploy env set");
    expect(() => parseDeployArgs(["env", "set", "A=1", "--local-docker", "--env-file", "/x/.env"])).toThrow("--env-file is not taken by a local env set");
    expect(() => parseDeployArgs(["env", "list", "--control-plane", BASE, "--token-file", "/fixed/token"])).toThrow("--name <name>");
    expect(() => parseDeployArgs(["list", ...FLAGS, "--idempotency-key", "k"])).toThrow("--idempotency-key is for");
    expect(() => parseDeployArgs(["env", "set", "A=1", ...FLAGS, "--yes", "--idempotency-key", " padded "])).toThrow("Idempotency-Key");
  });

  it("reuses create's name validation and never echoes a value in a refusal", () => {
    const refusals: string[] = [];
    for (const args of [["env", "set", `9BAD=${VALUE}`], ["env", "set", `OMEGA_SERVE_TOKEN=${VALUE}`], ["env", "set", `=${VALUE}`], ["env", "unset", "not-a-name"]]) {
      try { parseDeployArgs([...args, ...FLAGS, "--yes"]); refusals.push("accepted"); } catch (error) { refusals.push((error as Error).message); }
    }
    expect(refusals.every((message) => message !== "accepted")).toBe(true);
    expect(refusals.join("\n")).not.toContain(VALUE);
    expect(refusals[1]).toContain("set by the deployment itself");
  });

  it("documents list, set and unset with --yes, the key and the names-only rule", () => {
    const help = deployHelp();
    expect(help).toContain("omega deploy env list --control-plane <url> --token-file <path> --name <name> [--json] [--region <name>]");
    expect(help).toContain("omega deploy env set --control-plane <url> --token-file <path> --name <name> (NAME=value | --env NAME=value | --env-file <file> | --secret NAME)... --yes [--idempotency-key <key>] [--json] [--region <name>]");
    expect(help).toContain("omega deploy env unset --control-plane <url> --token-file <path> --name <name> (NAME | --secret NAME)... --yes [--idempotency-key <key>] [--json] [--region <name>]");
    expect(help).toContain("--idempotency-key <key>");
    expect(help).toContain("does not print a value");
  });

  it("has one help-option-sources row for --idempotency-key in the deploy family, and completes env", () => {
    expect(OPTION_SOURCES.filter((row) => row.options.includes("--idempotency-key") && row.families?.includes("deploy"))).toHaveLength(1);
    expect(generateBashCompletion()).toMatch(/compgen -W "[^"]*\benv\b/);
    expect(generateZshCompletion()).toContain("'env:list, pull, set or unset the settings of a live deployment by name'");
    expect(generateFishCompletion()).toContain("complete -c omega -f -n '__fish_seen_subcommand_from deploy' -a env");
  });
});

describe("omega deploy env list", () => {
  it("prints the live revision's setting and secret NAMES, never a value", async () => {
    const requests = stub(), run = capture(), input = await remote("list");
    expect(await deployCommand(input.args, run.io)).toBe(0);
    const text = printed(run);
    expect(text).toContain("sample: live revision 3");
    expect(text).toMatch(/Settings\s+ALPHA, ZETA/);
    expect(text).toMatch(/Secrets\s+VAULT_A, VAULT_B/);
    expect(text).not.toContain(VALUE);
    expect(text).not.toContain(OTHER_VALUE);
    expect(text).not.toContain("OLD_ONLY");
    expect(posts(requests)).toHaveLength(0);
    for (const request of requests) expect(new Headers(request.init?.headers).get("idempotency-key")).toBeNull();
  });

  it("prints one JSON object of names with --json", async () => {
    stub();
    const run = capture(), input = await remote("list", ["--json"]);
    expect(await deployCommand(input.args, run.io)).toBe(0);
    const value = JSON.parse(run.out.join("\n")) as Record<string, unknown>;
    expect(value).toEqual({ deployment: { id: ID, name: "sample" }, liveRevision: 3, env: ["ALPHA", "ZETA"], secretRefs: ["VAULT_A", "VAULT_B"] });
    expect(run.out.join("\n")).not.toContain(VALUE);
  });

  it("exits 1 when nothing is live", async () => {
    stub(undefined, { ...DETAIL, liveRevision: null });
    const run = capture(), input = await remote("list");
    expect(await deployCommand(input.args, run.io)).toBe(1);
    expect(run.err.join("\n")).toContain("sample has no live revision");
  });
});

describe("omega deploy env set and unset", () => {
  it("requires --yes (exit 2) before reading the token or making a request", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("must not fetch"));
    for (const args of [["env", "set", `ALPHA=${VALUE}`], ["env", "unset", "ALPHA"]]) {
      const run = capture();
      expect(await deployCommand([...args, "--control-plane", BASE, "--token-file", "/missing/token", "--name", "sample"], run.io)).toBe(2);
      expect(run.err.join("\n")).toContain("Repeat with --yes to confirm.");
      expect(run.err.join("\n")).not.toContain("--token-file");
      expect(printed(run)).not.toContain(VALUE);
      expect(run.out).toEqual([]);
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("set reads the live revision, then sends ONE fenced POST with the schema's body and a fresh Idempotency-Key", async () => {
    const requests = stub(), run = capture(), input = await remote("set", [`ALPHA=${VALUE}`, "BETA=2", "--secret", "VAULT_C", "--yes"]);
    expect(await deployCommand(input.args, run.io)).toBe(0);
    const sent = posts(requests);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.url.pathname).toBe(`/omega/workspace/deployments/${ID}/revisions/3/env`);
    expect(bodyOf(sent[0])).toEqual({ expectedRevision: 3, set: { ALPHA: VALUE, BETA: "2" }, secretRefs: { add: ["VAULT_C"] } });
    expect(new Headers(sent[0]!.init?.headers).get("idempotency-key")).toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(new Headers(sent[0]!.init?.headers).get("authorization")).toBe(`Bearer ${input.token}`);
    // The GET came first: the change is based on the revision that was live.
    expect(requests.findIndex((request) => request.url.pathname.endsWith(`/deployments/${ID}`))).toBeLessThan(requests.indexOf(sent[0]!));
    const text = printed(run);
    expect(text).toContain("revision 4");
    expect(text).toContain("live revision 3");
    expect(text).toMatch(/Set\s+ALPHA, BETA/);
    expect(text).toContain("+VAULT_C");
    expect(text).not.toContain(VALUE);
  });

  it("a second invocation uses a new key; --idempotency-key sends the caller's key", async () => {
    const requests = stub();
    for (const extra of [[], [], ["--idempotency-key", "retry-key-7"]]) {
      const input = await remote("set", ["ALPHA=1", "--yes", ...extra]);
      expect(await deployCommand(input.args, capture().io)).toBe(0);
    }
    const keys = posts(requests).map((request) => new Headers(request.init?.headers).get("idempotency-key"));
    expect(keys).toHaveLength(3);
    expect(keys[0]).not.toBe(keys[1]);
    expect(keys[2]).toBe("retry-key-7");
  });

  it("set reads settings from --env-file, and arguments override the file", async () => {
    const requests = stub(), credential = await tokenFile();
    const envFile = path.join(credential.dir, "settings.env");
    await writeFile(envFile, `# settings\nALPHA=${VALUE}\nexport GAMMA="quoted value"\n`, { mode: 0o600 });
    const run = capture();
    const args = ["env", "set", "GAMMA=override", "--env-file", envFile, "--control-plane", BASE, "--token-file", credential.file, "--name", "sample", "--yes"];
    expect(await deployCommand(args, run.io)).toBe(0);
    expect(bodyOf(posts(requests)[0])).toEqual({ expectedRevision: 3, set: { ALPHA: VALUE, GAMMA: "override" } });
    expect(printed(run)).not.toContain(VALUE);
  });

  it("unset sends the names to drop and secret references to remove in one body", async () => {
    const requests = stub(), run = capture(), input = await remote("unset", ["ALPHA", "ZETA", "--secret", "VAULT_A", "--yes"]);
    expect(await deployCommand(input.args, run.io)).toBe(0);
    const sent = posts(requests);
    expect(sent).toHaveLength(1);
    expect(bodyOf(sent[0])).toEqual({ expectedRevision: 3, unset: ["ALPHA", "ZETA"], secretRefs: { remove: ["VAULT_A"] } });
    expect(printed(run)).toMatch(/Unset\s+ALPHA, ZETA/);
    expect(printed(run)).toContain("-VAULT_A");
  });

  it("prints one JSON object of names, never values or the server's free text", async () => {
    const requests = stub();
    const run = capture(), input = await remote("set", [`ALPHA=${VALUE}`, "--yes", "--json"]);
    expect(await deployCommand(input.args, run.io)).toBe(0);
    const value = JSON.parse(run.out.join("\n")) as { deployment: Record<string, unknown>; env: Record<string, unknown>; idempotencyKey?: unknown };
    expect(value.deployment).toMatchObject({ id: ID, name: "sample", revision: 4, status: "queued", liveRevision: 3 });
    expect(value.env).toEqual({ from: 3, revision: 4, set: ["ALPHA"], unset: [], secretRefs: { add: [], remove: [] } });
    // No --idempotency-key: the key the CLI made is the one sent, and the result names it.
    expect(value.idempotencyKey).toMatch(/^omega-env-[0-9a-f-]{36}$/);
    expect(value.idempotencyKey).toBe(new Headers(posts(requests)[0]!.init?.headers).get("idempotency-key"));
    expect(run.out.join("\n")).not.toContain(VALUE);
  });

  it("on 409 revision_conflict prints the live revision and exits 1 without retrying", async () => {
    const conflict = { error: { code: "revision_conflict", message: `stale: ${VALUE}`, detail: { liveRevision: 5 } } };
    const requests = stub({ status: 409, body: conflict }), run = capture(), input = await remote("set", [`ALPHA=${VALUE}`, "--yes"]);
    expect(await deployCommand(input.args, run.io)).toBe(1);
    expect(posts(requests)).toHaveLength(1);
    const text = run.err.join("\n");
    expect(text).toContain("revision 5 is live now");
    expect(text).toContain("Nothing was changed");
    expect(printed(run)).not.toContain(VALUE);
  });

  it("shows env_budget_exceeded with names and byte counts, never a value", async () => {
    const refusal = { error: { code: "env_budget_exceeded", message: `ALPHA=${VALUE} is too big`, detail: { limitBytes: 98304, largest: [{ name: "ALPHA", bytes: 99000, value: VALUE }] } } };
    stub({ status: 400, body: refusal });
    const run = capture(), input = await remote("set", [`ALPHA=${VALUE}`, "--yes", "--json"]);
    expect(await deployCommand(input.args, run.io)).toBe(1);
    const text = printed(run);
    expect(text).toContain("env_budget_exceeded");
    expect(text).toContain("ALPHA (99000 bytes)");
    expect(text).toContain("98304");
    expect(text).not.toContain(VALUE);
  });

  it("refuses before the POST when nothing is live", async () => {
    const requests = stub(undefined, { ...DETAIL, liveRevision: null });
    const run = capture(), input = await remote("unset", ["ALPHA", "--yes"]);
    expect(await deployCommand(input.args, run.io)).toBe(1);
    expect(posts(requests)).toHaveLength(0);
    expect(run.err.join("\n")).toContain("sample has no live revision");
  });

  it("never repeats a value typed into --secret, --env or an unset NAME by mistake", () => {
    const FLAGS = ["--control-plane", BASE, "--token-file", "/fixed/token", "--name", "sample", "--yes"];
    for (const args of [["env", "set", "--secret", `API_KEY=${VALUE}`], ["env", "set", "--env", VALUE], ["env", "set", "--env", `=${VALUE}`], ["env", "unset", VALUE.replace(/-/g, " ")]]) {
      let message = "accepted";
      try { parseDeployArgs([...args, ...FLAGS]); } catch (error) { message = (error as Error).message; }
      expect(message).not.toBe("accepted");
      expect(message).not.toContain(VALUE);
      expect(message).not.toContain("sk-live");
    }
  });

  it("says nothing is live on a revision_conflict without a live revision, not rollback advice", async () => {
    stub({ status: 409, body: { error: { code: "revision_conflict" } } });
    const run = capture(), input = await remote("unset", ["ALPHA", "--yes"]);
    expect(await deployCommand(input.args, run.io)).toBe(1);
    expect(run.err.join("\n")).toContain("no revision is live now");
    expect(run.err.join("\n")).not.toContain("roll back");
  });

  it("explains an idempotency_conflict: the earlier change may already be applied", async () => {
    stub({ status: 409, body: { error: { code: "idempotency_conflict" } } });
    const run = capture(), input = await remote("set", ["ALPHA=1", "--yes", "--idempotency-key", "reused-key"]);
    expect(await deployCommand(input.args, run.io)).toBe(1);
    expect(run.err.join("\n")).toContain("may already be applied");
    expect(run.err.join("\n")).toContain("omega deploy env list");
  });

  it("names the key to retry with when the change got no answer (network error)", async () => {
    const requests = stub();
    const answered = vi.mocked(globalThis.fetch).getMockImplementation()!;
    vi.mocked(globalThis.fetch).mockImplementation(async (input, init) => {
      if (init?.method === "POST") { requests.push({ url: new URL(String(input)), init }); throw new TypeError("fetch failed"); }
      return answered(input, init);
    });
    const run = capture(), input = await remote("set", [`ALPHA=${VALUE}`, "--yes"]);
    expect(await deployCommand(input.args, run.io)).toBe(1);
    const key = new Headers(posts(requests)[0]!.init?.headers).get("idempotency-key");
    expect(key).toMatch(/^omega-env-[0-9a-f-]{36}$/);
    expect(run.err.join("\n")).toContain(`--idempotency-key ${key}`);
    expect(run.err.join("\n")).toContain("omega deploy env list");
    expect(printed(run)).not.toContain(VALUE);
  });

  it("names no key to retry with when a read before the change got no answer: nothing was sent", async () => {
    const requests = stub();
    const answered = vi.mocked(globalThis.fetch).getMockImplementation()!;
    vi.mocked(globalThis.fetch).mockImplementation(async (input, init) => {
      if (new URL(String(input)).pathname.endsWith(`/deployments/${ID}`)) throw new TypeError("fetch failed");
      return answered(input, init);
    });
    const run = capture(), input = await remote("set", ["ALPHA=1", "--yes"]);
    expect(await deployCommand(input.args, run.io)).toBe(1);
    expect(posts(requests)).toHaveLength(0);
    expect(run.err.join("\n")).not.toContain("--idempotency-key");
    expect(run.err.join("\n")).not.toContain("may or may not");
  });

  it("does not mask names or numbers in the success output when a value equals one", async () => {
    stub();
    const run = capture(), input = await remote("set", ["ALPHA=sample", "BETA=ALPHA", "--yes"]);
    expect(await deployCommand(input.args, run.io)).toBe(0);
    expect(run.out.join("\n")).toContain("Changed the settings of sample");
    expect(run.out.join("\n")).toMatch(/Set\s+ALPHA, BETA/);
    expect(run.out.join("\n")).not.toContain("[redacted]");
  });

  it("masks a value the control plane echoes in a refusal's decoded text", async () => {
    const requests = stub({ status: 403, body: { error: { code: "role_forbidden", message: `forbidden for ${VALUE}` } } });
    const run = capture(), input = await remote("set", [`ALPHA=${VALUE}`, "--yes"]);
    expect(await deployCommand(input.args, run.io)).toBe(1);
    expect(posts(requests)).toHaveLength(1);
    expect(run.err.join("\n")).toContain("HTTP 403");
    expect(printed(run)).not.toContain(VALUE);
    expect(printed(run)).not.toContain(input.token);
  });
});
