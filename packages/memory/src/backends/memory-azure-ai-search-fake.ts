import type { AzureSearchHttpClient } from "./memory-azure-ai-search.js";

/**
 * A FAIL-CLOSED in-memory fake of the Azure AI Search REST surface `memory-azure-ai-search.ts`
 * uses — the transport the conformance kit runs against, because this program's measurement hosts
 * cannot run an Azure daemon and a row bought from a fake must SAY so (`KIT-PASS(FAKE)`).
 *
 * What makes a fake honest is what it REFUSES. A permissive fake — one that shrugs at a filter it
 * cannot parse and returns everything — would fake-pass the kit's tenancy worlds, which is the one
 * way this lane could ship a lie. So this fake rejects, with a thrown 400 like the real transport
 * surfaces, everything outside the exact contract the driver claims to hold:
 *
 *  - index names outside the documented rule (lowercase letters/digits/`-`/`_`, first char a letter
 *    or digit, no consecutive separators, 2–128 chars);
 *  - document keys outside the documented charset (`[A-Za-z0-9_=-]`, ≤1024 chars, no leading `_`);
 *  - documents carrying fields the index schema does not define, or mistyped values;
 *  - any `filter` outside the driver's quote-free grammar — conjunctions of `field eq 'token'`,
 *    `field gt 'token'` and `search.in(field, 'list', ',')` over `[A-Za-z0-9_=-]` literals. A
 *    legal-OData quoted literal with a space in it is REFUSED here precisely because the driver
 *    promises never to emit one;
 *  - `search` other than `"*"`, a `skip` at all, a `top` outside 1..1000, an `orderby` that is not
 *    `<sortable field> asc`, a `select` naming an unknown field, batches over 1000 actions.
 *
 * Consistency: this fake is STRICT — a write is visible to the very next search. The real service
 * is near-real-time with no refresh control. That delta is part of what the (FAKE) label prices,
 * and the live smoke covers it by polling.
 *
 * `documents(index)` hands out the LIVE map so the kit's out-of-band falsifier can corrupt a stored
 * vector without going through the store's API.
 */

export interface AzureSearchFakeCall {
  readonly method: string;
  readonly path: string;
  readonly body?: unknown;
}

interface FieldDef {
  readonly name: string;
  readonly type: string;
  readonly key?: boolean;
  readonly filterable?: boolean;
  readonly sortable?: boolean;
}

interface FakeIndex {
  fields: Map<string, FieldDef>;
  readonly docs: Map<string, Record<string, unknown>>;
}

export interface AzureAISearchFakeService {
  readonly client: AzureSearchHttpClient;
  /** Every request, recorded — the wiring tests read shapes off this. */
  readonly calls: AzureSearchFakeCall[];
  /** LIVE document map for an index — the out-of-band seam the stored-vector falsifier uses. */
  documents(indexName: string): Map<string, Record<string, unknown>>;
  indexNames(): string[];
}

const INDEX_NAME = /^[a-z0-9][a-z0-9_-]*$/;
const KEY_CHARSET = /^[A-Za-z0-9=_-]+$/;
const TOKEN_LITERAL = /^[A-Za-z0-9=_-]*$/;

function fail(status: number, message: string): never {
  throw new Error(`azure-ai-search(fake) ${status}: ${message}`);
}

function assertIndexName(name: string): void {
  if (name.length < 2 || name.length > 128 || !INDEX_NAME.test(name) || /[-_][-_]/.test(name)) {
    fail(400, `invalid index name ${JSON.stringify(name)}`);
  }
}

function assertKey(key: unknown): string {
  if (typeof key !== "string" || key.length === 0 || key.length > 1024 || !KEY_CHARSET.test(key) || key.startsWith("_")) {
    fail(400, `invalid document key ${JSON.stringify(key)}`);
  }
  return key;
}

/** Parse ONE clause of the driver's grammar. Anything else — parens, `or`, `not`, a literal with a
 * quote or space in it — is a 400, never a shrug. */
