/**
 * Where a tool the team wrote (chat/forged-tools.ts) runs, for its tests and for its calls: a `LocalSandbox` of its
 * own at the workspace root, under the limits chat's own commands have.
 *
 *  - `node` is the Node that runs Omega, whatever is first on `PATH`: Omega needs a Node with the stable permission
 *    model, so the flags that keep a tool to reading the workspace are always there;
 *  - the shell confinement and the network are the ones chat's commands get (`chatSandboxPolicy`: the launch policy,
 *    managed settings and the environment), so the home credential stores are hidden where the host can hide them;
 *  - the environment is scrubbed: no host variable but `PATH`, `HOME` and the temp directories, and no credential
 *    `OMEGA_CHAT_SECRET_ENV` names for chat's commands;
 *  - the protected files of the workspace stay closed (team-tool-closed-files.ts);
 *  - none of chat's extra writable folders: Node refuses this code every write, and the workspace stays read-only.
 *
 * The text rules for command lines (`commandDenylist`, `antiLeak`) are left out on purpose: the "command" is the
 * tool's source, where a word such as `rm` or `.git` is a string and starts nothing.
 */
import path from "node:path";
import {
  LocalSandbox,
  SANDBOX_DEFAULT_HOME_SECRET_PATHS,
  type LocalSandboxPolicy,
  type Sandbox,
} from "@omega/core";
import os from "node:os";
import { confinedSourceNodeCommand } from "@omega/studio/module-scope";
import { ownField } from "../own-fields.js";
import { guardCompileCacheFrom } from "./compile-cache-guard.js";
import type { ForgeSandbox } from "./forged-tools.js";
import { chatSandboxPolicy, type ChatSandboxPolicyOptions } from "./sandbox-policy.js";
import { teamToolClosedFiles } from "./team-tool-closed-files.js";
/** Whether `target` is `folder` or below it. */
const within = (folder: string, target: string): boolean =>
  target === folder ||
  target.startsWith(folder.endsWith(path.sep) ? folder : `${folder}${path.sep}`);
/**
 * The folder to keep readable when `node` itself is installed inside a store the shell confinement hides (a Node under
 * `~/.omega`): the installation (`<folder>/bin/node`), or the folder that holds the program when the installation is
 * the store itself. Undefined for a Node anywhere else.
 */
export function teamToolNodeFolder(node: string, stores: readonly string[]): string | undefined {
  const store = stores.find((entry) => within(entry, node));
  if (store === undefined) return undefined;
  const bin = path.dirname(node);
  const installation = path.dirname(bin);
  return [installation, bin].find((folder) => folder !== store && within(store, folder));
}
function hiddenStores(env: NodeJS.ProcessEnv): string[] {
  const home = os.homedir();
  const omegaHome = env["OMEGA_HOME"]?.trim() ?? "";
  return [
    ...(home === ""
      ? []
      : SANDBOX_DEFAULT_HOME_SECRET_PATHS.map((entry) => path.join(home, entry))),
    ...(omegaHome === "" ? [] : [path.resolve(omegaHome)]),
  ];
}
/** The policy of the sandbox a team-written tool runs in: chat's confinement and network, and nothing else of chat's policy. */
export function teamToolSandboxPolicy(
  root: string,
  options: ChatSandboxPolicyOptions = {},
  node: string = confinedSourceNodeCommand(["-e", ""]).command,
): LocalSandboxPolicy {
  const chat = chatSandboxPolicy(root, options);
  const network = ownField(chat, "network");
  const nodeFolder = teamToolNodeFolder(node, hiddenStores(options.env ?? process.env));
  return {
    mode: "local",
    root,
    inheritEnv: false,
    ...(chat.confineShell !== undefined ? { confineShell: chat.confineShell } : {}),
    ...(network !== undefined ? { network } : {}),
    ...(chat.egressAllowlist !== undefined ? { egressAllowlist: chat.egressAllowlist } : {}),
    kernelReadableProtectedPaths: [
      ...(chat.kernelReadableProtectedPaths ?? []),
      ...(nodeFolder !== undefined ? [nodeFolder] : []),
    ],
  };
}
/** Omega's own Node on the source the runner passes with `-e` (packages/studio/src/module-scope.ts: it takes no script). */
function ownNode(args: readonly string[] = []): { command: string; args: string[] } {
  const own = confinedSourceNodeCommand(args);
  return { command: own.command, args: [...own.args] };
}
/**
 * The sandbox itself, made at the first run, so a policy it cannot take refuses the tool and not the session. `wrap`
 * puts the session's process bookkeeping around it, as around every other chat sandbox.
 */
export function teamToolSandbox(
  root: string,
  options: ChatSandboxPolicyOptions = {},
  wrap: (sandbox: Sandbox) => Sandbox = (sandbox) => sandbox,
): ForgeSandbox {
  let sandbox: Sandbox | undefined;
  return {
    // Anew for every run: a closed name may have become a link since the last one.
    get closedFiles() {
      return teamToolClosedFiles(root, options.env ?? process.env);
    },
    run: async (command) =>
      (sandbox ??= wrap(
        guardCompileCacheFrom(new LocalSandbox(teamToolSandboxPolicy(root, options))),
      )).run({
        ...command,
        ...ownNode(command.args),
      }),
  };
}
