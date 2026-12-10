// Test helper for the runtime adapter pages: an external runtime that speaks the bridge protocol on
// 127.0.0.1. POST /invoke accepts a job and answers `accepted`; GET /status/<id> answers `succeeded`
// with a summary. With `token`, both routes require `authorization: Bearer <token>`.
import { startStandIn, type StandIn, type StandInRequest } from "../stand-in.ts";

export interface StandInRuntime extends StandIn {
  /** The invocation requests the runtime received, in order. */
  invocations(): StandInRequest[];
}

export async function startStandInRuntime({ token, finish = "accepted" }: { token?: string; finish?: string } = {}) {
  const runtime = await startStandIn((request) => {
    if (token !== undefined && request.headers.authorization !== `Bearer ${token}`) {
      return { status: 401, body: { status: "failed", output: "missing or wrong bearer token" } };
    }
    if (request.method === "POST" && request.path === "/invoke") {
      return { body: { status: finish, traceRefs: [`trace:${request.body?.invocation?.id}`] } };
    }
    if (request.path.startsWith("/status/")) {
      const id = decodeURIComponent(request.path.slice("/status/".length));
      return { body: { status: "succeeded", output: `Summary for ${id}: two services restarted, no data lost.` } };
    }
    return { status: 404, body: { error: "not_found" } };
  });
  return {
    ...runtime,
    invocations: () => runtime.requests.filter((request) => request.path === "/invoke")
  } satisfies StandInRuntime;
}
