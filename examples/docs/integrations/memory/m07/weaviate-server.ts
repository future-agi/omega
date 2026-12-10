// Test plumbing for the Weaviate examples: an in-process stand-in for the Weaviate REST and GraphQL
// calls the store makes (schema get/create, batch upsert, object delete, and the `Get` queries it
// writes), written for these docs. It reads only the GraphQL shapes this store sends. It is not
// Weaviate: the store's conformance suite runs against a real server by hand. Pages never show
// this file.

interface WeaviateObject {
  readonly id: string;
  readonly properties: Record<string, unknown>;
  readonly vector: number[] | undefined;
}

export interface WeaviateStandIn {
  readonly classes: Map<string, Map<string, WeaviateObject>>;
  handle(method: string, path: string, body: unknown): unknown;
}

const CONDITION = /path: \["(\w+)"\], operator: (Equal|ContainsAny), valueText: ("(?:[^"\\]|\\.)*"|\[[^\]]*\])/g;

function cosine(a: readonly number[], b: readonly number[]): number {
  const dot = a.reduce((sum, value, i) => sum + value * (b[i] ?? 0), 0);
  const norm = (v: readonly number[]) => Math.sqrt(v.reduce((sum, value) => sum + value * value, 0));
  return dot / (norm(a) * norm(b) || 1);
}

export function createWeaviateStandIn(): WeaviateStandIn {
  const classes = new Map<string, Map<string, WeaviateObject>>();
  const graphql = (query: string) => {
    const m = /^\{ Get \{ (\w+)\((.*)\) \{ ([^}]*) \} \} \}$/s.exec(query);
    if (m === null) return { errors: [{ message: `stand-in cannot read: ${query.slice(0, 80)}` }] };
    const [, className, args, fieldList] = m as unknown as [string, string, string, string];
    const objects = [...(classes.get(className)?.values() ?? [])];
    const conditions = [...args.matchAll(CONDITION)].map(([, path, operator, raw]) => ({ path: path!, operator, value: JSON.parse(raw!) as unknown }));
    let rows = objects.filter((object) =>
      conditions.every((c) =>
        c.operator === "Equal" ? object.properties[c.path] === c.value : (c.value as unknown[]).includes(object.properties[c.path])
      )
    );
    const near = /nearVector: \{vector: \[([^\]]*)\]\}/.exec(args);
    if (near !== null) {
      const vector = near[1]!.split(",").map(Number);
      rows = rows.filter((object) => object.vector !== undefined).sort((a, b) => cosine(vector, b.vector!) - cosine(vector, a.vector!));
    } else {
      rows.sort((a, b) => String(a.properties.recordId).localeCompare(String(b.properties.recordId)));
    }
    const offset = Number(/offset: (\d+)/.exec(args)?.[1] ?? 0);
    const limit = Number(/limit: (\d+)/.exec(args)?.[1] ?? 10);
    const fields = fieldList.trim().split(/\s+/);
    const page = rows.slice(offset, offset + limit).map((object) => Object.fromEntries(fields.map((field) => [field, object.properties[field] ?? null])));
    return { data: { Get: { [className]: page } } };
  };
  return {
    classes,
    handle(method, path, body) {
      const request = (body ?? {}) as Record<string, unknown>;
      let m: RegExpExecArray | null;
      if (method === "GET" && (m = /^\/v1\/schema\/(\w+)$/.exec(path))) {
        if (!classes.has(m[1]!)) throw new Error(`404 class ${m[1]} not found`);
        return { class: m[1] };
      }
      if (method === "POST" && path === "/v1/schema") {
        if (classes.has(String(request.class))) throw new Error(`422 class name ${String(request.class)} already exists`);
        classes.set(String(request.class), new Map());
        return { class: request.class };
      }
      if (method === "POST" && path === "/v1/batch/objects") {
        const objects = request.objects as { class: string; id: string; properties: Record<string, unknown>; vector?: number[] }[];
        for (const object of objects) {
          classes.get(object.class)!.set(object.id, { id: object.id, properties: { ...object.properties }, vector: object.vector });
        }
        return objects.map((object) => ({ id: object.id, result: {} }));
      }
      if (method === "DELETE" && (m = /^\/v1\/objects\/(\w+)\/([\w-]+)$/.exec(path))) {
        if (!classes.get(m[1]!)?.delete(m[2]!)) throw new Error("404 object not found");
        return undefined;
      }
      if (method === "POST" && path === "/v1/graphql") return graphql(String(request.query));
      throw new Error(`404 Not Found: ${method} ${path}`);
    }
  };
}
