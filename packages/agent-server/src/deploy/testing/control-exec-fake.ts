// Scripted control protocol only: no Docker, process, or shared-store proof.
import type { DockerCallOptions, DockerResult, DockerRunner } from "../docker-runner.js";
import { LABELS } from "../local-record.js";
import { controlField, copyActivationRequest, type ActivationReceipt, type ActivationRequest, type ControlReply, type ControlRuntime } from "../revision-control-client.js";
import { REVISION_CONTROL_DIGEST_ENV, revisionControlDigest } from "../../serve/token.js";

export function controlExecFake() {
  const boots = new Map<string, { runtime: ControlRuntime; reply: ControlReply; port: number; args: readonly string[]; controlDigest: string | undefined }>();
  let serial = 0;
  let generation = 0;
  // The admission row's identity: the deployment and revision of the last committed activation (the real store's
  // studio_admission.identity). A restarted boot self-activates only while it names the boot's own revision.
  let admission: { deploymentId: string; revision: number } | undefined;
  const hooks = {
    ready: async (_id: string, _port: number) => {},
    activate: async (_id: string, _request: ActivationRequest) => {},
    state: async (_id: string) => {},
    afterActivate: async (_id: string) => {}
  };
  const result = (body: unknown): DockerResult => ({ code: 0, stdout: JSON.stringify({ status: 200, body }), stderr: "" });
  function started(args: readonly string[], id: string, options: DockerCallOptions = {}) {
    if (!args.includes("--revision-mode")) return;
    const labels = Object.fromEntries(args.flatMap((arg, i) => arg === "--label" ? [args[i + 1]!.split(/=(.*)/s).slice(0, 2)] : []));
    const runtime = { deploymentId: labels[LABELS.name]!, revision: Number(labels[LABELS.revision]), runtimeId: `runtime-${id}`, incarnation: `boot-${++serial}` };
    const expected = Number(args[args.indexOf("--revision-admission-generation") + 1]);
    const reply: ControlReply = args[args.indexOf("--revision-mode") + 1] === "bootstrap"
      ? { phase: "active", operationId: `bootstrap-${runtime.incarnation}`, runtime, committedAdmissionGeneration: expected + 1 }
      : { phase: "prepared", protocol: 1, runtime };
    if (reply.phase === "active") { generation = reply.committedAdmissionGeneration; admission = { deploymentId: runtime.deploymentId, revision: runtime.revision }; }
    const digest = controlField(controlField(options, "env"), REVISION_CONTROL_DIGEST_ENV);
    boots.set(id, { runtime, reply, port: Number(args[args.indexOf("--publish") + 1]!.split(":")[1]), args,
      controlDigest: typeof digest === "string" ? digest : undefined });
  }
  async function exec(args: readonly string[], options: DockerCallOptions = {}): Promise<DockerResult> {
    if (args.length !== 10 || JSON.stringify(args.slice(0, 4)) !== JSON.stringify(["exec", "-i", "-u", "0"]) ||
        args[5] !== "node" || args[6] !== "-e" || controlField(options, "env") !== undefined) throw new Error("Unexpected simulated exec shape");
    const id = args[4]!;
    const boot = boots.get(id);
    if (!boot) return { code: 1, stdout: "", stderr: "No simulated boot" };
    let input: unknown;
    try { input = JSON.parse(String(controlField(options, "input"))); } catch { input = undefined; }
    const credential = controlField(input, "credential");
    if (typeof credential !== "string" || !credential.startsWith("revision-control-") ||
        revisionControlDigest(credential) !== boot.controlDigest) return { code: 0, stdout: JSON.stringify({ status: 401, body: {} }), stderr: "" };
    const action = args[8];
    if (action === "ready") { await hooks.ready(id, boot.port); return result(boot.reply); }
    if (action === "state") {
      await hooks.state(id);
      // Like the real controller's replayed check(): an active boot whose generation was superseded has lost ownership.
      // Only another simulated boot's later activation moves authority here; tests that move the generation directly keep their state.
      const committed = (reply: ControlReply) => reply.phase === "active" ? Number(controlField(reply, "committedAdmissionGeneration")) : -1;
      const lost = boot.reply.phase === "active" && [...boots.values()].some(other => other !== boot && committed(other.reply) > committed(boot.reply));
      return result(lost ? { ...boot.reply, phase: "ownership-lost" } : boot.reply);
    }
    const request = copyActivationRequest(controlField(input, "request"));
    if (action === "activate" || action === "compensate") {
      await hooks.activate(id, request);
      // Like the real controller, a replayed compensation that already committed returns its receipt without another election.
      if (action === "compensate" && boot.reply.phase === "active" && boot.reply.operationId === request.operationId &&
          JSON.stringify(request.runtime) === JSON.stringify(boot.runtime) && boot.reply.committedAdmissionGeneration === request.expectedAdmissionGeneration + 1) {
        return result(boot.reply);
      }
      if (request.expectedAdmissionGeneration !== generation || JSON.stringify(request.runtime) !== JSON.stringify(boot.runtime)) {
        return { code: 0, stdout: JSON.stringify({ status: 409, body: {} }), stderr: "" };
      }
      const receipt: ActivationReceipt = { phase: "active", operationId: request.operationId, runtime: boot.runtime, committedAdmissionGeneration: ++generation };
      boot.reply = receipt;
      admission = { deploymentId: boot.runtime.deploymentId, revision: boot.runtime.revision };
      if (action === "activate") await hooks.afterActivate(id);
      return result(receipt);
    }
    throw new Error("Unexpected simulated control action");
  }
  function wrap(docker: DockerRunner): DockerRunner {
    return async (args, options) => {
      if (args[0] === "exec") return exec(args, options);
      if (args[0] === "container" && args.includes("{{json .Config.Env}}") && boots.has(args.at(-1)!)) {
        return { code: 0, stdout: "[]", stderr: "" };
      }
      const response = await docker(args, options);
      if (args[0] === "run" && args.includes("--detach") && response.code === 0) {
        const id = /^[a-f0-9]{64}$/.test(response.stdout.trim()) ? response.stdout.trim() : (++serial).toString(16).padStart(64, "0");
        started(args, id, options);
        return { ...response, stdout: id };
      }
      return response;
    };
  }
  /** Docker restarted the same container id as a new process: like the real server's restart path, the new
   * incarnation activates `restart-<incarnation>` at the current admission generation and commits the next one.
   * As in serve/revision-runtime.ts readRevisionAdmissionGeneration, it does so only while the admission row names
   * this boot's own deployment and revision. Otherwise the new incarnation stays prepared, the generation does not
   * move, and this throws. */
  function restart(id: string): ActivationReceipt {
    const boot = boots.get(id);
    if (!boot) throw new Error("No simulated boot to restart");
    const incarnation = `boot-${++serial}`;
    boot.runtime = { ...boot.runtime, runtimeId: `runtime-${id}-${incarnation}`, incarnation };
    if (admission === undefined || admission.deploymentId !== boot.runtime.deploymentId || admission.revision !== boot.runtime.revision) {
      boot.reply = { phase: "prepared", protocol: 1, runtime: boot.runtime };
      throw new Error("The admission row names another revision: the restarted boot does not self-activate");
    }
    const receipt: ActivationReceipt = { phase: "active", operationId: `restart-${incarnation}`, runtime: boot.runtime, committedAdmissionGeneration: ++generation };
    boot.reply = receipt;
    return receipt;
  }
  return { boots, hooks, started, exec, wrap, restart, active: (id: string) => boots.get(id)?.reply.phase === "active" };
}
