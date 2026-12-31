// The operations a server answers from a mount of its own beside Studio's routes: a schedule's list, search, count, read and
// Run now (agent-server serve/crons.ts), and the keyed store (serve/memory-store.ts). omega dev and omega serve both answer
// them. They are in the document, so a client made from it has them, and not in STUDIO_OPERATIONS: that table is what the
// front server authorizes before it forwards a request to Studio, and these mounts authorize their own requests.

import { STUDIO_CRON_SELECT_FIELDS } from "../crons.js";
import type { StudioJsonSchema } from "./json-schema.js";
import type {
  StudioOperation,
  StudioOperationParameter,
  StudioOperationResponse,
} from "./openapi.js";

const error = (description: string): StudioOperationResponse => ({
  description,
  body: "StudioErrorBody",
});
const guarded = {
  401: error("No valid token: open Studio from the link omega dev printed."),
  403: error("The Host or Origin is not this local server or an allowed origin."),
};
const CRONS = "/studio/v1/crons";
const ITEMS = "/studio/v1/store/items";
const cronId: StudioOperationParameter = {
  name: "cronId",
  in: "path",
  schema: { type: "string", minLength: 1 },
  description: "The cron id.",
};
const itemQuery: readonly StudioOperationParameter[] = [
  {
    name: "namespace",
    in: "query",
    required: true,
    schema: { type: "string" },
    description:
      'The item\'s namespace as a JSON list of up to 8 names, such as `["users","ada"]`.',
  },
  {
    name: "key",
    in: "query",
    required: true,
    schema: { type: "string", minLength: 1, maxLength: 256 },
    description: "The item's key, 1 to 256 bytes.",
  },
];
const storeRefusals = {
  400: error(
    "The request names an unknown field or holds an invalid value, or the Store refused it.",
  ),
  ...guarded,
  413: error("The request or the Store's answer is too large."),
  500: error("The store request failed on this server."),
  503: error(
    "store_unavailable: the project's Store is busy or not loaded; ask again. Or embedding_unavailable: a semantic search could not embed.",
  ),
};
const noItem = error("No live item has this namespace and key.");

export const STUDIO_MOUNTED_CRON_OPERATIONS: readonly StudioOperation[] = [
  {
    operationId: "listCrons",
    method: "get",
    path: CRONS,
    tag: "Runs",
    parameters: [],
    summary: "Every cron the caller may read, oldest first, and how many crons this server takes.",
    responses: { 200: { description: "The crons.", body: "StudioCronList" }, ...guarded },
  },
  {
    operationId: "searchCrons",
    method: "post",
    path: `${CRONS}/search`,
    tag: "Runs",
    parameters: [],
    requestBody: "StudioCronSearchRequest",
    requestBodyOptional: true,
    summary:
      "The crons that match every filter given, one page of them, and how many match in all.",
    responses: {
      200: {
        description:
          "One page of crons; with `select`, each shows only the fields named and its id.",
        body: "StudioCronSearchPage",
      },
      400: error(
        "The body names an unknown field or holds an invalid value; details.field names it.",
      ),
      ...guarded,
      413: error("The body exceeds 200000 bytes."),
    },
  },
  {
    operationId: "countCrons",
    method: "post",
    path: `${CRONS}/count`,
    tag: "Runs",
    parameters: [],
    requestBody: "StudioCronCountRequest",
    requestBodyOptional: true,
    summary: "How many crons match every filter given.",
    responses: {
      200: { description: "The count.", body: "StudioCronCount" },
      400: error(
        "The body names an unknown field or holds an invalid value; details.field names it.",
      ),
      ...guarded,
      413: error("The body exceeds 200000 bytes."),
    },
  },
  {
    operationId: "getCron",
    method: "get",
    path: `${CRONS}/{cronId}`,
    tag: "Runs",
    parameters: [cronId],
    summary: "One cron.",
    responses: {
      200: { description: "The cron.", body: "StudioCronView" },
      ...guarded,
      404: error("No such cron."),
    },
  },
  {
    operationId: "runCron",
    method: "post",
    path: `${CRONS}/{cronId}/run`,
    tag: "Runs",
    parameters: [
      cronId,
      {
        name: "Idempotency-Key",
        in: "header",
        schema: { type: "string", pattern: "^[\\x20-\\x7e]{1,255}$" },
        description: "Sent again with the same key, the call returns the run it started.",
      },
    ],
    summary:
      "Start one background run of a cron now, paused or not, without changing its schedule. Takes no body, or an empty JSON object.",
    responses: {
      202: {
        description:
          "The run started; a caller who may not read the preset it used gets only its id, status, thread and time.",
        body: "StudioRunView",
        alternateBody: "StudioCronRunStarted",
      },
      400: error(
        "The body is not empty, or the Idempotency-Key or the cron's saved request is invalid.",
      ),
      ...guarded,
      404: error("No such cron."),
      409: error(
        "cron_run_unavailable: the cron deletes each run's thread when the run completes. Or the thread is busy, or the entry cannot run here.",
      ),
      502: error("The run could not be started."),
    },
  },
];

