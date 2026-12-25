import { describe, expect, it } from "vitest";
import {
  SseDecoder,
  formatPermissionWatchEvent,
  parsePersonalProcessPermissionEvent,
  permissionEventDesktopNotification,
  permissionRequestIdFromEvent
} from "./permission-watch.js";
import { buildDesktopNotificationCommand } from "./desktop-notifications.js";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildChatRealtimeStatus, formatChatRealtimeStatus } from "./chat/realtime-status.js";

describe("permission watch helpers", () => {
  it("decodes split server-sent permission prompt events", () => {
    const decoder = new SseDecoder();
    const first = decoder.push("id: evt_1\nevent: permission.prompt\ndata: {\"id\":\"evt_1\",");
    const second = decoder.push("\"kind\":\"permission.prompt\",\"message\":\"Approval needed\",\"createdAt\":\"2026-05-23T00:00:00.000Z\",\"metadata\":{\"permissionRequestId\":\"perm_1\",\"toolName\":\"terminal_exec\",\"risk\":\"high\",\"argumentKeys\":[\"command\"],\"permissions\":[\"terminal.execute\"]}}\n\n");
    const event = parsePersonalProcessPermissionEvent([...first, ...second][0]!);

    expect(first).toEqual([]);
    expect(event).toMatchObject({
      id: "evt_1",
      kind: "permission.prompt",
      message: "Approval needed",
      metadata: {
        permissionRequestId: "perm_1",
        toolName: "terminal_exec"
      }
    });
    expect(permissionRequestIdFromEvent(event!)).toBe("perm_1");
    expect(formatPermissionWatchEvent(event!)).toContain("tool=terminal_exec");
    expect(permissionEventDesktopNotification(event!)).toMatchObject({
      title: "Omega permission needed",
      subtitle: "terminal_exec (high)",
      urgency: "critical"
    });
  });

  it("reads the same event wherever a stream with CRLF line ends is cut", () => {
    const stream = "id: evt_1\r\nevent: permission.prompt\r\ndata: {\"id\":\"evt_1\"}\r\n\r\n";
    const whole = [{ id: "evt_1", event: "permission.prompt", data: "{\"id\":\"evt_1\"}" }];
    expect(new SseDecoder().push(stream)).toEqual(whole);
    for (let cut = 1; cut < stream.length; cut += 1) {
      const decoder = new SseDecoder();
      expect([...decoder.push(stream.slice(0, cut)), ...decoder.push(stream.slice(cut))], `cut at ${cut}`).toEqual(whole);
    }
    const decoder = new SseDecoder();
    expect([...stream].flatMap((char) => decoder.push(char))).toEqual(whole);
  });

  it("builds native desktop notification commands without shell interpolation", () => {
    const mac = buildDesktopNotificationCommand({
      title: "Omega \"prompt\"",
      body: "Approve terminal_exec?",
      subtitle: "terminal_exec (high)",
      urgency: "critical"
    }, { platform: "darwin", dryRun: true });
    const linux = buildDesktopNotificationCommand({
      title: "Omega prompt",
      body: "Approve terminal_exec?",
      urgency: "critical"
    }, { platform: "linux", dryRun: true });
    const win = buildDesktopNotificationCommand({
      title: "Omega <prompt>",
      body: "Approve terminal_exec & continue?"
    }, { platform: "win32", dryRun: true });

    expect(mac).toMatchObject({ supported: true, command: "osascript" });
    expect(mac.args?.join(" ")).toContain("Omega \\\"prompt\\\"");
    expect(linux).toMatchObject({ supported: true, command: "notify-send" });
    expect(linux.args).toContain("--urgency=critical");
    expect(win).toMatchObject({ supported: true, command: "powershell.exe" });
    expect(win.args?.join(" ")).toContain("&lt;prompt&gt;");
    expect(win.args?.join(" ")).toContain("&amp;");
  });
});

