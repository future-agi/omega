import { createHash } from "node:crypto";
import { StudioProtocolError } from "@omega/studio-protocol";
import { afterEach, expect, it, vi } from "vitest";
import { startFrontServer, type FrontServer } from "./front-server.js";
import { ServeOriginPolicy } from "./origin-policy.js";

const token = Buffer.alloc(32, 5).toString("base64url");
let front: FrontServer | undefined;
afterEach(async () => {
  vi.restoreAllMocks();
  await front?.close(100);
  front = undefined;
});

/** Asks a server whose health check fails with `error`; gives the answer and what the log says. */
async function ask(error: unknown): Promise<{ status: number; message: string; log: string }> {
  front = await startFrontServer({
    host: "127.0.0.1",
    port: 0,
    tokenDigest: `sha256:${createHash("sha256").update(token).digest("hex")}`,
    upstream: { host: "127.0.0.1", port: 1, token },
    origins: new ServeOriginPolicy([]),
    studioPage: false,
    draining: () => false,
    env: {},
    health: () => {
      throw error;
    },
  });
  const log: string[] = [];
  const written = vi.spyOn(process.stderr, "write").mockImplementation((text) => {
    log.push(String(text));
    return true;
  });
  const answer = await fetch(`http://127.0.0.1:${front.port}/health`);
  const {
    error: { code, message },
  } = (await answer.json()) as { error: { code: string; message: string } };
  written.mockRestore();
  expect(code).toBe("server_error");
  return { status: answer.status, message, log: log.join("") };
}

it("gives a caller a reference and the log the reason, when a request fails inside the server", async () => {
  const { status, message, log } = await ask(
    new Error("ENOENT: no such file, open '/home/alice/app/keys.json'\n\u001b[31mred"),
  );
  expect(status).toBe(500);
  const reference =
    /^The request failed on this server\. Its log has the reason under ([0-9a-f]{8})\.$/.exec(
      message,
    )?.[1];
  expect(reference, message).toBeDefined();
  expect(log).toBe(
    `omega serve: a request failed (${reference}): ENOENT: no such file, open '/home/alice/app/keys.json' [31mred\n`,
  );
});

it("keeps the words that Omega wrote for callers", async () => {
  const { message, log } = await ask(
    new StudioProtocolError("invalid_request", "The run id is not valid."),
  );
  expect(message).toBe("The run id is not valid.");
  expect(log).toBe("");
});
