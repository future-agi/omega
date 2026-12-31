// The document per mode: `omega serve` answers the same operations as `omega dev`, but its document is written
// for a deployment's bearer token and names the deployment and revision; it never says "omega dev".

import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { countStudioOperations } from "./openapi-fragments.js";
import { STUDIO_SERVE_PHRASES } from "./openapi-voice.js";
import { STUDIO_OPERATIONS, studioOpenApiDocument } from "./openapi.js";

const operations = (document: Record<string, unknown>) => Object.entries(document.paths as Record<string, Record<string, { operationId: string }>>)
  .flatMap(([path, methods]) => Object.entries(methods).map(([method, operation]) => `${method} ${path} ${operation.operationId}`)).sort();

describe("the serve-mode OpenAPI document", () => {
  const dev = studioOpenApiDocument();
  const serve = studioOpenApiDocument({ mode: "serve", deployment: { name: "support-bot", revision: 7 } });

  it("grep: no 'omega dev' anywhere in it (while the dev document says it on purpose)", () => {
    expect(JSON.stringify(dev)).toMatch(/omega dev/);
    expect(JSON.stringify(serve)).not.toMatch(/omega dev/i);
    expect(JSON.stringify(studioOpenApiDocument({ mode: "serve" }))).not.toMatch(/omega dev/i);
    expect(JSON.stringify(studioOpenApiDocument({ mode: "serve", deployment: { name: "support-bot", revision: 7 }, authHandlers: true }))).not.toMatch(/omega dev/i);
  });

  it("declares the same operations as the dev document, at least 52", () => {
    expect(operations(serve)).toEqual(operations(dev));
    expect(countStudioOperations(serve)).toBeGreaterThanOrEqual(52);
  });

  it("names the deployment and revision, and describes the bearer token a deployment holds", () => {
    const info = serve.info as { description: string; "x-omega-server": unknown };
    expect(info.description).toContain("deployment `support-bot`, revision r7");
    expect(info["x-omega-server"]).toEqual({ name: "omega serve", deployment: { name: "support-bot", revision: 7 } });
    const scheme = ((serve.components as Record<string, unknown>).securitySchemes as Record<string, Record<string, string>>).studioToken!;
    expect(scheme).toMatchObject({ type: "http", scheme: "bearer" });
    expect(scheme.description).toContain("--token-file");
    const unnamed = studioOpenApiDocument({ mode: "serve", deployment: null }).info as { description: string; "x-omega-server": unknown };
    expect(unnamed.description).toContain("answers for one project");
    expect(unnamed["x-omega-server"]).toEqual({ name: "omega serve", deployment: null });
  });

  it("its /info schema accepts only omega serve; the dev document's only omega dev", () => {
    const name = (document: Record<string, unknown>) => {
      const schemas = (document.components as Record<string, Record<string, { properties: Record<string, { properties: Record<string, unknown> }> }>>).schemas!;
      return schemas.StudioInfo!.properties.server!.properties.name;
    };
    expect(name(serve)).toEqual({ const: "omega serve" });
    expect(name(dev)).toEqual({ const: "omega dev" });
  });

  it("in serve, the credential-status reads speak of the deployment's environment, never this session or this machine", () => {
    const operations = Object.values(serve.paths as Record<string, Record<string, Record<string, unknown>>>).flatMap((methods) => Object.values(methods))
      .filter((operation) => operation.operationId === "getModelKeys" || operation.operationId === "getEntryModelNeed");
    expect(operations).toHaveLength(2);
    for (const operation of operations) {
      const text = JSON.stringify(operation);
      expect(text, String(operation.operationId)).toContain("deployment's environment");
      expect(text, String(operation.operationId)).not.toMatch(/this session|this machine|omega dev/);
    }
  });

  it("every phrase the table rewrites is one the dev document uses (no dead entries)", () => {
    const text = JSON.stringify(dev);
    for (const phrase of Object.keys(STUDIO_SERVE_PHRASES)) expect(text, phrase).toContain(JSON.stringify(phrase).slice(1, -1));
  });

  it("in serve, setPrice and removePrice are offered: unmarked, with their body, 200 and the dev summary", () => {
    const ops = (serve.paths as any)["/studio/v1/prices/{model}"];
    expect(ops.put["x-omega-serve-refused"]).toBeUndefined();
    expect(ops.delete["x-omega-serve-refused"]).toBeUndefined();
    expect(ops.put.requestBody).toBeDefined();
    expect(Object.keys(ops.put.responses)).toEqual(expect.arrayContaining(["200", "400"]));
    expect(Object.keys(ops.delete.responses)).toEqual(expect.arrayContaining(["200", "404"]));
    expect(ops.put.summary).toBe(STUDIO_OPERATIONS.find((operation) => operation.operationId === "setPrice")!.summary);
  });

  it("marks no operation x-omega-serve-refused (omega serve offers all of them), in either document", () => {
    const marked = (document: Record<string, unknown>) => Object.values(document.paths as Record<string, Record<string, Record<string, unknown>>>)
      .flatMap((methods) => Object.values(methods)).filter((operation) => operation["x-omega-serve-refused"] === true)
      .map((operation) => String(operation.operationId)).sort();
    expect(marked(serve)).toEqual([]);
    expect(marked(dev)).toEqual([]);
  });

  it("in serve, the twenty-five operator-only operations are marked x-omega-serve-operator-only, keep their body and 200, and say who may call them", () => {
    const sentence = "Under omega serve only the deployment's operator can call this; app users get 403.";
    const operations = Object.values(serve.paths as Record<string, Record<string, Record<string, unknown>>>).flatMap((methods) => Object.values(methods));
    const marked = operations.filter((operation) => operation["x-omega-serve-operator-only"] === true);
    expect(marked.map((operation) => String(operation.operationId)).sort()).toEqual([
      "addTeamMember", "createSample", "decideSocietyReview", "eraseDeploymentData", "eraseProjectMemory", "forgetModelKey", "getChatSessionTranscript", "getDeploy", "getDeployToken", "getNodeSource", "getRunCallTry", "getSamples",
      "letRunsFinish", "listProjectMemoryBlocks", "listProjectMemoryRecords", "listSocietyReviews", "resumeDeployment", "saveNodeSource", "setModelKey", "startDeploy", "stopDeployment", "streamDevOutput", "streamSwarmBoard", "tryRunCall", "undoNodeSource"
    ]);
    for (const operation of marked) {
      const id = String(operation.operationId);
      expect(operation["x-omega-serve-refused"], id).toBeUndefined();
      expect(String(operation.summary), id).toContain(sentence);
      expect(String(operation.summary), id).not.toMatch(/omega dev|^Refused by omega serve/i);
      expect(Object.keys(operation.responses as object), id).toEqual(expect.arrayContaining(["401", "403"]));
    }
    expect(operations.filter((operation) => operation["x-omega-serve-refused"] === true)).toEqual([]);
    expect(operations.some((operation) => operation["x-omega-serve-operator-only"] === true && !marked.includes(operation))).toBe(false);
    expect(operations.filter((operation) => !marked.includes(operation) && String(operation.summary).includes(sentence))).toEqual([]);
    const description = String((serve.info as { description: string }).description);
    expect(description).not.toContain("x-omega-serve-refused");
    expect(description).toContain("x-omega-serve-operator-only");
    expect(JSON.stringify(dev)).not.toContain("x-omega-serve-operator-only");
  });

  it("in serve, the three operations on a node's code declare what omega serve answers: 401, 403 and one 409 that says why", () => {
    const one = "/studio/v1/entries/{entryId}/nodes/{nodeId}/source";
    const at = (document: Record<string, unknown>, path: string, method: string) => (document.paths as Record<string, Record<string, {
      operationId: string; summary: string; responses: Record<string, { description: string }>;
    }>>)[path]![method]!;
    for (const [path, method, id] of [[one, "get", "getNodeSource"], [one, "put", "saveNodeSource"], [`${one}/undo`, "post", "undoNodeSource"]] as const) {
      const operation = at(serve, path, method);
      expect(operation.operationId).toBe(id);
      expect(Object.keys(operation.responses), id).toEqual(["401", "403", "409"]);
      expect(operation.responses["409"]!.description, id).toContain("omega serve neither shows nor changes a project's code (`source_edit_unavailable`)");
      expect(operation.summary, id).toMatch(/^Always 409 here: /);
      expect(Object.keys(at(dev, path, method).responses), id).toEqual(Object.keys(STUDIO_OPERATIONS.find((item) => item.operationId === id)!.responses));
      expect(at(dev, path, method).responses, id).toHaveProperty("200");
    }
    expect(String((serve.info as { description: string }).description)).not.toContain("read and save a node's source");
  });

  it("in serve, a public operation's 403 names only the Origin: the auth handlers are never asked about it", () => {
    const open = Object.values(serve.paths as Record<string, Record<string, Record<string, unknown>>>)
      .flatMap((methods) => Object.values(methods)).filter((operation) => Array.isArray(operation.security) && operation.security.length === 0);
    expect(open.map((operation) => operation.operationId).sort()).toEqual(["getDocs", "getOpenApi"]);
    for (const operation of open) {
      const forbidden = (operation.responses as Record<string, { description: string }>)["403"]!;
      expect(forbidden.description, String(operation.operationId)).toMatch(/Origin/);
      expect(forbidden.description, String(operation.operationId)).not.toMatch(/auth handler|local server/);
    }
  });

  it("in serve with no authorization function, every token operation's 403 is exactly gate BF's BF2", () => {
    const offered = Object.values(serve.paths as Record<string, Record<string, Record<string, unknown>>>)
      .flatMap((methods) => Object.values(methods)).filter((operation) => operation["x-omega-serve-refused"] !== true &&
        !(Array.isArray(operation.security) && operation.security.length === 0));
    for (const operation of offered) {
      const forbidden = (operation.responses as Record<string, { description: string }>)["403"];
      if (forbidden === undefined) continue;
      expect(forbidden.description, String(operation.operationId)).toBe("The request's Origin is not this server or an allowed origin.");
    }
  });

  it("in serve with authorization functions (authHandlers: true), every token operation's 403 (the operator-only ones too) is exactly BF1; public ones keep theirs", () => {
    const sha = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
    const guarded = studioOpenApiDocument({ mode: "serve", deployment: { name: "support-bot", revision: 7 }, authHandlers: true });
    expect((guarded.info as Record<string, unknown>)["x-omega-server"]).toEqual({ name: "omega serve", deployment: { name: "support-bot", revision: 7 }, authHandlers: true });
    const all = Object.values(guarded.paths as Record<string, Record<string, Record<string, unknown>>>).flatMap((methods) => Object.values(methods));
    const forbiddenOf = (operation: Record<string, unknown>) => (operation.responses as Record<string, { description: string }>)["403"]?.description;
    const isOpen = (operation: Record<string, unknown>) => Array.isArray(operation.security) && operation.security.length === 0;
    const token = new Set(all.filter((operation) => operation["x-omega-serve-refused"] !== true && !isOpen(operation)).map(forbiddenOf).filter((text) => text !== undefined));
    expect([...token].map((text) => sha(String(text)))).toEqual(["195fcdf0d46c9cc4b761e44716748cab525c23280ecc70dcec844afc91e47cde"]);
    expect([...new Set(all.filter(isOpen).map(forbiddenOf))].map((text) => sha(String(text)))).toEqual(["220c5a29b0265e677b50aa2c26b3d8081c19cba0997daff0d023c719f96e5b6a"]);
    // Without authorization functions the field is omitted: none.
    expect((studioOpenApiDocument({ mode: "serve", deployment: null, authHandlers: false }).info as Record<string, unknown>)["x-omega-server"]).toEqual({ name: "omega serve", deployment: null });
  });

  it("pins the public operations' serve 403 to gate AT's AT1 text", () => {
    const sha = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
    const open = Object.values(serve.paths as Record<string, Record<string, Record<string, unknown>>>)
      .flatMap((methods) => Object.values(methods)).filter((operation) => Array.isArray(operation.security) && operation.security.length === 0);
    expect([...new Set(open.map((operation) => (operation.responses as Record<string, { description: string }>)["403"]!.description))].map(sha))
      .toEqual(["220c5a29b0265e677b50aa2c26b3d8081c19cba0997daff0d023c719f96e5b6a"]);
  });

  it("STUDIO_SERVE_PHRASES words the operator-only summaries that named omega dev, and nothing else says omega dev", () => {
    for (const id of ["setModelKey", "createSample"]) {
      const summary = STUDIO_OPERATIONS.find((operation) => operation.operationId === id)!.summary;
      expect(Object.keys(STUDIO_SERVE_PHRASES), id).toContain(summary);
      expect(STUDIO_SERVE_PHRASES[summary], id).not.toMatch(/omega dev/i);
    }
  });

  it("words each serve 403 exactly as approved (gate BF BF2: every token operation, the operator-only ones too)", () => {
    const sha = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
    const all = Object.values(serve.paths as Record<string, Record<string, Record<string, unknown>>>).flatMap((methods) => Object.values(methods));
    const forbiddenOf = (operation: Record<string, unknown>) => (operation.responses as Record<string, { description: string }>)["403"]?.description;
    const token = new Set(all.filter((operation) => operation["x-omega-serve-refused"] !== true &&
      !(Array.isArray(operation.security) && operation.security.length === 0)).map(forbiddenOf).filter((text) => text !== undefined));
    // Gate BF: BF2 replaces AM2 (a0321661) for a server with no authorization function (748j add.9 pin move).
    expect([...token].map((text) => sha(String(text)))).toEqual(["220c5a29b0265e677b50aa2c26b3d8081c19cba0997daff0d023c719f96e5b6a"]);
  });

  it("the serve description names the operator-only operations (site claims gate AL, AL2 without a node's source; pending site approval)", () => {
    const lines = String((serve.info as { description: string }).description).split("\n");
    const sha = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
    expect(lines.filter((line) => sha(line) === "d29f06002a36c896d0e3fe2de90db9005e0b07df5e4b3d096abeb2252a2bdaef")).toHaveLength(1);
  });

  it("in serve, each operator-only operation's summary ends with the one sentence (site claims gate AT, AT2; pending site approval)", () => {
    const sha = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
    const sentence = "Under omega serve only the deployment's operator can call this; app users get 403.";
    expect(sha(sentence)).toBe("ce7e63698d36deca20e9b0e749837be100ceeb604ac5f025a4c02db3598a575b");
    const marked = Object.values(serve.paths as Record<string, Record<string, Record<string, unknown>>>)
      .flatMap((methods) => Object.values(methods)).filter((operation) => operation["x-omega-serve-operator-only"] === true);
    expect(marked).toHaveLength(25);
    const devPaths = dev.paths as Record<string, Record<string, { operationId: string; summary: string }>>;
    for (const operation of marked) {
      const summary = String(operation.summary);
      expect(summary.endsWith(` ${sentence}`), String(operation.operationId)).toBe(true);
      expect(summary).not.toMatch(/omega dev|^Refused by omega serve/i);
    }
    // The dev document keeps every one of them with its own summary and no mark.
    for (const operation of marked) {
      const table = STUDIO_OPERATIONS.find((item) => item.operationId === operation.operationId)!;
      expect(devPaths[table.path]![table.method]!.summary, table.operationId).toBe(table.summary);
    }
  });

  it("the dev identity changes nothing", () => {
    expect(studioOpenApiDocument({ mode: "dev" })).toEqual(dev);
  });
});
