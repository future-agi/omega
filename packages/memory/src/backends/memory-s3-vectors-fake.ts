import type { S3VectorsTransport } from "./memory-s3-vectors.js";

/**
 * AN IN-PROCESS EMULATOR OF THE AMAZON S3 VECTORS DATA PLANE — the bed the conformance kit runs the
 * S3 Vectors driver against, because S3 Vectors is SaaS-only: there is no daemon to `docker run`,
 * so the sibling drivers' "kit against a real server" evidence class does not exist here at $0.
 *
 * ## What a green kit run against THIS proves, and what it does not
 *
 * It proves DRIVER LOGIC: that the driver, given a transport honouring the request/response shapes
 * asserted below, is byte-identical to the reference law, fails its falsifiers, and holds tenancy.
 * It does NOT prove the shapes themselves — every shape here is transcribed from the published AWS
 * API reference (`API_S3VectorBuckets_PutVectors` and siblings) and the published limits and
 * metadata-filtering pages, and stays ASSUMED until the live smoke
 * (`memory-s3-vectors.live.test.ts`) buys it against the real service. That is why the verdict is
 * labelled `KIT-PASS(FAKE)`, never conflated with a daemon-proven PASS. Note also that this
 * emulator sees ALREADY-SIGNED requests only in the sense that it sees none at all: it replaces the
 * transport, so SigV4 is exercised by `aws-sigv4.test.ts` against AWS's published vector instead.
 *
 * ## Deliberate fidelities (each one exists to catch a real driver bug)
 *
 *  - **The metadata split is enforced.** Total metadata > 40 KB throws; the FILTERABLE subset
 *    (every key not named in the index's `nonFilterableMetadataKeys`) > 2 KB throws. A driver that
 *    put the record JSON in a filterable key passes every other test and dies here.
 *  - **Filtering on a non-filterable key throws**, as the service documents ("can be retrieved but
 *    can't be searched, queried, or filtered"). A driver that filtered on `record` goes red.
 *  - **`data` is required and must match the index dimension**, and an all-zero vector is rejected
 *    on a cosine index — both documented.
 *  - **Documented batch caps bite**: 500 per PutVectors/DeleteVectors, 100 per GetVectors, 1,000
 *    per ListVectors page, 10 non-filterable keys and 50 total metadata keys per vector.
 *  - **`ListVectors` returns keys in LEXICOGRAPHIC order with real pagination**, never insertion
 *    order — so a driver that trusts list order instead of its `seq` field goes visibly red.
 *  - **`QueryVectors` never returns vector data** (`QueryOutputVector` has no `data` member), and
 *    the response carries the index's `distanceMetric` at the top level.
 */

interface StoredVector {
  readonly key: string;
  readonly float32: number[];
  readonly metadata?: Record<string, unknown>;
}

export interface FakeS3VectorsIndexOptions {
  readonly dimension: number;
  /** Create-time and immutable on the real service, which is exactly why the driver audits it. */
  readonly nonFilterableMetadataKeys?: readonly string[];
  readonly distanceMetric?: "cosine" | "euclidean";
}

export interface FakeS3VectorsTransportOptions {
  readonly vectorBucketName: string;
  /** The indexes that EXIST. The driver never creates one, so an index absent here 404s. */
  readonly indexes: Readonly<Record<string, FakeS3VectorsIndexOptions>>;
}

export interface FakeS3VectorsTransport extends S3VectorsTransport {
  /** Every request, recorded for wiring assertions. */
  readonly calls: { operation: string; body: unknown }[];
  /** The LIVE vector map for one index — the door the stored-vector falsifier perturbs through. */
  vectors(indexName: string): Map<string, StoredVector>;
}

/** Documented caps, quoted from the limits page. */
const TOTAL_METADATA_BYTES = 40_960;
const FILTERABLE_METADATA_BYTES = 2_048;
const MAX_METADATA_KEYS = 50;
const MAX_NON_FILTERABLE_KEYS = 10;
const MAX_PUT_VECTORS = 500;
const MAX_DELETE_VECTORS = 500;
const MAX_GET_VECTORS = 100;
const MAX_LIST_RESULTS = 1_000;
const MAX_QUERY_PAGE = 100;
const MAX_TOP_K = 10_000;
const MAX_KEY_BYTES = 1_024;

