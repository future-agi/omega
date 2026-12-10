// A2A §§5.3–5.4, 11.3–11.7: transport translation only; the RPC core owns semantic validation.
type RestRequest = { rpcMethod: string; params: unknown; streaming?: true } | { error: { status: number; code: string; message: string } };
const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const own = (value: Record<string, unknown>, key: string): unknown => Object.hasOwn(value, key) ? value[key] : undefined;
const identifier = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,255}$/.test(value);
const fail = (status: number, code: string, message: string): RestRequest => ({ error: { status, code, message } });
const invalid = () => fail(400, "INVALID_ARGUMENT", "Invalid or unsupported parameters");
const listFields = ["contextId", "status", "pageSize", "pageToken", "historyLength", "statusTimestampAfter", "includeArtifacts"];

/** The v1 namespace handled as REST by the A2A mount, including its unknown-route errors. */
export function isA2aRestPath(pathname: string): boolean {
  return /^\/a2a\/[A-Za-z0-9][A-Za-z0-9_.-]{0,63}\/v1(?:\/.*)?$/.test(pathname);
}

export function restRequest(method: string, path: string, query: URLSearchParams, body: unknown): RestRequest {
  const task = /^\/tasks\/([^/:]+)(?::(cancel|subscribe))?$/.exec(path);
  const push = /^\/tasks\/([^/]+)\/pushNotificationConfigs(?:\/([^/]+))?$/.exec(path);
  const rpcMethod = push ? push[2] ? method === "DELETE" ? "DeleteTaskPushNotificationConfig" : "GetTaskPushNotificationConfig"
    : method === "POST" ? "CreateTaskPushNotificationConfig" : "ListTaskPushNotificationConfigs"
    : path === "/message:send" ? "SendMessage" : path === "/message:stream" ? "SendStreamingMessage"
    : path === "/tasks" ? "ListTasks" : path === "/extendedAgentCard" ? "GetExtendedAgentCard"
    : task ? task[2] === "cancel" ? "CancelTask" : task[2] === "subscribe" ? "SubscribeToTask" : "GetTask" : undefined;
  if (!rpcMethod) return fail(404, "NOT_FOUND", "Route not found");
  const verbs = push ? push[2] ? ["GET", "DELETE"] : ["GET", "POST"]
    : [["SendMessage", "SendStreamingMessage", "CancelTask", "SubscribeToTask"].includes(rpcMethod) ? "POST" : "GET"];
  if (!verbs.includes(method)) return fail(405, "METHOD_NOT_ALLOWED", `Use ${verbs.join(" or ")}`);
  const stream = rpcMethod === "SendStreamingMessage" || rpcMethod === "SubscribeToTask" ? { streaming: true as const } : {};
  const params: Record<string, unknown> = {};
  const ids: Array<[string, string]> = push ? [["taskId", push[1]!]] : task ? [["id", task[1]!]] : [];
  if (push?.[2]) ids.push(["id", push[2]]);
  for (const [key, raw] of ids) {
    let id: string;
    try { id = decodeURIComponent(raw); } catch { return invalid(); }
    if (!identifier(id)) return invalid();
    params[key] = id;
  }
  const fields = rpcMethod === "ListTaskPushNotificationConfigs" ? ["pageSize", "pageToken", "tenant"]
    : push ? method === "POST" ? [] : ["tenant"]
    : rpcMethod === "ListTasks" ? listFields : rpcMethod === "GetTask" ? ["historyLength"] : [];
  // A2A 1.0 §5.7: a v1 route ignores a query key it does not define; a known key is refused when repeated or malformed.
  // Push-config routes keep refusing every key outside their list.
  const strict = push !== null;
  const seen = new Set<string>();
  let invalidQuery = false;
  const rejectQuery = () => { invalidQuery = true; };
  query.forEach((value, key) => {
    if (!fields.includes(key)) return strict ? rejectQuery() : undefined;
    if (seen.has(key)) return rejectQuery();
    seen.add(key);
    if (key === "pageSize" || key === "historyLength") {
      const number = Number(value);
      if (!/^\d+$/.test(value) || !Number.isSafeInteger(number) ||
        (key === "pageSize" && (number < 1 || number > 100))) return rejectQuery();
      params[key] = number;
    } else if (key === "includeArtifacts") {
      if (value !== "true" && value !== "false") return rejectQuery();
      params[key] = value === "true";
    } else params[key] = value; // Enum/timestamp/token validation remains identical to JSON-RPC.
  });
  if (invalidQuery) return invalid();
  if (rpcMethod === "CreateTaskPushNotificationConfig") {
    if (!object(body) || (own(body, "taskId") !== undefined && own(body, "taskId") !== own(params, "taskId")) ||
      (own(body, "id") !== undefined && !identifier(own(body, "id")))) return invalid();
    return { rpcMethod, params: { ...body, ...params } };
  }
  if (push && body !== undefined) return invalid();
  if (rpcMethod === "SendMessage" || rpcMethod === "SendStreamingMessage") {
    return object(body) ? { rpcMethod, params: body, ...stream } : invalid();
  }
  if ((rpcMethod === "CancelTask" || rpcMethod === "SubscribeToTask") && body !== undefined) {
    if (!object(body) || Object.hasOwn(body, "id")) return invalid();
    return { rpcMethod, params: { ...body, ...params }, ...stream };
  }
  return { rpcMethod, params, ...stream };
}

