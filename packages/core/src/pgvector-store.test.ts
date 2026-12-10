import { describe, expect, it, vi } from "vitest";
import type { Doc, MmrSearchOptions, VectorStore, VectorStoreFilter } from "./vector-store.js";
import type { BatchMemoryEmbedder } from "./vertex-embedder.js";

// Load only at test time: a tests-only checkout must fail each named case, not suite collection.
const modulePath = "./pgvector-store.js";
const load = () => import(modulePath) as Promise<typeof import("./pgvector-store.js")>;
type Embedder = Pick<BatchMemoryEmbedder, "dimensions" | "embedBatch">;
type Distance = "cosine" | "l2" | "inner";
type Row = Record<string, unknown>;
const tenant = "tenant 'west'";
const defaultRelation = '"public"."omega_vectors"';
const metrics = [
  ["cosine", "<=>", "vector_cosine_ops"],
  ["l2", "<->", "vector_l2_ops"],
  ["inner", "<#>", "vector_ip_ops"]
] as const;

// Fixtures are already in effective distance/id order. Simulate the outer page, not the
// individual LIMITs of a query that merges nonzero and stored-zero candidates.
function pageOf(text: string, values: unknown[]) {
  const match = /\blimit\s+\$(\d+)(?:\s+offset\s+\$(\d+))?\s*;?\s*$/i.exec(text);
  if (!match) throw new Error('Expected a bound outer page');
  return { limit: Number(values[Number(match[1]) - 1]), offset: match[2] ? Number(values[Number(match[2]) - 1]) : 0 };
}
function recorder(rows: ReturnType<typeof row>[] = [], indexedRows = rows) {
  const calls: { text: string; values: unknown[] }[] = [];
  let inTransaction = false;
  const client = {
    async query(text: string, values: unknown[] = []) {
      calls.push({ text, values: structuredClone(values) });
      if (sql(text) === 'begin') inTransaction = true;
      if (['commit', 'rollback'].includes(sql(text))) inTransaction = false;
      if (!/^\s*(?:select|with)\b/i.test(text)) return { rows: [] };
      const { limit, offset } = pageOf(text, values);
      const source = inTransaction || /\bas\s+materialized\b/i.test(text) ? rows : indexedRows;
      const page = source.slice(offset, offset + limit);
      if (!/\bas\s+"?score"?\b/i.test(text)) return { rows: page };
      const zeroQuery = (JSON.parse(String(values[1])) as number[]).every(n => n === 0);
      return { rows: page.map(({ distance: d, ...fields }) => ({ ...fields,
        score: zeroQuery ? 0 : text.includes('<=>') ? 1 - d : text.includes('<->') ? 1 - d * d / 2 : -d
      })) };
    }
  };
  return { calls, client };
}
function embedder(vector: number[] = [3, 4]): Embedder {
  return { dimensions: 2, embedBatch: vi.fn(async (texts: readonly string[]) => texts.map(() => [...vector])) };
}
const doc = (id: string, pageContent = id, metadata: Row = {}): Doc => ({ id, pageContent, metadata });
function row(id: string, distance: number, embedding: number[] | string, metadata: Row = {}) {
  return { id, content: `text ${id}`, distance, embedding, metadata };
}
const ids = (docs: Doc[]) => docs.map((item) => item.id);

// Compare SQL clauses, disregarding case, whitespace, and optional quotes on column names.
// Relation quoting is checked separately against the original statement.
const sql = (text: string) => text.toLowerCase().replaceAll('"', '').replace(/\s+/g, ' ')
  .replace(/\s*([(),=])\s*/g, '$1').replace(/\s*::\s*/g, '::').trim().replace(/;$/, '');
// The retry must run on this same client, with transaction-local settings and unchanged page binds.
function checkRetry(calls: ReturnType<typeof recorder>['calls'], end = 'commit') {
  const read = calls[0]!;
  expect(calls.map(({ text }) => sql(text))).toEqual([
    sql(read.text), 'begin', 'set local enable_indexscan=off', 'set local enable_bitmapscan=off', sql(read.text), end
  ]);
  expect(calls[4]).toEqual(read);
}
function checkVector(literal: unknown, expected: number[]) {
  expect(typeof literal).toBe('string');
  const vector: unknown = JSON.parse(String(literal));
  expect(vector).toEqual(expected.map((n) => expect.closeTo(n, 8)));
}
function checkSearch(text: string, operator: string, filtered = false) {
  const query = sql(text);
  expect(text).toContain(defaultRelation);
  expect(query).toMatch(/^(?:select|with) /);
  for (const field of ['id', 'content', 'metadata']) expect(query).toMatch(new RegExp(`\\b${field}\\b`));
  expect(query.replaceAll(' ', '')).toContain(`embedding${operator}$2::vector`);
  expect(query).toContain('from public.omega_vectors where collection=$1');
  if (filtered) expect(query).toMatch(/\band metadata\s*@>\s*\$3::jsonb\b/);
  else expect(query).not.toContain('@>');
  expect(query).toMatch(/order by .+?(?: asc)?,id(?: collate c)?(?: asc)? limit \$\d+$/);
  expect(query).toMatch(filtered ? /limit \$4$/ : /limit \$3$/);
}

