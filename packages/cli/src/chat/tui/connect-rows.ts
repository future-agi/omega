/**
 * The one card "Connect a model": what stands on it, in which order, and what is behind "Something else". What was found on this computer
 * comes first; the seven rows below it are always the same, so their places can be learned.
 */
import type { ReusableLoginEntry, ReusableLoginVendor } from "../reusable-login.js";
import { NO_KEY_YET, WAYS_WITHOUT_KEY, type WayWithoutKey } from "../ways-without-key.js";
import {
  authMenuOffers,
  OAUTH_PROVIDER_MENU_ENTRIES,
  OWN_ADDRESS,
  reuseMethodToVendor,
  vendorToReuseMethod,
  type AuthMethod,
} from "./auth-menu-offers.js";

export const CONNECT_TITLE = "Connect a model";

/** One way to connect, as a line. */
export interface AuthMethodEntry {
  readonly method: AuthMethod;
  readonly label: string;
  /** Beside it: who pays, or what has to be there first. */
  readonly hint?: string;
}

/** A model server that runs on this computer now. */
export interface LocalServer {
  readonly vendor: string;
  readonly label: string;
}

/** A program whose login can be used, as people call it, and whose plan it is. */
const FOUND_LOGINS: Readonly<Record<ReusableLoginVendor, readonly [name: string, plan: string]>> = {
  codex: ["Codex login", "found on this computer: your ChatGPT plan"],
  "claude-code": ["Claude Code login", "found on this computer: your Claude plan"],
  "github-copilot": ["GitHub Copilot login", "found on this computer, from your editor"],
};

/** What the chat says once a login that was found is in use. */
export const foundLoginWords = (
  vendor: ReusableLoginVendor | undefined,
  account: string,
): string =>
  vendor === undefined || vendor === "github-copilot"
    ? `✓ Signed in to ${account}, with the login that was found on this computer.`
    : `✓ Signed in to ${account}, with your ${FOUND_LOGINS[vendor][0]}.`;

/** The accounts that most people have. They stand on the card itself. */
const FIRST_ACCOUNTS: readonly AuthMethodEntry[] = [
  { method: "oauth-openai", label: "ChatGPT", hint: "with your plan: Plus, Pro, Business" },
  { method: "oauth-anthropic", label: "Claude", hint: "with your plan: Pro, Max" },
  { method: "oauth-github-copilot", label: "GitHub Copilot", hint: "with your plan" },
];

/** What was found on this computer, each by its name. */
export function foundRows(
  logins: readonly ReusableLoginEntry[] = [],
  servers: readonly LocalServer[] = [],
): readonly AuthMethodEntry[] {
  return [
    ...logins
      .filter(({ vendor }) => authMenuOffers({ reuse: vendor }))
      .map(({ vendor }) => ({
        method: vendorToReuseMethod(vendor),
        label: FOUND_LOGINS[vendor][0],
        hint: FOUND_LOGINS[vendor][1],
      })),
    ...servers.map(({ vendor, label }) => ({
      method: `local:${vendor}` as const,
      label: label.replace(/ \(local\)$/u, ""),
      hint: "runs on this computer",
    })),
  ];
}

/** The rows of the card. */
export function connectMethods(
  logins: readonly ReusableLoginEntry[] = [],
  servers: readonly LocalServer[] = [],
  ways: readonly WayWithoutKey[] = WAYS_WITHOUT_KEY,
): readonly AuthMethodEntry[] {
  return [
    ...foundRows(logins, servers),
    ...FIRST_ACCOUNTS,
    { method: "apikey", label: "API key", hint: "you pay for what you use" },
    { method: "gateway", label: "Future AGI", hint: "your company's gateway" },
    ...(ways.length > 0
      ? [{ method: "free" as const, label: NO_KEY_YET, hint: "start without paying" }]
      : []),
    { method: "oauth", label: "Something else", hint: "more accounts, your own server" },
  ];
}

const PLAN_WORDS: Partial<Record<AuthMethod, { readonly label?: string; readonly hint?: string }>> =
  {
    "oauth-anthropic": { label: "Claude Pro / Max" },
    "claude-code": {
      label: "Claude Pro / Max, through Claude Code",
      hint: "needs the claude program on this computer",
    },
    "oauth-azure": { label: "Azure OpenAI", hint: "run az login first" },
    "oauth-vertex": {
      label: "Google Vertex AI",
      hint: "run gcloud auth application-default login first",
    },
    "oauth-openai-chatgpt": { label: "ChatGPT, another way", hint: "the same plan" },
  };

/** Every account to sign in with, by name, and the page where Anthropic makes keys, which opens in the browser too. */
export const PLAN_METHODS: readonly AuthMethodEntry[] = [
  ...OAUTH_PROVIDER_MENU_ENTRIES.map(
    (entry): AuthMethodEntry => ({
      method: entry.method,
      label: entry.label,
      ...PLAN_WORDS[entry.method],
    }),
  ),
  {
    method: "browser-anthropic" as const,
    label: "Anthropic Console",
    hint: "makes an API key in the browser, to paste here",
  },
  { method: "own-cli:bedrock" as const, label: "Amazon Bedrock", hint: "your AWS profile or SSO" },
  { method: "own-cli:antigravity" as const, label: "Google Antigravity", hint: "through its own CLI, agy" },
].sort((one, other) => one.label.localeCompare(other.label, "en"));

/** Behind "Something else": a server of one's own, and the accounts that do not stand on the card. */
export const OTHER_METHODS: readonly AuthMethodEntry[] = [
  { method: "own-address", label: OWN_ADDRESS, hint: "a proxy, or your own server" },
  ...PLAN_METHODS.filter(({ method }) => !FIRST_ACCOUNTS.some((first) => first.method === method)),
];

/** The digits count the seven rows that are always there, so that each keeps its number whatever was found on this computer. */
export const methodOfDigit = (
  methods: readonly AuthMethodEntry[],
  digit: number,
): AuthMethod | undefined =>
  methods.filter(
    ({ method }) => !method.startsWith("local:") && reuseMethodToVendor(method) === undefined,
  )[digit - 1]?.method;

/** The words that find a row besides its own: an account on the card is looked for by its company too. */
const ALSO_CALLED: Partial<Record<AuthMethod, string>> = {
  "oauth-openai": "(openai) codex gpt",
  "oauth-anthropic": "anthropic pro / max",
  gateway: "gateway",
  apikey: "paste",
  free: "free no key",
  "own-address": "ollama lm studio vllm openai-compatible anthropic-compatible proxy cliproxyapi litellm base url endpoint",
};
export const foundBy = ({ method, label, hint }: AuthMethodEntry): string =>
  [label, hint, ALSO_CALLED[method]].filter((part) => part !== undefined).join(" ");
