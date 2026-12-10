import { describe, expect, it, vi } from "vitest";
import { StudioClient, StudioClientError, type StudioClientOptions } from "./client.js";
import { STUDIO_EVALUATOR_ERROR_CODES } from "../evaluator-registry.js";

const request = { name: "answer-check", judge: { kind: "output.contains", params: { text: "hello" } } } as const;
const version = { ...request, version: 1, createdAt: "2026-11-16T12:00:00.000Z" };
const response = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
function setup() {
  const fetch = vi.fn<NonNullable<StudioClientOptions["fetch"]>>(async () => response(version));
  const client = new StudioClient({ baseUrl: "https://studio.invalid/", token: "fixture", fetch });
  return { client, fetch };
}

describe("StudioClient evaluator registry", () => {
  it("uses the exact collection and version routes with parsed responses", async () => {
    const { client, fetch } = setup();
    expect(await client.evaluators.create(request)).toEqual(version);
    expect(fetch).toHaveBeenLastCalledWith("https://studio.invalid/studio/v1/evaluators", expect.objectContaining({ method: "POST" }));
    expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body))).toEqual(request);
    fetch.mockResolvedValueOnce(response({ evaluators: [version], total: 7 }));
    expect(await client.evaluators.list({ limit: 2, offset: 3 })).toEqual({ evaluators: [version], total: 7 });
    expect(fetch).toHaveBeenLastCalledWith("https://studio.invalid/studio/v1/evaluators?limit=2&offset=3", expect.objectContaining({ method: "GET" }));
    expect(await client.evaluators.get("answer-check")).toEqual(version);
    expect(fetch).toHaveBeenLastCalledWith("https://studio.invalid/studio/v1/evaluators/answer-check", expect.objectContaining({ method: "GET" }));
    expect(await client.evaluators.getVersion("answer-check", 1)).toEqual(version);
    expect(fetch).toHaveBeenLastCalledWith("https://studio.invalid/studio/v1/evaluators/answer-check/versions/1", expect.objectContaining({ method: "GET" }));
    const deleted = { protocol: 1, evaluator: "answer-check", versions: 1 };
    fetch.mockResolvedValueOnce(response(deleted));
    expect(await client.evaluators.remove("answer-check")).toEqual(deleted);
    expect(fetch).toHaveBeenLastCalledWith("https://studio.invalid/studio/v1/evaluators/answer-check", expect.objectContaining({ method: "DELETE" }));
  });

  it("encodes each name segment for get, getVersion and remove", async () => {
    const { client, fetch } = setup();
    const name = "a/b ?#%é", segment = encodeURIComponent(name);
    await client.evaluators.get(name);
    expect(fetch).toHaveBeenLastCalledWith(`https://studio.invalid/studio/v1/evaluators/${segment}`, expect.objectContaining({ method: "GET" }));
    await client.evaluators.getVersion(name, 2);
    expect(fetch).toHaveBeenLastCalledWith(`https://studio.invalid/studio/v1/evaluators/${segment}/versions/2`, expect.objectContaining({ method: "GET" }));
    fetch.mockResolvedValueOnce(response({ protocol: 1, evaluator: "answer-check", versions: 2 }));
    await client.evaluators.remove(name);
    expect(fetch).toHaveBeenLastCalledWith(`https://studio.invalid/studio/v1/evaluators/${segment}`, expect.objectContaining({ method: "DELETE" }));
  });

  it("rejects invalid versions before fetch instead of coercing them into a path", async () => {
    const { client, fetch } = setup();
    for (const value of [0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, "1", "1/other", null, undefined]) {
      await expect(client.evaluators.getVersion("check", value as number)).rejects.toMatchObject({ code: "invalid_evaluator" });
    }
    expect(fetch).not.toHaveBeenCalled();
    await client.evaluators.getVersion("check", Number.MAX_SAFE_INTEGER);
    expect(fetch).toHaveBeenLastCalledWith(`https://studio.invalid/studio/v1/evaluators/check/versions/${Number.MAX_SAFE_INTEGER}`, expect.anything());
  });

  it("reads pagination from own options and handles defaults and offset zero", async () => {
    const { client, fetch } = setup();
    fetch.mockImplementation(async () => response({ evaluators: [], total: 0 }));
    await client.evaluators.list();
    expect(fetch).toHaveBeenLastCalledWith("https://studio.invalid/studio/v1/evaluators", expect.anything());
    await client.evaluators.list({ offset: 0 });
    expect(fetch).toHaveBeenLastCalledWith("https://studio.invalid/studio/v1/evaluators?offset=0", expect.anything());
    await client.evaluators.list(Object.create({ limit: 5, offset: 7 }));
    expect(fetch).toHaveBeenLastCalledWith("https://studio.invalid/studio/v1/evaluators", expect.anything());
    fetch.mockClear();
    for (const options of [{ limit: 0 }, { limit: Infinity }, { limit: 1.5 }, { offset: -1 }, { offset: Number.MAX_SAFE_INTEGER + 1 }]) {
      await expect(client.evaluators.list(options)).rejects.toMatchObject({ code: "invalid_evaluator" });
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it("validates create input before sending it", async () => {
    const { client, fetch } = setup();
    await expect(client.evaluators.create({ ...request, name: "check\n" })).rejects.toMatchObject({ code: "invalid_evaluator" });
    await expect(client.evaluators.create({ ...request, judge: { kind: "output.contains", params: { text: "é".repeat(32768) } } }))
      .rejects.toMatchObject({ code: "payload_too_large" });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("refuses malformed successful responses on every response-bearing method", async () => {
    const { client, fetch } = setup();
    fetch.mockImplementation(async () => response({ ...version, version: 0 }));
    await expect(client.evaluators.create(request)).rejects.toMatchObject({ code: "invalid_evaluator" });
    await expect(client.evaluators.get("answer-check")).rejects.toMatchObject({ code: "invalid_evaluator" });
    await expect(client.evaluators.getVersion("answer-check", 1)).rejects.toMatchObject({ code: "invalid_evaluator" });
    fetch.mockResolvedValueOnce(response({ evaluators: [], total: -1 }));
    await expect(client.evaluators.list()).rejects.toMatchObject({ code: "invalid_evaluator" });
  });

  it("parses delete results and refuses malformed successful deletion bodies", async () => {
    const { client, fetch } = setup();
    const deleted = { protocol: 1, evaluator: "answer-check", versions: 2 };
    for (const value of [{ ...deleted, versions: 0 }, { ...deleted, versions: "2" },
      { ...deleted, protocol: 2 }, { ...deleted, extra: true }, version, null]) {
      fetch.mockResolvedValueOnce(response(value));
      await expect(client.evaluators.remove("answer-check")).rejects.toMatchObject({ code: "invalid_evaluator" });
    }
    fetch.mockResolvedValueOnce(response(deleted));
    expect(await client.evaluators.remove("answer-check")).toEqual(deleted);
    fetch.mockResolvedValueOnce(response({ error: { code: "evaluator_not_found", message: "No evaluator" } }, 404));
    await expect(client.evaluators.remove("answer-check")).rejects.toMatchObject({ status: 404, code: "evaluator_not_found" });
  });

  it.each(STUDIO_EVALUATOR_ERROR_CODES)("preserves the server's %s code verbatim", async (code) => {
    const { client, fetch } = setup();
    const status = code === "payload_too_large" ? 413 : code === "invalid_evaluator" ? 400 : 404;
    fetch.mockImplementation(async () => response({ error: { code, message: `refused: ${code}` } }, status));
    await expect(client.evaluators.get("answer-check")).rejects.toBeInstanceOf(StudioClientError);
    await expect(client.evaluators.get("answer-check")).rejects.toMatchObject({ status, code, message: `refused: ${code}` });
    if (code === "version_not_found") await expect(client.evaluators.getVersion("answer-check", 7)).rejects.toMatchObject({ status: 404, code });
  });
});
