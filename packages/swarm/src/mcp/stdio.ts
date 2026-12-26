/**
 * Zero-dependency JSON-RPC 2.0 MCP stdio transport (one message per line on stdin/stdout).
 * Supports request cancellation via `notifications/cancelled` and JSON-RPC batch arrays.
 */

import { createInterface } from "node:readline";

export type JsonRpcId = string | number;

export interface JsonRpcErrorObject {
  readonly code: number;
  readonly message: string;
  readonly data?: unknown;
}

export interface JsonRpcResponse {
  readonly jsonrpc: "2.0";
  readonly id: JsonRpcId | null;
  readonly result?: unknown;
  readonly error?: JsonRpcErrorObject;
}

export interface SwarmMcpRequestHandler {
  handleMessage(message: unknown, signal?: AbortSignal): Promise<JsonRpcResponse | null>;
}

export interface SwarmMcpStdioOptions {
  readonly input?: NodeJS.ReadableStream;
  readonly output?: NodeJS.WritableStream;
  readonly log?: (line: string) => void;
}

export interface SwarmMcpStdioServer {
  readonly done: Promise<void>;
  close(): Promise<void>;
}

const PARSE_ERROR: JsonRpcResponse = {
  jsonrpc: "2.0",
  id: null,
  error: { code: -32700, message: "Parse error" },
};

const EMPTY_BATCH_ERROR: JsonRpcResponse = {
  jsonrpc: "2.0",
  id: null,
  error: { code: -32600, message: "Invalid Request: empty batch" },
};

function ownField<T extends object, K extends keyof T>(obj: T, key: K): T[K] | undefined {
  return Object.hasOwn(obj, key) ? obj[key] : undefined;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function extractRequestId(message: unknown): JsonRpcId | undefined {
  if (!isPlainRecord(message) || !Object.hasOwn(message, "id")) return undefined;
  const id = message["id"];
  return typeof id === "string" || typeof id === "number" ? id : undefined;
}

function extractCancelledRequestId(message: unknown): JsonRpcId | undefined {
  if (!isPlainRecord(message)) return undefined;
  if (message["method"] !== "notifications/cancelled") return undefined;
  const params = message["params"];
  if (!isPlainRecord(params) || !Object.hasOwn(params, "requestId")) return undefined;
  const requestId = params["requestId"];
  return typeof requestId === "string" || typeof requestId === "number" ? requestId : undefined;
}

/** Serve an MCP handler over line-delimited JSON-RPC 2.0 stdio streams. */
export function serveSwarmMcpStdio(
  handler: SwarmMcpRequestHandler,
  options: SwarmMcpStdioOptions = {},
): SwarmMcpStdioServer {
  const input = ownField(options, "input") ?? process.stdin;
  const output = ownField(options, "output") ?? process.stdout;
  const log = ownField(options, "log") ?? ((line: string) => process.stderr.write(`${line}\n`));

  const inFlight = new Map<JsonRpcId, AbortController>();
  const pending = new Set<Promise<void>>();
  let closed = false;
  let writable = true;

  const lines = createInterface({ input, crlfDelay: Infinity });

  const writeResponse = (payload: JsonRpcResponse | readonly JsonRpcResponse[]): void => {
    if (!writable || closed) return;
    output.write(`${JSON.stringify(payload)}\n`);
  };

  output.on("error", () => {
    writable = false;
  });

  const dispatchSingle = async (message: unknown): Promise<JsonRpcResponse | null> => {
    const cancelledId = extractCancelledRequestId(message);
    if (cancelledId !== undefined) {
      inFlight.get(cancelledId)?.abort();
      inFlight.delete(cancelledId);
      return null;
    }

    const requestId = extractRequestId(message);
    const controller = new AbortController();
    if (requestId !== undefined) {
      inFlight.set(requestId, controller);
    }

    try {
      const response = await handler.handleMessage(message, controller.signal);
      if (controller.signal.aborted || closed) return null;
      return response;
    } catch (error) {
      log(
        `omega-swarm mcp stdio error: ${error instanceof Error ? error.message : String(error)}`,
      );
      if (requestId === undefined || controller.signal.aborted || closed) return null;
      return {
        jsonrpc: "2.0",
        id: requestId,
        error: { code: -32603, message: "Internal error" },
      };
    } finally {
      if (requestId !== undefined && inFlight.get(requestId) === controller) {
        inFlight.delete(requestId);
      }
    }
  };

  const handleLine = async (rawLine: string): Promise<void> => {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0) return;

    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      writeResponse(PARSE_ERROR);
      return;
    }

    if (Array.isArray(parsed)) {
      if (parsed.length === 0) {
        writeResponse(EMPTY_BATCH_ERROR);
        return;
      }
      const replies = (await Promise.all(parsed.map((item) => dispatchSingle(item)))).filter(
        (item): item is JsonRpcResponse => item !== null,
      );
      if (replies.length > 0) writeResponse(replies);
      return;
    }

    const response = await dispatchSingle(parsed);
    if (response !== null) writeResponse(response);
  };

  lines.on("line", (line) => {
    if (closed) return;
    const work = handleLine(line).finally(() => {
      pending.delete(work);
    });
    pending.add(work);
  });

  let resolveDone!: () => void;
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });

  const finish = async (): Promise<void> => {
    await Promise.allSettled([...pending]);
    resolveDone();
  };

  lines.on("close", () => {
    void finish();
  });

  return {
    done,
    async close(): Promise<void> {
      if (closed) return done;
      closed = true;
      for (const controller of inFlight.values()) controller.abort();
      inFlight.clear();
      lines.close();
      await done;
    },
  };
}
