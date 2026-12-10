// The local deployments read API in the protocol: three GET operations (omega serve), their component schemas, the strict
// parsers the typed client uses, and the committed OpenAPI document that carries them.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  parseStudioLocalDeploymentDetail, parseStudioLocalDeploymentEventPage, parseStudioLocalDeployments, STUDIO_COMPONENT_SCHEMAS,
  STUDIO_LOCAL_DEPLOYMENT_SOURCES, STUDIO_LOCAL_DEPLOYMENT_STATUSES, STUDIO_OPERATIONS, studioLocalDeploymentDetailOf, studioLocalDeploymentEventPageOf,
  studioOpenApiDocument
} from "./index.js";

const ITEM = { name: "alpha", source: "local-docker", status: "live", url: "http://127.0.0.1:18761", currentRevision: 2, updatedAt: "2026-11-29T10:00:00.000Z", project: "fixture" };
const DETAIL = { ...ITEM, revisions: [{ id: 2, createdAt: "2026-11-29T10:00:00.000Z", status: "live", image: "omega-deploy-alpha:r2" }, { id: 1, createdAt: "2026-11-29T09:00:00.000Z", status: "replaced" }] };
const PAGE = { events: [{ at: "2026-11-29T10:00:00.000Z", kind: "deployment.revision_live", message: "Revision 2 went live after revision 1." }], total: 3, nextOffset: 1 };
const OPERATIONS = [
  ["listLocalDeployments", "/studio/v1/deployments"],
  ["getLocalDeployment", "/studio/v1/deployments/{name}"],
  ["listLocalDeploymentEvents", "/studio/v1/deployments/{name}/events"]
] as const;

type Document = { paths: Record<string, Record<string, { operationId: string; parameters?: { name: string; in: string; schema: Record<string, unknown> }[]; responses: Record<string, { content?: { "application/json": { schema: { $ref?: string } } } }>; "x-omega-serve-only"?: boolean }>>; components: { schemas: Record<string, { required?: string[]; properties?: Record<string, Record<string, unknown>>; additionalProperties?: boolean; type?: string; items?: { $ref: string } }> } };