describe('PgVectorStore', () => {
  it.each(metrics)('initializes a 1536-dimensional quoted relation once, with a composite key and the %s HNSW operator class', async (distance, _operator, opclass) => {
    const { PgVectorStore } = await load();
    const { calls, client } = recorder();
    const relation = '"Tenant_A"."Docs"';
    const store = new PgVectorStore({ client, embedder: { ...embedder(), dimensions: 1536 }, schema: 'Tenant_A', table: 'Docs', distance, index: 'hnsw' });
    expect(calls).toHaveLength(0);
    await store.delete(['a']);
    await store.delete(['b']);
    expect(calls).toHaveLength(4);
    const [table, index] = calls;
    expect(sql(table!.text)).toMatch(/^create table if not exists tenant_a\.docs\(/);
    for (const field of ['collection text', 'id text', 'content text', 'metadata jsonb', 'embedding vector(1536)', 'primary key(collection,id)']) {
      expect(sql(table!.text)).toContain(field);
    }
    expect(sql(index!.text)).toMatch(new RegExp(`^create index if not exists \\w+ on tenant_a\\.docs using hnsw\\(embedding ${opclass}\\)`));
    expect(calls.every(({ text }) => text.includes(relation))).toBe(true);
    expect(calls.some(({ text }) => /create\s+extension/i.test(text))).toBe(false);
    expect([table!.values, index!.values]).toEqual([[], []]);
  });

  it.each([
    [1536, {}], [3072, {}], [3072, { index: 'hnsw' }], [1536, { index: 'none' }]
  ] as const)('creates vector(%i) without an index for options %j', async (dimensions, options) => {
    const { PgVectorStore } = await load();
    const { calls, client } = recorder();
    await new PgVectorStore({ client, embedder: { ...embedder(), dimensions }, ...options }).delete(['id']);
    expect(calls.map(({ text }) => sql(text).split(' ')[0])).toEqual(['create', 'delete']);
    expect(sql(calls[0]!.text)).toContain(`embedding vector(${dimensions})`);
  });

  it.each([{}, { index: 'none' }] as const)('materializes eligible rows before ranking a pre-indexed table with options %j', async (options) => {
    const { PgVectorStore } = await load();
    const { calls, client } = recorder([row('match', 0, '[1,0]', { team: 'west' })], []);
    const store = new PgVectorStore({ client, embedder: embedder(), collection: tenant, createTable: false, ...options });
    expect(ids(await store.similaritySearch('q', 2, { team: 'west' }))).toEqual(['match']);
    expect(calls).toHaveLength(1);
    const query = sql(calls[0]!.text);
    const cte = /^with (\w+) as materialized\(select .+? from public\.omega_vectors where collection=\$1 and metadata\s*@>\s*\$3::jsonb\)/.exec(query);
    expect(cte).not.toBeNull();
    const ranking = query.slice(cte![0].length);
    expect(ranking).toContain(`from ${cte![1]}`);
    expect(ranking).not.toContain('public.omega_vectors');
    expect(ranking).toMatch(/order by .+,id(?: collate c)?(?: asc)? limit \$4$/);
  });

  it('replaces a short filtered HNSW result with the exact k nearest rows', async () => {
    const { PgVectorStore } = await load();
    const rows = ['a', 'b', 'c'].map(id => row(id, 0, '[1,0]', { team: 'west' }));
    const { calls, client } = recorder(rows, [rows[2]!]);
    const store = new PgVectorStore({ client, embedder: embedder([1, 0]), collection: tenant, index: 'hnsw', createTable: false });
    expect(ids(await store.similaritySearch('q', 2, { team: 'west' }))).toEqual(['a', 'b']);
    checkRetry(calls);
    checkSearch(calls[0]!.text, '<=>', true);
    expect(calls[0]!.values).toEqual([tenant, '[1,0]', '{"team":"west"}', 2]);
  });

  it('retries when HNSW fills k but not fetchK before selecting diverse MMR results', async () => {
    const { PgVectorStore } = await load();
    const rows = [row('a', 0, '[1,0]'), row('b', 0, '[1,0]'), row('c', 1, '[0,1]')];
    const { calls, client } = recorder(rows, rows.slice(0, 2));
    const store = new PgVectorStore({ client, embedder: embedder([1, 0]), index: 'hnsw', createTable: false });
    expect(ids(await store.maxMarginalRelevanceSearch('q', { k: 2, fetchK: 3, lambda: 0 }))).toEqual(['a', 'c']);
    checkRetry(calls);
    expect(calls[0]!.values.at(-1)).toBe(3);
  });

  it('rolls back a failed exact retry and propagates a safe search error', async () => {
    const { PgVectorStore, PgVectorStoreError } = await load();
    const { calls, client } = recorder();
    let reads = 0;
    const pinned = { async query(text: string, values?: unknown[]) {
      const result = await client.query(text, values);
      if (/^\s*(?:select|with)\b/i.test(text) && ++reads === 2) throw Object.assign(new Error('private binds'), { code: '57014' });
      return result;
    } };
    const store = new PgVectorStore({ client: pinned, embedder: embedder(), index: 'hnsw', createTable: false });
    const pending = store.similaritySearch('q', 1);
    await expect(pending).rejects.toBeInstanceOf(PgVectorStoreError);
    await expect(pending).rejects.toMatchObject({ code: 'database_error', operation: 'search', sqlState: '57014' });
    checkRetry(calls, 'rollback');
  });

  it('rejects an unsupported index option before any SQL', async () => {
    const { PgVectorStore } = await load();
    const { calls, client } = recorder();
    const options = { client, embedder: embedder(), index: 'btree' as 'hnsw' };
    expect(() => new PgVectorStore(options)).toThrow(TypeError);
    expect(calls).toEqual([]);
  });

  it('rejects invalid identifiers, distance, and dimensions before any SQL', async () => {
    const { PgVectorStore } = await load();
    const { calls, client } = recorder();
    const options = { client, embedder: embedder() };
    for (const bad of ['', '1bad', 'two.parts', 'odd"name', 'dash-name', 'x\n', 'a'.repeat(64)]) {
      expect(() => new PgVectorStore({ ...options, schema: bad })).toThrow(TypeError);
      expect(() => new PgVectorStore({ ...options, table: bad })).toThrow(TypeError);
    }
    expect(() => new PgVectorStore({ ...options, table: 'a'.repeat(63) })).not.toThrow();
    expect(() => new PgVectorStore({ ...options, distance: 'other' as Distance })).toThrow(TypeError);
    for (const dimensions of [0, -1, 1.5, Infinity, NaN]) {
      expect(() => new PgVectorStore({ ...options, embedder: { ...options.embedder, dimensions } })).toThrow(TypeError);
    }
    expect(calls).toEqual([]);
  });

  it('upserts the last document for each effective id in one collection-scoped statement', async () => {
    const { PgVectorStore } = await load();
    const { calls, client } = recorder();
    const batch = vi.fn(async (texts: readonly string[]) => texts.map((text) => text === 'second' ? [0, 6] : text === "last ' content" ? [3, 4] : [-1, 0]));
    const store: VectorStore = new PgVectorStore({ client, embedder: { dimensions: 2, embedBatch: batch }, collection: tenant, createTable: false });
    const documents = [doc('ignored', 'first'), doc('ignored', 'second'), doc('ignored', "last ' content", { private: "value '" })];
    const result = await store.addDocuments(documents, { ids: ["id 'A", 'id B', "id 'A"] });
    expect(result).toEqual(["id 'A", 'id B', "id 'A"]);
    expect(batch.mock.calls).toHaveLength(1);
    expect(batch).toHaveBeenCalledWith(expect.arrayContaining(['second', "last ' content"]), 'document');
    expect(calls).toHaveLength(1);
    const { text, values } = calls[0]!;
    expect(text).toContain(defaultRelation);
    const query = sql(text);
    expect(query).toMatch(/^insert into public\.omega_vectors\(collection,id,content,metadata,embedding\)values\(\$1,\$2,\$3,\$4(?:::jsonb)?,\$5(?:::vector)?\),\(\$1,\$6,\$7,\$8(?:::jsonb)?,\$9(?:::vector)?\)on conflict\(collection,id\)do update set /);
    for (const field of ['content', 'metadata', 'embedding']) expect(query).toContain(`${field}=excluded.${field}`);
    expect(values).toHaveLength(9);
    expect(values[0]).toBe(tenant);
    for (const payload of [tenant, ...result, 'second', "last ' content", 'private']) expect(text).not.toContain(payload);
    const entries = [values.slice(1, 5), values.slice(5, 9)];
    expect(entries.map(([id]) => id).sort()).toEqual(["id 'A", 'id B'].sort());
    for (const [id, content, json, literal] of entries) {
      const last = id === "id 'A";
      expect(content).toBe(last ? "last ' content" : 'second');
      expect(JSON.parse(String(json))).toEqual(last ? documents[2]!.metadata : {});
      checkVector(literal, last ? [0.6, 0.8] : [0, 1]);
    }
  });

  it('assigns missing ids and snapshots input before asynchronous embedding', async () => {
    const { PgVectorStore } = await load();
    const { calls, client } = recorder();
    let resolve!: (v: number[][]) => void;
    const embedding = new Promise<number[][]>((r) => { resolve = r; });
    const store = new PgVectorStore({ client, embedder: { dimensions: 2, embedBatch: () => embedding }, createTable: false });
    const input = { pageContent: 'original', metadata: { n: 1 } };
    const pending = store.addDocuments([input]);
    input.pageContent = 'changed';
    input.metadata.n = 2;
    resolve([[0, 0]]);
    const [id] = await pending;
    expect(id).toEqual(expect.any(String));
    expect(id).not.toBe('');
    expect(calls[0]!.values.slice(0, 3)).toEqual(['default', id, 'original']);
    expect(JSON.parse(String(calls[0]!.values[3]))).toEqual({ n: 1 });
    checkVector(calls[0]!.values[4], [0, 0]);
  });

  it('deletes only bound ids in the selected collection and skips empty batches', async () => {
    const { PgVectorStore } = await load();
    const { calls, client } = recorder();
    const store = new PgVectorStore({ client, embedder: embedder(), collection: tenant, createTable: false });
    expect(await store.addDocuments([])).toEqual([]);
    await store.delete([]);
    expect(calls).toHaveLength(0);
    await store.delete(["doc'1", 'missing']);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.text).toContain(defaultRelation);
    expect(sql(calls[0]!.text)).toBe('delete from public.omega_vectors where collection=$1 and id=any($2::text[])');
    expect(calls[0]!.values).toEqual([tenant, ["doc'1", 'missing']]);
  });

  it.each(metrics)('searches via %s distance, a normalized vector and id tie-break; returns cosine scores', async (distance, operator) => {
    const { PgVectorStore } = await load();
    // The SELECT projects an orthogonal effective distance for a stored zero before ORDER/LIMIT.
    const distances = { cosine: [0, 0.4, 1, 2], l2: [0, Math.sqrt(0.8), Math.SQRT2, 2], inner: [-1, -0.6, 0, 1] }[distance];
    const rows = [row('aligned', distances[0]!, '[1,0]'), row('partial', distances[1]!, '[0.6,0.8]'),
      row('zero', distances[2]!, '[0,0]'), row('opposed', distances[3]!, '[-1,0]', { category: 'x' })];
    const { calls, client } = recorder(rows);
    const embed = embedder([7, 0]);
    const store = new PgVectorStore({ client, embedder: embed, distance, collection: tenant, createTable: false });
    const result = await store.similaritySearchWithScore('a private query');
    expect(result.map(([d]) => d)).toEqual(rows.map((r) => doc(r.id, r.content, r.metadata)));
    for (const [i, expected] of [1, 0.6, 0, -1].entries()) expect(result[i]![1]).toBeCloseTo(expected);
    expect(calls).toHaveLength(1);
    const { text, values } = calls[0]!;
    checkSearch(text, operator);
    expect(values).toHaveLength(3);
    expect(values[0]).toBe(tenant);
    checkVector(values[1], [1, 0]);
    expect(values[2]).toBe(4);
    expect(text).not.toContain('a private query');
    expect(text).not.toContain(tenant);
    expect(embed.embedBatch).toHaveBeenCalledWith(['a private query'], 'query');
  });

  it.each(metrics)('orders the %s index scan by bare distance then id, and projects score', async (distance, operator) => {
    const { PgVectorStore } = await load();
    const { calls, client } = recorder();
    await new PgVectorStore({ client, embedder: embedder(), createTable: false, distance, index: 'hnsw' }).similaritySearch('q', 1);
    const query = sql(calls[0]!.text);
    expect(query).toMatch(new RegExp(`order by embedding\\s*${operator}\\s*\\$2::vector(?: asc)?,id(?: collate c)?(?: asc)? limit\\b`));
    expect(query).toMatch(/\bas score\b/);
  });

  it.each(['cosine', 'l2'] as const)('ranks stored zeros at orthogonal relevance before the final %s LIMIT', async (distance) => {
    const { PgVectorStore } = await load();
    const { calls, client } = recorder();
    await new PgVectorStore({ client, embedder: embedder(), createTable: false, distance }).similaritySearch('query', 1);
    const query = sql(calls[0]!.text);
    // Zero gives NaN for cosine and raw L2=1 (not sqrt(2)). A raw scan alone gets both wrong.
    expect(query).toContain('union all');
    const finalOrder = query.slice(query.lastIndexOf('order by '));
    expect(finalOrder).toMatch(/^order by (?:\w*distance(?: asc)?|score desc),id(?: collate c)?(?: asc)? limit \$3$/);
  });

  it.each(metrics)('returns zero cosine for zero queries under %s', async (distance) => {
    const { PgVectorStore } = await load();
    const { client } = recorder([row('unit', distance === 'inner' ? 0 : 1, '[0,1]')]);
    const store = new PgVectorStore({ client, embedder: embedder([0, 0]), createTable: false, distance });
    expect((await store.similaritySearchWithScore('zero'))[0]![1]).toBeCloseTo(0);
  });

  it('compiles only enumerable own metadata fields to one bound jsonb containment predicate', async () => {
    const { PgVectorStore } = await load();
    const { calls, client } = recorder();
    const filter = Object.assign(Object.create({ inherited: 'ignored' }) as Row, { "team'key": "a'b", count: 3, enabled: false });
    Object.defineProperty(filter, 'hidden', { value: 1 });
    const store = new PgVectorStore({ client, embedder: embedder(), collection: tenant, createTable: false });
    await store.similaritySearch('q', 2, filter);
    const { text, values } = calls[0]!;
    checkSearch(text, '<=>', true);
    expect(values).toHaveLength(4);
    expect(values[0]).toBe(tenant);
    checkVector(values[1], [0.6, 0.8]);
    expect(JSON.parse(String(values[2]))).toEqual({ "team'key": "a'b", count: 3, enabled: false });
    expect(values[3]).toBe(2);
    for (const payload of [tenant, "team'key", "a'b", 'inherited', 'hidden']) expect(text).not.toContain(payload);
  });

  it('never widens unrepresentable strict equality filters to match all or to recursive containment', async () => {
    const { PgVectorStore } = await load();
    const { calls, client } = recorder([row('unexpected', 1, '[0,1]')]);
    const store = new PgVectorStore({ client, embedder: embedder() });
    for (const value of [undefined, NaN, {}, [], () => 1]) expect(await store.similaritySearch('q', 1, { field: value })).toEqual([]);
    expect(calls).toEqual([]);
  });

  it('rejects non-JSON metadata before any part of a batch is persisted', async () => {
    const { PgVectorStore } = await load();
    const { calls, client } = recorder();
    const store = new PgVectorStore({ client, embedder: embedder() });
    const cycle: Row = {}; cycle.self = cycle;
    for (const invalid of [cycle, { value: Infinity }, { value: new Date(0) }, { missing: undefined }]) {
      await expect(store.addDocuments([doc('first'), doc('bad', 'bad', invalid)])).rejects.toThrow(TypeError);
    }
    expect(calls).toEqual([]);
  });

  it('over-fetches predicate candidates fourfold, then filters disposable documents before truncating', async () => {
    const { PgVectorStore } = await load();
    const { client, calls } = recorder(['a', 'b', 'c', 'd', 'e'].map((id, i) => row(id, 1, '[0,1]', { keep: i >= 2 })));
    const store = new PgVectorStore({ client, embedder: embedder(), createTable: false });
    const found = await store.similaritySearch('q', 2, (candidate) => {
      candidate.pageContent = '';
      const keep = candidate.metadata.keep;
      candidate.metadata.keep = false;
      return keep === true;
    });
    expect(found).toEqual([doc('c', 'text c', { keep: true }), doc('d', 'text d', { keep: true })]);
    expect(calls[0]!.values.at(-1)).toBe(8);
    checkSearch(calls[0]!.text, '<=>');
  });

  it.each(['similarity', 'MMR'] as const)('pages %s past four rejected ties and stops at the first matching page', async (mode) => {
    const { PgVectorStore } = await load();
    const rows = Array.from('abcdefghijkl', id => row(id, 1, '[0,1]'));
    const { calls, client } = recorder(rows);
    const embed = embedder([1, 0]);
    const store = new PgVectorStore({ client, embedder: embed, collection: tenant, createTable: false });
    const visited: string[] = [];
    const filter = (d: Doc) => {
      expect(visited).not.toContain(d.id);
      visited.push(d.id!);
      return d.id === 'e';
    };
    const docs = mode === 'similarity' ? await store.similaritySearch('q', 1, filter)
      : await store.maxMarginalRelevanceSearch('q', { k: 2, fetchK: 1, filter });
    expect(ids(docs)).toEqual(['e']);
    expect(visited.slice(0, 5)).toEqual(['a', 'b', 'c', 'd', 'e']);
    expect(calls.map(({ text, values }) => pageOf(text, values))).toEqual([{ limit: 4, offset: 0 }, { limit: 4, offset: 4 }]);
    expect(calls[0]!.text).not.toMatch(/\boffset\b/i);
    for (const { text, values } of calls) {
      expect(values.slice(0, 2)).toEqual([tenant, '[1,0]']);
      const query = sql(text);
      expect(query.slice(query.lastIndexOf('order by '))).toMatch(/^order by .+,id(?: collate c)?(?: asc)? limit \$3(?: offset \$4)?$/);
    }
    expect(embed.embedBatch).toHaveBeenCalledTimes(1);
  });

  it('retries a short HNSW predicate page before testing it and continues through the exact order', async () => {
    const { PgVectorStore } = await load();
    const rows = Array.from('abcdef', id => row(id, 1, '[0,1]'));
    const { calls, client } = recorder(rows, [rows[5]!]);
    const store = new PgVectorStore({ client, embedder: embedder(), index: 'hnsw', createTable: false });
    const visited: string[] = [];
    const found = await store.similaritySearch('q', 1, d => {
      visited.push(d.id!);
      return d.id === 'e';
    });
    expect(ids(found)).toEqual(['e']);
    expect(visited).toEqual(Array.from('abcde'));
    expect(pageOf(calls[0]!.text, calls[0]!.values)).toEqual({ limit: 4, offset: 0 });
    checkRetry(calls.slice(0, 6));
    expect(calls).toHaveLength(7);
    expect(pageOf(calls[6]!.text, calls[6]!.values)).toEqual({ limit: 4, offset: 4 });
  });

  it('does not use a full approximate page as an offset into a different exact ordering', async () => {
    const { PgVectorStore } = await load();
    const rows = Array.from('abcdef', id => row(id, 1, '[0,1]'));
    const { calls, client } = recorder(rows, rows.slice(1, 5));
    const store = new PgVectorStore({ client, embedder: embedder(), index: 'hnsw', createTable: false });
    const visited: string[] = [];
    expect(ids(await store.similaritySearch('q', 1, d => {
      visited.push(d.id!);
      return d.id === 'f';
    }))).toEqual(['f']);
    expect(visited).toEqual(Array.from('bcdeaf'));
    expect(calls.map(c => pageOf(c.text, c.values).offset)).toEqual([0, 0, 4]);
  });

  it('stops at a short last page when every ranked candidate is rejected', async () => {
    const { PgVectorStore } = await load();
    const { calls, client } = recorder(Array.from('abcdef', id => row(id, 1, '[0,1]')));
    const store = new PgVectorStore({ client, embedder: embedder(), createTable: false });
    const seen: string[] = [];
    const found = await store.similaritySearch('q', 1, d => {
      expect(seen).not.toContain(d.id);
      seen.push(d.id!);
      return false;
    });
    expect(found).toEqual([]);
    expect(seen).toEqual(Array.from('abcdef'));
    expect(calls.map(({ text, values }) => pageOf(text, values))).toEqual([{ limit: 4, offset: 0 }, { limit: 4, offset: 4 }]);
  });

  it('filters before bounding the MMR pool, balances diversity and limits k by fetchK', async () => {
    const { PgVectorStore } = await load();
    const { calls, client } = recorder([row('excluded', 0, '[1,0]'), row('best', 0, [1, 0]), row('near', 0.2, '[0.8,0.6]'),
      row('diverse', 1, [0, 1]), row('outside', 2, '[-1,0]')]);
    const store = new PgVectorStore({ client, embedder: embedder([2, 0]), createTable: false });
    const options = { k: 2, fetchK: 3, filter: (d: Doc) => d.id !== 'excluded' };
    expect(ids(await store.maxMarginalRelevanceSearch('q', { ...options, lambda: 0 }))).toEqual(['best', 'diverse']);
    expect(ids(await store.maxMarginalRelevanceSearch('q', { ...options, lambda: 1 }))).toEqual(['best', 'near']);
    expect(ids(await store.maxMarginalRelevanceSearch('q', { ...options, fetchK: 1 }))).toEqual(['best']);
    expect(calls.map(({ values }) => values.at(-1))).toEqual([12, 12, 4]);
    checkSearch(calls[0]!.text, '<=>');
    expect(sql(calls[0]!.text)).toMatch(/\bembedding::text as embedding\b/);
  });

  it('updates MMR redundancy against every selected embedding, not only the most recent', async () => {
    const { PgVectorStore } = await load();
    const diagonal = Math.SQRT1_2;
    const { client } = recorder([row('best', 0, '[1,0]'), row('duplicate', 0, '[1,0]'),
      row('between', 1 - diagonal, [diagonal, diagonal]), row('orthogonal', 1, '[0,1]')]);
    const store = new PgVectorStore({ client, embedder: embedder([1, 0]), createTable: false });
    expect(ids(await store.maxMarginalRelevanceSearch('q', { k: 3, fetchK: 4, lambda: 0 }))).toEqual(['best', 'orthogonal', 'between']);
  });

  it('defaults MMR to 20 candidates and half relevance; equal marginal gains break by id, not candidate order', async () => {
    const { PgVectorStore } = await load();
    const { calls, client } = recorder([row('first', 0, '[1,0]'), row('z', 0, '[1,0]'), row('a', 1, '[0,1]')]);
    const store = new PgVectorStore({ client, embedder: embedder([1, 0]), createTable: false });
    expect(ids(await store.maxMarginalRelevanceSearch('q', { k: 2 }))).toEqual(['first', 'a']);
    expect(calls[0]!.values.at(-1)).toBe(20);
  });

  it('captures both structural methods at construction and preserves each receiver', async () => {
    const { PgVectorStore } = await load();
    const client = { calls: 0, async query() { this.calls++; return { rows: [] }; } };
    const embed = { calls: 0, dimensions: 2, async embedBatch() { this.calls++; return [[0, 1]]; } };
    const store = new PgVectorStore({ client, embedder: embed, createTable: false });
    client.query = () => { throw new Error('replaced query'); };
    embed.embedBatch = () => { throw new Error('replaced embedBatch'); };
    await store.addDocuments([doc('one')]);
    await store.similaritySearch('q');
    expect([client.calls, embed.calls]).toEqual([2, 2]);
  });

  it('ignores inherited configuration, document-id overrides and MMR options', async () => {
    const { PgVectorStore } = await load();
    const { calls, client } = recorder();
    const required = { client, embedder: embedder() };
    expect(() => new PgVectorStore(Object.create(required) as typeof required)).toThrow(TypeError);
    const options = Object.assign(Object.create({ table: 'wrong', collection: 'wrong', distance: 'inner', index: 'hnsw', createTable: false }) as object, required);
    const store = new PgVectorStore(options);
    const inheritedIds = Object.create({ ids: ['wrong'] }) as { ids?: string[] };
    expect(await store.addDocuments([doc('own')], inheritedIds)).toEqual(['own']);
    await store.maxMarginalRelevanceSearch('q', Object.assign(Object.create({ fetchK: 1, filter: () => false }) as object, { k: 1 }));
    expect(calls).toHaveLength(3);
    expect(calls[0]!.text).toMatch(/create table/i);
    expect(calls[1]!.text).toContain(defaultRelation);
    expect(calls[1]!.values.slice(0, 2)).toEqual(['default', 'own']);
    expect(calls[2]!.text).toContain('<=>');
    expect(calls[2]!.values.at(-1)).toBe(20);
    await expect(store.maxMarginalRelevanceSearch('q', Object.create({ k: 1 }) as MmrSearchOptions)).rejects.toThrow(TypeError);
  });

  it('rejects malformed document and query embedding batches before any SQL, including initialization', async () => {
    const { PgVectorStore } = await load();
    const { calls, client } = recorder();
    const embed = embedder();
    const store = new PgVectorStore({ client, embedder: embed });
    for (const bad of [[], [[1, 0], [1]], [[1, 0], [NaN, 0]], [[1, 0], [0, Infinity]], new Array<number[]>(2)]) {
      vi.mocked(embed.embedBatch).mockResolvedValueOnce(bad);
      await expect(store.addDocuments([doc('ok'), doc('bad')])).rejects.toThrow(TypeError);
    }
    for (const bad of [[], [[1]], [[1, 0], [1, 0]], [[NaN, 0]], [new Array<number>(2)]]) {
      vi.mocked(embed.embedBatch).mockResolvedValueOnce(bad);
      await expect(store.similaritySearch('q')).rejects.toThrow(TypeError);
      vi.mocked(embed.embedBatch).mockResolvedValueOnce(bad);
      await expect(store.maxMarginalRelevanceSearch('q', { k: 1 })).rejects.toThrow(TypeError);
    }
    expect(calls).toHaveLength(0);
  });

  it('validates caller inputs before SQL or embedding and short-circuits zero limits', async () => {
    const { PgVectorStore } = await load();
    const { calls, client } = recorder();
    const embed = embedder();
    const store = new PgVectorStore({ client, embedder: embed });
    for (const input of [null, { metadata: {} }, { pageContent: 'q', metadata: null }, Object.create(doc('x'))]) {
      await expect(store.addDocuments([input as Doc])).rejects.toThrow(TypeError);
    }
    for (const invalid of [[], [''], [1], new Array<string>(1)]) {
      await expect(store.addDocuments([doc('x')], { ids: invalid as string[] })).rejects.toThrow(TypeError);
    }
    await expect(store.delete(['ok', ''])).rejects.toThrow(TypeError);
    for (const k of [-1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) await expect(store.similaritySearch('q', k)).rejects.toThrow(TypeError);
    await expect(store.similaritySearch(null as unknown as string)).rejects.toThrow(TypeError);
    for (const bad of [null, [], 'bad']) await expect(store.similaritySearch('q', 1, bad as VectorStoreFilter)).rejects.toThrow(TypeError);
    for (const options of [{ k: -1 }, { k: 1, fetchK: 1.2 }, { k: 1, lambda: -0.1 }, { k: 1, lambda: 1.1 }, { k: 1, lambda: NaN }]) {
      await expect(store.maxMarginalRelevanceSearch('q', options)).rejects.toThrow(TypeError);
    }
    expect(await store.similaritySearch('q', 0)).toEqual([]);
    expect(await store.maxMarginalRelevanceSearch('q', { k: 0 })).toEqual([]);
    expect(await store.maxMarginalRelevanceSearch('q', { k: 1, fetchK: 0 })).toEqual([]);
    expect(calls).toHaveLength(0);
    expect(embed.embedBatch).not.toHaveBeenCalled();
  });

  it('wraps corrupt stored candidate embeddings without exposing row contents or parser errors', async () => {
    const { PgVectorStore, PgVectorStoreError } = await load();
    const privateText = 'private-corrupt-row-text';
    const { client } = recorder([row(privateText, 0, `[${privateText}]`)]);
    const store = new PgVectorStore({ client, embedder: embedder(), createTable: false });
    const failure: unknown = await store.maxMarginalRelevanceSearch('q', { k: 1 }).then(() => undefined, (e: unknown) => e);
    expect(failure).toBeInstanceOf(PgVectorStoreError);
    if (!(failure instanceof Error)) throw new Error('Expected safe decoding error');
    expect(failure).not.toHaveProperty('cause');
    for (const value of [failure.message, failure.stack, JSON.stringify(failure)]) expect(value).not.toContain(privateText);
  });

  it('exposes a payload-free database error with only safe SQLSTATE metadata', async () => {
    const { PgVectorStore, PgVectorStoreError } = await load();
    const secret = 'private-driver-payload';
    const driver = Object.assign(new Error(secret), { code: '22023', parameters: [secret], detail: secret });
    const fail = vi.fn(async (): Promise<{ rows: Row[] }> => { throw driver; });
    const store = new PgVectorStore({ client: { query: fail }, embedder: embedder(), collection: secret, createTable: false });
    for (const state of ['22023', secret, '42P01\n']) {
      driver.code = state;
      const failure: unknown = await store.delete([secret]).then(() => undefined, (e: unknown) => e);
      expect(failure).toBeInstanceOf(PgVectorStoreError);
      if (!(failure instanceof PgVectorStoreError)) throw new Error('Expected safe database error');
      expect(failure.code).toBe('database_error');
      expect(failure.sqlState).toBe(state === '22023' ? state : undefined);
      expect(failure).not.toHaveProperty('cause');
      expect(Object.values(Object.getOwnPropertyDescriptors(failure)).some((d) => d.value === driver)).toBe(false);
      for (const exposed of [failure.message, failure.stack, JSON.stringify(failure)]) expect(exposed).not.toContain(secret);
    }
  });
});
