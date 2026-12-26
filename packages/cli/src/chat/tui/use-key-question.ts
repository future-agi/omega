import { useRef, useState } from "react";
import {
  askAboutKeys,
  type KeyAnswer,
  type KeyQuestionText,
  SentKeys,
  type SignInState,
} from "../key-question.js";
import { restOfMessage, withShortKeys } from "../typed-keys.js";
import type { ComposerDraft } from "./composer-draft.js";
import { expandPastePlaceholders } from "./paste-collapse.js";

/** What the question needs of the message box. */
interface MessageBox {
  readonly edit: (text: string) => void;
  readonly read: () => string;
  readonly replace: (text: string) => void;
  readonly clear: () => void;
  readonly snapshot: () => ComposerDraft;
  readonly restore: (draft: ComposerDraft) => void;
}

interface Asked {
  readonly text: string;
  readonly question: KeyQuestionText;
  readonly keys: readonly string[];
  /** The message as it stood in the box. */
  readonly draft: ComposerDraft;
  /** Its words were written elsewhere, on a card: sending them takes nothing from the box. */
  readonly isApart: boolean;
  readonly goOn: () => void;
  /** Messages that came while it was asked. */
  readonly later: { readonly text: string; readonly goOn: () => void }[];
}

export interface KeyQuestionOptions {
  readonly box: MessageBox;
  readonly canSignIn: () => boolean;
  readonly isStored: SignInState["isStored"];
  readonly signIn: (key: string, vendor: string | undefined) => void;
}

/**
 * A message with a key in it waits until the person has said what to do with it. It is kept here meanwhile, so nothing of it
 * was sent or stored yet, and what is typed on stands in the empty box. A key that was sent on purpose is not asked about
 * again in this chat.
 */
export function useKeyQuestion({ box, canSignIn, isStored, signIn }: KeyQuestionOptions) {
  const [question, setQuestion] = useState<KeyQuestionText | undefined>(undefined);
  const asked = useRef<Asked>(undefined);
  const sent = useRef<SentKeys>(undefined);
  sent.current ??= new SentKeys();

  /** Whether `text`, about to be sent, waits for an answer now. `goOn` sends it. `isApart`: it does not stand in the box. */
  const asks = (text: string, goOn: () => void, isApart = false): boolean => {
    if (asked.current !== undefined) {
      // The words on a card come twice: as a message, and with the answer to the card.
      const isSame = text === asked.current.text;
      asked.current.later.push({ text: isSame ? "" : text, goOn });
      return true;
    }
    const before = box.snapshot();
    const keys = sent.current!.newIn(expandPastePlaceholders(text, before.pastes).text);
    if (keys.length === 0) return false;
    box.edit(text);
    const next: Asked = {
      text,
      question: askAboutKeys(keys, { canSignIn: canSignIn(), isStored }),
      keys,
      draft: box.snapshot(),
      isApart,
      goOn,
      later: [],
    };
    asked.current = next;
    box.clear();
    if (isApart) box.restore(before);
    setQuestion(next.question);
    return true;
  };

  const answer = (what: KeyAnswer): void => {
    const now = asked.current;
    if (now === undefined) return;
    asked.current = undefined;
    setQuestion(undefined);
    const typed = [box.read()];
    if (what === "send") {
      sent.current!.add(now.keys);
      if (now.isApart) typed.length = 0;
      else box.restore(now.draft);
      now.goOn();
      for (const { goOn } of now.later) goOn();
    } else {
      box.restore(what === "back" ? now.draft : withoutKeys(now.draft));
      typed.unshift(...now.later.map(({ text }) => text));
    }
    // Sending into a running turn empties the box a moment later: what was typed meanwhile comes back behind that.
    queueMicrotask(() => {
      const rest = typed.filter((text) => text.trim().length > 0);
      if (rest.length > 0) box.replace([box.read(), ...rest].filter(Boolean).join("\n"));
    });
    if (what === "sign-in") signIn(now.question.key!, now.question.vendor);
  };

  return { question, asks, answer, newChat: () => sent.current!.clear() };
}

/** The message whose key was used to sign in. */
function withoutKeys({ text, held, pastes }: ComposerDraft): ComposerDraft {
  const rest = restOfMessage(expandPastePlaceholders(text, pastes).text);
  return {
    text: rest === "" ? "" : withShortKeys(text),
    ...(held === undefined ? {} : { held }),
    pastes: pastes.map((paste) => ({ ...paste, payload: withShortKeys(paste.payload) })),
  };
}