describe("the watch line's session is the event's own, never Object.prototype's (PPOLL-GRANTS-c verify MEDIUM-1)", () => {
  const prompt = { id: "evt_1", kind: "permission.prompt", message: "Approval needed", createdAt: "2026-10-24T00:00:00.000Z", metadata: { permissionRequestId: "perm_1", toolName: "deploy", risk: "high" } };
  const watchLine = (data: object): string | undefined => {
    const event = parsePersonalProcessPermissionEvent({ event: "permission.prompt", data: JSON.stringify(data) });
    return event === undefined ? undefined : formatPermissionWatchEvent(event).split("\n")[1];
  };
  type Mode = "value" | "accessor" | "non-enumerable value";
  /** Puts Object.prototype.sessionId in place, as a JSON merge writes it (an enumerable data property), as a non-enumerable one (re-check LOW-6), or as an accessor; returns its removal. */
  function pollute(mode: Mode): () => void {
    const proto = Object.prototype as Record<string, unknown>;
    expect(Object.hasOwn(proto, "sessionId")).toBe(false);
    Object.defineProperty(proto, "sessionId", mode !== "accessor"
      ? { value: "session_victim", writable: true, enumerable: mode === "value", configurable: true }
      : { get: () => "session_victim", set: () => undefined, configurable: true });
    return () => { delete proto.sessionId; };
  }
  /** `run` under that pollution, always removed after it. */
  function withInheritedSession<T>(mode: Mode, run: () => T): T {
    const restore = pollute(mode);
    try {
      return run();
    } finally {
      restore();
    }
  }
  /** The same around an async `run`: the pollution stays until it settles. */
  async function withInheritedSessionAsync<T>(mode: Mode, run: () => Promise<T>): Promise<T> {
    const restore = pollute(mode);
    try {
      return await run();
    } finally {
      restore();
    }
  }

  it.each(["value", "accessor", "non-enumerable value"] as const)("[permission-watch.ts parsePersonalProcessPermissionEvent, formatPermissionWatchEvent] Object.prototype.sessionId (%s): an event with no session of its own prints session=unknown; one with its own prints that one", (mode) => {
    const run = () => ({
      none: watchLine(prompt),
      own: watchLine({ ...prompt, sessionId: "session_1" }),
      parsedHolds: Object.hasOwn(parsePersonalProcessPermissionEvent({ event: "permission.prompt", data: JSON.stringify(prompt) })!, "sessionId")
    });
    const expected = {
      none: "  permission=perm_1 tool=deploy risk=high session=unknown",
      own: "  permission=perm_1 tool=deploy risk=high session=session_1",
      parsedHolds: false
    };
    expect(run(), "control, clean prototype").toEqual(expected);
    expect(withInheritedSession(mode, run)).toEqual(expected);
  });

  it.each(["value", "accessor", "non-enumerable value"] as const)("[chat/realtime-status.ts summarizePermissionNotificationEvent, formatNotificationReceiptLine] Object.prototype.sessionId (%s): the chat's one-shot permission receipt names no session for an event without one, and the event's own when it has one", async (mode) => {
    const workspaceRoot = await mkdtemp(join(tmpdir(), "ppoll-grants-c-receipt-"));
    try {
      const receipt = async (data: object) => {
        const frame = `event: permission.prompt\ndata: ${JSON.stringify(data)}\n\n`;
        const status = await buildChatRealtimeStatus({
          json: false, commandArgs: ["notifications", "--once", "--server", "http://127.0.0.1:9", "--timeout-ms", "1000"], workspaceRoot,
          projectId: "project", chatSessionId: "chat-session", agentId: "omega-chat", model: "fixture-model", providerId: "fixture-provider", env: {},
          fetch: (async () => new Response(frame, { status: 200, headers: { "content-type": "text/event-stream" } })) as typeof fetch
        });
        const event = status.notificationReceipt.event;
        return {
          status: status.notificationReceipt.status,
          holds: event === undefined ? "no event" : Object.hasOwn(event, "sessionId") ? (event as unknown as Record<string, unknown>).sessionId : false,
          line: formatChatRealtimeStatus(status).split("\n").find((text) => text.includes("notification receipt:"))?.includes("session=")
        };
      };
      const run = async () => ({ none: await receipt(prompt), own: await receipt({ ...prompt, sessionId: "session_1" }) });
      const expected = { none: { status: "received", holds: false, line: false }, own: { status: "received", holds: "session_1", line: true } };
      expect(await run(), "control, clean prototype").toEqual(expected);
      expect(await withInheritedSessionAsync(mode, run)).toEqual(expected);
    } finally {
      await rm(workspaceRoot, { recursive: true, force: true });
    }
  });
});


