import { VertexVectorSearchRequestError, type VertexVectorSearchTransport } from "./memory-vertex-vector-search-client.js";

/**
 * THE FAKE Vertex AI Vector Search service — the transport the conformance kit runs the driver
 * against, because the real service is SaaS: no daemon a runner can start, an index that deploys in
 * tens of minutes and bills per node-hour. A verdict bought here is **KIT-PASS(FAKE)** and every
 * table that prints it prints the label (the Pinecone/Azure stance, and like those fakes this
 * module is deliberately NOT re-exported from the product barrel — a fake in the barrel is a
 * footgun; tests and the kit runner import it by path).
 *
 * What it implements is the v1 discovery-document semantics of the four datapoint verbs, WITH the
 * service's sharp edges kept, because a fake that is kinder than the service proves nothing:
 *
 *  - `featureVector` is stored at FLOAT32 (`Math.fround` per component) — a driver that scored
 *    from the native vector diverges from the in-process reference here exactly as it would live.
 *  - There is NO enumeration verb; reads are by-id, and a `readIndexDatapoints` batch holding ANY
 *    absent id fails ALL-OR-NOTHING: 404 naming the missing ids COMMA-SEPARATED, no partial
 *    result. That is a MEASURED fact (2026-08-08, against a real deployed index — solo-missing
 *    404, mixed existing+missing 404 naming only the missing one, a three-missing batch naming all
 *    three joined by commas, solo-existing 200), not a discovery-document one: this fake's first
 *    edition assumed "absent ⇒ omitted" and the live smoke refuted it at `open`. The throw below
 *    is the refutation, kept.
 *  - Restrict allow-lists must intersect per namespace; deny-lists exclude.
 *  - The TWO-PLANE split is enforced: writes only on the control host at the INDEX resource, reads
 *    only on the endpoint's public domain at the INDEX-ENDPOINT resource. A request on the wrong
 *    plane throws — which is precisely the wiring a fake CAN prove.
 *
 * What it cannot prove, stated so nobody reads a green kit as more than it is: that the REAL
 * service returns `embeddingMetadata` from `readIndexDatapoints` byte-identically. That assumption
 * is settled only by `memory-vertex-vector-search.live.test.ts`.
 */

export interface VertexFakeDatapoint {
  datapointId: string;
  featureVector: number[];
  restricts: { namespace: string; allowList?: string[]; denyList?: string[] }[];
  embeddingMetadata: Record<string, unknown>;
}

export interface VertexFakeCall {
  readonly method: string;
  readonly url: string;
  readonly body?: unknown;
}

export interface VertexVectorSearchFakeOptions {
  /** The index's fixed vector width; upserts of any other width are rejected. Default 32. */
  readonly dimensions?: number;
}

export interface VertexVectorSearchFakeService {
  readonly transport: VertexVectorSearchTransport;
  /** LIVE stored state, exposed so falsifier arms can perturb it OUT OF BAND. */
  readonly datapoints: Map<string, VertexFakeDatapoint>;
  readonly calls: VertexFakeCall[];
  readonly dimensions: number;
  /** The resource names / hosts the fake answers on — pass these to the store under test. */
  readonly indexName: string;
  readonly endpointName: string;
  readonly deployedIndexId: string;
  readonly controlBaseUrl: string;
  readonly queryBaseUrl: string;
}

/** Restrict semantics per the docs: for every query namespace with an allowList, the datapoint must
 * carry an intersecting token; a denyList hit excludes. */
function admits(queryRestricts: VertexFakeDatapoint["restricts"], pointRestricts: VertexFakeDatapoint["restricts"]): boolean {
  for (const restrict of queryRestricts) {
    const tokens = pointRestricts.find((r) => r.namespace === restrict.namespace)?.allowList ?? [];
    if ((restrict.allowList ?? []).length > 0 && !tokens.some((token) => restrict.allowList!.includes(token))) {
      return false;
    }
    if ((restrict.denyList ?? []).length > 0 && tokens.some((token) => restrict.denyList!.includes(token))) {
      return false;
    }
  }
  return true;
}

