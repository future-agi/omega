// Starting from a sample (STUDIO-10X §6.2.1): one concern. `GET /studio/v1/samples` lists the samples Studio ships and
// says whether one can be created in this project: only in a project with no omega.studio.json and no agents (the empty
// project), and never over a folder that is already there. `POST /studio/v1/samples` creates one after the person
// confirmed it: the sample's folder is copied to ./studio-samples/<id> and omega.studio.json, listing its agents, is
// written beside it. Those are the only writes to the person's disk, and nothing else in the project changes. Nothing
// here imports Node or core.

import type { StudioClient } from "./client/client.js";
import type { StudioJsonSchema } from "./conformance/json-schema.js";
import type { StudioOperation, StudioOperationResponse } from "./conformance/openapi.js";
import { StudioProtocolError } from "./errors.js";
import { isJsonObject } from "./json.js";

/** `info.capabilities` carries it when this server can list and create samples. */
export const STUDIO_SAMPLES_CAPABILITY = "samples";

/** One agent of a sample, as its card names it. */
export interface StudioSampleAgent {
  readonly label: string;
  /** Agent, Team or Workflow. */
  readonly kind: string;
}

/** A shipped sample's identity, purpose, destination folder and entry summaries. */
export interface StudioSample {
  /** `support-desk` */
  readonly id: string;
  /** "Support desk" */
  readonly name: string;
  /** What it shows, in one sentence. */
  readonly purpose: string;
  /** Where it is created, relative to the project: `studio-samples/support-desk`. */
  readonly folder: string;
  readonly agents: readonly StudioSampleAgent[];
}

/** `GET /studio/v1/samples`. */
export interface StudioSampleList {
  readonly samples: readonly StudioSample[];
  /** A sample can be created here now. */
  readonly canCreate: boolean;
  /** Why not, in words, when it cannot. */
  readonly reason: string | null;
}

/** `POST /studio/v1/samples`. */
export interface StudioSampleCreateRequest {
  readonly sample: string;
}

/** What `POST /studio/v1/samples` wrote. */
export interface StudioSampleCreated {
  readonly sample: string;
  /** `studio-samples/support-desk` */
  readonly folder: string;
  /** `omega.studio.json` */
  readonly manifest: string;
  /** The agents the manifest lists, by id; omega dev loads them once it has seen the new files. */
  readonly entries: readonly string[];
}

/** Checks a create request: `{ sample }`, a sample id, and nothing else. */
export function parseStudioSampleCreateRequest(value: unknown): StudioSampleCreateRequest {
  if (!isJsonObject(value)) throw new StudioProtocolError("invalid_request", "The body is a JSON object such as {\"sample\": \"support-desk\"}", 400);
  const extra = Object.keys(value).find((key) => key !== "sample");
  if (extra !== undefined) throw new StudioProtocolError("invalid_request", `Unknown field ${JSON.stringify(extra)}: the body names only the sample`, 400, { field: extra });
  if (typeof value.sample !== "string" || !/^[a-z][a-z0-9-]{0,40}$/.test(value.sample)) {
    throw new StudioProtocolError("invalid_request", "sample is a sample id such as support-desk", 400, { field: "sample" });
  }
  return { sample: value.sample };
}

const text: StudioJsonSchema = { type: "string", minLength: 1 };
const list = (items: StudioJsonSchema): StudioJsonSchema => ({ type: "array", items });
const object = (properties: Record<string, StudioJsonSchema>): StudioJsonSchema =>
  ({ type: "object", additionalProperties: false, required: Object.keys(properties), properties });
const ref = (name: string): StudioJsonSchema => ({ $ref: `#/components/schemas/${name}` });

/** JSON Schemas of the sample shapes, merged into the OpenAPI components. */
export const STUDIO_SAMPLE_COMPONENT_SCHEMAS: Readonly<Record<string, StudioJsonSchema>> = {
  StudioSample: object({ id: text, name: text, purpose: text, folder: text, agents: list(object({ label: text, kind: text })) }),
  StudioSampleList: object({ samples: list(ref("StudioSample")), canCreate: { type: "boolean" }, reason: { type: ["string", "null"] } }),
  StudioSampleCreateRequest: object({ sample: text }),
  StudioSampleCreated: object({ sample: text, folder: text, manifest: text, entries: list(text) })
};

const failure = (description: string): StudioOperationResponse => ({ description, body: "StudioErrorBody" });
const guarded = {
  401: failure("No valid token: open Studio from the link omega dev printed."),
  403: failure("The Host or Origin is not this local server or an allowed origin.")
};

/** The shape suite never writes a sample into the project it checks, so a created sample is not exercised there. */
export const STUDIO_SAMPLE_SHAPE_SKIPPED_STATUSES: readonly string[] = ["createSample 201"];

/** The sample operations in the OpenAPI table. */
export const STUDIO_SAMPLE_OPERATIONS: readonly StudioOperation[] = [
  {
    operationId: "getSamples", method: "get", path: "/studio/v1/samples", tag: "Server", parameters: [],
    summary: "The samples Studio ships (each with its agents), and whether one can be created in this project: only in a " +
      "project with no omega.studio.json and no agents, and never over a folder that is already there.",
    responses: { 200: { description: "The samples, and whether one can be created here.", body: "StudioSampleList" }, ...guarded }
  },
  {
    operationId: "createSample", method: "post", path: "/studio/v1/samples", tag: "Server", parameters: [], requestBody: "StudioSampleCreateRequest",
    summary: "Creates a sample in this project, once the person confirmed it: copies its folder to ./studio-samples/<id> and " +
      "writes omega.studio.json listing its agents (the only writes; nothing else changes). omega dev loads the agents when " +
      "it sees the new files.",
    responses: {
      201: { description: "The sample was created.", body: "StudioSampleCreated" },
      400: failure("Not a create request: no sample id, or another field."),
      404: failure("Studio ships no sample with this id."), ...guarded,
      409: failure("A sample cannot be created here (code sample_not_here): the project has omega.studio.json or agents, or the folder exists.")
    }
  }
];

/** List shipped samples and whether the current project can safely receive one. */
export function getStudioSamples(api: Pick<StudioClient, "send">): Promise<StudioSampleList> {
  return api.send("GET", "/studio/v1/samples");
}

/** Ask the local server to create the selected sample and its manifest in an eligible empty project. */
export function createStudioSample(api: Pick<StudioClient, "send">, request: StudioSampleCreateRequest): Promise<StudioSampleCreated> {
  return api.send("POST", "/studio/v1/samples", request);
}
