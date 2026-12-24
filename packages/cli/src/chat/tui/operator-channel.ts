import { randomBytes } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, rmSync, unlinkSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import path from "node:path";
import { liveSessionsDir } from "../live-sessions.js";

export const OPERATOR_CHANNEL_PROTOCOL = "omega-tui-operator/v1";
export const OPERATOR_CHANNEL_MAX_TEXT_BYTES = 4 * 1024 * 1024;
/** How long a connection may take, from its start to the file that proves it. */
const OPERATOR_PROOF_MS = 5_000;
/** How many connections may be open at once; one more is closed at once. */
const OPERATOR_CONNECTIONS = 8;
const NOT_ACCEPTED = "not accepted";

export interface OperatorSubmitResult {
  readonly accepted: boolean;
  readonly turnId?: string;
  readonly error?: string;
}

export interface OperatorChannelRequest {
  readonly protocol: typeof OPERATOR_CHANNEL_PROTOCOL;
  readonly type: "submit";
  readonly text: string;
  readonly requestId?: string;
}

export interface OperatorChannelResponse {
  readonly protocol: typeof OPERATOR_CHANNEL_PROTOCOL;
  readonly ok: boolean;
  /** The first answer to every request: make {@link operatorProofFile} for this name, then send any line. */
  readonly proof?: string;
  readonly sessionId?: string;
  readonly turnId?: string;
  readonly requestId?: string;
  readonly error?: string;
}

export interface OperatorChannel {
  readonly socketPath: string;
  readonly close: () => void;
}

export function operatorSocketPath(
  env: NodeJS.ProcessEnv = process.env,
  pid = process.pid,
): string {
  return path.join(liveSessionsDir(env), `${pid}.sock`);
}

export function createOperatorChannel(options: {
  readonly env?: NodeJS.ProcessEnv;
  readonly pid?: number;
  readonly sessionId: () => string | undefined;
  readonly submit: (text: string) => OperatorSubmitResult;
  /** Why no prompt is taken now, told to a client that made the file. */
  readonly refusal?: () => string | undefined;
}): OperatorChannel {
  const env = options.env ?? process.env;
  const pid = options.pid ?? process.pid;
  const socketPath = operatorSocketPath(env, pid);
  try {
    mkdirSync(path.dirname(socketPath), { recursive: true, mode: 0o700 });
    rmSync(socketPath, { force: true });
  } catch {
    // A home that cannot be written has no channel: `listen` fails below, and the chat goes on without it.
  }

  let closed = false;
  const server = createServer((socket) => handleConnection(socket, { ...options, socketPath }));
  server.maxConnections = OPERATOR_CONNECTIONS;
  server.on("listening", () => {
    try {
      chmodSync(socketPath, 0o600);
    } catch {
      /* the endpoint remains protected by its 0700 parent */
    }
  });
  server.on("error", () => {
    // The operator channel is an optional automation surface. A failed bind must never take down chat.
  });
  try {
    server.listen(socketPath);
  } catch {
    server.close();
  }

  return {
    socketPath,
    close: () => {
      if (closed) return;
      closed = true;
      try {
        server.close();
      } catch {
        /* already closed */
      }
      try {
        rmSync(socketPath, { force: true });
      } catch {
        /* best effort */
      }
    },
  };
}

/**
 * One connection: a request, a file, an answer. Any program of this user can connect, a command that this chat started
 * too, so a request alone is not enough. The chat answers it with a new random name, and the client makes an empty file
 * with that name beside the socket. The sandbox keeps commands from writing there. A secret in a file would not do: where
 * the host cannot make a mount namespace, a command can read the Omega home. Until the file is there, the only answer is
 * "not accepted".
 */