function parseClause(clause: string, index: FakeIndex): (doc: Record<string, unknown>) => boolean {
  const searchIn = /^search\.in\((\w+), '([^']*)', ','\)$/.exec(clause);
  if (searchIn !== null) {
    const [, field, list] = searchIn;
    assertFilterable(index, field!);
    const values = new Set(list!.split(","));
    for (const value of values) {
      if (!TOKEN_LITERAL.test(value)) {
        fail(400, `search.in literal outside the token charset: ${JSON.stringify(value)}`);
      }
    }
    return (doc) => values.has(String(doc[field!]));
  }
  const comparison = /^(\w+) (eq|gt) '([^']*)'$/.exec(clause);
  if (comparison !== null) {
    const [, field, op, literal] = comparison;
    assertFilterable(index, field!);
    if (!TOKEN_LITERAL.test(literal!)) {
      fail(400, `filter literal outside the token charset: ${JSON.stringify(literal)}`);
    }
    if (op === "eq") {
      return (doc) => String(doc[field!]) === literal;
    }
    return (doc) => String(doc[field!]) > literal!;
  }
  fail(400, `filter clause outside the driver's grammar: ${JSON.stringify(clause)}`);
}

function assertFilterable(index: FakeIndex, field: string): void {
  const def = index.fields.get(field);
  if (def === undefined) {
    fail(400, `unknown filter field ${JSON.stringify(field)}`);
  }
  if (def.filterable !== true) {
    fail(400, `field ${JSON.stringify(field)} is not filterable`);
  }
}

function parseFilter(filter: string, index: FakeIndex): (doc: Record<string, unknown>) => boolean {
  if (filter.includes("(") && !filter.includes("search.in(")) {
    fail(400, `parenthesized filters are outside the driver's grammar: ${JSON.stringify(filter)}`);
  }
  const predicates = filter.split(" and ").map((clause) => parseClause(clause.trim(), index));
  return (doc) => predicates.every((predicate) => predicate(doc));
}

