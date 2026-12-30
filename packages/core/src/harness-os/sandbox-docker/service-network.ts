/**
 * @module harness-os/sandbox-docker/service-network
 *
 * The network of the service containers of one workspace. The runtime's default bridge joins every container on the host, so a
 * service there reaches the services of other workspaces. Each workspace has a bridge of its own instead, on which its containers
 * do not reach each other either. It is made with the first service and removed with the last one. A network that cannot be made, or
 * proved to be this workspace's own, refuses the service: no service falls back to a shared network.
 *
 * A published port needs a bridge, so `network: "none"` cannot take the network away: it takes away what leads out of it. The way
 * out of the container goes to an address of the bridge that nobody has, so no packet leaves the bridge for another network; addresses
 * are not translated either, and no name is looked up. What a service still reaches is the host at the bridge's own address: a program
 * of the host that listens on every address answers there.
 */
import { createHash } from "node:crypto";
import { ownField } from "../../own-fields.js";
import { ContainerSandboxError } from "./types.js";

/** The workspace, and the provider epoch, that a network belongs to: the labels its containers carry too. */
export interface ServiceNetworkOwner {
  readonly workspaceId: string;
  readonly providerId: string;
  readonly ownershipNonce: string;
}

/** What leads out of the network: nothing, or what the runtime gives every bridge. */
export type ServiceNetworkEgress = "none" | "outbound";

/** One bounded call of the runtime's CLI. */
export type NetworkCli = (args: readonly string[]) => Promise<{
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  readonly spawnFailed: boolean;
}>;

const NETWORK_LABEL = "omega.sandbox.service.network";
const EGRESS_LABEL = "omega.sandbox.service.egress";
/** Room for 61 containers. The runtime's own size lets a host have about 30 networks. */
const SUBNET_SIZE = "0.0.0.0/26";
const ICC = "com.docker.network.bridge.enable_icc";
const MASQUERADE = "com.docker.network.bridge.enable_ip_masquerade";
/** The name under which Docker takes another way out of a container than the bridge's own address. */
const WAY_OUT = "DefaultGatewayIPv4";
/** Somebody else may take the addresses between the two calls that a closed network needs. */
const ATTEMPTS = 5;

interface InspectedNetwork {
  readonly id: string;
  readonly labels: Readonly<Record<string, unknown>>;
  readonly options: Readonly<Record<string, unknown>>;
  readonly subnet: string | undefined;
  /** Where the way out of its containers goes, when it is not the bridge itself. */
  readonly wayOut: string | undefined;
}

/** The addresses of a network whose way out goes to an address that nobody has. */
interface ClosedAddresses {
  readonly subnet: string;
  readonly gateway: string;
  readonly nobody: string;
}

const isUnspecifiedSubnet = (subnet: string | undefined): boolean =>
  subnet !== undefined && /^0\./u.test(subnet);

/** The first address of a subnet for the bridge, and the last one for nobody. */
export function closedAddresses(subnet: string | undefined): ClosedAddresses | undefined {
  const [, a, b, c, d, size] = /^(\d+)\.(\d+)\.(\d+)\.(\d+)\/(\d+)$/u.exec(subnet ?? "") ?? [];
  const bits = Number(size);
  if (size === undefined || bits < 8 || bits > 29) return undefined;
  const octets = [a, b, c, d].map(Number);
  if (octets[0] === 0 || octets.some((part) => part > 255)) return undefined;
  const base = octets.reduce((sum, part) => sum * 256 + part, 0);
  const written = (address: number): string =>
    [24, 16, 8, 0].map((shift) => Math.floor(address / 2 ** shift) % 256).join(".");
  return {
    subnet: subnet!,
    gateway: written(base + 1),
    nobody: written(base + 2 ** (32 - bits) - 2),
  };
}

function labelsOf(owner: ServiceNetworkOwner): readonly (readonly [string, string])[] {
  return [
    ["omega.sandbox", "1"],
    [NETWORK_LABEL, "1"],
    ["omega.sandbox.workspace", owner.workspaceId],
    ["omega.sandbox.provider", owner.providerId],
    ["omega.sandbox.ownership", owner.ownershipNonce],
  ];
}

/** The name of a network says nothing of its owner; the labels prove whose it is. */
export function serviceNetworkName(
  owner: ServiceNetworkOwner,
  egress: ServiceNetworkEgress,
): string {
  const { workspaceId, providerId, ownershipNonce } = owner;
  const id = createHash("sha256").update(
    [workspaceId, providerId, ownershipNonce, egress].join("\0"),
  );
  return `omega-svc-net-${id.digest("hex")}`;
}

