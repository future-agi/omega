// The raw HTTP request the request-boundary checks send, and how they read its answer.
import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";

export const PROBE_INVOCATION_ID = "omega-conformance-boundary-probe";
export const PROVES_NOTHING = "The refusal proves nothing, because the authenticated control request was not answered as a request for an unknown job.";
/** The largest answer body a check reads; it needs only the job's status and metadata. */
const MAX_PROBE_ANSWER_BYTES = 1024 * 1024;

export interface ProbeReply {
  readonly statusCode?: number;
  readonly error?: string;
  /** The answer's JSON body, when the check asked for it and it was a JSON object. */
  readonly body?: Record<string, unknown>;
}

export interface ProbeRequest {
  readonly url: string;
  readonly method: "GET" | "POST";
  readonly headers: Readonly<Record<string, string>>;
  readonly body?: string;
  readonly timeoutMs: number;
  /** Read the answer's JSON body (up to 1 MiB) before resolving. */
  readonly readBody?: boolean;
}

export function probeAnswer(reply: ProbeReply): string {
  return reply.statusCode !== undefined ? `HTTP ${reply.statusCode}` : `no answer (${reply.error ?? "unknown error"})`;
}

export function probeEvidence(reply: ProbeReply): Record<string, string | number> {
  return reply.statusCode !== undefined ? { statusCode: reply.statusCode } : { error: reply.error ?? "unknown error" };
}

/**
 * One raw HTTP request. `fetch` cannot be used: it always sends the URL's own Host header. Unless
 * `readBody` is set, the reply body is read and dropped and only the status code counts. An answer that
 * arrives while the request body is still being written (an early 413) is kept, with as much of its body
 * as arrived, even if the engine then closes the connection. An engine that closes the connection right
 * after such an answer can still fail the write first (EPIPE), and the check then has no answer.
 */
export function sendProbe(probe: ProbeRequest): Promise<ProbeReply> {
  const url = new URL(probe.url);
  const send = url.protocol === "https:" ? httpsRequest : httpRequest;
  return new Promise((resolve) => {
    let settled = false;
    let answered: number | undefined;
    const chunks: Buffer[] = [];
    const finish = (reply: ProbeReply) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve(reply);
      }
    };
    const finishAnswered = () => finish({ statusCode: answered!, ...answerBody(Buffer.concat(chunks).toString("utf8")) });
    const request = send(url, {
      method: probe.method,
      // One connection per check, closed after it: no socket is left in a pool to hold the engine open.
      agent: false,
      headers: {
        ...probe.headers,
        ...(probe.body !== undefined ? { "content-length": String(Buffer.byteLength(probe.body)) } : {})
      }
    }, (response: IncomingMessage) => {
      if (response.statusCode === undefined) {
        response.resume();
        finish({ error: "the answer had no status code" });
        return;
      }
      const statusCode = response.statusCode;
      if (probe.readBody !== true) {
        response.resume();
        finish({ statusCode });
        return;
      }
      answered = statusCode;
      let size = 0;
      response.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size <= MAX_PROBE_ANSWER_BYTES) chunks.push(chunk);
      });
      response.on("end", finishAnswered);
      response.on("error", finishAnswered);
      response.on("close", finishAnswered);
    });
    const timer = setTimeout(() => {
      finish({ error: `no answer within ${probe.timeoutMs} ms` });
      request.destroy();
    }, probe.timeoutMs);
    request.on("error", (error: Error) => answered !== undefined ? finishAnswered() : finish({ error: error.message }));
    request.end(probe.body);
  });
}

function answerBody(text: string): { body?: Record<string, unknown> } {
  try {
    const parsed: unknown = JSON.parse(text);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? { body: parsed as Record<string, unknown> } : {};
  } catch {
    return {};
  }
}
