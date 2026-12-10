// The Studio API document names the opt-in a waiting run start takes (`Prefer: respond-early`) and the headers the start
// then answers with while its run goes on: Content-Location (the run) and Studio-Thread-Id (its thread, on a thread
// start). It names the one error document a failure after that head is answered with. The run starts are createRun,
// createThreadRun, rerunRun and the chat writes. The headers are exposed to browsers with the other response headers a
// client reads.
import { describe, expect, it } from "vitest";
import { STUDIO_CORS_EXPOSED_HEADERS } from "../auth.js";
import { studioOpenApiDocument } from "./openapi.js";

interface Parameter { name: string; in: string; description?: string }
interface Operation { operationId: string; parameters?: Parameter[]; responses: Record<string, { description: string; headers?: Record<string, unknown> }> }
type Doc = { paths: Record<string, Record<string, Operation>>; components: { schemas: Record<string, { type?: string; required?: string[]; properties?: Record<string, { type?: string }> }> } };
const names = (headers: Record<string, unknown> | undefined) => Object.keys(headers ?? {}).map((name) => name.toLowerCase()).sort();
const doc = () => studioOpenApiDocument() as unknown as Doc;
const operation = (id: string): Operation => {
  for (const methods of Object.values(doc().paths)) for (const found of Object.values(methods)) if (found.operationId === id) return found;
  throw new Error(`no operation ${id}`);
};

const STATELESS = ["createRun"];
const THREADED = ["createThreadRun", "rerunRun", "sendChatMessage", "editChatMessage", "retryChatReply"];

describe("the run start responses' headers", () => {
  it("a stateless start's 200 declares Location, Content-Location and no thread header", () => {
    for (const id of STATELESS) expect([id, names(operation(id).responses["200"]!.headers)]).toEqual([id, ["content-location", "location"]]);
  });

  it("a thread start's, a rerun's and a chat write's 200 declare Location, Content-Location and Studio-Thread-Id", () => {
    for (const id of THREADED) expect([id, names(operation(id).responses["200"]!.headers)]).toEqual([id, ["content-location", "location", "studio-thread-id"]]);
  });

  it("each of them declares the respond-early opt-in in its Prefer header and says what its 200 is then", () => {
    for (const id of [...STATELESS, ...THREADED]) {
      const prefer = operation(id).parameters?.find((parameter) => parameter.in === "header" && parameter.name === "Prefer");
      expect([id, prefer?.description ?? ""]).toEqual([id, expect.stringContaining("respond-early")]);
      expect([id, operation(id).responses["200"]!.description]).toEqual([id, expect.stringContaining("StudioRunStartFailure")]);
    }
  });

  it("the error document after an early head is one component: the status it stands for and the error", () => {
    const schema = doc().components.schemas.StudioRunStartFailure;
    expect(schema?.type).toBe("object");
    expect([...(schema?.required ?? [])].sort()).toEqual(["error", "status"]);
    expect(schema?.properties?.status?.type).toBe("integer");
  });

  it("a background 202 keeps its Location header and declares no early run headers", () => {
    for (const id of [...STATELESS, ...THREADED]) {
      const headers = operation(id).responses["202"]!.headers;
      expect(names(headers)).not.toContain("content-location");
      expect(names(headers)).not.toContain("studio-thread-id");
    }
  });

  it("the join and cancel routes are not run starts: they declare no early head", () => {
    for (const id of ["joinRun", "cancelRun"]) {
      const found = (() => { try { return operation(id); } catch { return undefined; } })();
      if (found === undefined) continue;
      expect([id, names(found.responses["200"]?.headers)]).toEqual([id, []]);
    }
  });

  it("the join takes the respond-early opt-in and says a failure after its head is the StudioRunStartFailure body", () => {
    const join = operation("joinRun");
    const prefer = join.parameters?.find((parameter) => parameter.in === "header" && parameter.name === "Prefer");
    expect(prefer?.description).toContain("respond-early");
    expect(join.responses["200"]!.description).toContain("StudioRunStartFailure");
    expect(join.responses["200"]!.description).not.toContain("closes the connection");
  });

  it("every response whose description names Location declares the Location header", () => {
    const paths = doc().paths as Record<string, Record<string, { operationId: string; responses: Record<string, { description: string; headers?: Record<string, unknown> }> }>>;
    const missing: string[] = [];
    for (const methods of Object.values(paths)) for (const op of Object.values(methods)) for (const [status, response] of Object.entries(op.responses)) {
      if (/\bLocation\b/.test(response.description) && !names(response.headers).includes("location")) missing.push(`${op.operationId} ${status}`);
    }
    expect(missing).toEqual([]);
  });

  it("the early 200 of a waiting start is the run or the StudioRunStartFailure, and says its receipt is not written on a failure", () => {
    for (const id of [...STATELESS, ...THREADED]) {
      const response = operation(id).responses["200"] as { description: string; content: Record<string, { schema: { anyOf?: Array<{ $ref: string }> } }> };
      expect(response.content["application/json"]!.schema.anyOf?.map((item) => item.$ref.split("/").at(-1))).toEqual(["StudioRunView", "StudioRunStartFailure"]);
      expect(response.description).toMatch(/studio-receipt-id/);
      expect(response.description).toMatch(/404/);
      expect(names(operation(id).responses["200"]!.headers)).toContain("location");
    }
  });

  it("browsers may read Content-Location and Studio-Thread-Id", () => {
    expect(STUDIO_CORS_EXPOSED_HEADERS).toEqual(expect.arrayContaining(["content-location", "studio-thread-id"]));
  });
});

it("documents partial admission in the batch run start's 422 response", () => {
  const description = operation("createRunBatch").responses["422"]!.description;
  expect(description).not.toMatch(/nothing starts/i);
  expect(description).toMatch(/earlier items[^.]*\b(?:keep|continue) running\b/i);
  expect(description).toMatch(/(?:keep|retain|preserve|with) (?:their )?receipts\b/i);
  const stopped = String.raw`refused item[^.]*(?:later items|items after it|subsequent items|following items)`;
  expect(description).toMatch(new RegExp(`(?:no runs? starts?|does not start (?:any )?runs?)[^.]*${stopped}|${stopped}[^.]*do not start`, "i"));
});
