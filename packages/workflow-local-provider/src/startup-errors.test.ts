// W4-P7: drive the real EventEmitter error contract without opening sockets or using timers.
import { EventEmitter } from "node:events";
import { createServer, type Server } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startOmegaLocalWorkflowRuntimeProvider } from "./index.js";

vi.mock("node:http", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:http")>();
  return { ...actual, createServer: vi.fn() };
});

const SYNTHETIC_TOKEN = "synthetic-workflow-startup-token";

function controlledServer() {
  const server = new EventEmitter();
  const listen = vi.fn((_port: number, _host: string, callback: () => void) => {
    // Node registers listen's callback once; the test decides when startup succeeds or fails.
    server.once("listening", callback);
    return server;
  });
  const address = vi.fn(() => ({ address: "127.0.0.1", family: "IPv4", port: 43123 }));
  const close = vi.fn((callback: (error?: Error) => void) => {
    callback();
    return server;
  });
  vi.mocked(createServer).mockReturnValue(Object.assign(server, { listen, address, close }) as unknown as Server);
  return { server, listen, address, close };
}

afterEach(() => {
  vi.mocked(createServer).mockReset();
});

describe("local workflow provider startup (W4-P7)", () => {
  it("W4-P7 rejects EADDRINUSE from an occupied port without an uncaught error", async () => {
    const { server, listen, address } = controlledServer();
    const conflict = Object.assign(new Error("listen EADDRINUSE: address already in use 127.0.0.1:43123"), {
      code: "EADDRINUSE",
      syscall: "listen",
      address: "127.0.0.1",
      port: 43123
    });
    const startup = startOmegaLocalWorkflowRuntimeProvider({ port: 43123, token: SYNTHETIC_TOKEN });
    const caught = startup.then(() => undefined, (error: unknown) => error);
    expect(listen).toHaveBeenCalledWith(43123, "127.0.0.1", expect.any(Function));

    // Emit only after the Promise executor returned: its implicit try/catch cannot handle this.
    // At BASE this assertion fails immediately, rather than crashing the runner or timing out.
    expect(() => server.emit("error", conflict)).not.toThrow();
    expect(await caught).toBe(conflict);
    expect(address).not.toHaveBeenCalled();
    expect(server.listenerCount("error")).toBe(0);
    expect(server.listenerCount("listening")).toBe(0);
  });

  it.each([
    { label: "default ephemeral", config: {}, requestedPort: 0 },
    { label: "explicit", config: { port: 43123 }, requestedPort: 43123 }
  ] as const)("preserves $label startup and leaves later errors to the caller", async ({ config, requestedPort }) => {
    const { server, listen, close } = controlledServer();
    const startup = startOmegaLocalWorkflowRuntimeProvider({ ...config, token: SYNTHETIC_TOKEN });
    expect(listen).toHaveBeenCalledWith(requestedPort, "127.0.0.1", expect.any(Function));
    server.emit("listening");
    const provider = await startup;
    try {
      expect(provider.server).toBe(server);
      expect(provider.url).toBe("http://127.0.0.1:43123/invoke");
      expect(provider.statusUrl).toBe("http://127.0.0.1:43123/status/{invocationId}");
      expect(provider.manifestUrl).toBe("http://127.0.0.1:43123/manifest");
      expect(provider.manifest.endpoint).toBe(provider.url);
      expect(provider.headers).toEqual({ authorization: `Bearer ${SYNTHETIC_TOKEN}` });
      expect(server.listenerCount("error")).toBe(0);
      expect(server.listenerCount("listening")).toBe(0);

      const callerErrorHandler = vi.fn();
      provider.server.once("error", callerErrorHandler);
      const laterError = new Error("caller-owned post-startup error");
      server.emit("error", laterError);
      expect(callerErrorHandler).toHaveBeenCalledWith(laterError);
    } finally {
      await provider.close();
    }
    expect(close).toHaveBeenCalledOnce();
  });

  it("preserves synchronous listen rejection without retaining startup listeners", async () => {
    const { server, listen, address } = controlledServer();
    const invalidPort = Object.assign(new RangeError("port must be >= 0 and < 65536"), {
      code: "ERR_SOCKET_BAD_PORT"
    });
    listen.mockImplementationOnce(() => { throw invalidPort; });
    await expect(startOmegaLocalWorkflowRuntimeProvider({ port: -1, token: SYNTHETIC_TOKEN })).rejects.toBe(invalidPort);
    expect(address).not.toHaveBeenCalled();
    expect(server.listenerCount("error")).toBe(0);
    expect(server.listenerCount("listening")).toBe(0);
  });
});
