// Compiled by `pnpm --filter @omega/sdk typecheck` (tsconfig.type-tests.json), not run: every call shape that compiled
// before the request settings (defaultHeaders, timeoutMs, connectTimeoutMs, onRequest) took effect must still compile.
import type { ClientOptions, RemoteConnectOptions, RemoteRequestOptions } from "../src/index.js";

// ClientOptions: apiUrl, apiKey, and the two members that were once accepted and ignored.
export const clientOld: ClientOptions = { apiUrl: "http://localhost:8080", apiKey: "k", defaultHeaders: { "x-a": "b" } as Record<string, string>, timeoutMs: 5000 };
export const clientMinimal: ClientOptions = { apiUrl: "http://localhost:8080" };
const mutableHeaders: Record<string, string> = { "x-a": "b" };
export const clientMutable: ClientOptions = { apiUrl: "u", defaultHeaders: mutableHeaders };
export const clientRead: Record<string, string | null | undefined> | undefined = clientOld.defaultHeaders;
export const clientTimeout: number | undefined = clientOld.timeoutMs;

// RemoteConnectOptions: token and fetch only.
export const connectOld: RemoteConnectOptions = { token: "t", fetch: (input, init) => fetch(input, init) };
export const connectToken: RemoteConnectOptions = { token: "t" };

// RemoteRequestOptions: body, string-valued headers and a signal.
const stringHeaders: Readonly<Record<string, string>> = { "x-a": "b" };
export const requestOld: RemoteRequestOptions = { body: { a: 1 }, headers: stringHeaders, signal: new AbortController().signal };
export const requestHeadersOnly: RemoteRequestOptions = { headers: { "x-a": "b" } };