function handleConnection(
  socket: Socket,
  options: {
    readonly socketPath: string;
    readonly sessionId: () => string | undefined;
    readonly submit: (text: string) => OperatorSubmitResult;
    readonly refusal?: (() => string | undefined) | undefined;
  },
): void {
  socket.setEncoding("utf8");
  let buffer = "";
  let tooLarge = false;
  let handled = false;
  let waiting: { readonly parsed: ParsedRequest; readonly file: string } | undefined;
  const removeProof = (): void => {
    if (waiting === undefined) return;
    try {
      unlinkSync(waiting.file);
    } catch {
      /* the client never made it, or it is gone */
    }
  };
  const deadline = setTimeout(() => socket.destroy(), OPERATOR_PROOF_MS);
  deadline.unref();
  const respond = (response: Omit<OperatorChannelResponse, "protocol">): void => {
    if (handled) return;
    handled = true;
    buffer = "";
    socket.end(`${JSON.stringify({ protocol: OPERATOR_CHANNEL_PROTOCOL, ...response })}\n`);
  };
  const answer = (request: ParsedRequest): Omit<OperatorChannelResponse, "protocol"> => {
    if (request.error !== undefined) return { ok: false, error: request.error };
    const refusal = options.refusal?.();
    if (refusal !== undefined) return { ok: false, error: refusal };
    let result: OperatorSubmitResult;
    try {
      result = options.submit(request.request.text);
    } catch {
      result = { accepted: false, error: "the TUI could not accept the prompt" };
    }
    const sessionId = options.sessionId();
    return {
      ok: result.accepted,
      ...(sessionId !== undefined ? { sessionId } : {}),
      ...(request.request.requestId !== undefined ? { requestId: request.request.requestId } : {}),
      ...(result.turnId !== undefined ? { turnId: result.turnId } : {}),
      ...(result.error !== undefined ? { error: result.error } : {}),
    };
  };
  const takeLine = (line: string): void => {
    if (waiting === undefined) {
      const parsed = tooLarge ? { error: "operator request is too large" } : parseLine(line);
      const proof = randomBytes(16).toString("hex");
      waiting = { parsed, file: operatorProofFile(options.socketPath, proof) };
      const challenge = {
        protocol: OPERATOR_CHANNEL_PROTOCOL,
        ok: false,
        proof,
        error: NOT_ACCEPTED,
      };
      socket.write(`${JSON.stringify(challenge)}\n`);
      return;
    }
    const shown = isProof(waiting.file);
    removeProof();
    respond(shown ? answer(waiting.parsed) : { ok: false, error: NOT_ACCEPTED });
  };
  socket.on("data", (chunk: string | Buffer) => {
    if (handled) return;
    buffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
    for (;;) {
      const newline = buffer.indexOf("\n");
      if (Buffer.byteLength(buffer, "utf8") > OPERATOR_CHANNEL_MAX_TEXT_BYTES + 8192) {
        tooLarge = true;
        if (newline < 0) buffer = "";
      }
      if (newline < 0 || handled) return;
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      takeLine(line);
    }
  });
  socket.on("error", () => socket.destroy());
  socket.on("close", () => {
    clearTimeout(deadline);
    removeProof();
  });
}

/** An empty name in the folder of the socket that only this connection was told. */
export function operatorProofFile(socketPath: string, proof: string): string {
  return `${socketPath}.${proof}`;
}

/** Whether the client made the file: a plain file of this user, not a link to one and with no second name. */
function isProof(file: string): boolean {
  try {
    const found = lstatSync(file);
    return (
      found.isFile() &&
      found.nlink === 1 &&
      (process.getuid === undefined || found.uid === process.getuid())
    );
  } catch {
    return false;
  }
}

type ParsedRequest =
  | { readonly request: OperatorChannelRequest; readonly error?: undefined }
  | { readonly error: string };

function parseLine(line: string): ParsedRequest {
  try {
    return parseRequest(JSON.parse(line));
  } catch {
    return { error: "operator request is not valid JSON" };
  }
}

function parseRequest(value: unknown): ParsedRequest {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return { error: "operator request must be an object" };
  }
  const request = value as Record<string, unknown>;
  if (request.protocol !== OPERATOR_CHANNEL_PROTOCOL || request.type !== "submit") {
    return { error: "unsupported operator request" };
  }
  if (typeof request.text !== "string" || request.text.trim().length === 0) {
    return { error: "operator prompt must not be empty" };
  }
  if (Buffer.byteLength(request.text, "utf8") > OPERATOR_CHANNEL_MAX_TEXT_BYTES) {
    return { error: "operator prompt exceeds the 4 MiB limit" };
  }
  return {
    request: {
      protocol: OPERATOR_CHANNEL_PROTOCOL,
      type: "submit",
      text: request.text,
      ...(typeof request.requestId === "string" ? { requestId: request.requestId } : {}),
    },
  };
}
