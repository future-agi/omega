import { readFileSync } from "node:fs";
import path from "node:path";
import type { DockerCallOptions, DockerResult, DockerRunner } from "../docker-runner.js";
import { controlExecFake } from "./control-exec-fake.js";
import { loopbackGateFake } from "./loopback-gate-fake.js";
import { DEFAULT_RUNTIME_IMAGE, RUNTIME_CONTRACT, RUNTIME_CONTRACT_LABEL, RUNTIME_IMAGE_LABEL } from "../dockerfile.js";
import { LABELS } from "../local-record.js";

const OK: DockerResult = { code: 0, stdout: "", stderr: "" };
const SBOM = { format: "omega-sbom/1", node: "22.23.3", runtime: [{ name: "@omega/cli", version: "0.0.1", license: null }], project: [] };
type Labels = Record<string, string>;
type Target = { generation: number; host: string; port: number };

function labelsFrom(args: readonly string[]): Labels {
  const labels: Labels = {};
  args.forEach((arg, index) => {
    if (arg !== "--label") return;
    const text = args[index + 1]!;
    const at = text.indexOf("=");
    labels[text.slice(0, at)] = text.slice(at + 1);
  });
  return labels;
}

/** Stateful version of the existing scripted Docker seam, including create-if-absent volumes. */
export function fakeDocker({ name: NAME, prefix: PREFIX, runtimeContract = RUNTIME_CONTRACT, onServe }: {
  name: string; prefix: string; runtimeContract?: string; onServe?: (args: readonly string[], env: DockerCallOptions["env"]) => void;
}) {
  const calls: string[][] = [];
  const containers = new Map<string, { labels: Labels; running: boolean; port: number; id?: string; image: string }>();
  const volumes = new Map<string, { labels: Labels; runs: string[]; createdAt?: string }>();
  const networks = new Map<string, { id: string; labels: Labels }>();
  const targets = new Map<string, Target>();
  const frontVolumes = new Map<string, string>();
  const control = controlExecFake();
  const images = new Set<string>();
  // A built image's labels, read from the Dockerfile's LABEL instruction as Docker would.
  const imageLabels = new Map<string, Labels>();
  const imageIds = new Map<string, string>();
  let identity = 0;
  const imageId = (tag: string) => {
    if (!imageIds.has(tag)) imageIds.set(tag, `sha256:${String(++identity).padStart(64, "0")}`);
    return imageIds.get(tag)!;
  };
  let failedRevision: number | undefined;
  let failureMode: "health" | "run" = "health";
  let rollbackHealthy = true;
  let portRefusals = 0;
  let portRefusal = "";
  let refusedPort: number | undefined;
  const volumeOf = (args: readonly string[]) => args[args.indexOf("--volume") + 1]!.split(":")[0]!;
  const byRef = (ref: string) => containers.get(ref) ?? [...containers.values()].find((item) => item.id === ref);
  const publishedPort = (args: readonly string[]) => args[0] === "start" ? byRef(args.at(-1)!)?.port : Number(args[args.indexOf("--publish") + 1]!.split(":")[1]);
  const matches = (name: string, labels: Labels, args: readonly string[]) => args.every((arg, index) => {
    if (arg !== "--filter") return true;
    const filter = args[index + 1]!;
    if (filter.startsWith("name=")) return name.includes(filter.slice(5));
    if (!filter.startsWith("label=")) return true;
    const at = filter.indexOf("=", 6);
    return labels[filter.slice(6, at)] === filter.slice(at + 1);
  });
  const docker: DockerRunner = async (args, options) => {
    calls.push([...args]);
    const result = (stdout: string): DockerResult => ({ ...OK, stdout });
    if (args[0] === "network") {
      const name = args.at(-1)!;
      if (args[1] === "ls") return result([...networks].filter(([key, item]) => matches(key, item.labels, args)).map(([key]) => key).join("\n"));
      if (args[1] === "create") {
        const id = String(++identity).padStart(64, "0");
        networks.set(name, { id, labels: labelsFrom(args) });
        return result(id);
      }
      if (args[1] === "rm") {
        for (const [key, item] of networks) if (key === name || item.id === name) networks.delete(key);
        return OK;
      }
      const network = networks.get(name);
      if (args[1] === "inspect") return network === undefined ? { code: 1, stdout: "", stderr: `No such network: ${name}` }
        : result(args.includes("{{.Id}}") ? network.id : JSON.stringify(network));
    }
    const writeTarget = (volume: string) => {
      const target = JSON.parse(String(options?.input)) as Target;
      const held = targets.get(volume)?.generation ?? 0;
      if (target.generation > held) targets.set(volume, target);
      return result(JSON.stringify({ ok: target.generation > held, generation: Math.max(target.generation, held) }));
    };
    if (args[0] === "run" && args.includes("org.omega.deploy.role=front-seed")) return writeTarget(volumeOf(args));
    if (args[0] === "exec") {
      const front = byRef(args[args[1] === "-i" ? 4 : 1]!);
      const volume = front === undefined ? undefined : frontVolumes.get(front.id!);
      if (volume !== undefined) return args.at(-1) === "set" ? writeTarget(volume) : result(JSON.stringify(targets.get(volume) ?? {}));
      return control.exec(args, options);
    }
    if (args[0] === "image" && args[1] === "inspect") {
      if (args.at(-1) === DEFAULT_RUNTIME_IMAGE) {
        return result(JSON.stringify([{ Id: "sha256:runtime", Config: { Labels: {
          [RUNTIME_IMAGE_LABEL]: "serve", [RUNTIME_CONTRACT_LABEL]: runtimeContract
        }, Env: ["NODE_VERSION=22.23.3"] } }]));
      }
      const tag = [...images].find((item) => imageId(item) === args.at(-1) || item === args.at(-1));
      if (tag === undefined) return { code: 1, stdout: "", stderr: `Error: No such image: ${args.at(-1)}` };
      if (args.includes("{{json .Config.Labels}}")) return result(JSON.stringify(imageLabels.get(tag) ?? {}));
      return result(JSON.stringify({ id: imageId(tag), labels: { [LABELS.prefix]: PREFIX, [LABELS.name]: NAME, ...imageLabels.get(tag) },
        tags: tag.endsWith(":<none>") ? [] : [tag] }));
    }
    if (args[0] === "image" && args[1] === "ls") {
      const format = args[args.indexOf("--format") + 1];
      return result([...images].map((image) => format === "{{.Tag}}" ? image.split(":")[1]!
        : format === "{{.ID}}" ? imageId(image) : image).join("\n"));
    }
    if (args[0] === "build") {
      const tag = args[args.indexOf("--tag") + 1]!;
      images.add(tag);
      const line = readFileSync(path.join(args.at(-1)!, "Dockerfile"), "utf8").split("\n").find((item) => item.startsWith("LABEL ")) ?? "";
      imageLabels.set(tag, Object.fromEntries([...line.matchAll(/([a-z0-9.-]+)=("(?:[^"\\]|\\.)*")/g)].map((match) => [match[1]!, JSON.parse(match[2]!) as string])));
      return OK;
    }
    if (args[0] === "container" && args[1] === "ls") {
      const publish = args.find((arg) => arg.startsWith("publish="));
      if (publish !== undefined) return result([...containers].filter(([, item]) => item.running && item.port === Number(publish.slice(8))).map(([name]) => name).join("\n"));
      return result([...containers].filter(([name, item]) => matches(name, item.labels, args)).map(([name]) => name).join("\n"));
    }
    if (args[0] === "volume" && args[1] === "ls") {
      return result([...volumes].filter(([name, item]) => matches(name, item.labels, args)).map(([name]) => name).join("\n"));
    }
    if ((args[0] === "container" || args[0] === "volume") && args[1] === "inspect") {
      const name = args.at(-1)!;
      const item = args[0] === "container" ? byRef(name) : volumes.get(name);
      if (item === undefined) return { code: 1, stdout: "", stderr: `No such ${args[0]}: ${name}` };
      const format = args[args.indexOf("--format") + 1]!;
      if (format.includes(".Id") && "running" in item) {
        item.id ??= String(++identity).padStart(64, "0");
        return result(JSON.stringify({ id: item.id, labels: item.labels, image: item.image }));
      }
      if (format.includes(".CreatedAt") && "runs" in item) {
        item.createdAt ??= `created-${++identity}`;
        return result(JSON.stringify({ createdAt: item.createdAt, labels: item.labels }));
      }
      if (format.includes("Labels")) return result(JSON.stringify(item.labels));
      if (format.includes(".Config.Env") && control.boots.has(name)) return result("[]");
      const running = byRef(name)?.running === true;
      if (format.includes(".RestartPolicy")) return result("unless-stopped");
      if (format.includes("json .State")) return result(JSON.stringify({ Running: running, Status: running ? "running" : "exited", ExitCode: 0 }));
      if (format.includes(".State.Status")) return result(running ? "running" : "exited");
      return result(format.includes("RestartCount") ? `${running} 0` : String(running));
    }
    if (args[0] === "volume" && args[1] === "create") {
      const name = args.at(-1)!;
      // `volume create` preserves labels on an existing volume.
      if (!volumes.has(name)) volumes.set(name, { labels: labelsFrom(args), runs: [] });
      return result(name);
    }
    if (args[0] === "run" && args.includes("--rm") && args.includes("cat")) return result(JSON.stringify(SBOM));
    // Docker's own refusal while the host port is taken, for a run or the restart of a stopped revision.
    if (((args[0] === "run" && args.includes("--detach")) || args[0] === "start") && portRefusals > 0 && (refusedPort === undefined || publishedPort(args) === refusedPort)) {
      portRefusals -= 1;
      return { code: 125, stdout: "", stderr: portRefusal };
    }
    if ((args[0] === "run" && args.includes("--detach")) || args[0] === "create") {
      const labels = labelsFrom(args);
      const front = labels["org.omega.deploy.role"] === "front";
      if (!front) onServe?.(args, options?.env);
      const revision = Number(labels[LABELS.revision]);
      if (revision === failedRevision && failureMode === "run") return { code: 1, stdout: "", stderr: "scripted docker run failure" };
      const id = String(++identity).padStart(64, "0");
      containers.set(args[args.indexOf("--name") + 1]!, {
        labels, running: args[0] === "run" && revision !== failedRevision, id,
        image: imageId(args.find((arg) => images.has(arg))!),
        port: Number(args[args.indexOf("--publish") + 1]!.split(":")[1])
      });
      if (front) frontVolumes.set(id, volumeOf(args));
      else control.started(args, id, options);
      return result(id);
    }
    if (args[0] === "stop" || args[0] === "start") {
      const item = byRef(args.at(-1)!);
      if (item !== undefined) item.running = args[0] === "start";
      return OK;
    }
    if (args[0] === "rename") {
      const item = byRef(args[1]!);
      if (item !== undefined) {
        for (const [name, found] of containers) if (found === item) containers.delete(name);
        containers.set(args[2]!, item);
      }
      return OK;
    }
    if (args[0] === "update") return OK;
    if (args[0] === "rm") {
      for (const ref of args.slice(1)) {
        for (const [name, item] of containers) if (name === ref || item.id === ref) containers.delete(name);
      }
      return OK;
    }
    if (args[0] === "volume" && args[1] === "rm") { for (const name of args.slice(2)) { volumes.delete(name); targets.delete(name); } return OK; }
    if (args[0] === "image" && args[1] === "rm") {
      for (const ref of args.slice(2)) {
        for (const tag of images) if (tag === ref || imageId(tag) === ref) images.delete(tag);
      }
      return OK;
    }
    if (args[0] === "image" && args[1] === "prune") return OK;
    if (args[0] === "logs") return OK;
    throw new Error(`Unexpected Docker call: ${args.join(" ")}`);
  };
  return {
    docker: loopbackGateFake(docker), calls, containers, images, imageLabels,
    fail(revision: number, mode: "health" | "run" = "health") { failedRevision = revision; failureMode = mode; },
    unhealthyRollback() { rollbackHealthy = false; },
    refusePort(times: number, stderr: string, port?: number) { portRefusals = times; portRefusal = stderr; refusedPort = port; },
    fetch(url: string) {
      const port = Number(new URL(url).port);
      const listening = [...containers.values()].find((item) => item.running && item.port === port);
      const volume = listening === undefined ? undefined : frontVolumes.get(listening.id!);
      const target = volume === undefined ? undefined : targets.get(volume);
      const live = volume === undefined ? listening : target === undefined ? undefined : containers.get(target.host);
      if (live?.running !== true || (!rollbackHealthy && Number(live.labels[LABELS.revision]) === 1)) {
        return new Response(JSON.stringify({ status: "unhealthy" }), { status: 503 });
      }
      return new Response(JSON.stringify(url.endsWith("/health")
        ? { status: "ok", worker: "ready", deployment: { name: NAME, revision: Number(live.labels[LABELS.revision]) } }
        : { entries: [{ id: "greet", status: "ready", loadError: null }] }), { status: 200 });
    }
  };
}