export function createAzureAISearchFakeService(): AzureAISearchFakeService {
  const indexes = new Map<string, FakeIndex>();
  const calls: AzureSearchFakeCall[] = [];

  const indexFor = (name: string): FakeIndex => {
    const index = indexes.get(name);
    if (index === undefined) {
      fail(404, `index ${JSON.stringify(name)} does not exist`);
    }
    return index;
  };

  const putIndex = (name: string, body: unknown): unknown => {
    assertIndexName(name);
    const definition = body as { name?: unknown; fields?: unknown };
    if (definition?.name !== name) {
      fail(400, `body.name ${JSON.stringify(definition?.name)} does not match the path index ${JSON.stringify(name)}`);
    }
    if (!Array.isArray(definition.fields) || definition.fields.length === 0) {
      fail(400, "an index needs a fields array");
    }
    const fields = new Map<string, FieldDef>();
    let keys = 0;
    for (const field of definition.fields as FieldDef[]) {
      if (typeof field?.name !== "string" || typeof field.type !== "string") {
        fail(400, `malformed field ${JSON.stringify(field)}`);
      }
      if (field.key === true) {
        keys += 1;
        if (field.type !== "Edm.String") {
          fail(400, "the key field must be Edm.String");
        }
      }
      fields.set(field.name, field);
    }
    if (keys !== 1) {
      fail(400, `an index needs exactly one key field, got ${keys}`);
    }
    const existing = indexes.get(name);
    if (existing !== undefined) {
      existing.fields = fields; // update keeps documents, as the service's PUT does
    } else {
      indexes.set(name, { fields, docs: new Map() });
    }
    return { name };
  };

  const applyBatch = (name: string, body: unknown): unknown => {
    const index = indexFor(name);
    const actions = (body as { value?: unknown })?.value;
    if (!Array.isArray(actions)) {
      fail(400, "a batch needs a value array");
    }
    if (actions.length > 1000) {
      fail(400, `a batch is capped at 1000 actions, got ${actions.length}`);
    }
    const keyField = [...index.fields.values()].find((field) => field.key === true)!.name;
    const results: Record<string, unknown>[] = [];
    for (const action of actions as Record<string, unknown>[]) {
      const kind = action["@search.action"];
      const item = (status: boolean, statusCode: number, errorMessage?: string) => {
        results.push({ key: action[keyField], status, statusCode, ...(errorMessage !== undefined ? { errorMessage } : {}) });
      };
      if (kind !== "upload" && kind !== "merge" && kind !== "mergeOrUpload" && kind !== "delete") {
        fail(400, `unknown @search.action ${JSON.stringify(kind)}`);
      }
      let key: string;
      try {
        key = assertKey(action[keyField]);
      } catch (error) {
        results.push({ key: action[keyField], status: false, statusCode: 400, errorMessage: String(error) });
        continue;
      }
      if (kind === "delete") {
        index.docs.delete(key);
        item(true, 200); // deleting an absent key still reports success — the documented behavior
        continue;
      }
      let bad: string | undefined;
      for (const [field, value] of Object.entries(action)) {
        if (field === "@search.action") {
          continue;
        }
        const def = index.fields.get(field);
        if (def === undefined) {
          bad = `unknown field ${JSON.stringify(field)}`;
          break;
        }
        if (def.type === "Edm.String" && typeof value !== "string") {
          bad = `field ${JSON.stringify(field)} must be a string`;
          break;
        }
        if (def.type === "Edm.Int32" && (typeof value !== "number" || !Number.isInteger(value))) {
          bad = `field ${JSON.stringify(field)} must be an Int32`;
          break;
        }
      }
      if (bad !== undefined) {
        item(false, 400, bad);
        continue;
      }
      if (kind === "merge" && !index.docs.has(key)) {
        item(false, 404, "merge target does not exist");
        continue;
      }
      const existed = index.docs.has(key);
      const previous = kind === "upload" ? {} : (index.docs.get(key) ?? {});
      const { "@search.action": _action, ...fields } = action;
      index.docs.set(key, { ...previous, ...fields });
      item(true, existed ? 200 : 201);
    }
    return { value: results };
  };

  const search = (name: string, body: unknown): unknown => {
    const index = indexFor(name);
    const request = (body ?? {}) as Record<string, unknown>;
    for (const key of Object.keys(request)) {
      if (!["search", "filter", "orderby", "select", "top"].includes(key)) {
        fail(400, `search property ${JSON.stringify(key)} is outside the driver's contract (skip included: the service caps it at 100k)`);
      }
    }
    if (request.search !== "*") {
      fail(400, `this fake serves only match-all (search: "*"), got ${JSON.stringify(request.search)}`);
    }
    const top = request.top;
    if (typeof top !== "number" || !Number.isInteger(top) || top < 1 || top > 1000) {
      fail(400, `top must be an integer in 1..1000, got ${JSON.stringify(top)}`);
    }
    const orderby = request.orderby;
    const orderMatch = typeof orderby === "string" ? /^(\w+) asc$/.exec(orderby) : null;
    if (orderMatch === null) {
      fail(400, `orderby must be "<field> asc", got ${JSON.stringify(orderby)}`);
    }
    const orderField = orderMatch[1]!;
    if (index.fields.get(orderField)?.sortable !== true) {
      fail(400, `orderby field ${JSON.stringify(orderField)} is not sortable`);
    }
    const select = typeof request.select === "string" ? request.select.split(",") : fail(400, "select is required by the driver's contract");
    for (const field of select) {
      if (!index.fields.has(field)) {
        fail(400, `select names unknown field ${JSON.stringify(field)}`);
      }
    }
    const predicate = typeof request.filter === "string" ? parseFilter(request.filter, index) : () => true;
    const hits = [...index.docs.values()]
      .filter(predicate)
      .sort((a, b) => (String(a[orderField]) < String(b[orderField]) ? -1 : String(a[orderField]) > String(b[orderField]) ? 1 : 0))
      .slice(0, top)
      .map((doc) => {
        const projected: Record<string, unknown> = { "@search.score": 1 };
        for (const field of select) {
          if (doc[field] !== undefined) {
            projected[field] = doc[field];
          }
        }
        return projected;
      });
    return { value: hits };
  };

  const client: AzureSearchHttpClient = {
    async request(method: string, path: string, body?: unknown): Promise<unknown> {
      calls.push({ method, path, ...(body !== undefined ? { body } : {}) });
      const indexPut = /^\/indexes\('([^']+)'\)$/.exec(path);
      if (indexPut !== null && method === "PUT") {
        return putIndex(indexPut[1]!, body);
      }
      if (indexPut !== null && method === "DELETE") {
        indexFor(indexPut[1]!);
        indexes.delete(indexPut[1]!);
        return undefined;
      }
      const docsRoute = /^\/indexes\('([^']+)'\)\/docs\/(search\.index|search\.post\.search)$/.exec(path);
      if (docsRoute !== null && method === "POST") {
        return docsRoute[2] === "search.index" ? applyBatch(docsRoute[1]!, body) : search(docsRoute[1]!, body);
      }
      fail(404, `no fake route for ${method} ${path}`);
    }
  };

  return {
    client,
    calls,
    documents: (indexName: string) => indexFor(indexName).docs,
    indexNames: () => [...indexes.keys()]
  };
}