/** `network create` for the services of one workspace. */
export function buildServiceNetworkCreateArgs(
  owner: ServiceNetworkOwner,
  egress: ServiceNetworkEgress,
  runtime: "docker" | "podman",
  addresses?: string | ClosedAddresses,
): string[] {
  const options =
    runtime === "podman"
      ? ["isolate=true", ...(egress === "none" ? ["no_default_route=true"] : [])]
      : [`${ICC}=false`, ...(egress === "none" ? [`${MASQUERADE}=false`] : [])];
  return [
    "network",
    "create",
    "--driver",
    "bridge",
    ...options.flatMap((option) => ["--opt", option]),
    ...(runtime === "podman" && egress === "none" ? ["--disable-dns"] : []),
    ...(addresses === undefined
      ? []
      : typeof addresses === "string"
        ? ["--subnet", addresses]
        : [
            ...["--subnet", addresses.subnet, "--gateway", addresses.gateway],
            ...["--aux-address", `${WAY_OUT}=${addresses.nobody}`],
          ]),
    ...[...labelsOf(owner), [EGRESS_LABEL, egress]].flatMap(([name, value]) => [
      "--label",
      `${name}=${value}`,
    ]),
    serviceNetworkName(owner, egress),
  ];
}

const isClean = (result: Awaited<ReturnType<NetworkCli>>): boolean =>
  result.exitCode === 0 && !result.timedOut && !result.spawnFailed;

function fieldsOf(value: unknown): Readonly<Record<string, unknown>> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

async function inspectNetwork(
  cli: NetworkCli,
  target: string,
): Promise<InspectedNetwork | "absent" | "unavailable"> {
  const result = await cli(["network", "inspect", "--format", "{{json .}}", target]);
  if (!isClean(result))
    return !result.timedOut &&
      !result.spawnFailed &&
      /no such network|network not found|not found/iu.test(result.stderr)
      ? "absent"
      : "unavailable";
  let parsed: unknown;
  try {
    parsed = JSON.parse(result.stdout.trim());
  } catch {
    return "unavailable";
  }
  const read = fieldsOf(Array.isArray(parsed) && parsed.length === 1 ? parsed[0] : parsed);
  const id = ownField(read, "Id") ?? ownField(read, "id");
  if (typeof id !== "string" || !/^[a-f0-9]{64}$/iu.test(id)) return "unavailable";
  const plans = ownField(fieldsOf(ownField(read, "IPAM")), "Config");
  const plan = fieldsOf(Array.isArray(plans) && plans.length === 1 ? plans[0] : undefined);
  const subnet = ownField(plan, "Subnet");
  const wayOut = ownField(fieldsOf(ownField(plan, "AuxiliaryAddresses")), WAY_OUT);
  return {
    id: id.toLowerCase(),
    labels: fieldsOf(ownField(read, "Labels") ?? ownField(read, "labels")),
    options: fieldsOf(ownField(read, "Options") ?? ownField(read, "options")),
    subnet: typeof subnet === "string" ? subnet : undefined,
    wayOut: typeof wayOut === "string" ? wayOut : undefined,
  };
}

const isOwned = (network: InspectedNetwork, owner: ServiceNetworkOwner): boolean =>
  labelsOf(owner).every(([name, value]) => ownField(network.labels, name) === value);

/** Whether the runtime made the network as it was asked to: its labels are what was asked for, its options what it has. */
function isIsolated(
  network: InspectedNetwork,
  egress: ServiceNetworkEgress,
  runtime: "docker" | "podman",
): boolean {
  if (ownField(network.labels, EGRESS_LABEL) !== egress) return false;
  if (runtime === "podman") return ownField(network.options, "isolate") === "true";
  return (
    !isUnspecifiedSubnet(network.subnet) &&
    ownField(network.options, ICC) === "false" &&
    (egress !== "none" || (ownField(network.options, MASQUERADE) === "false" && isClosed(network)))
  );
}

function isClosed({ subnet, wayOut }: InspectedNetwork): boolean {
  const addresses = closedAddresses(subnet);
  return addresses !== undefined && wayOut === addresses.nobody;
}

/** Makes the network of a workspace, or finds the one it has, and returns its ID. Throws `service_start_failed` otherwise. */
export async function createServiceNetwork(
  cli: NetworkCli,
  owner: ServiceNetworkOwner,
  egress: ServiceNetworkEgress,
  runtime: "docker" | "podman",
): Promise<string> {
  const name = serviceNetworkName(owner, egress);
  let detail = "";
  // The answer of a call proves nothing, for or against: what stands there after it does.
  const make = async (
    addresses?: string | ClosedAddresses,
  ): Promise<InspectedNetwork | undefined> => {
    let found = await inspectNetwork(cli, name);
    if (found === "absent") {
      const created = await cli(buildServiceNetworkCreateArgs(owner, egress, runtime, addresses));
      if (!isClean(created)) detail = created.stderr.trim().slice(-1_000);
      found = await inspectNetwork(cli, name);
    }
    if (found === "absent") return undefined;
    if (found === "unavailable" || !isOwned(found, owner)) throw notMade(detail);
    return found;
  };
  // An older runtime does not choose a small network by itself (or takes 0.0.0.0/26 literally); then it is one of the usual size.
  const open = async (): Promise<InspectedNetwork | undefined> => {
    if (runtime === "docker") {
      const sized = await make(SUBNET_SIZE);
      if (sized !== undefined) {
        if (!isUnspecifiedSubnet(sized.subnet)) return sized;
        await cli(["network", "rm", sized.id]);
      }
    }
    return make();
  };
  for (let attempt = 0; attempt < ATTEMPTS; attempt += 1) {
    const network = await open();
    if (network === undefined) break;
    if (isIsolated(network, egress, runtime)) return network.id;
    // The runtime has chosen free addresses. A closed network is made once more on the same ones, with the way out to nobody.
    const addresses = closedAddresses(network.subnet);
    if (
      runtime !== "docker" ||
      egress !== "none" ||
      addresses === undefined ||
      network.wayOut !== undefined
    )
      break;
    await cli(["network", "rm", network.id]);
    const closed = await make(addresses);
    if (closed !== undefined && isIsolated(closed, egress, runtime)) return closed.id;
  }
  throw notMade(detail);
}

