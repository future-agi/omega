import type { ConnectVendor } from "../connect/store.js";
import { regExpTest } from "../own-fields.js";
import { API_KEY_VENDOR_CHOICES, vendorOfApiKey } from "./auth-actions.js";
import { keysIn } from "./typed-keys.js";

/** Commands that take a key for themselves, and a line of the shell, which has its own rules for what it runs. */
const TAKES_KEYS =
  /^\s*(?:!|\/(?:login|logout|auth|connect|mcp|config|settings|secrets?|keys?|env|credentials?)(?:\s|$))/iu;

/**
 * Whether to ask about a key in this line. Most commands pass their words on to a model, into its memory or into a file, and
 * so do new ones and the person's own: only the few that are for keys are left out.
 */
export const isAskedAbout = (line: string): boolean => !regExpTest(TAKES_KEYS, line);

/** What a person can say about a key in a message. */
export type KeyAnswer = "sign-in" | "send" | "back";

export interface KeyQuestionText {
  readonly question: string;
  readonly choices: readonly { readonly answer: KeyAnswer; readonly words: string }[];
  /** The line that Enter takes. One Enter too many must cost nothing. */
  readonly marked: number;
  /** The one key that can be used to sign in. */
  readonly key?: string;
  /** Whose key it is, when its beginning says so. */
  readonly vendor?: ConnectVendor;
}

const SEND = { answer: "send", words: "Send it as it is" } as const;
const BACK = { answer: "back", words: "Back to my message" } as const;

/** What the chat knows about signing in. */
export interface SignInState {
  readonly canSignIn: boolean;
  /**
   * Whether a key of this provider, or of any when it is not known, is stored: signing in would write over it. Undefined while
   * the chat has not read that yet.
   */
  readonly isStored: (vendor: ConnectVendor | undefined) => boolean | undefined;
}

/** What to ask about `keys`. With more than one, or with a key of nobody who has a model, there is no signing in. */
export function askAboutKeys(
  keys: readonly string[],
  { canSignIn, isStored }: SignInState,
): KeyQuestionText {
  if (keys.length > 1) {
    return {
      question: "These look like secret keys. Send them to the model?",
      choices: [BACK, { ...SEND, words: "Send them as they are" }],
      marked: 0,
    };
  }
  const key = keys[0] ?? "";
  const maker = API_KEY_VENDOR_CHOICES.find(({ id }) => id === vendorOfApiKey(key));
  const name =
    maker === undefined ? "secret key" : `key for ${maker.label.replace(/\s*\(.*\)$/u, "")}`;
  const question = `This looks like a ${name}. Send it to the model?`;
  // Several makers write `sk-` alone: which one it is, the person says in the key field.
  if (!canSignIn || (maker === undefined && !regExpTest(/^sk-(?!lf-)/u, key))) {
    return { question, choices: [BACK, SEND], marked: 0 };
  }
  const isReplaced = isStored(maker?.id);
  const signIn = `No, use it to sign in${isReplaced === true && maker !== undefined ? " (replaces the stored key)" : ""}`;
  return {
    question,
    choices: [{ answer: "sign-in", words: signIn }, SEND, BACK],
    marked: isReplaced === false ? 0 : 2,
    key,
    ...(maker === undefined ? {} : { vendor: maker.id }),
  };
}

/** The keys of one chat that a person has sent on purpose: about these nothing is asked again. */
export class SentKeys {
  private readonly sent = new Set<string>();

  newIn(text: string): readonly string[] {
    return keysIn(text).filter((key) => !this.sent.has(key));
  }

  add(keys: readonly string[]): void {
    for (const key of keys) this.sent.add(key);
  }

  clear(): void {
    this.sent.clear();
  }
}
