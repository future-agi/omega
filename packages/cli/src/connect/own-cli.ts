import { spawn } from "../own-programs.js";

/**
 * Sign-ins that belong to the command-line program of another company: Omega starts that program, and reads and stores none
 * of its credentials.
 */
export type OwnCliName = "bedrock" | "antigravity";

/** What people type for them behind `omega login`. */
const NAMES: ReadonlyMap<string, OwnCliName> = new Map([
  ["bedrock", "bedrock"],
  ["amazon-bedrock", "bedrock"],
  ["aws-bedrock", "bedrock"],
  ["aws", "bedrock"],
  ["antigravity", "antigravity"],
  ["google-antigravity", "antigravity"],
  ["agy", "antigravity"],
]);

/** The sign-ins of other programs, for the list of account sign-ins. */
export const OWN_CLI_SIGN_INS: readonly { readonly name: OwnCliName; readonly label: string }[] = [
  { name: "bedrock", label: "Amazon Bedrock, with an AWS profile or SSO" },
  { name: "antigravity", label: "Google Antigravity, through its own CLI" },
];

const VALUE_FLAGS = new Set([
  ...["--key", "--model", "--enterprise-url", "--client-id", "--account", "--org", "--resource"],
  ...["--profile", "--region"],
]);

/** The name of such a sign-in, however it was typed. */
export const ownCliNamed = (word: string): OwnCliName | undefined =>
  NAMES.get(word.trim().toLowerCase());

/** Which of these sign-ins the words behind `omega login` or `omega auth logout` name: the first name counts, as for every vendor. */
export function ownCliOfArgs(args: readonly string[]): OwnCliName | undefined {
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index]!;
    if (token === "--vendor" || token === "--provider") return ownCliNamed(args[index + 1] ?? "");
    if (token.startsWith("--vendor=") || token.startsWith("--provider="))
      return ownCliNamed(token.slice(token.indexOf("=") + 1));
    if (VALUE_FLAGS.has(token)) index += 1;
    else if (!token.startsWith("-")) return ownCliNamed(token);
    else {
      const named = ownCliNamed(token.replace(/^-+/u, ""));
      if (named !== undefined) return named;
    }
  }
  return undefined;
}

/** How the program ended. `isMissing`: there is no such program on this computer. */
export interface OwnCliRun {
  readonly code: number | null;
  readonly isMissing?: boolean;
}

/** Starts the program. `isShown`: the person sees it and answers it; otherwise it only tells by its exit code, and soon. */
export type RunOwnCli = (
  command: string,
  args: readonly string[],
  options: { readonly env: NodeJS.ProcessEnv; readonly isShown: boolean },
) => Promise<OwnCliRun>;

const QUIET_RUN_MS = 20_000;

export const runOwnCli: RunOwnCli = (command, args, { env, isShown }) =>
  new Promise((resolve) => {
    try {
      const child = spawn(command, [...args], {
        env,
        stdio: isShown ? "inherit" : "ignore",
        ...(isShown ? {} : { timeout: QUIET_RUN_MS, windowsHide: true }),
      });
      child.once("error", (error) => {
        resolve({ code: null, isMissing: (error as NodeJS.ErrnoException).code === "ENOENT" });
      });
      child.once("close", (code) => {
        resolve({ code });
      });
    } catch (error) {
      resolve({ code: null, isMissing: (error as NodeJS.ErrnoException).code === "ENOENT" });
    }
  });

/** What such a sign-in needs from the command that asks for it. */
export interface OwnCliContext {
  readonly out: (text: string) => void;
  readonly err: (text: string) => void;
  readonly env: NodeJS.ProcessEnv;
  /** A person can answer the program at this terminal. */
  readonly isTty: boolean;
  /** No browser can be opened here: the program shows an address or a code instead. */
  readonly isHeadless: boolean;
  readonly run: RunOwnCli;
}

/** For a screen that cannot lend its terminal to the other program: what to run in a shell instead. */
export const ownCliInTerminal = (name: string): string =>
  name === "bedrock"
    ? "Amazon Bedrock signs in with your AWS CLI. Run `omega login bedrock` in a terminal, then `omega chat --backend bedrock --model <id>`."
    : "Google Antigravity signs in with its own CLI. Run `omega login antigravity` in a terminal.";