function notMade(detail: string): ContainerSandboxError {
  return new ContainerSandboxError(
    "service_start_failed",
    "The workspace's own network for its services could not be made, so the service was not started. Services never run on the runtime's shared network.",
    detail === "" ? undefined : { detail },
  );
}

/**
 * Removes the networks that carry the labels of this workspace and provider epoch, each by its ID, and proves that they are gone.
 * Its containers have to be gone before.
 */
export async function removeServiceNetworks(
  cli: NetworkCli,
  owner: ServiceNetworkOwner,
): Promise<void> {
  const listed = await cli([
    "network",
    "ls",
    "-q",
    "--no-trunc",
    ...labelsOf(owner).flatMap(([name, value]) => ["--filter", `label=${name}=${value}`]),
  ]);
  if (!isClean(listed)) throw unproven("could not be listed");
  for (const id of listed.stdout.split(/\s+/u).filter((line) => line !== "")) {
    if (!/^[a-f0-9]{64}$/iu.test(id)) throw unproven("could not be listed");
    const found = await inspectNetwork(cli, id);
    if (found === "absent") continue;
    if (found === "unavailable" || !isOwned(found, owner))
      throw unproven("is not provably its own");
    await cli(["network", "rm", found.id]);
    if ((await inspectNetwork(cli, found.id)) !== "absent") throw unproven("could not be removed");
  }
}

function unproven(what: string): ContainerSandboxError {
  return new ContainerSandboxError(
    "unsafe_destroy",
    `The network of the workspace's services ${what}.`,
  );
}

/** One service's place on the network of its workspace. */
export interface ServiceNetworkPlace {
  readonly networkId: string;
  /** The container is gone. With the last one the network goes too. */
  leave(): Promise<void>;
}

interface WorkspaceNetwork {
  readonly services: Set<object>;
  readonly owner: ServiceNetworkOwner;
  /** The last change of this network; the next one waits for it. */
  turn: Promise<unknown>;
}

/** The networks of the workspaces of one provider: made with the first service, removed with the last. */
export class ServiceNetworks {
  private readonly networks = new Map<string, WorkspaceNetwork>();
  private readonly cli: NetworkCli;

  constructor(cli: NetworkCli) {
    this.cli = cli;
  }

  async join(
    owner: ServiceNetworkOwner,
    egress: ServiceNetworkEgress,
    runtime: "docker" | "podman",
  ): Promise<ServiceNetworkPlace> {
    const network = this.networks.get(owner.workspaceId) ?? {
      services: new Set<object>(),
      owner,
      turn: Promise.resolve(),
    };
    this.networks.set(owner.workspaceId, network);
    const service = {};
    network.services.add(service);
    const leave = async (): Promise<void> => {
      if (!network.services.delete(service)) return;
      // A network that cannot be removed now is tried again when the workspace goes, and has to be gone then.
      await this.removeUnused(network).catch(() => undefined);
    };
    try {
      const networkId = await inTurn(network, () =>
        createServiceNetwork(this.cli, owner, egress, runtime),
      );
      return { networkId, leave };
    } catch (error) {
      await leave();
      throw error;
    }
  }

  /** Every service of the workspace has been stopped: its network is gone when this returns. */
  async close(workspaceId: string): Promise<void> {
    const network = this.networks.get(workspaceId);
    if (network !== undefined) await this.removeUnused(network);
  }

  private async removeUnused(network: WorkspaceNetwork): Promise<void> {
    await inTurn(network, async () => {
      if (network.services.size > 0 || this.networks.get(network.owner.workspaceId) !== network)
        return;
      await removeServiceNetworks(this.cli, network.owner);
      if (network.services.size === 0) this.networks.delete(network.owner.workspaceId);
    });
  }
}

function inTurn<T>(network: WorkspaceNetwork, action: () => Promise<T>): Promise<T> {
  const result = network.turn.then(action, action);
  network.turn = result.catch(() => undefined);
  return result;
}
