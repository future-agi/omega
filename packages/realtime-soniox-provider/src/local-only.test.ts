import { afterEach, expect, it, vi } from "vitest";
import { connectSonioxOmnioWebSocket, SONIOX_OMNIO_WEBSOCKET_URL } from "./session.js";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it("opens no speech socket to another machine in local-only mode", () => {
  const open = vi.fn();
  vi.stubGlobal(
    "WebSocket",
    class {
      constructor(url: string) {
        open(url);
      }
    },
  );
  vi.stubEnv("OMEGA_LOCAL_ONLY", "1");
  expect(() => connectSonioxOmnioWebSocket(SONIOX_OMNIO_WEBSOCKET_URL, "k")).toThrow(
    /OMEGA_LOCAL_ONLY/u,
  );
  expect(open).not.toHaveBeenCalled();
  vi.stubEnv("OMEGA_LOCAL_ONLY", "");
  connectSonioxOmnioWebSocket(SONIOX_OMNIO_WEBSOCKET_URL, "k");
  expect(open).toHaveBeenCalledWith(SONIOX_OMNIO_WEBSOCKET_URL);
});
