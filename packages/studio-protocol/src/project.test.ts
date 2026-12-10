import { describe, expect, it } from "vitest";
import {
  parseStudioEntryRunRequest, parseStudioTracingProject, parseStudioTracingProjectCreateRequest, parseStudioTracingProjectCreated, parseStudioTracingProjectDeleted,
  parseStudioTracingProjectList, parseStudioTracingProjectQuery, parseStudioTracingProjectUpdateRequest, STUDIO_PROJECT_NAME_PATTERN, STUDIO_PROJECT_PROTOCOL, StudioProtocolError
} from "./index.js";

const project = { protocol: STUDIO_PROJECT_PROTOCOL, id: "project_1", name: "support", description: null, createdAt: "2026-01-01T00:00:00.000Z", actor: "alice", runCount: 2, lastRunAt: "2026-01-02T00:00:00.000Z" };
const refused = (run: () => unknown, path?: string) => {
  try { run(); } catch (error) {
    expect(error).toBeInstanceOf(StudioProtocolError);
    expect((error as StudioProtocolError).code).toBe("invalid_request");
    if (path !== undefined) expect((error as StudioProtocolError).details).toEqual({ path });
    return;
  }
  throw new Error("expected a refusal");
};

describe("tracing project protocol", () => {
  it("names the protocol studio-project/1", () => { expect(STUDIO_PROJECT_PROTOCOL).toBe("studio-project/1"); });

  it("checks a create body: a name of 1 to 128 allowed characters and an optional description of at most 2000", () => {
    expect(parseStudioTracingProjectCreateRequest({ name: "support.v2", description: "d" })).toEqual({ name: "support.v2", description: "d" });
    expect(parseStudioTracingProjectCreateRequest({ name: "a".repeat(128) })).toEqual({ name: "a".repeat(128) });
    for (const body of [{}, { name: "" }, { name: "a".repeat(129) }, { name: " lead" }, { name: "bad/slash" }, { name: ".dot" }, { name: "n", extra: 1 }, { name: "n", description: "" }, { name: "n", description: "d".repeat(2001) }, [], null]) {
      refused(() => parseStudioTracingProjectCreateRequest(body));
    }
    refused(() => parseStudioTracingProjectCreateRequest({ name: 1 }), "$.name");
    expect(parseStudioTracingProjectCreateRequest({ name: "n", description: "d".repeat(2000) }).description).toHaveLength(2000);
  });

  it("accepts spaces inside a name, but not at its start", () => {
    expect(STUDIO_PROJECT_NAME_PATTERN).toBe("^[A-Za-z0-9][A-Za-z0-9 _.:-]{0,127}$");
    expect(parseStudioTracingProjectCreateRequest({ name: "Support lane 2" })).toEqual({ name: "Support lane 2" });
    expect(parseStudioTracingProjectUpdateRequest({ name: "a b" })).toEqual({ name: "a b" });
    expect(parseStudioTracingProjectCreateRequest({ name: `a${" ".repeat(127)}` }).name).toHaveLength(128);
    refused(() => parseStudioTracingProjectCreateRequest({ name: "a".repeat(129) }));
  });

  it("checks an update body: at least one field, and a null description clears it", () => {
    expect(parseStudioTracingProjectUpdateRequest({ name: "renamed" })).toEqual({ name: "renamed" });
    expect(parseStudioTracingProjectUpdateRequest({ description: null })).toEqual({ description: null });
    refused(() => parseStudioTracingProjectUpdateRequest({}), "$");
    refused(() => parseStudioTracingProjectUpdateRequest({ name: null }));
    refused(() => parseStudioTracingProjectUpdateRequest({ id: "x" }), "$.id");
  });

  it("reads every field of a project as its own field and round-trips the replies", () => {
    expect(parseStudioTracingProject(project)).toEqual(project);
    expect(parseStudioTracingProject({ ...project, runCount: null, lastRunAt: null })).toMatchObject({ runCount: null, lastRunAt: null });
    expect(parseStudioTracingProjectCreated({ protocol: STUDIO_PROJECT_PROTOCOL, project })).toEqual({ protocol: STUDIO_PROJECT_PROTOCOL, project });
    expect(parseStudioTracingProjectList({ protocol: STUDIO_PROJECT_PROTOCOL, items: [project], nextCursor: null })).toMatchObject({ items: [project], nextCursor: null });
    expect(parseStudioTracingProjectDeleted({ protocol: STUDIO_PROJECT_PROTOCOL, id: "project_1", deleted: true })).toEqual({ protocol: STUDIO_PROJECT_PROTOCOL, id: "project_1", deleted: true });
    const { actor: _actor, ...missing } = project;
    refused(() => parseStudioTracingProject(missing), "$.actor");
    refused(() => parseStudioTracingProject({ ...project, protocol: "studio-project/2" }));
    refused(() => parseStudioTracingProject({ ...project, runCount: -1 }));
    refused(() => parseStudioTracingProjectDeleted({ protocol: STUDIO_PROJECT_PROTOCOL, id: "p", deleted: false }));
  });

  it("reads the restore window a delete answers with", () => {
    const receipt = { protocol: STUDIO_PROJECT_PROTOCOL, id: "project_1", deleted: true, restoreUntil: "2026-01-01T00:10:00.000Z" } as const;
    expect(parseStudioTracingProjectDeleted(receipt)).toEqual(receipt);
    refused(() => parseStudioTracingProjectDeleted({ ...receipt, restoreUntil: "soon" }), "$.restoreUntil");
  });

  it("pages with limit 1 to 200 (default 50) and an opaque cursor", () => {
    expect(parseStudioTracingProjectQuery(new URLSearchParams(""))).toEqual({ limit: 50 });
    expect(parseStudioTracingProjectQuery(new URLSearchParams("limit=200&cursor=abc"))).toEqual({ limit: 200, cursor: "abc" });
    for (const query of ["limit=0", "limit=201", "limit=x", "limit=1.5", "limit=1&limit=2", "cursor=", "other=1"]) refused(() => parseStudioTracingProjectQuery(new URLSearchParams(query)));
  });

  it("a run request takes a project id or name and refuses anything else", () => {
    expect(parseStudioEntryRunRequest({ input: {}, project: "support" })).toMatchObject({ project: "support" });
    for (const project of ["", 1, null, "p".repeat(129)]) {
      try { parseStudioEntryRunRequest({ input: {}, project }); throw new Error("expected a refusal"); } catch (error) {
        expect(error).toBeInstanceOf(StudioProtocolError);
        expect((error as StudioProtocolError).code).toBe("invalid_run");
        expect((error as StudioProtocolError).details).toEqual({ field: "project" });
      }
    }
  });
});