export function createVertexVectorSearchFakeService(options: VertexVectorSearchFakeOptions = {}): VertexVectorSearchFakeService {
  const dimensions = options.dimensions ?? 32;
  const indexName = "projects/fake/locations/us-central1/indexes/123";
  const endpointName = "projects/fake/locations/us-central1/indexEndpoints/456";
  const controlBaseUrl = "https://us-central1-aiplatform.googleapis.com";
  const queryBaseUrl = "https://fake-endpoint.vdb.vertexai.goog";
  const datapoints = new Map<string, VertexFakeDatapoint>();
  const calls: VertexFakeCall[] = [];
  const transport: VertexVectorSearchTransport = {
    async request(method: string, url: string, body?: unknown): Promise<unknown> {
      calls.push({ method, url, ...(body !== undefined ? { body } : {}) });
      const payload = (body ?? {}) as Record<string, unknown>;
      if (url === `${controlBaseUrl}/v1/${indexName}:upsertDatapoints`) {
        for (const raw of (payload.datapoints as Record<string, unknown>[] | undefined) ?? []) {
          const vector = raw.featureVector;
          if (typeof raw.datapointId !== "string" || !Array.isArray(vector) || vector.length !== dimensions) {
            throw new Error(`fake vertex 400: malformed datapoint ${JSON.stringify(raw).slice(0, 120)}`);
          }
          datapoints.set(raw.datapointId, {
            datapointId: raw.datapointId,
            featureVector: vector.map((v) => Math.fround(v as number)),
            restricts: JSON.parse(JSON.stringify(raw.restricts ?? [])) as VertexFakeDatapoint["restricts"],
            embeddingMetadata: JSON.parse(JSON.stringify(raw.embeddingMetadata ?? {})) as Record<string, unknown>
          });
        }
        return {};
      }
      if (url === `${controlBaseUrl}/v1/${indexName}:removeDatapoints`) {
        for (const id of (payload.datapointIds as string[] | undefined) ?? []) {
          datapoints.delete(id);
        }
        return {};
      }
      if (url === `${queryBaseUrl}/v1/${endpointName}:readIndexDatapoints`) {
        const ids = (payload.ids as string[] | undefined) ?? [];
        const missing = ids.filter((id) => !datapoints.has(id));
        if (missing.length > 0) {
          // ALL-OR-NOTHING, exactly as measured (header): any absent id fails the whole batch,
          // every missing id named, comma-joined.
          const named = missing.join(",");
          throw new VertexVectorSearchRequestError(
            `fake vertex ${method} ${url} -> 404: ${named} entity does not exist in the dataset`,
            404,
            { error: { code: 404, message: `${named} entity does not exist in the dataset`, status: "NOT_FOUND" } }
          );
        }
        return { datapoints: ids.map((id) => JSON.parse(JSON.stringify(datapoints.get(id))) as VertexFakeDatapoint) };
      }
      if (url === `${queryBaseUrl}/v1/${endpointName}:findNeighbors`) {
        const queries = (payload.queries as Record<string, unknown>[] | undefined) ?? [];
        const full = payload.returnFullDatapoint === true;
        const nearestNeighbors = queries.map((query) => {
          const dp = query.datapoint as { featureVector: number[]; restricts?: VertexFakeDatapoint["restricts"] };
          const candidates = [...datapoints.values()].filter((point) => admits(dp.restricts ?? [], point.restricts));
          const scored = candidates
            .map((point) => ({
              distance: point.featureVector.reduce((sum, v, i) => sum + v * (dp.featureVector[i] ?? 0), 0),
              point
            }))
            .sort((a, b) => b.distance - a.distance)
            .slice(0, typeof query.neighborCount === "number" ? query.neighborCount : 10);
          return {
            neighbors: scored.map(({ distance, point }) => ({
              distance,
              datapoint: full ? (JSON.parse(JSON.stringify(point)) as VertexFakeDatapoint) : { datapointId: point.datapointId }
            }))
          };
        });
        return { nearestNeighbors };
      }
      throw new Error(`fake vertex: request on the wrong plane or verb: ${method} ${url}`);
    }
  };
  return { transport, datapoints, calls, dimensions, indexName, endpointName, deployedIndexId: "dep_1", controlBaseUrl, queryBaseUrl };
}
