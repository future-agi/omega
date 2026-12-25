// The containers of a workspace, asked from the daemon over its socket. What counts: the daemon is asked the same question
// that the CLI asks, each time anew, and anything but a full answer leaves it to the CLI as before.
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { removeWorkspaceContainers } from "./container-exec.js";

const ID = "c".repeat(64);
const NONCE = "a".repeat(64);
const posix = process.platform === "win32" ? describe.skip : describe;

posix("the containers of a workspace, asked over the daemon's socket", () => {
  let root: string, bin: string, calls: string, workspaceRoot: string;
  const servers: http.Server[] = [];
  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "omega-engine-list-"));
    bin = path.join(root, "docker");
    calls = path.join(root, "calls.txt");
    workspaceRoot = path.join(root, "workspace");
    mkdirSync(workspaceRoot);
    cli("");
  });
  afterEach(async () => {
    await Promise.all(
      servers.splice(0).map(
        (server) =>
          new Promise((resolve) => {
            server.close(resolve);
            server.closeAllConnections();
          }),
      ),
    );
    rmSync(root, { recursive: true, force: true });
  });

  /** A CLI that writes down what it is called for, and lists `listed`. */
  const cli = (listed: string): void => {
    writeFileSync(
      bin,
      `#!/bin/sh\necho "$1" >> '${calls}'\n[ "$1" = ps ] && printf '%s' '${listed}'\nexit 0\n`,
    );
    chmodSync(bin, 0o755);
  };
  const called = (): string[] =>
    existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n") : [];
  /** A daemon that gives these answers one after the other, the last one again and again. */
  const daemon = async (...answers: ((response: http.ServerResponse) => void)[]) => {
    const asked: string[] = [];
    const socket = path.join(root, "d.sock");
    const server = http.createServer((request, response) => {
      asked.push(request.url ?? "");
      answers[Math.min(asked.length, answers.length) - 1]!(response);
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(socket, resolve));
    return { asked, host: `unix://${socket}` };
  };
  const says =
    (body: string, status = 200) =>
    (response: http.ServerResponse): void => {
      response.statusCode = status;
      response.end(body);
    };
  const remove = (env: NodeJS.ProcessEnv, binary = bin): Promise<void> => {
    const { dev, ino } = lstatSync(workspaceRoot, { bigint: true });
    return removeWorkspaceContainers(
      binary,
      { PATH: process.env.PATH, ...env },
      {
        workspaceId: "csbx_1",
        workspaceRoot,
        providerId: "docker-1",
        ownershipNonce: NONCE,
        device: String(dev),
        inode: String(ino),
      },
    );
  };

  it("asks the daemon twice by all three labels, stopped containers too, and starts no program", async () => {
    const { asked, host } = await daemon(says("[]"));
    await remove({ DOCKER_HOST: host });
    expect(called()).toEqual([]);
    expect(asked).toHaveLength(2);
    for (const url of asked) {
      const { pathname, searchParams } = new URL(url, "http://docker");
      expect([pathname, searchParams.get("all")]).toEqual(["/containers/json", "true"]);
      expect(JSON.parse(searchParams.get("filters")!)).toEqual({
        label: [
          "omega.sandbox.workspace=csbx_1",
          "omega.sandbox.provider=docker-1",
          `omega.sandbox.ownership=${NONCE}`,
        ],
      });
    }
  });

  it("finds a container that the daemon names, whoever started it, and keeps the workspace when it is not surely its own", async () => {
    const { host } = await daemon(says(JSON.stringify([{ Id: ID }])));
    await expect(remove({ DOCKER_HOST: host })).rejects.toThrow(
      /did not match exact provider ownership/u,
    );
    expect(called()).toEqual(["inspect"]);
  });

  it("finds one that came between the two questions", async () => {
    const { host } = await daemon(says("[]"), says(JSON.stringify([{ Id: ID }])));
    await expect(remove({ DOCKER_HOST: host })).rejects.toThrow(/remain after removal/u);
  });

  it.each([
    ["an error", says("[]", 500)],
    ["words that are no list", says("null")],
    ["a broken list", says("[{")],
    ["an entry without a full id", says(JSON.stringify([{ Id: "cccccccccccc" }]))],
    [
      "an answer that is cut off",
      (response: http.ServerResponse) => {
        response.setHeader("content-length", "100");
        response.write("[]");
        setTimeout(() => response.destroy(), 20);
      },
    ],
  ])("asks the CLI as before when the daemon gives %s", async (_name, answer) => {
    const { host } = await daemon(answer);
    cli(ID);
    await expect(remove({ DOCKER_HOST: host })).rejects.toThrow(
      /did not match exact provider ownership/u,
    );
    expect(called()).toEqual(["ps", "inspect"]);
  });

  it("asks the CLI as before when nobody listens there, or the daemon is anywhere but behind a unix socket", async () => {
    const { asked, host } = await daemon(says("[]"));
    for (const env of [
      { DOCKER_HOST: `unix://${root}/nobody.sock` },
      { DOCKER_HOST: "tcp://127.0.0.1:1" },
      { DOCKER_HOST: "ssh://host" },
      { DOCKER_CONTEXT: "far" },
      {},
    ]) {
      rmSync(calls, { force: true });
      await remove(env);
      expect(called()).toEqual(["ps", "ps"]);
    }
    // Another program than Docker has a daemon of its own, or none.
    for (const name of ["podman", "nerdctl"]) {
      const other = path.join(root, name);
      writeFileSync(other, readFileSync(bin));
      chmodSync(other, 0o755);
      rmSync(calls, { force: true });
      await remove({ DOCKER_HOST: host }, other);
      expect([called(), asked]).toEqual([["ps", "ps"], []]);
    }
  });
});