function matchesFilter(metadata: Record<string, unknown>, filter: unknown, filterable: (key: string) => boolean): boolean {
  if (filter === undefined || filter === null) {
    return true;
  }
  const clause = filter as Record<string, unknown>;
  for (const [key, condition] of Object.entries(clause)) {
    if (key === "$and") {
      if (!Array.isArray(condition) || !condition.every((sub) => matchesFilter(metadata, sub, filterable))) {
        return false;
      }
      continue;
    }
    if (key === "$or") {
      if (!Array.isArray(condition) || !condition.some((sub) => matchesFilter(metadata, sub, filterable))) {
        return false;
      }
      continue;
    }
    // "Non-filterable metadata can be retrieved but can't be searched, queried, or filtered."
    if (!filterable(key)) {
      throw new Error(`fake-s3vectors 400: metadata key "${key}" is non-filterable and cannot appear in a filter`);
    }
    const actual = metadata[key];
    if (condition !== null && typeof condition === "object" && !Array.isArray(condition)) {
      for (const [operator, operand] of Object.entries(condition as Record<string, unknown>)) {
        if (operator === "$eq" && actual !== operand) return false;
        if (operator === "$ne" && actual === operand) return false;
        if (operator === "$in" && (!Array.isArray(operand) || !operand.includes(actual))) return false;
        if (operator === "$nin" && Array.isArray(operand) && operand.includes(actual)) return false;
        if (operator === "$exists" && (actual !== undefined) !== operand) return false;
        if (operator === "$gt" && !(Number(actual) > Number(operand))) return false;
        if (operator === "$gte" && !(Number(actual) >= Number(operand))) return false;
        if (operator === "$lt" && !(Number(actual) < Number(operand))) return false;
        if (operator === "$lte" && !(Number(actual) <= Number(operand))) return false;
      }
      continue;
    }
    // Bare `{ key: value }` is the service's implicit `$eq`.
    if (actual !== condition) {
      return false;
    }
  }
  return true;
}

function cosineDistance(a: readonly number[], b: readonly number[]): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < Math.min(a.length, b.length); i += 1) {
    dot += (a[i] ?? 0) * (b[i] ?? 0);
    na += (a[i] ?? 0) ** 2;
    nb += (b[i] ?? 0) ** 2;
  }
  return na === 0 || nb === 0 ? 1 : 1 - dot / (Math.sqrt(na) * Math.sqrt(nb));
}

/** Build a fresh, EMPTY emulated vector bucket. Each conformance `create` gets its own — a fake
 * that reuses yesterday's indexes would be measuring yesterday's corpus. */
