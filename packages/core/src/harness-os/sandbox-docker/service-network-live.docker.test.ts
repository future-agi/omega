/**
 * What a service reaches, on a real Docker: runs where `docker` answers and has the image, and is skipped elsewhere. The addresses
 * asked are containers of this test and a documentation address; nothing outside the host is asked for anything.
 */
import { execFile, execFileSync } from "node:child_process";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { SandboxWorkspace } from "../sandbox/types.js";
import { createContainerSandboxProvider, type ContainerSandboxProvider } from "./provider.js";

const IMAGE = "alpine:latest";
const docker = async (...args: string[]): Promise<string> =>
  (await promisify(execFile)("docker", args, { timeout: 30_000 })).stdout.trim();
const ready = ((): boolean => {
  try {
    execFileSync("docker", ["image", "inspect", IMAGE], { stdio: "ignore", timeout: 15_000 });
    return true;
  } catch {
    return false;
  }
})();
const SERVE =
  "while true; do printf 'HTTP/1.0 200 OK\\r\\n\\r\\nhello' | nc -l -p 8080 >/dev/null; done";
const service = (id: string) => ({
  id,
  command: "sh",
  argv: ["-c", SERVE],
  ports: [{ containerPort: 8080 }],
});
const networks = async (workspace: SandboxWorkspace): Promise<string[]> =>
  (await docker("network", "ls", "-q", "--filter", `label=omega.sandbox.workspace=${workspace.id}`))
    .split("\n")
    .filter(Boolean);
const containerOf = (workspace: SandboxWorkspace, id: string): Promise<string> =>
  docker(
    "ps",
    "-q",
    "--filter",
    `label=omega.sandbox.workspace=${workspace.id}`,
    "--filter",
    `label=omega.sandbox.service=${id}`,
  );
const addressOf = (container: string): Promise<string> =>
  docker("inspect", "-f", "{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}", container);
/** Whether the service at `address` answers when it is asked from inside `container`. */
const reaches = (container: string, address: string, port = 8080): Promise<boolean> =>
  docker("exec", container, "wget", "-q", "-T", "2", "-O", "-", `http://${address}:${port}/`).then(
    (answer) => answer.includes("hello"),
    () => false,
  );

describe.skipIf(!ready)("services on a real Docker", { timeout: 120_000 }, () => {
  let base = "";
  let stranger = "";
  const providers: ContainerSandboxProvider[] = [];
  const workspaces: [ContainerSandboxProvider, SandboxWorkspace][] = [];
  const open = async (
    network: "none" | "bridge",
  ): Promise<[ContainerSandboxProvider, SandboxWorkspace]> => {
    const provider = createContainerSandboxProvider({
      baseDir: path.join(base, network),
      image: IMAGE,
      network,
    });
    providers.push(provider);
    const workspace = await provider.createWorkspace();
    workspaces.push([provider, workspace]);
    return [provider, workspace];
  };

  beforeAll(async () => {
    base = await realpath(await mkdtemp(path.join(os.homedir(), ".omega-service-network-live-")));
    // A container on Docker's shared bridge, as any other program on the host may have one.
    stranger = await docker("run", "-d", "--rm", IMAGE, "sh", "-c", SERVE);
  });
  afterAll(async () => {
    for (const [provider, workspace] of workspaces)
      await provider.destroyWorkspace(workspace).catch(() => undefined);
    await docker("rm", "-f", stranger).catch(() => undefined);
    await rm(base, { recursive: true, force: true });
  });

  it.each(["none", "bridge"] as const)(
    "answers on its port and reaches no other container, with network %s",
    async (network) => {
      const [provider, workspace] = await open(network);
      const [otherProvider, other] = await open(network);
      const [web] = await Promise.all([
        provider.startService(workspace, service("web")),
        provider.startService(workspace, service("db")),
        otherProvider.startService(other, service("web")),
      ]);
      expect(await (await fetch(`http://127.0.0.1:${web!.ports[0]!.hostPort}/`)).text()).toBe(
        "hello",
      );
      const container = await containerOf(workspace, "web");
      for (const target of [
        stranger,
        await containerOf(other, "web"),
        await containerOf(workspace, "db"),
      ])
        expect(await reaches(container, await addressOf(target))).toBe(false);
      expect(await networks(workspace)).toHaveLength(1);
      // A program of the host that listens on every address: under `none` no packet leaves the bridge, not even for the host's own address.
      const host = createServer((_request, response) => response.end("hello"));
      await new Promise<void>((resolve) => host.listen(0, "0.0.0.0", resolve));
      const { port } = host.address() as { port: number };
      const outside = Object.entries(os.networkInterfaces())
        .filter(([name]) => !/^(?:lo|docker|br-|veth)/.test(name))
        .flatMap(([, addresses]) => addresses ?? [])
        .find(({ family, internal }) => family === "IPv4" && !internal)?.address;
      if (outside !== undefined)
        expect(await reaches(container, outside, port)).toBe(network === "bridge");
      await new Promise((resolve) => host.close(resolve));
      const lookup = await docker("exec", container, "nslookup", "example.com").then(
        () => true,
        () => false,
      );
      if (network === "none") expect(lookup).toBe(false);
      await provider.destroyWorkspace(workspace);
      await otherProvider.destroyWorkspace(other);
      expect([...(await networks(workspace)), ...(await networks(other))]).toEqual([]);
    },
  );

  it("answers again after a pause, on the same network", async () => {
    const [provider, workspace] = await open("none");
    await provider.startService(workspace, service("web"));
    const before = await networks(workspace);
    await provider.pause(workspace);
    await provider.resumePaused(workspace);
    const [record] = await provider.listServices(workspace);
    expect(record!.status).toBe("running");
    expect(await (await fetch(`http://127.0.0.1:${record!.ports[0]!.hostPort}/`)).text()).toBe(
      "hello",
    );
    expect(await networks(workspace)).toEqual(before);
    await provider.destroyWorkspace(workspace);
    expect(await networks(workspace)).toEqual([]);
  });
});
