// In-process stand-in for HydraDB's HTTP query API. Answers the statements HydraDbMemoryStore
// sends. Not a graph database.

interface RecordNode {
  id: number;
  prefix: string;
  rid: string;
  rec: string;
  seq: number;
  bucket?: string;
}

interface VectorNode {
  id: number;
  prefix: string;
  space: string;
  vec: string;
  rid: string;
}

function cell(value: unknown): unknown {
  if (value === null || value === undefined) return { type: "null" };
  if (typeof value === "string") return { type: "string", value };
  if (typeof value === "number")
    return { type: Number.isInteger(value) ? "integer" : "float", value };
  if (typeof value === "boolean") return { type: "boolean", value };
  return { type: "string", value: String(value) };
}

export function hydraDbQueryApiFetch(): {
  fetch: typeof fetch;
  records: RecordNode[];
  requests: { url: string; query: string }[];
} {
  const records: RecordNode[] = [];
  const vectors: VectorNode[] = [];
  const requests: { url: string; query: string }[] = [];

  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const body = JSON.parse(String(init?.body ?? "{}")) as {
      query?: string;
      parameters?: Record<string, unknown>;
    };
    const query = body.query ?? "";
    const parameters = body.parameters ?? {};
    requests.push({ url, query });

    const rows: unknown[][] = [];
    const columns: string[] = [];

    if (
      query.includes("RETURN r.rid AS rid, r.seq AS seq") &&
      query.includes("r.prefix = $prefix") &&
      !query.includes("bucket")
    ) {
      columns.push("rid", "seq");
      for (const record of records.filter((entry) => entry.prefix === parameters.prefix)) {
        rows.push([cell(record.rid), cell(record.seq)]);
      }
    } else if (query.includes("r.bucket IS NULL")) {
      columns.push("rid", "rec");
      for (const record of records.filter(
        (entry) => entry.prefix === parameters.prefix && entry.bucket === undefined,
      )) {
        rows.push([cell(record.rid), cell(record.rec)]);
      }
    } else if (query.includes("UNWIND $rows AS row MERGE (n {id: row.id}) SET n:OmegaRecord")) {
      const batch = parameters.rows as Array<Record<string, unknown>>;
      for (const row of batch) {
        const existing = records.find((entry) => entry.id === row.id);
        const next: RecordNode = {
          id: Number(row.id),
          prefix: String(row.prefix),
          rid: String(row.rid),
          rec: String(row.rec),
          seq: Number(row.seq),
          bucket: String(row.bucket),
        };
        if (existing === undefined) records.push(next);
        else Object.assign(existing, next);
      }
    } else if (query.includes("RETURN r.rec AS rec, r.seq AS seq")) {
      columns.push("rec", "seq");
      let matched = records.filter((entry) => entry.prefix === parameters.prefix);
      if (query.includes("r.bucket = $bucket")) {
        matched = matched.filter((entry) => entry.bucket === parameters.bucket);
      } else if (query.includes("r.bucket IN $buckets")) {
        const buckets = parameters.buckets as string[];
        matched = matched.filter(
          (entry) => entry.bucket !== undefined && buckets.includes(entry.bucket),
        );
      }
      for (const record of matched) {
        rows.push([cell(record.rec), cell(record.seq)]);
      }
    } else if (query.includes("RETURN r.rid AS rid") && query.includes("{id: $id}")) {
      columns.push("rid");
      const found = records.find(
        (entry) => entry.id === parameters.id && entry.prefix === parameters.prefix,
      );
      if (found !== undefined) rows.push([cell(found.rid)]);
    } else if (query.includes("DETACH DELETE v")) {
      const keep = vectors.filter((entry) => {
        const record = records.find(
          (candidate) => candidate.rid === entry.rid && candidate.prefix === entry.prefix,
        );
        return !(
          record !== undefined &&
          record.id === parameters.id &&
          record.prefix === parameters.prefix
        );
      });
      vectors.length = 0;
      vectors.push(...keep);
    } else if (
      query.includes("DETACH DELETE r") ||
      (query.includes("DETACH DELETE n") && query.includes("OmegaRecord"))
    ) {
      const prefix = parameters.prefix;
      for (let i = records.length - 1; i >= 0; i -= 1) {
        const record = records[i]!;
        if (query.includes("{id: $id}")) {
          if (record.id === parameters.id && record.prefix === prefix) records.splice(i, 1);
        } else if (record.prefix === prefix) {
          records.splice(i, 1);
        }
      }
    } else if (query.includes("DETACH DELETE n") && query.includes("OmegaVector")) {
      for (let i = vectors.length - 1; i >= 0; i -= 1) {
        if (vectors[i]!.prefix === parameters.prefix) vectors.splice(i, 1);
      }
    } else if (query.includes("UNWIND $rows AS row MERGE (v {id: row.id}) SET v:OmegaVector")) {
      const batch = parameters.rows as Array<Record<string, unknown>>;
      for (const row of batch) {
        vectors.push({
          id: Number(row.id),
          prefix: String(row.prefix),
          space: String(row.space),
          vec: String(row.vec),
          rid: "",
        });
      }
    } else if (
      query.includes("MERGE (v:OmegaVector {id: $vid})-[:VECTOR_OF]->(r:OmegaRecord {id: $rid})")
    ) {
      const vector = vectors.find((entry) => entry.id === parameters.vid);
      const record = records.find((entry) => entry.id === parameters.rid);
      if (vector !== undefined && record !== undefined) vector.rid = record.rid;
    } else if (
      query.includes("RETURN r.rid AS rid") &&
      query.includes("v.space = $space") &&
      !query.includes("v.vec")
    ) {
      columns.push("rid");
      for (const vector of vectors.filter(
        (entry) => entry.prefix === parameters.prefix && entry.space === parameters.space,
      )) {
        rows.push([cell(vector.rid)]);
      }
    } else if (query.includes("v.vec AS vec")) {
      columns.push("rid", "vec");
      const ids = parameters.ids as string[];
      for (const vector of vectors.filter(
        (entry) =>
          entry.prefix === parameters.prefix &&
          entry.space === parameters.space &&
          ids.includes(entry.rid),
      )) {
        rows.push([cell(vector.rid), cell(vector.vec)]);
      }
    } else if (query.includes("SET r.bucket = $bucket")) {
      const record = records.find(
        (entry) => entry.id === parameters.id && entry.prefix === parameters.prefix,
      );
      if (record !== undefined) record.bucket = String(parameters.bucket);
    }

    return new Response(JSON.stringify({ columns, rows }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;

  return { fetch: fetchImpl, records, requests };
}