export const STUDIO_MOUNTED_STORE_OPERATIONS: readonly StudioOperation[] = [
  {
    operationId: "putStoreItem",
    method: "put",
    path: ITEMS,
    tag: "Store",
    parameters: [],
    requestBody: "StudioKeyedStoreItemPut",
    summary: "Write one item: a new one, or in the place of the one with this namespace and key.",
    responses: {
      200: { description: "The item as stored.", body: "StudioKeyedStoreItem" },
      ...storeRefusals,
    },
  },
  {
    operationId: "getStoreItem",
    method: "get",
    path: ITEMS,
    tag: "Store",
    summary: "One live item.",
    parameters: [
      ...itemQuery,
      {
        name: "refresh_ttl",
        in: "query",
        schema: { enum: ["true", "false"] },
        description: "`true` starts the item's time to live anew.",
      },
    ],
    responses: {
      200: { description: "The item.", body: "StudioKeyedStoreItem" },
      ...storeRefusals,
      404: noItem,
    },
  },
  {
    operationId: "deleteStoreItem",
    method: "delete",
    path: ITEMS,
    tag: "Store",
    parameters: itemQuery,
    summary: "Delete one item.",
    responses: {
      200: { description: "The item was deleted.", body: "StudioKeyedStoreItemDeleted" },
      ...storeRefusals,
      404: noItem,
    },
  },
  {
    operationId: "searchStoreItems",
    method: "post",
    path: `${ITEMS}/search`,
    tag: "Store",
    parameters: [],
    requestBody: "StudioKeyedStoreSearchRequest",
    summary:
      "The live items of one namespace, or of every namespace under a prefix, by a filter on their values and a text query.",
    responses: {
      200: {
        description:
          "One page of items, and how the query was read: `list` without one, else `lexical` or `semantic`.",
        body: "StudioKeyedStoreSearchPage",
      },
      ...storeRefusals,
    },
  },
  {
    operationId: "listStoreNamespaces",
    method: "post",
    path: "/studio/v1/store/namespaces",
    tag: "Store",
    parameters: [],
    requestBody: "StudioKeyedStoreNamespacesRequest",
    summary: "The namespaces that hold live items, sorted, one page of them.",
    responses: {
      200: {
        description: "The namespaces, each a list of names.",
        body: "StudioKeyedStoreNamespaces",
      },
      ...storeRefusals,
    },
  },
];

const closed = (
  properties: Readonly<Record<string, StudioJsonSchema>>,
  required: readonly string[] = [],
): StudioJsonSchema =>
  ({
    type: "object",
    additionalProperties: false,
    properties,
    ...(required.length === 0 ? {} : { required: [...required] }),
  }) as StudioJsonSchema;
const ref = (name: string): StudioJsonSchema => ({ $ref: `#/components/schemas/${name}` });
const text: StudioJsonSchema = { type: "string", minLength: 1 };
const count: StudioJsonSchema = { type: "integer", minimum: 0 };
const cronFilter: Readonly<Record<string, StudioJsonSchema>> = {
  assistantId: { ...text, description: "The preset a cron was made from, or the entry it runs." },
  entry: text,
  threadId: text,
  paused: { type: "boolean" },
  metadata: {
    type: "object",
    description: "Every key given equals the same key of the cron's run metadata.",
  },
};
/** A cron as a `select` shows it: any of its fields, and `metadata` and `updatedAt`, which only a select shows. */
const selectedCron = (view: StudioJsonSchema): StudioJsonSchema => ({
  ...closed(
    {
      ...(view as { properties: Record<string, StudioJsonSchema> }).properties,
      metadata: { type: "object" },
      updatedAt: { type: "string" },
    },
    ["id"],
  ),
  description: "A cron with only the fields a search's `select` names, and its id.",
});

