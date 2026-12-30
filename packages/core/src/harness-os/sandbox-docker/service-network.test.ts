/**
 * The network of a workspace's services: its own, made with the first service and removed with the last. The container CLI is a
 * script; service-network-live.docker.test.ts asks a real Docker what such a service reaches.
 */
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { SandboxWorkspace } from "../sandbox/types.js";
import { createContainerSandboxProvider, type ContainerSandboxProvider } from "./provider.js";
import { buildServiceRunArgs } from "./service-args.js";
import {
  fakeNetworkLine,
  fakeNetworks,
  networkCalls,
  planNetworks,
} from "./service-network.fixture.js";
import {
  buildServiceNetworkCreateArgs,
  closedAddresses,
  createServiceNetwork,
  serviceNetworkName,
} from "./service-network.js";

const CONTAINERS = String.raw`
const fs = require("node:fs"), crypto = require("node:crypto"), path = require("node:path");
const folder = path.join(__dirname, "containers"), args = process.argv.slice(2);
const read = (name) => { try { return [JSON.parse(fs.readFileSync(path.join(folder, name), "utf8"))]; } catch { return []; } };
const all = fs.readdirSync(folder).filter((name) => name.endsWith(".json")).flatMap(read);
const save = (one) => { const file = path.join(folder, one.id); fs.writeFileSync(file, JSON.stringify(one)); fs.renameSync(file, file + ".json"); }, values = (flag) => args.flatMap((arg, at) => (arg === flag ? [args[at + 1]] : []));
const end = (code, out, error) => { process.stdout.write(out ?? ""); process.stderr.write(error ?? ""); process.exit(code); };
if (args[0] === "--version") end(0, "Docker version 29.1.3, build f52814d\n");
if (args[0] === "info" || args[0] === "image") end(0, "[]\n");
if (args[0] === "run") {
  fs.appendFileSync(path.join(__dirname, "runs.log"), JSON.stringify(args) + "\n");
  if (fs.existsSync(path.join(__dirname, "run-fails"))) end(125, "", "no such image\n");
  const labels = Object.fromEntries(values("--label").map((pair) => [pair.slice(0, pair.indexOf("=")), pair.slice(pair.indexOf("=") + 1)]));
  const id = crypto.randomBytes(32).toString("hex");
  save({ id, name: values("--name")[0], labels, source: values("-v")[0].split(":")[0] });
  end(0, id + "\n");
}
if (args[0] === "ps") { const wanted = values("--filter").map((filter) => filter.replace(/^label=/, "").split("=")); end(0, all.filter((one) => wanted.every(([name, value]) => one.labels[name] === value)).map((one) => one.id + "\n").join("")); }
const found = all.find((one) => args.includes(one.id) || args.includes(one.name));
if (args[0] === "inspect") found === undefined ? end(1, "[]\n", "Error: No such object\n") : end(0, JSON.stringify([{ Id: found.id, Name: "/" + found.name, Image: "sha256:" + "e".repeat(64), Created: "2026-01-01T00:00:00.000Z", State: { Running: true, StartedAt: "2026-01-01T00:00:01.000Z", FinishedAt: "0001-01-01T00:00:00Z" }, HostConfig: { NetworkMode: "bridge", Memory: 1, MemorySwap: 1, NanoCpus: 0, PidsLimit: 1, ReadonlyRootfs: true, CapDrop: null, SecurityOpt: [], Tmpfs: null }, Config: { Labels: found.labels, User: "" }, Mounts: [{ Type: "bind", Source: found.source, Destination: "/workspace", RW: true }] }]) + "\n");
if (args[0] === "port") end(0, "127.0.0.1:" + fs.readFileSync(path.join(__dirname, "port"), "utf8") + "\n");
if (args[0] === "rm" && found !== undefined) fs.rmSync(path.join(folder, found.id + ".json"), { force: true });
end(0);
`;

let dir = "";
let server: Server;
let sockets: Socket[] = [];
let provider: ContainerSandboxProvider;
const start = (workspace: SandboxWorkspace, id = "web") =>
  provider.startService(workspace, { id, command: "serve", ports: [{ containerPort: 8080 }] });
