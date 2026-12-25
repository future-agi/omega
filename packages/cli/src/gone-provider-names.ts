/**
 * The table of the providers whose service closed or moved, and what a sign-in says about them. It loads nothing of
 * `@omega/core`, because the chat's help page and the commands that only read a stored sign-in load it
 * (startup-fast-path.test.ts). Everything else asks gone-provider.ts.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { customProvidersPath } from "./chat/custom-providers/path.js";
import { connectHomeDir } from "./connect/store.js";
import { regExpTest } from "./own-fields.js";

const CLOSED: ReadonlyMap<string, string> = new Map([
  ["clarifai", "Clarifai"],
  ["crof", "CrofAI"],
  ["iflowcn", "iFlow"],
  ["lilac", "Lilac"],
  ["llmtech", "LLM Tech"],
]);

const MOVED: ReadonlyMap<
  string,
  { readonly name: string; readonly baseUrl: string; readonly flags: string }
> = new Map([
  [
    "inference",
    {
      name: "Inference.net",
      baseUrl: "https://api.inference.net/v1",
      flags: "--auth-env INFERENCE_API_KEY",
    },
  ],
  [
    "opencode-go",
    {
      name: "OpenCode Go",
      baseUrl: "https://opencode.ai/inference/go/openai/v1",
      flags: "--auth-env OPENCODE_API_KEY --header x-opencode-session=omega",
    },
  ],
]);

export interface GoneProvider {
  /** `Lilac has closed`, or `Inference.net has moved to https://api.inference.net/v1`. */
  readonly what: string;
  /** For a moved service: the command that adds the new address, and the one that chats there after it. */
  readonly moved?: { readonly add: string; readonly chat: string };
}

/** The row of the table for `id`, a provider's name in lower case. */
export function goneProviderNamed(id: string): GoneProvider | undefined {
  const closed = CLOSED.get(id);
  if (closed !== undefined) return { what: `${closed} has closed` };
  const moved = MOVED.get(id);
  if (moved === undefined) return undefined;
  return {
    what: `${moved.name} has moved to ${moved.baseUrl}`,
    moved: {
      add: `omega provider add --openai-compatible ${moved.baseUrl} --id ${id} ${moved.flags} --discover`,
      chat: `omega chat --backend ${id} --model <model>`,
    },
  };
}

/** What was not done because of it, and the next step. `then` is what follows after the new address was added, when that is not to chat. */
export function goneProviderText(gone: GoneProvider, notDone: string, then?: string): string {
  return gone.moved === undefined
    ? `${gone.what}, so ${notDone}. Choose another provider: \`omega provider catalog\` lists them.`
    : `${gone.what}, so ${notDone}. Add the new address: ${gone.moved.add}\nThen: ${then ?? gone.moved.chat}`;
}

/** The refusal of a sign-in to such a provider; `undefined` for every other name, and for a provider of the person's own. */
export function goneProviderAtSignIn(typed: string, env: NodeJS.ProcessEnv): string | undefined {
  const id = typed.trim().toLowerCase();
  const gone = goneProviderNamed(id);
  return gone === undefined || isInOwnFiles(id, env)
    ? undefined
    : goneProviderText(gone, "nothing was written");
}

/** Whether a provider file of the person has an entry with this name. Read as text: the readers of these files load the core package. */
function isInOwnFiles(id: string, env: NodeJS.ProcessEnv): boolean {
  const entry = new RegExp(
    `(?:^|[\\s{,"'])${id}["']?\\s*:|\\bid["']?\\s*:\\s*["']?${id}(?![\\w-])`,
    "iu",
  );
  const registry = ["models.json", "models.yaml", "models.yml"].map((name) =>
    path.join(connectHomeDir(env), name),
  );
  return [customProvidersPath(env), ...registry].some((file) => {
    try {
      return regExpTest(entry, readFileSync(file, "utf8"));
    } catch {
      return false; // No such file, or one that cannot be read: it adds no name.
    }
  });
}
