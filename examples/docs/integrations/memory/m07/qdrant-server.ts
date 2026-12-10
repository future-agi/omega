// Test plumbing for the Qdrant examples: an in-process stand-in for the Qdrant REST endpoints the
// store calls (collection exists/create, points upsert, scroll, delete and search), written for
// these docs. It answers in Qdrant's `{ result, status, time }` envelope. It is not Qdrant: the
// store's conformance suite runs against a real server by hand. Pages never show this file.

interface Point {
  readonly id: string;
  readonly vector: unknown;
  readonly payload: Record<string, unknown>;
}

interface Collection {
  readonly size: number | undefined;
  readonly points: Map<string, Point>;
}

export interface QdrantStandIn {
  readonly collections: Map<string, Collection>;
  handle(method: string, path: string, body: unknown): unknown;
}

type Condition = { key?: string; match?: { value?: unknown }; has_id?: unknown[] };

function matches(point: Point, filter: unknown): boolean {
  const must = (filter as { must?: Condition[] } | undefined)?.must ?? [];
  return must.every((condition) =>
    condition.has_id !== undefined
      ? condition.has_id.includes(point.id)
      : point.payload[String(condition.key)] === condition.match?.value
  );
}

function cosine(a: readonly number[], b: readonly number[]): number {
  const dot = a.reduce((sum, value, i) => sum + value * (b[i] ?? 0), 0);
  const norm = (v: readonly number[]) => Math.sqrt(v.reduce((sum, value) => sum + value * value, 0));
  return dot / (norm(a) * norm(b) || 1);
}

const ok = (result: unknown) => ({ result, status: "ok", time: 0 });

export function createQdrantStandIn(): QdrantStandIn {
  const collections = new Map<string, Collection>();
  const named = (name: string): Collection => {
    const found = collections.get(name);
    if (found === undefined) throw new Error(`404 Not found: Collection \`${name}\` doesn't exist!`);
    return found;
  };
  return {
    collections,
    handle(method, path, body) {
      const route = path.split("?")[0] ?? "";
      const request = (body ?? {}) as Record<string, unknown>;
      let m: RegExpExecArray | null;
      if (method === "GET" && (m = /^\/collections\/([^/]+)\/exists$/.exec(route))) {
        return ok({ exists: collections.has(m[1]!) });
      }
      if (method === "PUT" && (m = /^\/collections\/([^/]+)$/.exec(route))) {
        const vectors = request.vectors as { size?: number } | undefined;
        collections.set(m[1]!, { size: vectors?.size, points: new Map() });
        return ok(true);
      }
      if (method === "PUT" && (m = /^\/collections\/([^/]+)\/points$/.exec(route))) {
        const collection = named(m[1]!);
        for (const point of request.points as { id: string; vector?: unknown; payload: Record<string, unknown> }[]) {
          if (point.vector === undefined) throw new Error("400 Bad Request: missing field `vector`");
          const width = Array.isArray(point.vector) ? point.vector.length : undefined;
          if (width !== collection.size) throw new Error(`400 Bad Request: vector width ${width} does not fit the collection`);
          collection.points.set(point.id, { id: point.id, vector: point.vector, payload: { ...point.payload } });
        }
        return ok({ status: "completed" });
      }
      if (method === "POST" && (m = /^\/collections\/([^/]+)\/points\/scroll$/.exec(route))) {
        const ids = [...named(m[1]!).points.values()].filter((point) => matches(point, request.filter)).map((point) => point.id).sort();
        const start = request.offset === undefined ? 0 : ids.indexOf(String(request.offset));
        const limit = Number(request.limit ?? 10);
        const page = ids.slice(start, start + limit);
        const points = page.map((id) => ({ id, payload: named(m![1]!).points.get(id)!.payload }));
        return ok({ points, next_page_offset: ids[start + limit] ?? null });
      }
      if (method === "POST" && (m = /^\/collections\/([^/]+)\/points\/delete$/.exec(route))) {
        const collection = named(m[1]!);
        for (const id of request.points as string[]) collection.points.delete(id);
        return ok({ status: "completed" });
      }
      if (method === "POST" && (m = /^\/collections\/([^/]+)\/points\/search$/.exec(route))) {
        const vector = request.vector as number[];
        const hits = [...named(m[1]!).points.values()]
          .filter((point) => matches(point, request.filter) && Array.isArray(point.vector))
          .map((point) => ({ id: point.id, score: cosine(vector, point.vector as number[]), payload: point.payload }))
          .sort((a, b) => b.score - a.score)
          .slice(0, Number(request.limit ?? 10));
        return ok(hits);
      }
      throw new Error(`404 Not Found: ${method} ${path}`);
    }
  };
}