// The symbolic status is distinct from the A2A-specific ErrorInfo.reason (§11.6).
const faults: Record<number, readonly [number, string, string?]> = {
  [-32700]: [400, "INVALID_ARGUMENT"],
  [-32600]: [400, "INVALID_ARGUMENT"],
  [-32601]: [501, "UNIMPLEMENTED"],
  [-32602]: [400, "INVALID_ARGUMENT"],
  [-32603]: [500, "INTERNAL"],
  [-32001]: [404, "NOT_FOUND", "TASK_NOT_FOUND"],
  [-32002]: [400, "FAILED_PRECONDITION", "TASK_NOT_CANCELABLE"],
  [-32003]: [400, "FAILED_PRECONDITION", "PUSH_NOTIFICATION_NOT_SUPPORTED"],
  [-32004]: [400, "FAILED_PRECONDITION", "UNSUPPORTED_OPERATION"],
  [-32005]: [400, "INVALID_ARGUMENT", "CONTENT_TYPE_NOT_SUPPORTED"],
  [-32006]: [500, "INTERNAL", "INVALID_AGENT_RESPONSE"],
  [-32007]: [400, "FAILED_PRECONDITION", "EXTENDED_AGENT_CARD_NOT_CONFIGURED"],
  [-32008]: [400, "FAILED_PRECONDITION", "EXTENSION_SUPPORT_REQUIRED"],
  [-32009]: [400, "FAILED_PRECONDITION", "VERSION_NOT_SUPPORTED"]
};

/** The type URL of google.rpc.ErrorInfo, the detail A2A 1.0 names for errors (§9.5 JSON-RPC data, §11.6 HTTP+JSON details). */
export const ERROR_INFO_TYPE = "type.googleapis.com/google.rpc.ErrorInfo";
/** The ErrorInfo domain of a reason Omega defines, such as a model selection failure; A2A's own reasons use a2a-protocol.org. */
export const OMEGA_ERROR_DOMAIN = "omega.futureagi.com";

/** The ErrorInfo of an A2A-specific RPC code (-32001..-32009), or undefined for a code that has no A2A reason. */
export function a2aErrorInfo(code: number): { "@type": string; reason: string; domain: string } | undefined {
  const reason = Object.hasOwn(faults, code) ? faults[code]![2] : undefined;
  return reason === undefined ? undefined : { "@type": ERROR_INFO_TYPE, reason, domain: "a2a-protocol.org" };
}

/** Pass the RPC result or the unwrapped {code, message} fault, never the JSON-RPC envelope.
 * Success already has the v1 method's shape (SendMessage wraps task/message; GetTask does not).
 * Host transport failures (authentication, media type, body limits, draining) retain their HTTP status at the mount.
 */
export function restResponse(rpcMethod: string, result: unknown): { status: number; body: unknown } {
  const code = object(result) ? own(result, "code") : undefined;
  const message = object(result) ? own(result, "message") : undefined;
  if (typeof code !== "number" || typeof message !== "string") return rpcMethod === "DeleteTaskPushNotificationConfig"
    ? { status: 204, body: undefined } : { status: 200, body: result };
  const [status, name] = (Object.hasOwn(faults, code) ? faults[code] : undefined) ?? [500, "INTERNAL"];
  const info = a2aErrorInfo(code);
  return { status, body: { error: { code: status, status: name, message, ...(info ? { details: [info] } : {}) } } };
}

/** Accept an already parsed v1 RPC envelope, not SSE text. Malformed frames emit nothing.
 * After SSE headers, faults use the §11.6 body in data; HTTP status cannot change mid-stream.
 * Before headers, the mount must use restResponse and send its status instead.
 */
export function restStreamFrame(rpcFrame: unknown): string | undefined {
  if (!object(rpcFrame) || own(rpcFrame, "jsonrpc") !== "2.0" || !Object.hasOwn(rpcFrame, "id")) return undefined;
  const id = own(rpcFrame, "id");
  if (id !== null && typeof id !== "string" && !(typeof id === "number" && Number.isFinite(id))) return undefined;
  const hasResult = Object.hasOwn(rpcFrame, "result"), hasError = Object.hasOwn(rpcFrame, "error");
  if (hasResult === hasError) return undefined;
  let body: unknown;
  if (hasError) {
    const error = own(rpcFrame, "error");
    if (!object(error)) return undefined;
    const code = own(error, "code"), message = own(error, "message");
    if (typeof code !== "number" || !Number.isFinite(code) || typeof message !== "string") return undefined;
    body = restResponse("", { code, message }).body;
  } else {
    const result = own(rpcFrame, "result");
    if (!object(result)) return undefined;
    const keys = ["task", "message", "statusUpdate", "artifactUpdate"].filter((key) => Object.hasOwn(result, key));
    if (keys.length !== 1 || !object(own(result, keys[0]!))) return undefined;
    body = result;
  }
  try {
    const json = JSON.stringify(body);
    return json === undefined ? undefined : `data: ${json}\n\n`;
  } catch { return undefined; }
}
