import { describe, expect, it } from "vitest";
import {
  parseStudioRunShare, parseStudioRunShareCreated, parseStudioRunShareList, parseStudioRunShareListQuery, parseStudioRunShareQuery, parseStudioRunShareRequest,
  parseStudioRunShareRevoked, parseStudioRunShareStatus, STUDIO_OPERATIONS, STUDIO_RUN_SHARE_LIMITS, STUDIO_RUN_SHARE_PROTOCOL, studioOpenApiDocument
} from "./index.js";

const base = { id: "share_1", runId: "run_1", expiresAt: "2026-12-20T00:00:00.000Z", createdAt: "2026-11-20T00:00:00.000Z", actor: "user:alice" };
const TOKEN = "A".repeat(43);

describe("studio-run-share/1 contract", () => {
  it("names the protocol and the bounds", () => {
    expect(STUDIO_RUN_SHARE_PROTOCOL).toBe("studio-run-share/1");
    expect(STUDIO_RUN_SHARE_LIMITS).toMatchObject({ minDays: 1, maxDays: 90, defaultDays: 30, page: 200, defaultPage: 50 });
  });
  it("accepts expiresInDays 1 to 90 and refuses everything else", () => {
    expect(parseStudioRunShareRequest({})).toEqual({});
    expect(parseStudioRunShareRequest({ expiresInDays: 1 })).toEqual({ expiresInDays: 1 });
    expect(parseStudioRunShareRequest({ expiresInDays: 90 })).toEqual({ expiresInDays: 90 });
    for (const body of [{ expiresInDays: 0 }, { expiresInDays: 91 }, { expiresInDays: 1.5 }, { expiresInDays: "7" }, { expiresInDays: null }, { extra: 1 }, [], null]) {
      expect(() => parseStudioRunShareRequest(body)).toThrow(expect.objectContaining({ code: "invalid_request", status: 400 }));
    }
  });
  it("reads rotate and paging from the query", () => {
    expect(parseStudioRunShareQuery(new URLSearchParams())).toEqual({ rotate: false });
    expect(parseStudioRunShareQuery(new URLSearchParams("rotate=true"))).toEqual({ rotate: true });
    expect(() => parseStudioRunShareQuery(new URLSearchParams("rotate=yes"))).toThrow(expect.objectContaining({ code: "invalid_request" }));
    expect(parseStudioRunShareListQuery(new URLSearchParams())).toEqual({ limit: 50 });
    expect(parseStudioRunShareListQuery(new URLSearchParams("limit=200&cursor=abc"))).toEqual({ limit: 200, cursor: "abc" });
    for (const query of ["limit=0", "limit=201", "limit=x", "cursor=", "limit=1&limit=2"]) {
      expect(() => parseStudioRunShareListQuery(new URLSearchParams(query))).toThrow(expect.objectContaining({ code: "invalid_request" }));
    }
  });
  it("parses the create answer with a token and url, and every other answer without them", () => {
    const created = { protocol: STUDIO_RUN_SHARE_PROTOCOL, share: { ...base, url: `https://studio.example/share/${TOKEN}`, token: TOKEN } };
    expect(parseStudioRunShareCreated(created)).toEqual(created);
    expect(() => parseStudioRunShareCreated({ ...created, share: { ...base, url: "x" } })).toThrow();
    const view = { ...base, url: null };
    expect(parseStudioRunShare(view)).toEqual(view);
    expect(() => parseStudioRunShare({ ...view, token: TOKEN })).toThrow();
    expect(() => parseStudioRunShare({ ...view, url: "https://x/share/y" })).toThrow();
    expect(parseStudioRunShareStatus({ protocol: STUDIO_RUN_SHARE_PROTOCOL, share: null }).share).toBeNull();
    expect(parseStudioRunShareStatus({ protocol: STUDIO_RUN_SHARE_PROTOCOL, share: view }).share).toEqual(view);
    expect(parseStudioRunShareList({ protocol: STUDIO_RUN_SHARE_PROTOCOL, items: [view], nextCursor: null }).items).toEqual([view]);
    expect(parseStudioRunShareRevoked({ protocol: STUDIO_RUN_SHARE_PROTOCOL, runId: "run_1", revoked: true }).revoked).toBe(true);
    expect(() => parseStudioRunShareRevoked({ protocol: STUDIO_RUN_SHARE_PROTOCOL, runId: "run_1", revoked: false })).toThrow();
  });
  it("parses the answer to an idempotent replay, which has no token and no url", () => {
    const replay = { protocol: STUDIO_RUN_SHARE_PROTOCOL, share: { ...base, url: null, token: null } };
    expect(parseStudioRunShareCreated(replay)).toEqual(replay);
    const first = { protocol: STUDIO_RUN_SHARE_PROTOCOL, share: { ...base, url: `https://studio.example/share/${TOKEN}`, token: TOKEN } };
    expect(parseStudioRunShareCreated(first)).toEqual(first);
  });
  it("refuses a create answer with only one of the token and the url null", () => {
    const url = `https://studio.example/share/${TOKEN}`;
    expect(() => parseStudioRunShareCreated({ protocol: STUDIO_RUN_SHARE_PROTOCOL, share: { ...base, url, token: null } })).toThrow();
    expect(() => parseStudioRunShareCreated({ protocol: STUDIO_RUN_SHARE_PROTOCOL, share: { ...base, url: null, token: TOKEN } })).toThrow();
  });
  it("declares the five operations, the public read with no token or origin guard responses", () => {
    const byId = Object.fromEntries(STUDIO_OPERATIONS.map((operation) => [operation.operationId, operation]));
    expect(["shareRun", "getRunShare", "listRunShares", "unshareRun", "readSharedRun"].map((id) => `${byId[id]?.method} ${byId[id]?.path}`)).toEqual([
      "post /studio/v1/runs/{runId}/share", "get /studio/v1/runs/{runId}/share", "get /studio/v1/runs/{runId}/shares",
      "delete /studio/v1/runs/{runId}/share", "get /studio/v1/shared/{token}"
    ]);
    expect(Object.keys(byId.shareRun!.responses)).toEqual(expect.arrayContaining(["201", "400", "404", "409", "422"]));
    expect(Object.keys(byId.readSharedRun!.responses).sort()).toEqual(["200", "404", "429"]);
    const document = studioOpenApiDocument();
    expect(Object.keys(document.components.schemas)).toEqual(expect.arrayContaining(["StudioRunShareCreated", "StudioRunShareStatus", "StudioRunShareList", "StudioRunShareRevoked", "StudioSharedRun"]));
  });
});
