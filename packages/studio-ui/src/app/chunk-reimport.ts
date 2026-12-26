// Retry-only module. The build indexes real import literals in lazy chunks (build/app-bundle.mjs).

interface ChunkIO {
  load(url: string): Promise<unknown>;
  source(url: string): Promise<string>;
  publish(text: string): string;
}

type ImportSpan = readonly [start: number, end: number, dynamic?: true];
const INDEX = "// studio-imports:";

/**
 * The spans of an index: `[start, end, dynamic?]` pairs, or the build's compact form (build/app-bundle.mjs), one number per
 * literal: the distance from the previous literal's start (from 0 for the first), as -distance - 1 for an import() literal.
 * A literal ends at the next copy of its opening quote.
 */
export function importSpans(index: readonly (number | ImportSpan)[], text: string): ImportSpan[] {
  let at = 0;
  return index.map((item) => {
    if (typeof item !== "number") return item;
    at += item < 0 ? -item - 1 : item;
    const end = text.indexOf(text[at]!, at + 1) + 1;
    return item < 0 ? [at, end, true] : [at, end];
  });
}

/** `recovered` maps a module URL to the copy an earlier retry loaded; a later retry imports that copy, not a new one. */
export async function reimportGraph(entryUrl: string, retry: number, io: ChunkIO, recovered = new Map<string, string>()): Promise<unknown> {
  const resolved = new Map<string, string>(recovered);
  const rebuilding = new Set<string>();

  async function dependency(url: string): Promise<string> {
    if (rebuilding.has(url)) return url;
    const cached = resolved.get(url);
    if (cached !== undefined) return cached;
    let target: string;
    // Keep the same module instance for healthy dependencies, including React.
    try { await io.load(url); target = url; }
    catch { target = await rebuild(url); }
    resolved.set(url, target);
    return target;
  }

  async function rebuild(url: string): Promise<string> {
    rebuilding.add(url);
    try {
      const request = new URL(url);
      request.searchParams.set("retry", String(retry));
      const indexed = await io.source(request.href);
      if (!indexed.startsWith(INDEX)) return io.publish(indexed);
      const line = indexed.indexOf("\n");
      const text = indexed.slice(line + 1);
      const spans = importSpans(JSON.parse(indexed.slice(INDEX.length, line)) as readonly (number | ImportSpan)[], text);
      let from = 0, result = "";
      for (const [start, end, dynamic] of spans) {
        const original = new URL(text.slice(start + 1, end - 1), url).href;
        const target = dynamic ? original : await dependency(original);
        result += text.slice(from, start) + JSON.stringify(target);
        from = end;
      }
      return io.publish(result + text.slice(from));
    } finally { rebuilding.delete(url); }
  }

  const module = await io.load(await rebuild(entryUrl));
  for (const [url, target] of resolved) if (target !== url) recovered.set(url, target);
  return module;
}

const recovered = new Map<string, string>();
/** How long a retried chunk's request may take before it counts as timed out. */
const CHUNK_TIMEOUT_MS = 15_000;

export async function retryChunk(path: string, retry: number): Promise<unknown> {
  if (!/^\/assets\/[A-Za-z0-9_-]+-[A-Z0-9]{8}\.js$/.test(path)) throw new Error(`Invalid Studio chunk: ${path}`);
  const blobs: string[] = [];
  try {
    return await reimportGraph(new URL(path, location.origin).href, retry, {
      load: (url) => import(/* @vite-ignore */ url),
      // `reason` is the cause the chunk's shell shows, `gone` that the server has no such file any more (app/lazy-chunk.ts).
      async source(url) {
        const failed = (reason?: string, status = "no answer") => Object.assign(new Error(`Could not read Studio chunk ${url}: ${status}`), { reason, ...(status === "404" ? { gone: true } : {}) });
        const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(CHUNK_TIMEOUT_MS) }).catch((error: unknown) => {
          throw failed((error as Error | undefined)?.name === "TimeoutError" ? "The request timed out." : "The connection failed.");
        });
        if (!response.ok) throw failed(`The server answered ${response.status}.`, String(response.status));
        if (!response.headers.get("content-type")?.startsWith("text/javascript")) throw failed(undefined, String(response.status));
        return response.text();
      },
      publish(text) {
        const url = URL.createObjectURL(new Blob([text], { type: "text/javascript" }));
        blobs.push(url);
        return url;
      },
    }, recovered);
  } finally {
    const kept = new Set(recovered.values());
    for (const url of blobs) if (!kept.has(url)) URL.revokeObjectURL(url);
  }
}