export function createFakeS3VectorsTransport(options: FakeS3VectorsTransportOptions): FakeS3VectorsTransport {
  const indexes = new Map<string, { options: FakeS3VectorsIndexOptions; rows: Map<string, StoredVector> }>();
  for (const [name, index] of Object.entries(options.indexes)) {
    const nonFilterable = index.nonFilterableMetadataKeys ?? [];
    if (nonFilterable.length > MAX_NON_FILTERABLE_KEYS) {
      throw new Error(`fake-s3vectors 400: nonFilterableMetadataKeys holds ${nonFilterable.length} keys, over the limit of ${MAX_NON_FILTERABLE_KEYS}`);
    }
    indexes.set(name, { options: index, rows: new Map() });
  }
  const calls: { operation: string; body: unknown }[] = [];

  const indexOf = (body: unknown): { options: FakeS3VectorsIndexOptions; rows: Map<string, StoredVector> } => {
    const request = (body ?? {}) as { vectorBucketName?: unknown; indexName?: unknown };
    if (request.vectorBucketName !== options.vectorBucketName) {
      throw new Error(`fake-s3vectors 404: no vector bucket named ${String(request.vectorBucketName)}`);
    }
    const found = indexes.get(String(request.indexName));
    if (found === undefined) {
      throw new Error(`fake-s3vectors 404: no vector index named ${String(request.indexName)} — this driver never creates one`);
    }
    return found;
  };

  const filterableOf = (index: FakeS3VectorsIndexOptions) => (key: string) => !(index.nonFilterableMetadataKeys ?? []).includes(key);

  return {
    calls,
    vectors(indexName: string): Map<string, StoredVector> {
      const found = indexes.get(indexName);
      if (found === undefined) {
        throw new Error(`fake-s3vectors: no such index ${indexName}`);
      }
      return found.rows;
    },
    async request(operation: string, body: unknown): Promise<unknown> {
      calls.push({ operation, body });
      const request = (body ?? {}) as Record<string, unknown>;

      if (operation === "GetVectorBucket") {
        if (request.vectorBucketName !== options.vectorBucketName) {
          throw new Error(`fake-s3vectors 404: no vector bucket named ${String(request.vectorBucketName)}`);
        }
        return { vectorBucket: { vectorBucketName: options.vectorBucketName, vectorBucketArn: `arn:aws:s3vectors:::bucket/${options.vectorBucketName}`, creationTime: 0 } };
      }

      if (operation === "GetIndex") {
        const index = indexOf(body);
        return {
          index: {
            vectorBucketName: options.vectorBucketName,
            indexName: String(request.indexName),
            indexArn: `arn:aws:s3vectors:::bucket/${options.vectorBucketName}/index/${String(request.indexName)}`,
            creationTime: 0,
            dataType: "float32",
            dimension: index.options.dimension,
            distanceMetric: index.options.distanceMetric ?? "cosine",
            metadataConfiguration: { nonFilterableMetadataKeys: [...(index.options.nonFilterableMetadataKeys ?? [])] }
          }
        };
      }

      if (operation === "ListIndexes") {
        return { indexes: [...indexes.keys()].sort().map((indexName) => ({ indexName, vectorBucketName: options.vectorBucketName, creationTime: 0, indexArn: "" })) };
      }

      if (operation === "PutVectors") {
        const index = indexOf(body);
        const vectors = request.vectors;
        if (!Array.isArray(vectors) || vectors.length === 0) {
          throw new Error("fake-s3vectors 400: vectors is required and must hold at least one vector");
        }
        if (vectors.length > MAX_PUT_VECTORS) {
          throw new Error(`fake-s3vectors 400: ${vectors.length} vectors exceeds the PutVectors limit of ${MAX_PUT_VECTORS}`);
        }
        const filterable = filterableOf(index.options);
        for (const raw of vectors as Record<string, unknown>[]) {
          const key = raw.key;
          if (typeof key !== "string" || key.length === 0 || Buffer.byteLength(key, "utf8") > MAX_KEY_BYTES) {
            throw new Error(`fake-s3vectors 400: key must be a string of 1..${MAX_KEY_BYTES} bytes`);
          }
          const data = raw.data as { float32?: unknown } | undefined;
          if (data === undefined || !Array.isArray(data.float32)) {
            throw new Error("fake-s3vectors 400: data is required and its only member is float32");
          }
          const values = data.float32 as number[];
          if (values.length !== index.options.dimension) {
            throw new Error(`fake-s3vectors 400: vector dimension ${values.length} does not match the index dimension ${index.options.dimension}`);
          }
          if (values.some((value) => !Number.isFinite(value))) {
            throw new Error("fake-s3vectors 400: NaN and Infinity are rejected for both distance metrics");
          }
          if ((index.options.distanceMetric ?? "cosine") === "cosine" && values.every((value) => value === 0)) {
            throw new Error("fake-s3vectors 400: an all-zero vector is rejected on a cosine index");
          }
          const metadata = raw.metadata as Record<string, unknown> | undefined;
          if (metadata !== undefined) {
            const keys = Object.keys(metadata);
            if (keys.length > MAX_METADATA_KEYS) {
              throw new Error(`fake-s3vectors 400: ${keys.length} metadata keys exceeds the limit of ${MAX_METADATA_KEYS}`);
            }
            const total = Buffer.byteLength(JSON.stringify(metadata), "utf8");
            if (total > TOTAL_METADATA_BYTES) {
              throw new Error(`fake-s3vectors 400: metadata is ${total} bytes, which exceeds the total limit of ${TOTAL_METADATA_BYTES} bytes per vector`);
            }
            const filterableOnly: Record<string, unknown> = {};
            for (const [name, value] of Object.entries(metadata)) {
              if (filterable(name)) {
                filterableOnly[name] = value;
              }
            }
            const filterableBytes = Buffer.byteLength(JSON.stringify(filterableOnly), "utf8");
            if (filterableBytes > FILTERABLE_METADATA_BYTES) {
              throw new Error(
                `fake-s3vectors 400: filterable metadata is ${filterableBytes} bytes, which exceeds the filterable limit of ${FILTERABLE_METADATA_BYTES} bytes per vector ` +
                  `(name the large keys in the index's nonFilterableMetadataKeys at creation)`
              );
            }
          }
          index.rows.set(key, { key, float32: [...values], ...(metadata !== undefined ? { metadata: { ...metadata } } : {}) });
        }
        return {};
      }

      if (operation === "GetVectors") {
        const index = indexOf(body);
        const keys = request.keys;
        if (!Array.isArray(keys) || keys.length === 0) {
          throw new Error("fake-s3vectors 400: keys is required and must hold at least one key");
        }
        if (keys.length > MAX_GET_VECTORS) {
          throw new Error(`fake-s3vectors 400: ${keys.length} keys exceeds the GetVectors limit of ${MAX_GET_VECTORS}`);
        }
        const out = [];
        for (const key of keys as string[]) {
          const found = index.rows.get(key);
          if (found !== undefined) {
            out.push({
              key: found.key,
              ...(request.returnData === true ? { data: { float32: [...found.float32] } } : {}),
              ...(request.returnMetadata === true && found.metadata !== undefined ? { metadata: { ...found.metadata } } : {})
            });
          }
        }
        return { vectors: out };
      }

      if (operation === "ListVectors") {
        const index = indexOf(body);
        const max = typeof request.maxResults === "number" ? request.maxResults : 500;
        if (max < 1 || max > MAX_LIST_RESULTS) {
          throw new Error(`fake-s3vectors 400: maxResults must be 1..${MAX_LIST_RESULTS}`);
        }
        // Lexicographic, NEVER insertion order — the service's order is its own, and a driver that
        // relies on it must be caught by the kit, not by production.
        const keys = [...index.rows.keys()].sort();
        const start = Number(request.nextToken ?? "0");
        const page = keys.slice(start, start + max);
        const next = start + max < keys.length ? String(start + max) : undefined;
        return {
          vectors: page.map((key) => {
            const found = index.rows.get(key)!;
            return {
              key: found.key,
              ...(request.returnData === true ? { data: { float32: [...found.float32] } } : {}),
              ...(request.returnMetadata === true && found.metadata !== undefined ? { metadata: { ...found.metadata } } : {})
            };
          }),
          ...(next !== undefined ? { nextToken: next } : {})
        };
      }

      if (operation === "DeleteVectors") {
        const index = indexOf(body);
        const keys = request.keys;
        if (!Array.isArray(keys) || keys.length === 0) {
          throw new Error("fake-s3vectors 400: keys is required and must hold at least one key");
        }
        if (keys.length > MAX_DELETE_VECTORS) {
          throw new Error(`fake-s3vectors 400: ${keys.length} keys exceeds the DeleteVectors limit of ${MAX_DELETE_VECTORS}`);
        }
        for (const key of keys as string[]) {
          index.rows.delete(key);
        }
        return {};
      }

      if (operation === "QueryVectors") {
        const index = indexOf(body);
        const queryVector = request.queryVector as { float32?: unknown } | undefined;
        if (queryVector === undefined || !Array.isArray(queryVector.float32)) {
          throw new Error("fake-s3vectors 400: queryVector is required and its only member is float32");
        }
        const values = queryVector.float32 as number[];
        if (values.length !== index.options.dimension) {
          throw new Error(`fake-s3vectors 400: query vector dimension ${values.length} does not match the index dimension ${index.options.dimension}`);
        }
        const topK = request.topK;
        if (typeof topK !== "number" || topK < 1 || topK > MAX_TOP_K) {
          throw new Error(`fake-s3vectors 400: topK is required and must be 1..${MAX_TOP_K}`);
        }
        const filterable = filterableOf(index.options);
        const matched = [...index.rows.values()]
          .filter((row) => matchesFilter(row.metadata ?? {}, request.filter, filterable))
          .map((row) => ({ row, distance: cosineDistance(values, row.float32) }))
          .sort((a, b) => a.distance - b.distance)
          .slice(0, Math.min(topK, MAX_QUERY_PAGE));
        return {
          // `QueryOutputVector` has NO `data` member: a query never returns vector data.
          vectors: matched.map((entry) => ({
            key: entry.row.key,
            ...(request.returnDistance === true ? { distance: entry.distance } : {}),
            ...(request.returnMetadata === true && entry.row.metadata !== undefined ? { metadata: { ...entry.row.metadata } } : {})
          })),
          distanceMetric: index.options.distanceMetric ?? "cosine"
        };
      }

      throw new Error(`fake-s3vectors 404: unhandled operation ${operation}`);
    }
  };
}