it.each(["value", "accessor"] as const)("F7-R2 receipt formatter rejects inherited risk (%s)", async (mode) => {
  const workspaceRoot = await mkdtemp(join(tmpdir(), "f7-r2-risk-"));
  try {
    const frame = `event: permission.prompt\ndata: ${JSON.stringify({ id: "evt_f7", kind: "permission.prompt", message: "Approval needed", createdAt: "2026-10-28T00:00:00.000Z", metadata: { permissionRequestId: "perm_f7", toolName: "deploy" } })}\n\n`;
    const status = await buildChatRealtimeStatus({
      json: false, commandArgs: ["notifications", "--once", "--server", "http://127.0.0.1:9", "--timeout-ms", "1000"], workspaceRoot,
      projectId: "project", chatSessionId: "chat-session", agentId: "omega-chat", model: "fixture-model", providerId: "fixture-provider", env: {},
      fetch: (async () => new Response(frame, { status: 200, headers: { "content-type": "text/event-stream" } })) as typeof fetch
    });
    const event = status.notificationReceipt.event!;
    expect(event).toBeDefined();
    expect(Object.hasOwn(event, "risk")).toBe(false);
    const line = () => formatChatRealtimeStatus(status).split("\n").find((text) => text.includes("notification receipt:"));
    expect(line()).not.toContain("risk=");
    const previous = Object.getOwnPropertyDescriptor(Object.prototype, "risk");
    let reads = 0;
    let absent: string | undefined;
    let declared: string | undefined;
    try {
      Object.defineProperty(Object.prototype, "risk", mode === "value"
        ? { configurable: true, writable: true, value: "invented-risk" }
        : { configurable: true, get: () => { reads += 1; return "invented-risk"; } });
      absent = line();
      Object.defineProperty(event, "risk", { configurable: true, value: "high" });
      declared = line();
    } finally {
      if (previous === undefined) Reflect.deleteProperty(Object.prototype, "risk");
      else Object.defineProperty(Object.prototype, "risk", previous);
    }
    expect(absent).not.toContain("risk=");
    expect(declared).toContain("risk=high");
    expect(reads).toBe(0);
  } finally {
    await rm(workspaceRoot, { recursive: true, force: true });
  }
});


it("F7-R2 receipt formatter's second risk read cannot fall through a removed own getter", async () => {
  const workspaceRoot = await mkdtemp(join(tmpdir(), "f7-r2-risk-second-"));
  try {
    const frame = `event: permission.prompt\ndata: ${JSON.stringify({ id: "evt_f7", kind: "permission.prompt", message: "Approval needed", createdAt: "2026-10-28T00:00:00.000Z", metadata: { permissionRequestId: "perm_f7" } })}\n\n`;
    const status = await buildChatRealtimeStatus({
      json: false, commandArgs: ["notifications", "--once", "--server", "http://127.0.0.1:9", "--timeout-ms", "1000"], workspaceRoot,
      projectId: "project", chatSessionId: "chat-session", agentId: "omega-chat", model: "fixture-model", providerId: "fixture-provider", env: {},
      fetch: (async () => new Response(frame, { status: 200, headers: { "content-type": "text/event-stream" } })) as typeof fetch
    });
    const event = status.notificationReceipt.event!;
    let ownReads = 0;
    Object.defineProperty(event, "risk", { configurable: true, get() { ownReads += 1; Reflect.deleteProperty(event, "risk"); return "high"; } });
    const previous = Object.getOwnPropertyDescriptor(Object.prototype, "risk");
    let inheritedReads = 0;
    let line: string | undefined;
    try {
      Object.defineProperty(Object.prototype, "risk", { configurable: true, get() { inheritedReads += 1; return "inherited-risk"; } });
      line = formatChatRealtimeStatus(status).split("\n").find((text) => text.includes("notification receipt:"));
    } finally {
      if (previous === undefined) Reflect.deleteProperty(Object.prototype, "risk");
      else Object.defineProperty(Object.prototype, "risk", previous);
    }
    expect(ownReads).toBe(1);
    expect(inheritedReads).toBe(0);
    expect(line).not.toContain("inherited-risk");
    expect(line).toContain("risk=undefined"); // Preserve the clean two-read getter behavior.
  } finally { await rm(workspaceRoot, { recursive: true, force: true }); }
});