export const studioMountedCronSchemas = (
  cronView: StudioJsonSchema,
): Readonly<Record<string, StudioJsonSchema>> => ({
  StudioCronList: closed({ crons: { type: "array", items: ref("StudioCronView") }, limit: count }, [
    "crons",
    "limit",
  ]),
  StudioCronCountRequest: closed(cronFilter),
  StudioCronSearchRequest: closed({
    ...cronFilter,
    select: {
      type: "array",
      minItems: 1,
      items: { enum: [...STUDIO_CRON_SELECT_FIELDS] },
      description:
        "The fields each cron shows, each named once; id is always there. Absent: the whole view.",
    },
    sortBy: {
      enum: ["createdAt", "nextRunAt"],
      description: "Default createdAt. A paused cron has no next run and sorts last.",
    },
    sortOrder: { enum: ["asc", "desc"], description: "Default desc." },
    limit: { type: "integer", minimum: 1, maximum: 100, description: "Default 10." },
    offset: { ...count, description: "Default 0." },
  }),
  StudioCronSelected: selectedCron(cronView),
  StudioCronSearchPage: closed(
    {
      crons: {
        type: "array",
        items: { anyOf: [ref("StudioCronView"), ref("StudioCronSelected")] },
      },
      total: count,
    },
    ["crons", "total"],
  ),
  StudioCronCount: closed({ count }, ["count"]),
  StudioCronRunStarted: closed({ id: text, status: text, threadId: text, createdAt: text }, ["id"]),
});

const namespace: StudioJsonSchema = {
  type: "array",
  maxItems: 8,
  items: { type: "string", minLength: 1, maxLength: 128 },
  description: "Up to 8 names of at most 128 bytes each.",
};
const pageFields: Readonly<Record<string, StudioJsonSchema>> = {
  limit: { type: "integer", minimum: 1, maximum: 100 },
  offset: { ...count, description: "Default 0." },
};
const itemFields: Readonly<Record<string, StudioJsonSchema>> = {
  namespace,
  key: text,
  value: { type: "object" },
  expiresAt: {
    type: ["integer", "null"],
    description: "When the item expires, in milliseconds since 1970; null: never.",
  },
  created_at: { type: ["string", "null"] },
  updated_at: { type: ["string", "null"] },
};

export const STUDIO_MOUNTED_STORE_SCHEMAS: Readonly<Record<string, StudioJsonSchema>> = {
  StudioKeyedStoreItem: closed(itemFields, Object.keys(itemFields)),
  StudioKeyedStoreItemPut: closed(
    {
      namespace,
      key: { type: "string", minLength: 1, maxLength: 256 },
      value: { type: "object" },
      ttlSeconds: {
        type: ["integer", "null"],
        minimum: 1,
        maximum: 31_536_000,
        description:
          "Whole seconds until the item expires; null or absent: never, or the Store's own default.",
      },
      index: {
        anyOf: [{ type: "null" }, { const: false }, { type: "array", maxItems: 32, items: text }],
        description:
          "The value's fields a semantic search reads; null or absent: the whole value, false: none.",
      },
    },
    ["namespace", "key", "value"],
  ),
  StudioKeyedStoreItemDeleted: closed({ deleted: { const: true } }, ["deleted"]),
  StudioKeyedStoreSearchRequest: {
    ...closed({
      namespace: { ...namespace, description: "Only the items of exactly this namespace." },
      namespace_prefix: {
        ...namespace,
        description: "The items of every namespace that begins with it.",
      },
      filter: {
        type: "object",
        description:
          "Fields of the value: a plain value to equal, or an object of $eq, $ne, $gt, $gte, $lt and $lte.",
      },
      query: { type: "string", maxLength: 2048 },
      refresh_ttl: {
        type: ["boolean", "null"],
        description: "true starts the time to live of each item found anew.",
      },
      ...pageFields,
      limit: { ...pageFields.limit, description: "Default 10." },
    }),
    oneOf: [{ required: ["namespace"] }, { required: ["namespace_prefix"] }],
  } as StudioJsonSchema,
  StudioKeyedStoreSearchPage: closed(
    {
      mode: { enum: ["list", "lexical", "semantic"] },
      items: {
        type: "array",
        items: closed({ ...itemFields, score: { type: ["number", "null"] } }, [
          ...Object.keys(itemFields),
          "score",
        ]),
      },
    },
    ["mode", "items"],
  ),
  StudioKeyedStoreNamespacesRequest: closed({
    prefix: {
      ...namespace,
      description: "Only namespaces that begin with it; `*` stands for one name.",
    },
    suffix: {
      ...namespace,
      description: "Only namespaces that end with it; `*` stands for one name.",
    },
    max_depth: {
      type: "integer",
      minimum: 1,
      maximum: 8,
      description: "Cut longer namespaces to this many names. Default 8.",
    },
    ...pageFields,
    limit: { ...pageFields.limit, description: "Default 100." },
  }),
  StudioKeyedStoreNamespaces: {
    type: "array",
    items: { type: "array", items: { type: "string" } },
  },
};
