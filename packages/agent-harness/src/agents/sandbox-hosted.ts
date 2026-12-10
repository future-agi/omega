import { lstat, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type { OmegaAgentSandboxBackend, OmegaAgentSandboxRunRequest, OmegaAgentSandboxRunResult } from "./extension-types.js";
import { STAGE_LIMITS } from "./sandbox-stage.js";

/**
 * The seam `@omega/sandbox-hosted-provider` backends implement (`createE2BBackend`, `createDaytonaBackend`):
 * boot a remote sandbox, run one `sh -c` script, move bytes, delete it. Structural, so this package does not
 * depend on the hosted package; a host passes one it built with its own key.
 */
export interface HostedSandboxBackendLike {
  readonly service: string;
  readonly networkBlocked: boolean;
  create(): Promise<string>;
  run(sandboxId: string, request: { readonly script: string; readonly env: Readonly<Record<string, string>>; readonly timeoutSec: number; readonly signal?: AbortSignal }): Promise<{ readonly exitCode: number; readonly output: string; readonly serviceTimedOut?: boolean }>;
  writeFile(sandboxId: string, path: string, bytes: Uint8Array): Promise<void>;
  readFile(sandboxId: string, path: string): Promise<Uint8Array>;
  remove(sandboxId: string): Promise<void>;
}

const quote = (value: string) => `'${value.replace(/'/g, `'"'"'`)}'`;
const ROOT = "/tmp/omega-agents-workspace";

async function stagedFiles(root: string, rel = ""): Promise<string[]> {
  const files: string[] = [];
  for (const name of (await readdir(path.join(root, rel))).sort()) {
    const child = rel ? `${rel}/${name}` : name;
    const info = await lstat(path.join(root, child));
    if (info.isDirectory()) files.push(...await stagedFiles(root, child));
    else if (info.isFile()) files.push(child);
  }
  return files;
}

/**
 * A remote isolation backend over a hosted service. The service must have been configured to block the
 * network (`allowInternetAccess: false` for E2B, `networkBlockAll: true` for Daytona); a backend that is not
 * is refused. The staged snapshot is uploaded and marked read-only with `chmod a-w` except the output
 * directory; that is a permission bit the sandbox user could undo, not a read-only mount, but only the output
 * directory is ever copied back. The command runs with an empty environment, the output directory's regular
 * files are downloaded into the local output staging directory, and the sandbox is deleted afterwards, also
 * after a cancel.
 */
export function hostedSandboxBackend(hosted: HostedSandboxBackendLike): OmegaAgentSandboxBackend {
  if (!hosted || typeof hosted.create !== "function" || typeof hosted.service !== "string") throw new Error("hosted sandbox backend is invalid");
  if (hosted.networkBlocked !== true) throw new Error(`hosted sandbox ${hosted.service} must be created with its network blocked`);
  return Object.freeze({
    kind: `hosted:${hosted.service}`, networkDisabled: true as const,
    description: `Remote ${hosted.service} sandbox with its network blocked; staged snapshot uploaded read-only except the output directory.`,
    async run(request: OmegaAgentSandboxRunRequest): Promise<OmegaAgentSandboxRunResult> {
      request.signal.throwIfAborted();
      const id = await hosted.create();
      try {
        const files = await stagedFiles(request.stagedRoot);
        const outFiles = (await stagedFiles(request.outputHostDir)).map((f) => `${request.outputDir}/${f}`);
        const dirs = [...new Set([...files, ...outFiles].map((f) => path.posix.dirname(f)).filter((d) => d !== "."))];
        const timeoutSec = Math.ceil(request.timeoutMs / 1000);
        await hosted.run(id, { script: `mkdir -p ${quote(ROOT)} ${dirs.map((d) => quote(`${ROOT}/${d}`)).join(" ")} ${quote(`${ROOT}/${request.outputDir}`)}`, env: {}, timeoutSec: 60, signal: request.signal });
        for (const file of files) await hosted.writeFile(id, `${ROOT}/${file}`, await readFile(path.join(request.stagedRoot, file)));
        for (const file of outFiles) await hosted.writeFile(id, `${ROOT}/${file}`, await readFile(path.join(request.outputHostDir, file.slice(request.outputDir.length + 1))));
        request.signal.throwIfAborted();
        const out = quote(`${ROOT}/${request.outputDir}`);
        const script = `chmod -R a-w ${quote(ROOT)} && chmod -R u+w ${out} && cd ${quote(ROOT)} && timeout ${timeoutSec} /bin/sh -c ${quote(request.command)}; code=$?; ` +
          `echo; echo "__OMEGA_EXIT__ $code"; find ${out} -type f -size -${STAGE_LIMITS.maxFileBytes}c | head -n ${STAGE_LIMITS.maxCopyBack} | sed 's/^/__OMEGA_OUT__ /'`;
        const result = await hosted.run(id, { script, env: {}, timeoutSec: timeoutSec + 30, signal: request.signal });
        request.signal.throwIfAborted();
        const lines = result.output.split("\n");
        const exitLine = [...lines].reverse().find((line) => line.startsWith("__OMEGA_EXIT__ "));
        const exitCode = exitLine ? Number(exitLine.slice(15)) : result.exitCode;
        const prefix = `${ROOT}/${request.outputDir}/`;
        for (const line of lines.filter((l) => l.startsWith("__OMEGA_OUT__ "))) {
          const remote = line.slice(14);
          if (!remote.startsWith(prefix) || remote.includes("/../")) continue;
          const rel = remote.slice(prefix.length);
          await mkdir(path.dirname(path.join(request.outputHostDir, rel)), { recursive: true });
          await writeFile(path.join(request.outputHostDir, rel), await hosted.readFile(id, remote));
        }
        const text = lines.filter((l) => !l.startsWith("__OMEGA_OUT__ ") && !l.startsWith("__OMEGA_EXIT__ ")).join("\n").trimEnd();
        const truncated = Buffer.byteLength(text) > request.maxOutputBytes;
        return { exitCode, stdout: truncated ? Buffer.from(text).subarray(0, request.maxOutputBytes).toString("utf8") : text, stderr: "",
          timedOut: exitCode === 124 || result.serviceTimedOut === true, cancelled: false, truncated };
      } finally {
        await hosted.remove(id).catch(() => undefined);
      }
    }
  });
}