const runs = (): readonly string[][] =>
  existsSync(path.join(dir, "runs.log"))
    ? readFileSync(path.join(dir, "runs.log"), "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as string[])
    : [];
const networkOf = (run: readonly string[]): string => run[run.indexOf("--network") + 1]!;
const makeProvider = (network?: "none" | "bridge"): ContainerSandboxProvider =>
  createContainerSandboxProvider({
    baseDir: path.join(dir, "base"),
    binaryPath: path.join(dir, "docker"),
    user: "1000:1000",
    ...(network ? { network } : {}),
  });

beforeEach(async () => {
  dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "omega-service-network-")));
  writeFileSync(path.join(dir, "containers.cjs"), CONTAINERS);
  mkdirSync(path.join(dir, "containers"));
  writeFileSync(path.join(dir, "network-calls.log"), "");
  writeFileSync(
    path.join(dir, "docker"),
    [
      "#!/bin/sh",
      fakeNetworkLine(dir),
      `exec '${process.execPath}' '${path.join(dir, "containers.cjs")}' "$@"`,
      "",
    ].join("\n"),
  );
  chmodSync(path.join(dir, "docker"), 0o755);
  // What a service would answer on its published port.
  server = createServer((socket) => sockets.push(socket.on("error", () => undefined)));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  writeFileSync(path.join(dir, "port"), String((server.address() as { port: number }).port));
  provider = makeProvider();
});
afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.destroy();
  await new Promise((resolve) => server.close(resolve));
  rmSync(dir, { recursive: true, force: true });
});

