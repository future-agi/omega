/**
 * Answers `network create | inspect | ls | rm` as Docker does, for the tests whose container CLI is a script. The networks stand in a
 * file beside the script; nothing here starts Docker.
 */
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

export interface FakeNetwork {
  readonly Id: string;
  readonly Name: string;
  readonly Labels: Readonly<Record<string, string>>;
  readonly Options: Readonly<Record<string, string>>;
  readonly IPAM: {
    readonly Config: readonly [
      {
        readonly Subnet: string;
        readonly Gateway: string;
        readonly AuxiliaryAddresses?: Readonly<Record<string, string>>;
      },
    ];
  };
}

const PROGRAM = String.raw`
const fs = require("node:fs"), crypto = require("node:crypto"), path = require("node:path");
const folder = path.join(__dirname, "networks"), [, verb, ...args] = process.argv.slice(2), target = args.at(-1);
const plan = JSON.parse(fs.readFileSync(path.join(__dirname, "network-plan.json"), "utf8"));
// Each network has a file of its own: calls at the same time do not write over each other.
const read = (name) => { try { return [JSON.parse(fs.readFileSync(path.join(folder, name), "utf8"))]; } catch { return []; } };
const networks = fs.readdirSync(folder).filter((name) => name.endsWith(".json")).flatMap(read);
const save = (network) => { const file = path.join(folder, network.Id); fs.writeFileSync(file, JSON.stringify(network)); fs.renameSync(file, file + ".json"); };
const values = (flag) => args.flatMap((arg, at) => (arg === flag ? [args[at + 1]] : []));
const pairs = (flag) => Object.fromEntries(values(flag).map((pair) => [pair.slice(0, pair.indexOf("=")), pair.slice(pair.indexOf("=") + 1)]));
const end = (code, out, error) => { process.stdout.write(out ?? ""); process.stderr.write(error ?? ""); process.exit(code); };
fs.appendFileSync(path.join(__dirname, "network-calls.log"), JSON.stringify([verb, ...args]) + "\n");
if (verb === "create") {
  const [asked] = values("--subnet"), size = asked?.startsWith("0.0.0.0/") ? asked.slice(8) : undefined;
  if (asked !== undefined && size === undefined && plan.taken > 0) {
    fs.writeFileSync(path.join(__dirname, "network-plan.json"), JSON.stringify({ ...plan, taken: plan.taken - 1 }));
    end(1, "", "Error response from daemon: invalid pool request: Pool overlaps with other one on this address space\n");
  }
  if (plan.refuses === "every" || (plan.refuses === "sized" && size !== undefined)) end(1, "", "Error response from daemon: all predefined address pools have been fully subnetted\n");
  if (networks.some((one) => one.Name === target)) end(1, "", "Error response from daemon: network with name " + target + " already exists\n");
  const Id = crypto.randomBytes(32).toString("hex"), block = "172." + (18 + networks.length) + ".0"; // calls at the same time may get the same one here
  const Subnet = size !== undefined ? block + ".0/" + size : asked ?? block + ".0/16", aux = pairs("--aux-address");
  const addresses = { Subnet, Gateway: values("--gateway")[0] ?? block + ".1", ...(Object.keys(aux).length > 0 && !plan.ignoresOptions ? { AuxiliaryAddresses: aux } : {}) };
  save({ Id, Name: target, Labels: pairs("--label"), Options: plan.ignoresOptions ? {} : pairs("--opt"), IPAM: { Config: [addresses] } });
  end(plan.failsAfterwards ? 1 : 0, Id + "\n");
}
if (verb === "ls") {
  const wanted = values("--filter").map((filter) => filter.replace(/^label=/, "").split("="));
  end(0, networks.filter((one) => wanted.every(([name, ...value]) => one.Labels[name] === value.join("="))).map((one) => one.Id + "\n").join(""));
}
const found = networks.find((one) => one.Id === target || one.Name === target);
if (found === undefined) end(1, "[]\n", "Error response from daemon: network " + target + " not found\n");
if (verb === "inspect") end(0, JSON.stringify(found) + "\n");
if (verb === "rm" && plan.keeps) end(1, "", "Error response from daemon: network has active endpoints\n");
if (verb === "rm") { fs.rmSync(path.join(folder, found.Id + ".json"), { force: true }); end(0, target + "\n"); }
end(64, "", "unknown network command\n");
`;

export interface FakeNetworkPlan {
  /** `sized`: as an older Docker, which does not choose a small subnet; `every`: no address is left. */
  readonly refuses?: "sized" | "every";
  /** The network is made, and the call fails all the same. */
  readonly failsAfterwards?: boolean;
  readonly ignoresOptions?: boolean;
  /** So many times somebody else has taken the addresses that are asked for. */
  readonly taken?: number;
  /** `rm` does not remove. */
  readonly keeps?: boolean;
}

/** Writes the program into `dir` and returns the line of a shell script that answers `network` with it. */
export function fakeNetworkLine(dir: string): string {
  const program = path.join(dir, "fake-network.cjs");
  writeFileSync(program, PROGRAM);
  mkdirSync(path.join(dir, "networks"), { recursive: true });
  planNetworks(dir, {});
  return `if [ "$1" = network ]; then exec '${process.execPath}' '${program}' "$@"; fi`;
}

export const planNetworks = (dir: string, plan: FakeNetworkPlan): void =>
  writeFileSync(path.join(dir, "network-plan.json"), JSON.stringify(plan));
export const fakeNetworks = (dir: string): readonly FakeNetwork[] =>
  readdirSync(path.join(dir, "networks"))
    .filter((name) => name.endsWith(".json"))
    .map(
      (name) => JSON.parse(readFileSync(path.join(dir, "networks", name), "utf8")) as FakeNetwork,
    );
export const networkCalls = (dir: string): readonly (readonly string[])[] =>
  readFileSync(path.join(dir, "network-calls.log"), "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as string[]);
