import { describe, expect, it } from "vitest";
import * as sdk from "../index.js";
import { connect, RemoteAgentError } from "./index.js";

const BASE = "https://agent.example/team";
const ROOT = "/team/studio/v1";
const TOKEN = "synthetic+loopback/token";
const PROTOCOL = "studio-prompt/1";

const version = (number: number, template = "Hello {{name}}, welcome to {{place}}.", extra: Record<string, unknown> = {}) => ({
  id: `pv_${number}`, promptId: "greeting", version: number, fingerprint: `fp${number}`, name: "greeting", role: "template", template, tags: [],
  createdAt: "2026-11-20T00:00:00.000Z",
  variables: [{ name: "name", type: "string", required: true }, { name: "place", type: "string", required: false, defaultValue: "Omega" }], ...extra
});
const [V1, V2, V3] = [version(1), version(2), version(3)];
const LIST = { protocol: PROTOCOL, items: [{ promptId: "greeting", name: "greeting", latestVersion: 3, latestVersionId: "pv_3", tags: { prod: "pv_2" }, updatedAt: "2026-11-20T00:00:00.000Z" }], nextCursor: null };
const versions = (items: unknown[], nextCursor: string | null = null) => ({ protocol: PROTOCOL, items, nextCursor });
const answer = (item: unknown, created?: boolean) => ({ protocol: PROTOCOL, version: item, ...(created === undefined ? {} : { created }) });

// Structural surface, so the contracts run before the namespace exists.
interface Prompt { id: string; version: number; template: string; created?: boolean; compile(values?: Record<string, unknown>): string }
interface Prompts {
  list(options?: unknown): Promise<unknown>;
  get(promptId: unknown, options?: unknown): Promise<Prompt>;
  pull(promptId: unknown, options?: unknown): Promise<Prompt>;
  push(promptId: unknown, template: unknown, options?: unknown): Promise<Prompt>;
  create(promptId: unknown, template: unknown, options?: unknown): Promise<Prompt>;
  versions(promptId: unknown, options?: unknown): Promise<unknown>;
  tags(promptId: unknown, options?: unknown): Promise<unknown>;
  tag(promptId: unknown, tag: unknown, versionId: unknown, options?: unknown): Promise<unknown>;
  untag(promptId: unknown, tag: unknown, options?: unknown): Promise<unknown>;
}

function recorder(replies: Array<{ value: unknown; status?: number }>) {
  const calls: { url: string; method: string; headers: Headers; body: unknown }[] = [];
  const queue = [...replies];
  const client = connect(BASE, { token: TOKEN, fetch: async (url, init) => {
    calls.push({ url: new URL(url).pathname + new URL(url).search, method: init?.method ?? "GET", headers: new Headers(init?.headers),
      body: typeof init?.body === "string" ? JSON.parse(init.body) as unknown : undefined });
    const next = queue.shift() ?? { value: {} };
    return new Response(JSON.stringify(next.value), { status: next.status ?? 200, headers: { "content-type": "application/json" } });
  } });
  return { calls, prompts: (client as unknown as { prompts: Prompts }).prompts };
}
const reply = (value: unknown, status = 200) => [{ value, status }];