describe.skipIf(process.platform === "win32")(
  "the network of a workspace's services",
  { timeout: 30_000 },
  () => {
    it("is one for all services of a workspace, and another one for the next workspace", async () => {
      const one = await provider.createWorkspace();
      const two = await provider.createWorkspace();
      await Promise.all([start(one, "web"), start(one, "db"), start(two)]);
      const networks = fakeNetworks(dir);
      expect(networks).toHaveLength(2);
      const used = runs().map((run) => [
        run.find((arg) => arg.startsWith("omega.sandbox.workspace="))!.split("=")[1],
        networkOf(run),
      ]);
      for (const { Id, Labels } of networks)
        expect(
          used.filter(([, network]) => network === Id).map(([workspace]) => workspace),
        ).toEqual(
          used
            .filter(([workspace]) => workspace === Labels["omega.sandbox.workspace"])
            .map(([workspace]) => workspace),
        );
      expect(new Set(used.map(([, network]) => network))).toEqual(
        new Set(networks.map(({ Id }) => Id)),
      );
      for (const { Options } of networks)
        expect(Options["com.docker.network.bridge.enable_icc"]).toBe("false");
    });

    it("goes with the last service, and is made again for the next one", async () => {
      const workspace = await provider.createWorkspace();
      await start(workspace, "web");
      await start(workspace, "db");
      await provider.stopService(workspace, "web");
      expect(fakeNetworks(dir)).toHaveLength(1);
      await provider.stopService(workspace, "db");
      expect(fakeNetworks(dir)).toEqual([]);
      await start(workspace, "web");
      expect(fakeNetworks(dir)).toHaveLength(1);
      await provider.destroyWorkspace(workspace);
      expect(fakeNetworks(dir)).toEqual([]);
    });

    it("leads nowhere under `network: none`, and out of the host otherwise", async () => {
      const closed = await provider.createWorkspace();
      await start(closed);
      expect(fakeNetworks(dir)[0]!.Options["com.docker.network.bridge.enable_ip_masquerade"]).toBe(
        "false",
      );
      expect(runs()[0]).toEqual(expect.arrayContaining(["--dns", "127.0.0.1"]));
      // The way out goes to the last address of the subnet, which no container gets.
      expect(fakeNetworks(dir)[0]!.IPAM.Config[0]).toEqual({
        Subnet: "172.18.0.0/26",
        Gateway: "172.18.0.1",
        AuxiliaryAddresses: { DefaultGatewayIPv4: "172.18.0.62" },
      });
      await provider.destroyWorkspace(closed);
      provider = makeProvider("bridge");
      await start(await provider.createWorkspace());
      const [open] = fakeNetworks(dir);
      expect(open!.Options).toEqual({ "com.docker.network.bridge.enable_icc": "false" });
      expect(runs()[1]).not.toContain("--dns");
      expect(networkOf(runs()[1]!)).toBe(open!.Id);
    });

    it.each([
      ["no address is left", { refuses: "every" }],
      ["the runtime leaves out what was asked for", { ignoresOptions: true }],
    ] as const)(
      "refuses the service when %s, and starts no container on another network",
      async (_why, plan) => {
        planNetworks(dir, plan);
        const workspace = await provider.createWorkspace();
        await expect(start(workspace)).rejects.toMatchObject({ code: "service_start_failed" });
        expect(runs()).toEqual([]);
        planNetworks(dir, {});
        await provider.destroyWorkspace(workspace);
      },
    );

    it("refuses a network of the same name that is not its own, and leaves it", async () => {
      const workspace = await provider.createWorkspace();
      const owner = {
        workspaceId: workspace.id,
        providerId: workspace.providerId,
        ownershipNonce: workspace.recoveryToken!,
      };
      const foreign = {
        Id: "f".repeat(64),
        Name: serviceNetworkName(owner, "none"),
        Labels: { "omega.sandbox": "1" },
        Options: { "com.docker.network.bridge.enable_icc": "false" },
      };
      writeFileSync(path.join(dir, "networks", `${foreign.Id}.json`), JSON.stringify(foreign));
      await expect(start(workspace)).rejects.toMatchObject({ code: "service_start_failed" });
      expect(runs()).toEqual([]);
      expect(fakeNetworks(dir)).toEqual([foreign]);
    });

    it("asks for a small network, and takes the usual size from a Docker that has none", async () => {
      const workspace = await provider.createWorkspace();
      await start(workspace);
      expect(fakeNetworks(dir)[0]!.IPAM.Config[0].Subnet).toBe("172.18.0.0/26");
      await provider.destroyWorkspace(workspace);
      planNetworks(dir, { refuses: "sized" });
      await start(await provider.createWorkspace());
      expect(fakeNetworks(dir)).toHaveLength(1);
      expect(fakeNetworks(dir)[0]!.IPAM.Config[0]).toMatchObject({
        Subnet: "172.18.0.0/16",
        AuxiliaryAddresses: { DefaultGatewayIPv4: "172.18.255.254" },
      });
    });

    it("goes by what stands there, not by how the call ended", async () => {
      planNetworks(dir, { failsAfterwards: true });
      await start(await provider.createWorkspace());
      expect(networkOf(runs()[0]!)).toBe(fakeNetworks(dir)[0]!.Id);
      expect(fakeNetworks(dir)).toHaveLength(1);
    });

    it("asks again when somebody else has taken the addresses meanwhile, and gives up after a few times", async () => {
      planNetworks(dir, { taken: 2 });
      await start(await provider.createWorkspace());
      expect(networkOf(runs()[0]!)).toBe(fakeNetworks(dir)[0]!.Id);
      planNetworks(dir, { taken: 99 });
      await expect(start(await provider.createWorkspace())).rejects.toMatchObject({
        code: "service_start_failed",
      });
      expect(runs()).toHaveLength(1);
      expect(fakeNetworks(dir)).toHaveLength(1);
    });

    it("does not stay when the container does not start", async () => {
      writeFileSync(path.join(dir, "run-fails"), "");
      await expect(start(await provider.createWorkspace())).rejects.toMatchObject({
        code: "service_start_failed",
      });
      expect(fakeNetworks(dir)).toEqual([]);
    });

    it("keeps the workspace for another try when it cannot be removed", async () => {
      const workspace = await provider.createWorkspace();
      await start(workspace);
      planNetworks(dir, { keeps: true });
      await provider.stopService(workspace, "web");
      await expect(provider.destroyWorkspace(workspace)).rejects.toThrow();
      expect(existsSync(workspace.rootDir)).toBe(true);
      planNetworks(dir, {});
      await provider.destroyWorkspace(workspace);
      expect(fakeNetworks(dir)).toEqual([]);
      expect(existsSync(workspace.rootDir)).toBe(false);
    });

    it("goes with the containers that a provider left behind", async () => {
      const workspace = await provider.createWorkspace();
      await start(workspace);
      // The provider's own list of services is lost, as when its process ended.
      (
        provider as unknown as { serviceManager: { byWorkspace: Map<string, unknown> } }
      ).serviceManager.byWorkspace.clear();
      await provider.destroyWorkspace(workspace);
      expect(fakeNetworks(dir)).toEqual([]);
    });

    it("asks nothing about networks for a workspace that had no service", async () => {
      await provider.destroyWorkspace(await provider.createWorkspace());
      expect(networkCalls(dir)).toEqual([]);
    });
  },
);