describe("local deployments in the Studio protocol", () => {
  it("declares three read-only serve operations with the token pair, 404 for a name and the list's source filter", () => {
    for (const [operationId, path] of OPERATIONS) {
      const operation = STUDIO_OPERATIONS.find((item) => item.operationId === operationId);
      expect(operation, operationId).toMatchObject({ method: "get", path, serveOnly: true });
      expect(Object.keys(operation!.responses).sort(), operationId).toEqual(operationId === "listLocalDeployments" ? ["200", "400", "401", "403"] : ["200", "400", "401", "403", "404"].filter((status) => status !== "400" || operationId === "listLocalDeploymentEvents"));
    }
    expect(STUDIO_OPERATIONS.filter((item) => item.path.startsWith("/studio/v1/deployments") && item.method !== "get").map((item) => item.operationId)).toEqual(["eraseDeploymentData"]);
    expect(STUDIO_LOCAL_DEPLOYMENT_SOURCES).toEqual(["local-docker"]);
    expect(STUDIO_LOCAL_DEPLOYMENT_STATUSES).toEqual(["live", "stopped", "deploying", "failed", "none", "unknown"]);
  });

  it("documents the item, detail, revision, event and page shapes as closed schemas", () => {
    const schemas = STUDIO_COMPONENT_SCHEMAS as Document["components"]["schemas"];
    expect(schemas.StudioLocalDeployment).toMatchObject({ type: "object", additionalProperties: false });
    expect(schemas.StudioLocalDeployment!.required!.sort()).toEqual(["currentRevision", "name", "project", "source", "status", "updatedAt", "url"]);
    expect(schemas.StudioLocalDeployment!.properties!.source).toMatchObject({ type: "string", enum: ["local-docker"] });
    expect(schemas.StudioLocalDeploymentList).toMatchObject({ type: "array", items: { $ref: "#/components/schemas/StudioLocalDeployment" } });
    expect(schemas.StudioLocalDeploymentDetail!.required!.sort()).toEqual(["currentRevision", "name", "project", "revisions", "source", "status", "updatedAt", "url"]);
    expect(schemas.StudioLocalDeploymentRevision!.required!.sort()).toEqual(["createdAt", "id", "status"]);
    expect(Object.keys(schemas.StudioLocalDeploymentRevision!.properties!).sort()).toEqual(["createdAt", "id", "image", "status"]);
    expect(schemas.StudioLocalDeploymentEvent!.required!.sort()).toEqual(["at", "kind", "message"]);
    expect(schemas.StudioLocalDeploymentEvent).toMatchObject({ additionalProperties: false });
    expect(schemas.StudioLocalDeploymentEventPage!.required!.sort()).toEqual(["events", "nextOffset", "total"]);
  });

  it("serves the operations in the generated document and the committed openapi file, with limit and offset on events", () => {
    const committed = JSON.parse(readFileSync(new URL("../openapi/studio-v1.openapi.json", import.meta.url), "utf8")) as Document;
    for (const document of [studioOpenApiDocument() as unknown as Document, committed]) {
      const list = document.paths["/studio/v1/deployments"]!.get!;
      expect(list.operationId).toBe("listLocalDeployments");
      expect(list["x-omega-serve-only"]).toBe(true);
      expect(list.parameters!.find((parameter) => parameter.name === "source")).toMatchObject({ in: "query", schema: { type: "string", enum: ["local-docker"] } });
      expect(list.responses["200"]!.content!["application/json"].schema.$ref).toBe("#/components/schemas/StudioLocalDeploymentList");
      const detail = document.paths["/studio/v1/deployments/{name}"]!.get!;
      expect(detail.operationId).toBe("getLocalDeployment");
      expect(detail.responses["200"]!.content!["application/json"].schema.$ref).toBe("#/components/schemas/StudioLocalDeploymentDetail");
      const events = document.paths["/studio/v1/deployments/{name}/events"]!.get!;
      expect(events.operationId).toBe("listLocalDeploymentEvents");
      expect(events.parameters!.map((parameter) => `${parameter.in}:${parameter.name}`).sort()).toEqual(["path:name", "query:limit", "query:offset"]);
      expect(events.responses["200"]!.content!["application/json"].schema.$ref).toBe("#/components/schemas/StudioLocalDeploymentEventPage");
      expect(document.components.schemas.StudioLocalDeploymentEventPage).toBeDefined();
    }
  });

  it("parses the three answers strictly: exact keys, the one source, known statuses", () => {
    expect(parseStudioLocalDeployments([ITEM])).toEqual([ITEM]);
    expect(parseStudioLocalDeploymentDetail(DETAIL)).toEqual(DETAIL);
    expect(parseStudioLocalDeploymentEventPage(PAGE)).toEqual(PAGE);
    expect(parseStudioLocalDeployments([{ ...ITEM, url: null, currentRevision: null, updatedAt: null }])).toHaveLength(1);
    expect(() => parseStudioLocalDeployments([{ ...ITEM, source: "managed" }])).toThrow(/source/);
    expect(() => parseStudioLocalDeployments([{ ...ITEM, status: "running" }])).toThrow(/status/);
    expect(() => parseStudioLocalDeployments([{ ...ITEM, env: { KEY: "value" } }])).toThrow(/env/);
    expect(() => parseStudioLocalDeployments({ deployments: [ITEM] })).toThrow();
    expect(() => parseStudioLocalDeploymentDetail({ ...DETAIL, revisions: [{ id: 1, createdAt: "x", status: "live", container: "c" }] })).toThrow(/container/);
    expect(() => parseStudioLocalDeploymentEventPage({ ...PAGE, events: [{ at: "x", kind: "k", message: "m", hash: "0f" }] })).toThrow(/hash/);
    expect(() => parseStudioLocalDeploymentEventPage({ events: [], total: 0 })).toThrow(/nextOffset/);
  });

  it("maps a record's events to { at, kind, message }, passing actor and actorDisplayName through when the event has them", () => {
    const events = [
      { at: "2026-11-29T09:00:00.000Z", action: "deployment.revision_live", outcome: "succeeded", revision: 1, previousRevision: null },
      { at: "2026-11-29T10:00:00.000Z", action: "deployment.rolled_back", outcome: "succeeded", revision: 3, previousRevision: 2, actor: "operator", actorDisplayName: "omega deploy (the command line)" },
      { at: "2026-11-29T11:00:00.000Z", action: "deployment.torn_down", outcome: "succeeded", revision: null, previousRevision: 3, actor: "local", actorDisplayName: null }
    ];
    const page = studioLocalDeploymentEventPageOf(events, 2, 0);
    expect(page).toEqual({ total: 3, nextOffset: 2, events: [
      { at: "2026-11-29T11:00:00.000Z", kind: "deployment.torn_down", message: "Deployment torn down (revision 3 was live).", actor: "local", actorDisplayName: null },
      { at: "2026-11-29T10:00:00.000Z", kind: "deployment.rolled_back", message: "Rolled back: revision 3 went live in place of revision 2.", actor: "operator",
        actorDisplayName: "omega deploy (the command line)" }
    ] });
    expect(parseStudioLocalDeploymentEventPage(page)).toEqual(page);
    expect(() => parseStudioLocalDeploymentEventPage({ ...page, events: [{ at: "x", kind: "k", message: "m", actorDisplayName: 7 }] })).toThrow(/actorDisplayName/);
    const schema = (STUDIO_COMPONENT_SCHEMAS as Document["components"]["schemas"]).StudioLocalDeploymentEvent!;
    expect(schema.properties!.actor).toMatchObject({ type: "string" });
    expect(schema.properties!.actorDisplayName).toMatchObject({ type: ["string", "null"] });
    expect(schema.required).not.toContain("actor");
    expect(schema.required).not.toContain("actorDisplayName");
    expect(studioLocalDeploymentEventPageOf(events, 2, 2)).toEqual({ total: 3, nextOffset: null, events: [{ at: "2026-11-29T09:00:00.000Z", kind: "deployment.revision_live", message: "Revision 1 went live." }] });
    const record = { name: "alpha", port: 18761, current: null, pendingBootstrap: { revision: 2 }, volume: "secret-volume", revisions: [
      { revision: 1, image: "omega-deploy-alpha:r1", createdAt: "2026-11-29T09:00:00.000Z", status: "replaced", imageRemoved: true, environment: { env: { KEY: "value" } } }
    ] };
    expect(studioLocalDeploymentDetailOf(record, [], "fixture")).toEqual({ name: "alpha", source: "local-docker", status: "deploying", url: "http://127.0.0.1:18761",
      currentRevision: null, updatedAt: "2026-11-29T09:00:00.000Z", project: "fixture", revisions: [{ id: 1, createdAt: "2026-11-29T09:00:00.000Z", status: "replaced" }] });
  });
});
