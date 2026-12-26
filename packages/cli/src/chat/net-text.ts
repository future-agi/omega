/**
 * Whether a call has brought text from the internet or from a tool that is not Omega's: a page, a search, a server's answer, or
 * what a command prints that goes there. It decides which answer stands first on the card of a change, and whether a file that
 * programs load by themselves is asked about although all edits are allowed. Nothing may be allowed because this says no: whether
 * a text is the folder's own is a stricter question, and own-text.ts answers that one.
 */
import { existsSync } from "node:fs";
import path from "node:path";
import { commandsWrittenIn, type ToolCall } from "@omega/core";
import { ownField, regExpReplace, regExpTest } from "../own-fields.js";
import { programOf } from "./far-acts.js";

/** Omega's own tools that read the web. */
const READS_THE_WEB = /^(?:web_|browser|fetch_|video_transcript$|wide_research$)/u;
const RUNS = /^(?:shell|terminal_exec|bash)$/u;
const ASSIGNMENT = /^[A-Za-z_]\w*=/u;

const listOf = (words: string): ReadonlySet<string> => new Set(words.split(" "));
/** Whatever their arguments are, they ask another computer. */
const CLIENTS = listOf(
  "wget httpie http https xh aria2c lynx w3m links elinks gh glab hub ssh scp sftp ftp lftp telnet nc ncat netcat dig nslookup host whois " +
    "aws gcloud gsutil bq az doctl flyctl fly heroku vercel vc netlify ntl firebase supabase wrangler stripe twilio kubectl helm terraform rclone s3cmd yt-dlp youtube-dl " +
    // Databases, trackers, mail and other models: what they show can be written by anybody.
    "psql mysql mariadb mongosh mongo redis-cli sqlcmd sentry-cli jira linear slack himalaya mutt mail claude gemini codex llm ollama curlie hurl grpcurl mosh ansible ansible-playbook",
);
const RUNNERS = listOf("npx bunx pnpx uvx dx");
/** The words behind a program with which it does. */
const ASKS: Readonly<Record<string, RegExp>> = {
  git: /^(?:fetch|pull|clone|ls-remote|submodule|remote (?:update|show|prune)|lfs (?:pull|fetch|clone))\b/u,
  "svn|hg|jj|gt":
    /^(?:git )?(?:fetch|pull|clone|checkout|co|update|up|sync|incoming|in|identify|log|info|list|ls|cat)\b/u,
  "npm|pnpm|yarn|bun":
    /^(?:npm )?(?:view|info|show|v|search|s|se|find|outdated|audit|ping|dlx|x|exec|create|init|dist-tags?|owner|access|(?:install|i|add|update|up|upgrade) \S+)\b/u,
  "pip|pip3|uv|pipx|poetry|pdm|conda|mamba":
    /^(?:pip )?(?:install|download|index|search|add|run|update|upgrade|show --outdated)\b/u,
  cargo: /^(?:search|add|install|update|info)\b/u,
  go: /^(?:get\b|list -m\b|(?:run|install) \S+@)/u,
  "gem|bundle|composer|brew|apt|apt-get|dnf|yum|apk":
    /^(?:install|search|info|show|update|upgrade|add|require|outdated)\b/u,
  "docker|podman|docker-compose":
    /^(?:compose )?(?:pull|search|login|manifest|buildx imagetools|run|exec|logs)\b/u,
  openssl: /^s_client\b/u,
};
/** They only repeat what stands behind them. */
const SAYS = listOf(
  "echo printf grep egrep fgrep rg sed awk cat ls find git test [ export true false node--check",
);
const ADDRESS =
  /\b(?:https?|wss?|ftp|npm|jsr|postgres(?:ql)?|mysql|mongodb(?:\+srv)?|rediss?|amqps?|s3|gs):(?:\/\/)?(?=[\w@[])/iu;
const HERE = /^(?:["']?)(?:https?:\/\/)?(?:localhost|127\.[\d.]+|0\.0\.0\.0|\[::1\])(?=[:/"']|$)/iu;
/** The same in a line that cannot be read to its end. */
const ANYWHERE =
  /(?<![\w./-])(?:curl|wget|gh|glab|ssh|scp|npx|bunx|uvx)(?=\s)|\bgit\s+(?:fetch|pull|clone|ls-remote)\b|\b(?:npm|pnpm|yarn)\s+(?:view|info|search|outdated)\b/u;

/** Whether what a command prints comes from another computer. */
function asksElsewhere(command: string, root: string | undefined): boolean {
  const words = command.split(/\s+/u).filter((word) => word !== "");
  const start = words.findIndex((word) => !regExpTest(ASSIGNMENT, word));
  if (start < 0) return false;
  const program = programOf(words[start]!);
  const args = words.slice(start + 1);
  if (CLIENTS.has(program)) return !(regExpTest(/^(?:https?|xh)$/u, program) && args.some(isHere));
  if (program === "curl")
    return !args.some(isHere) || args.some((word) => isAddress(word) && !isHere(word));
  if (program === "rsync") return args.some((word) => regExpTest(/^[\w.@-]{2,}:/u, word));
  if (program === "busybox") return asksElsewhere(args.join(" "), root);
  if (program === "git" && args[0] === "archive")
    return args.some((word) => word.startsWith("--remote"));
  if (regExpTest(/^python[\d.]*$/u, program) && args[0] === "-m" && args[1] === "pip")
    return asksElsewhere(args.slice(1).join(" "), root);
  // `npx tsc` starts the tool of the project; another one comes from the internet.
  if (RUNNERS.has(program)) {
    const name = args.find((word) => !word.startsWith("-"));
    if (name === undefined || name.includes("@")) return name !== undefined;
    if (args.some((word) => word.startsWith("-y") || word === "--yes")) return true;
    return root !== undefined && !existsSync(path.join(root, "node_modules", ".bin", name));
  }
  const own =
    program === "git"
      ? args.filter((_word, at) => !["-c", "-C"].includes(args[at - 1] ?? ""))
      : args;
  const rest = own.filter((word) => !word.startsWith("-") || word === "-m").join(" ");
  for (const [programs, asks] of Object.entries(ASKS))
    if (programs.split("|").includes(program) && regExpTest(asks, rest)) return true;
  return !SAYS.has(program) && args.some((word) => isAddress(word) && !isHere(word));
}
const bare = (word: string): string => regExpReplace(word, /^["']|["']$/gu, "");
const isAddress = (word: string): boolean => regExpTest(ADDRESS, bare(word));
const isHere = (word: string): boolean => regExpTest(HERE, bare(word));

/** `isOwn`: the tool is Omega's own. `call` is undefined where nobody knows what was called. */
export function bringsNetText(
  tool: string,
  isOwn: boolean,
  call: Pick<ToolCall, "arguments"> | undefined,
  /** The open folder: a tool that lies in its packages is the project's own. */
  root?: string,
): boolean {
  if (!isOwn || call === undefined || regExpTest(READS_THE_WEB, tool)) return true;
  if (!regExpTest(RUNS, tool)) return false;
  const [command, args] = ["command", "args"].map((name) => ownField(call.arguments, name));
  if (typeof command !== "string") return false;
  const line = [command, ...(Array.isArray(args) ? args.map(String) : [])].join(" ");
  // The shell opens a connection for such a name itself.
  if (regExpTest(/\/dev\/(?:tcp|udp)\//u, line)) return true;
  const { commands, unread } = commandsWrittenIn(line);
  return commands.some((one) => asksElsewhere(one, root)) || (unread && regExpTest(ANYWHERE, line));
}
