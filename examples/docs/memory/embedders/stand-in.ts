// Test plumbing for the per-vendor embedder pages: a `fetch` that answers like the vendor's API and
// records each request, so an example shows the exact URL, auth scheme and body an embedder sends
// without a key or a network. `respond` gets the request URL and parsed JSON body and returns the
// vendor-shaped answer.
export interface RecordedCall {
  readonly url: string;
  readonly authorization: string | undefined;
  readonly body: Record<string, unknown>;
}

export function standInFetch(respond: (url: string, body: Record<string, unknown>) => unknown) {
  const calls: RecordedCall[] = [];
  const standIn: typeof fetch = async (input, init) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    const raw = typeof init?.body === "string" ? init.body : "";
    const body = raw.startsWith("{") ? (JSON.parse(raw) as Record<string, unknown>) : { form: raw };
    calls.push({ url, authorization: headers.get("authorization") ?? undefined, body });
    return Response.json(respond(url, body));
  };
  return { fetch: standIn, calls };
}

/** What an example prints about a call: the URL, the auth scheme (never the credential), the body without its texts. */
export function describeCall(call: RecordedCall): string {
  const { texts, input, inputs, text, instances, ...rest } = call.body as Record<string, unknown>;
  if (typeof rest.form === "string") rest.form = rest.form.replace(/(apikey|api_key|token|secret|password)=[^&]*/gi, "$1=<redacted>");
  const count = [texts, input, inputs, text, instances].find(Array.isArray) as unknown[] | undefined;
  return `POST ${call.url}\n  auth ${call.authorization?.split(" ")[0] ?? "none"}, ${count?.length ?? 0} texts, fields ${JSON.stringify(rest)}`;
}
