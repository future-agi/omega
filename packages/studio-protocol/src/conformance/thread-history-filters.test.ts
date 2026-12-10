import { describe, expect, it } from "vitest";
import { STUDIO_COMPONENT_SCHEMAS } from "./components.js";
import { STUDIO_OPERATIONS } from "./openapi.js";
import { exerciseRunModel, type StudioShapeCall } from "./shape-runs.js";

describe("thread history query contract", () => {
  const operation = STUDIO_OPERATIONS.find((item) => item.operationId === "getThreadHistory")!;

  it("documents cursor scope, validation errors and missing checkpoints", () => {
    expect(operation.summary).toContain("strictly older");
    expect(operation.responses[400]!.description).toContain("details.field");
    expect(operation.responses[404]!.description).toContain("checkpoint_not_found");
  });

  it.each([{}, { checkpoint: null }, { checkpoint: { id: 42 } }])("does not abort conformance on a malformed checkpoint %j", async (item) => {
    const paths: string[] = [];
    const call: StudioShapeCall = async (_method, path) => {
      paths.push(path);
      return { status: 200, body: path.endsWith("/history?limit=2") ? { items: [item] } : { id: "fixture" }, text: "", headers: new Headers() };
    };
    await expect(exerciseRunModel(call, { entryId: "entry", input: "fixture" })).resolves.toMatchObject({ threadId: "fixture" });
    expect(paths.some((path) => path.includes("/history?before=") && path.endsWith("&limit=1"))).toBe(false);
  });

  it("offers limit, before, a metadata filter, a checkpoint selector and a subgraph namespace, and no offset", () => {
    expect(operation.parameters?.filter((item) => item.in === "query").map((item) => item.name))
      .toEqual(["limit", "before", "metadata", "checkpoint", "checkpointNs"]);
    expect(operation.summary).toContain("metadata");
    expect(operation.summary).toContain("checkpoint");
    expect(operation.responses[400]!.description).toContain("before and checkpoint");
    expect(operation.responses[400]!.description).toContain("2048 characters");
    expect(operation.summary).toContain("native");
    expect(operation.responses[404]!.description).toContain("checkpoint names");
    const run = STUDIO_OPERATIONS.find((item) => item.operationId === "listRunCheckpoints")!;
    expect(run.responses[400]!.description).toBe("A parameter is not valid.");
    expect(run.responses[404]!.description).toBe("No run has this id.");
  });

  it("gives a history item an optional metadata object", () => {
    const schema = STUDIO_COMPONENT_SCHEMAS.StudioCheckpointState as { properties: Record<string, unknown>; required: string[] };
    expect(schema.properties.metadata).toEqual({ type: "object" });
    expect(schema.required).not.toContain("metadata");
  });

  it("exercises a metadata filter, a checkpoint selector and their refusals", async () => {
    const paths: string[] = [];
    const call: StudioShapeCall = async (_method, path) => {
      paths.push(path);
      const body = path.endsWith("/history?limit=2") ? { items: [{ runId: "run", threadId: "fixture", checkpoint: { id: "cp" } }] } : { id: "fixture" };
      return { status: 200, body, text: "", headers: new Headers() };
    };
    await exerciseRunModel(call, { entryId: "entry", input: "fixture" });
    const history = paths.filter((path) => path.includes("/history?"));
    expect(history).toContain("/studio/v1/threads/fixture/history?metadata=%7B%22run_id%22%3A%22run%22%7D&limit=1");
    expect(history).toContain("/studio/v1/threads/fixture/history?checkpoint=cp&limit=1");
    expect(history).toContain("/studio/v1/threads/fixture/history?metadata=%5B%5D");
    expect(history).toContain("/studio/v1/threads/fixture/history?before=cp&checkpoint=cp");
    expect(history).toContain("/studio/v1/threads/fixture/history?checkpoint=no-such-checkpoint");
  });
});
