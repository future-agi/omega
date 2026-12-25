import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { connect, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const BOOTSTRAP = fileURLToPath(
  new URL("../../../sdks/python/omega_bridge/bootstrap.py", import.meta.url),
);
const TOKEN = "bootstrap-refused-body-token-0123456789";
const SENT = 2 * 1024 * 1024; // the bridge takes 1 MiB
let port = 0;
let dir = "";
let child: ChildProcess;

async function freePort(): Promise<number> {
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  server.close();
  return typeof address === "object" && address !== null ? address.port : 0;
}

beforeAll(async () => {
  dir = mkdtempSync(path.join(tmpdir(), "omega-bridge-refused-body-"));
  port = await freePort();
  child = spawn("python3", ["-I", "-B", BOOTSTRAP], {
    cwd: dir,
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      LANG: "C.UTF-8",
      HOME: dir,
      TMPDIR: dir,
      OMEGA_BRIDGE_PORT: String(port),
      OMEGA_BRIDGE_TOKEN: TOKEN,
      OMEGA_BRIDGE_DATA: path.join(dir, "data"),
      OMEGA_BRIDGE_PROTOCOL: "omega-bridge/1",
      OMEGA_BRIDGE_SERDE_RESTRICTED: "1",
    },
    stdio: "ignore",
  });
  for (let attempt = 0; attempt < 150; attempt += 1) {
    const answer = await fetch(`http://127.0.0.1:${port}/omega-bridge/v1/health`, {
      headers: { authorization: `Bearer ${TOKEN}` },
    }).catch(() => undefined);
    if (answer?.status === 200) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("the bridge did not start");
}, 30_000);

afterAll(() => {
  child?.kill("SIGKILL");
  rmSync(dir, { recursive: true, force: true });
});

/** Opens a request whose body is too large, sends `first` bytes of it and waits for the answer. */
async function refused(first: number) {
  const socket: Socket = connect(port, "127.0.0.1");
  const seen = { answer: "", error: undefined as string | undefined };
  const closed = new Promise<void>((resolve) => socket.on("close", () => resolve()));
  socket.on("error", (error: NodeJS.ErrnoException) => {
    seen.error = error.code;
  });
  const answered = new Promise<void>((resolve) =>
    socket.on("data", (chunk) => {
      seen.answer += chunk.toString("utf8");
      resolve();
    }),
  );
  socket.write(
    `POST /omega-bridge/v1/runs HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer ${TOKEN}\r\n` +
      `Content-Type: application/json\r\nContent-Length: ${SENT}\r\n\r\n${"x".repeat(first)}`,
  );
  await answered;
  return { socket, seen, closed };
}

describe("a request whose body the Python bridge refuses by its size", () => {
  it("gets the answer, and the caller can send the rest of the body", async () => {
    const first = 64 * 1024;
    const { socket, seen, closed } = await refused(first);
    for (let left = SENT - first; left > 0; left -= 64 * 1024) {
      socket.write("x".repeat(Math.min(left, 64 * 1024)));
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    await closed;
    expect(seen.error).toBeUndefined();
    expect(seen.answer).toMatch(/^HTTP\/1\.0 400 /u);
  }, 30_000);

  it("is not kept open for a body that never comes", async () => {
    const { seen, closed } = await refused(0);
    const start = Date.now();
    await closed;
    expect(seen.answer).toMatch(/^HTTP\/1\.0 400 /u);
    expect(Date.now() - start).toBeLessThan(10_000);
  }, 30_000);

  it("is not kept open for a caller that sends a byte now and then", async () => {
    const { socket, seen, closed } = await refused(0);
    const start = Date.now();
    const slow = setInterval(() => socket.write("x"), 500);
    await closed.finally(() => clearInterval(slow));
    expect(seen.answer).toMatch(/^HTTP\/1\.0 400 /u);
    expect(Date.now() - start).toBeLessThan(20_000);
  }, 30_000);
});