describe("the arguments of a service", () => {
  const owner = { workspaceId: "w", providerId: "p", ownershipNonce: "n".repeat(64) };
  it("name no shared network when none is given", () => {
    const args = buildServiceRunArgs(
      { image: "i", memory: "1m", cpus: "1", pidsLimit: 1 } as never,
      {
        containerName: "c",
        workspaceId: "w",
        providerId: "p",
        ownershipNonce: "n",
        launchNonce: "l",
        serviceId: "s",
        workspaceHostRoot: "/w",
        workdir: "/workspace",
        ports: [80],
        envArgs: [],
        command: "serve",
        commandArgs: [],
      },
    );
    expect(networkOf(args)).toBe("none");
    expect(args).not.toContain("bridge");
  });

  it("use the options that Podman knows", () => {
    const args = buildServiceNetworkCreateArgs(owner, "none", "podman");
    expect(args).toEqual(
      expect.arrayContaining(["isolate=true", "no_default_route=true", "--disable-dns"]),
    );
    expect(args.join(" ")).not.toContain("com.docker");
    expect(buildServiceNetworkCreateArgs(owner, "outbound", "podman")).not.toContain(
      "--disable-dns",
    );
  });

  it("name the first address for the bridge and the last for nobody", () => {
    expect(closedAddresses("10.1.2.64/26")).toEqual({
      subnet: "10.1.2.64/26",
      gateway: "10.1.2.65",
      nobody: "10.1.2.126",
    });
    for (const subnet of [undefined, "0.0.0.0/26", "fd00::/64", "10.0.0.0/30", "nothing"])
      expect(closedAddresses(subnet)).toBeUndefined();
  });

  it("falls back to the runtime's default subnet pool when --subnet 0.0.0.0/26 is taken literally", async () => {
    const created: { args: readonly string[]; subnet: string }[] = [];
    let current:
      | {
          id: string;
          subnet: string;
          wayOut?: string;
          options: Record<string, string>;
          labels: Record<string, string>;
        }
      | undefined;
    const removed: string[] = [];
    let seq = 0;
    const cli = async (args: readonly string[]) => {
      if (args[0] === "network" && args[1] === "inspect") {
        if (current === undefined)
          return {
            exitCode: 1,
            stdout: "",
            stderr: "Error: No such network",
            timedOut: false,
            spawnFailed: false,
          };
        return {
          exitCode: 0,
          stdout: JSON.stringify([
            {
              Id: current.id,
              Labels: current.labels,
              Options: current.options,
              IPAM: {
                Config: [
                  {
                    Subnet: current.subnet,
                    ...(current.wayOut
                      ? { AuxiliaryAddresses: { DefaultGatewayIPv4: current.wayOut } }
                      : {}),
                  },
                ],
              },
            },
          ]),
          stderr: "",
          timedOut: false,
          spawnFailed: false,
        };
      }
      if (args[0] === "network" && args[1] === "create") {
        seq += 1;
        const subnetIdx = args.indexOf("--subnet");
        const requested = subnetIdx >= 0 ? args[subnetIdx + 1]! : "172.19.0.0/16";
        const auxIdx = args.indexOf("--aux-address");
        const wayOut = auxIdx >= 0 ? args[auxIdx + 1]!.split("=")[1] : undefined;
        const options: Record<string, string> = {};
        const labels: Record<string, string> = {};
        for (let i = 0; i < args.length; i += 1) {
          if (args[i] === "--opt") {
            const [k, v] = args[i + 1]!.split("=");
            options[k!] = v!;
          }
          if (args[i] === "--label") {
            const [k, v] = args[i + 1]!.split("=");
            labels[k!] = v!;
          }
        }
        current = {
          id: seq.toString(16).padStart(64, "0"),
          subnet: requested,
          wayOut,
          options,
          labels,
        };
        created.push({ args, subnet: requested });
        return {
          exitCode: 0,
          stdout: current.id + "\n",
          stderr: "",
          timedOut: false,
          spawnFailed: false,
        };
      }
      if (args[0] === "network" && args[1] === "rm") {
        removed.push(args[2]!);
        if (current?.id === args[2]) current = undefined;
        return {
          exitCode: 0,
          stdout: args[2] + "\n",
          stderr: "",
          timedOut: false,
          spawnFailed: false,
        };
      }
      return { exitCode: 0, stdout: "", stderr: "", timedOut: false, spawnFailed: false };
    };
    const id = await createServiceNetwork(cli, owner, "none", "docker");
    expect(id).toBe(current!.id);
    expect(created.map((c) => c.subnet)).toEqual(["0.0.0.0/26", "172.19.0.0/16", "172.19.0.0/16"]);
    expect(removed).toHaveLength(2);
    expect(current!.wayOut).toBe("172.19.255.254");
  });

  it("tell nothing of the owner in the network's name", () => {
    expect(serviceNetworkName(owner, "none")).toMatch(/^omega-svc-net-[0-9a-f]{64}$/);
    expect(serviceNetworkName(owner, "none")).not.toBe(serviceNetworkName(owner, "outbound"));
  });
});