describe("prompts client", () => {
  it("list sends one GET with its filters and returns the page", async () => {
    const { calls, prompts } = recorder(reply(LIST));
    expect(await prompts.list({ tag: "prod", limit: 5 })).toEqual(LIST);
    expect(calls).toHaveLength(1);
    expect([calls[0]!.method, calls[0]!.url]).toEqual(["GET", `${ROOT}/prompts?limit=5&tag=prod`]);
    expect(calls[0]!.headers.get("authorization")).toBe(`Bearer ${TOKEN}`);
  });

  it("get without a pin reads the newest version and returns a prompt that compiles", async () => {
    const { calls, prompts } = recorder(reply(versions([V3, V2])));
    const prompt = await prompts.get("greeting");
    expect(calls.map((call) => call.url)).toEqual([`${ROOT}/prompts/greeting/versions?limit=1`]);
    expect([prompt.version, prompt.template]).toEqual([3, V3.template]);
    expect(prompt.compile({ name: "Ada" })).toBe("Hello Ada, welcome to Omega.");
    expect(JSON.parse(JSON.stringify(prompt))).toEqual(V3);
  });

  it("get pinned by version id, by tag and by number", async () => {
    let r = recorder(reply(answer(V2)));
    expect((await r.prompts.get("greeting", { version: "pv_2" })).id).toBe("pv_2");
    expect(r.calls[0]!.url).toBe(`${ROOT}/prompts/greeting/versions/pv_2`);
    r = recorder(reply(answer(V2)));
    await r.prompts.get("greeting", { tag: "prod" });
    expect(r.calls[0]!.url).toBe(`${ROOT}/prompts/greeting/tags/prod`);
    r = recorder([{ value: versions([V3, V2], "c1") }, { value: versions([V1]) }]);
    expect((await r.prompts.get("greeting", { version: 1 })).id).toBe("pv_1");
    expect(r.calls.map((call) => call.url)).toEqual([`${ROOT}/prompts/greeting/versions?limit=200`, `${ROOT}/prompts/greeting/versions?limit=200&cursor=c1`]);
  });

  it("a version number nobody wrote is a not-found error that names it", async () => {
    const { prompts } = recorder(reply(versions([V3, V2])));
    const error = await prompts.get("greeting", { version: 9 }).catch((caught: unknown) => caught) as RemoteAgentError;
    expect(error).toBeInstanceOf(RemoteAgentError);
    expect([error.status, error.code]).toEqual([404, "version_not_found"]);
    expect(error.message).toContain("9");
    expect(error.message).toContain("greeting");
  });

  it("pull is get, and a prompt with no versions is a not-found error", async () => {
    const r = recorder(reply(answer(V2)));
    await r.prompts.pull("greeting", { tag: "prod" });
    expect(r.calls[0]!.url).toBe(`${ROOT}/prompts/greeting/tags/prod`);
    const empty = recorder(reply(versions([])));
    await expect(empty.prompts.get("greeting")).rejects.toMatchObject({ status: 404, code: "prompt_not_found" });
  });

  it("refuses pin conflicts and bad ids before sending anything", async () => {
    const { calls, prompts } = recorder([]);
    await expect(prompts.get("greeting", { version: "pv_1", tag: "prod" })).rejects.toMatchObject({ code: "invalid_request" });
    for (const version of [0, true, 1.5, -1]) await expect(prompts.get("greeting", { version })).rejects.toMatchObject({ code: "invalid_request" });
    for (const bad of [undefined, null, "", 1, ".", "..", "a\ud800", "x".repeat(201)]) {
      await expect(prompts.get(bad)).rejects.toMatchObject({ code: "invalid_request" });
      await expect(prompts.push(bad, "t")).rejects.toMatchObject({ code: "invalid_request" });
    }
    await expect(prompts.get("greeting", { tag: "Bad Tag" })).rejects.toMatchObject({ code: "invalid_request" });
    expect(calls).toEqual([]);
  });

  it("push reads the newest version, sends the next one on top of it and finds the variables in the template", async () => {
    const template = "Hi {{ name }}, {{name}} and {{city}}";
    const { calls, prompts } = recorder([{ value: versions([V3, V2]) }, { value: answer(version(4, template), true), status: 201 }]);
    const prompt = await prompts.push("greeting", template, { tags: ["draft"] });
    expect(calls.map((call) => [call.method, call.url])).toEqual([["GET", `${ROOT}/prompts/greeting/versions?limit=1`], ["POST", `${ROOT}/prompts/greeting/versions`]]);
    expect(calls[1]!.body).toEqual({ name: "greeting", role: "template", template, tags: ["draft"], previousVersionId: "pv_3",
      variables: [{ name: "name", type: "string", required: true }, { name: "city", type: "string", required: true }] });
    expect(calls[1]!.headers.get("content-type")).toBe("application/json");
    expect(prompt.created).toBe(true);
  });

  it("a push that loses a race to a newer version says to pull, re-apply and push again, naming the newest version", async () => {
    const conflict = { error: { code: "version_conflict", message: "previousVersionId is not the latest version of this prompt; nothing was written.", details: { latestVersionId: "pv_9" } } };
    const { prompts } = recorder([{ value: versions([V3]) }, { value: conflict, status: 409 }]);
    const failure = await prompts.push("greeting", "Hello {{name}}").then(() => undefined, (error: unknown) => error);
    expect(failure).toBeInstanceOf(RemoteAgentError);
    expect(failure).toMatchObject({ status: 409, code: "version_conflict", details: { latestVersionId: "pv_9" } });
    const message = (failure as Error).message;
    expect(message).toContain("pv_9");
    expect(message).toMatch(/prompts\.get\(\)/);
    expect(message).toMatch(/push again/);
    expect(message).not.toContain(TOKEN);
  });

  it("a variable name is ASCII letters, digits and underscores, so a non-ASCII placeholder stays text", async () => {
    const plain = version(1, "Hi {{café}} and {{name}}", { variables: [] });
    const { prompts } = recorder(reply(versions([plain])));
    const prompt = await prompts.get("greeting");
    expect(prompt.compile({ name: "Ada" })).toBe("Hi {{café}} and Ada");
  });

  it("a template of only whitespace is refused before any request", async () => {
    const { calls, prompts } = recorder([]);
    for (const blank of ["   ", "\n\t "]) await expect(prompts.push("greeting", blank)).rejects.toMatchObject({ code: "invalid_request" });
    expect(calls).toEqual([]);
  });

  it("a placeholder's padding is the same whitespace in both clients: a plain space, a tab and a no-break space", async () => {
    const padded = version(1, "A{{ name }}B{{\tname\t}}C{{\u00a0name\u00a0}}D", { variables: [] });
    const { prompts } = recorder(reply(versions([padded])));
    const prompt = await prompts.get("greeting");
    expect(prompt.compile({ name: "x" })).toBe("AxBxCxD");
  });

  it("a blank template is one the server refuses as blank: a byte order mark is blank, a file separator or a next-line character is not", async () => {
    const { calls, prompts } = recorder([]);
    for (const blank of ["\ufeff", "\u00a0\u3000", " \u2028 "]) {
      await expect(prompts.push("greeting", blank)).rejects.toMatchObject({ code: "invalid_request" });
    }
    expect(calls).toEqual([]);
    for (const kept of ["\u001c", "\u0085"]) {
      const sent = recorder(reply(answer(V1, true)));
      await sent.prompts.push("greeting", kept, { previousVersionId: null });
      expect(sent.calls).toHaveLength(1);
      expect(sent.calls[0]!.body).toMatchObject({ template: kept });
    }
  });

  it("push of a prompt that does not exist yet sends the first version without a previous one", async () => {
    const missing = { error: { code: "prompt_not_found", message: "No prompt has this id." } };
    const { calls, prompts } = recorder([{ value: missing, status: 404 }, { value: answer(V1, true), status: 201 }]);
    await prompts.push("greeting", "Hello {{name}}");
    expect(calls).toHaveLength(2);
    expect(calls[1]!.body).not.toHaveProperty("previousVersionId");
    const other = recorder([{ value: { error: { code: "forbidden", message: "no" } }, status: 403 }]);
    await expect(other.prompts.push("greeting", "x")).rejects.toMatchObject({ status: 403, code: "forbidden" });
    expect(other.calls).toHaveLength(1);
  });

  it("push passes the given fields through without a read, and create is push", async () => {
    const given = { name: "Greeting", role: "system", model: "m", label: "v2", previousVersionId: "pv_3", metadata: { a: 1 },
      variables: [{ name: "who", type: "string", required: false, defaultValue: "x" }] };
    const { calls, prompts } = recorder(reply(answer(V1, false)));
    await prompts.create("greeting", "Hi {{who}}", given);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.body).toEqual({ ...given, template: "Hi {{who}}" });
    const first = recorder(reply(answer(V1, true)));
    await first.prompts.push("greeting", "Hi", { previousVersionId: null });
    expect(first.calls).toHaveLength(1);
    expect(first.calls[0]!.body).toMatchObject({ previousVersionId: null });
  });

  it("tag moves a pointer, untag removes it, and versions lists the history", async () => {
    const set = { protocol: PROTOCOL, promptId: "greeting", tag: "prod", versionId: "pv_3" };
    let r = recorder(reply(set));
    expect(await r.prompts.tag("greeting", "prod", "pv_3")).toEqual(set);
    expect([r.calls[0]!.method, r.calls[0]!.url, r.calls[0]!.body]).toEqual(["PUT", `${ROOT}/prompts/greeting/tags/prod`, { versionId: "pv_3" }]);
    const gone = { protocol: PROTOCOL, promptId: "greeting", tag: "prod", deleted: true };
    r = recorder(reply(gone));
    expect(await r.prompts.untag("greeting", "prod")).toEqual(gone);
    expect([r.calls[0]!.method, r.calls[0]!.url, r.calls[0]!.body]).toEqual(["DELETE", `${ROOT}/prompts/greeting/tags/prod`, undefined]);
    const page = versions([V3, V2]);
    r = recorder(reply(page));
    expect(await r.prompts.versions("greeting", { limit: 2 })).toEqual(page);
    expect(r.calls[0]!.url).toBe(`${ROOT}/prompts/greeting/versions?limit=2`);
  });

  it("tags preserves the server order and pointer fields", async () => {
    const payload = { protocol: PROTOCOL, promptId: "greeting", tags: [
      { tag: "beta", versionId: "pv_2", updatedAt: "2026-11-20T00:00:01.000Z" },
      { tag: "prod", versionId: "pv_1", updatedAt: "2026-11-20T00:00:00.000Z" }
    ] };
    const { calls, prompts } = recorder(reply(payload));
    expect(await prompts.tags("greeting")).toEqual(payload);
    expect(calls).toMatchObject([{ method: "GET", url: `${ROOT}/prompts/greeting/tags`, body: undefined }]);
  });

  it("tags returns an empty list for a prompt without tags", async () => {
    const payload = { protocol: PROTOCOL, promptId: "untagged", tags: [] };
    const { calls, prompts } = recorder(reply(payload));
    expect(await prompts.tags("untagged")).toEqual(payload);
    expect(calls).toMatchObject([{ method: "GET", url: `${ROOT}/prompts/untagged/tags` }]);
  });

  it("tags surfaces the 404 and the server text for an unknown prompt", async () => {
    const { prompts } = recorder(reply({ error: { code: "prompt_not_found", message: "No prompt has this id." } }, 404));
    const request = prompts.tags("missing");
    await expect(request).rejects.toBeInstanceOf(RemoteAgentError);
    await expect(request).rejects.toMatchObject({ status: 404, code: "prompt_not_found",
      message: "GET /studio/v1/prompts/missing/tags was refused with 404 prompt_not_found: No prompt has this id." });
  });

  it("tags encodes the prompt id as one path segment", async () => {
    const promptId = "team/a? b";
    const payload = { protocol: PROTOCOL, promptId, tags: [] };
    const { calls, prompts } = recorder(reply(payload));
    expect(await prompts.tags(promptId)).toEqual(payload);
    expect(calls).toMatchObject([{ method: "GET", url: `${ROOT}/prompts/team%2Fa%3F%20b/tags` }]);
  });

  it("compile fills variables, applies defaults and coerces by type", async () => {
    const item = version(1, "{{name}} is {{age}} ({{ok}}) {{data}}", { variables: [
      { name: "name", type: "string", required: true }, { name: "age", type: "number", required: true },
      { name: "ok", type: "boolean", required: false, defaultValue: true }, { name: "data", type: "json", required: false }] });
    const { prompts } = recorder(reply(answer(item)));
    const prompt = await prompts.get("greeting", { version: "pv_1" });
    expect(prompt.compile({ name: "Ada", age: "36", data: { b: 1, a: 2 } })).toBe('Ada is 36 (true) {"a":2,"b":1}');
    expect(prompt.compile({ name: "Ada", age: 36, ok: "false" })).toBe("Ada is 36 (false) ");
  });

  it("compile names every missing required variable and refuses a value of the wrong type", () => {
    const { compilePrompt, PromptCompileError } = sdk;
    const caught = (run: () => unknown) => { try { run(); } catch (error) { return error as InstanceType<typeof PromptCompileError>; } return undefined; };
    const missing = caught(() => compilePrompt(version(1) as never, {}));
    expect(missing).toBeInstanceOf(PromptCompileError);
    expect(missing!.missing).toEqual(["name"]);
    expect(missing!.message).toContain("name");
    const two = caught(() => compilePrompt(version(1, "{{a}} {{b}}", { variables: [{ name: "a", type: "string", required: true }, { name: "b", type: "string", required: true }] }) as never, {}));
    expect(two!.missing).toEqual(["a", "b"]);
    expect(caught(() => compilePrompt(version(1, "{{n}}", { variables: [{ name: "n", type: "number", required: true }] }) as never, { n: "x" }))).toBeInstanceOf(PromptCompileError);
    // A placeholder the version does not declare is required.
    expect(caught(() => compilePrompt(version(1, "{{ghost}}", { variables: [] }) as never, {}))!.missing).toEqual(["ghost"]);
    expect(compilePrompt(version(1, "{{ghost}}", { variables: [] }) as never, { ghost: "boo" })).toBe("boo");
  });

  it("a refused request names the request, the status and code, then the server's text, as the Python client does", async () => {
    const secret = "The template contains an OpenAI API key marker (sk-\u2026); remove it and push again. Nothing was written.";
    const cases: Array<[(p: Prompts) => Promise<unknown>, string, string, number, string, string | undefined]> = [
      [(p) => p.get("greeting", { tag: "prod" }), "GET", "/studio/v1/prompts/greeting/tags/prod", 404, "version_not_found", "No version has this tag."],
      [(p) => p.get("greeting", { version: "pv_9" }), "GET", "/studio/v1/prompts/greeting/versions/pv_9", 404, "version_not_found", "No such version."],
      [(p) => p.versions("greeting"), "GET", "/studio/v1/prompts/greeting/versions", 403, "forbidden", "This token may not read prompts."],
      [(p) => p.push("greeting", "x", { previousVersionId: "pv_3" }), "POST", "/studio/v1/prompts/greeting/versions", 422, "secret_in_prompt", secret],
      [(p) => p.untag("greeting", "prod"), "DELETE", "/studio/v1/prompts/greeting/tags/prod", 404, "prompt_not_found", "No prompt has this id."],
      [(p) => p.tag("greeting", "prod", "pv_1"), "PUT", "/studio/v1/prompts/greeting/tags/prod", 404, "prompt_not_found", undefined]
    ];
    for (const [operation, method, path, status, code, said] of cases) {
      const { prompts } = recorder(reply({ error: said === undefined ? { code } : { code, message: said } }, status));
      const error = await operation(prompts).catch((caught: unknown) => caught) as RemoteAgentError;
      expect([error.status, error.code]).toEqual([status, code]);
      expect(error.message).toBe(`${method} ${path} was refused with ${status} ${code}${said === undefined ? "." : `: ${said}`}`);
    }
  });

  it("maps 401, 403 and 404 to the typed error with the server's code and no token bytes", async () => {
    const operations: Array<(p: Prompts) => Promise<unknown>> = [
      (p) => p.list(), (p) => p.get("greeting"), (p) => p.push("greeting", "x"), (p) => p.tag("greeting", "prod", "pv_1"), (p) => p.untag("greeting", "prod")
    ];
    for (const [index, operation] of operations.entries()) {
      for (const [status, code] of [[401, "unauthorized"], [403, "forbidden"], [404, "prompt_not_found"]] as const) {
        const refusal = { value: { error: { code, message: `Refused ${TOKEN}` } }, status };
        const { calls, prompts } = recorder([refusal, refusal, { value: LIST }]);
        const error = await operation(prompts).catch((caught: unknown) => caught) as RemoteAgentError;
        expect(error).toBeInstanceOf(RemoteAgentError);
        expect([error.status, error.code]).toEqual([status, code]);
        expect(`${error.message}\n${JSON.stringify(error.details ?? {})}\n${error.stack}`).not.toContain(TOKEN);
        // A push that finds no prompt to build on goes on to write the first version, and that write is the refused call.
        expect(calls).toHaveLength(index === 2 && status === 404 ? 2 : 1);
      }
    }
  });
});
