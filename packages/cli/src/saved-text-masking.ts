import { redactSecretsInText } from "@omega/core";
import {
  assertHeldSecretAdmission,
  createRedactionMemo,
  knownSecretValues,
  registerHeldSecretValues,
  sameSecretValues,
  stringifyRedacted,
  type RedactionMemo,
} from "./connect/known-secret-values.js";
import { savedSecretValues } from "./connect/stored-secret-values.js";
import { maskValuesWithHidden, shapesAcrossHidden } from "./environment-variable-name.js";
import { hiddenInNames, namingFields } from "./json-field-kinds.js";

/**
 * Keeps every key saved on this machine now for as long as this process runs. A chat calls it when it starts: it goes on
 * with the key it started with after that key is replaced on disk, and a provider can still repeat it.
 */
export function rememberSavedValues(env: NodeJS.ProcessEnv = process.env): void {
  try {
    registerHeldSecretValues(savedSecretValues(env));
  } catch {
    /* the registry says so itself where values are saved (assertHeldSecretAdmission) */
  }
}

/** The values saved text is masked with: what the sign-in stores hold (knownSecretValues), and what savedSecretValues adds (key files, a custom provider's variables). */
export async function valuesToMaskWhenSaving(
  env: NodeJS.ProcessEnv = process.env,
): Promise<string[]> {
  rememberSavedValues(env);
  return knownSecretValues(env);
}

/** The masked form of each string of a document that is written again and again (a chat record), so a write scans only the strings that are new. */
export interface SavedTextMemo {
  /** The values every form was masked with, in the order given. */
  values: readonly string[];
  forms: Map<string, string>;
  /** The same for names and ids (see {@link hiddenInNames}). */
  nameForms: Map<string, string>;
  /** Characters held as keys of both, and characters of string values in the last document. */
  heldChars: number;
  documentChars: number;
  /** What stringifyRedacted keeps: each form here is its own masked form, so it scans none of them again. */
  written: RedactionMemo;
}

export function createSavedTextMemo(): SavedTextMemo {
  return {
    values: [],
    forms: new Map(),
    nameForms: new Map(),
    heldChars: 0,
    documentChars: 0,
    written: createRedactionMemo(),
  };
}

/** Forms of strings no longer in the document may take this many characters, or three documents' worth, before all are dropped. */
const MEMO_SPARE_CHARS = 1_000_000;

type Masker = (text: string, name: boolean) => string;

/** `masked` through `memo`. Every form is dropped when `values` differs in any way, so a newly learned key is masked in old strings too. */
function remembering(memo: SavedTextMemo, values: readonly string[], masked: Masker): Masker {
  if (
    !sameSecretValues(memo.values, values) ||
    memo.heldChars > 4 * memo.documentChars + MEMO_SPARE_CHARS
  ) {
    startAgain(memo, values);
  }
  memo.documentChars = 0;
  return (text, name) => {
    memo.documentChars += text.length;
    const forms = name ? memo.nameForms : memo.forms;
    const known = forms.get(text);
    if (known !== undefined) return known;
    const form = masked(text, name);
    remember(memo, forms, text, form);
    return form;
  };
}

function startAgain(memo: SavedTextMemo, values: readonly string[]): void {
  memo.values = [...values];
  memo.forms = new Map();
  memo.nameForms = new Map();
  memo.written = createRedactionMemo();
  memo.heldChars = 0;
}

function remember(
  memo: SavedTextMemo,
  forms: Map<string, string>,
  text: string,
  form: string,
): void {
  forms.set(text, form);
  memo.written.forms.set(form, form);
  memo.heldChars += text.length;
}

/** `text` with `values` hidden, also with hidden characters inside, then the shape rules. */
function maskedForm(text: string, values: readonly string[]): string {
  return shapesAcrossHidden(maskValuesWithHidden(text, values), (shown) =>
    redactSecretsInText(shown, { values }),
  );
}

const PRIVATE_KEY_MARK = "PRIVATE KEY-----";

/**
 * `value` as JSON text for a file, with `values` and key shapes hidden in each string. A name or an id keeps a value that
 * reads like a name itself. The registry's writer (stringifyRedacted) has the last word: it refuses when its list is not
 * whole and removes the body of a private key wherever it is repeated, so it is given the strings that hold one as well.
 */
export function stringifyForSaving(
  value: unknown,
  values: readonly string[],
  space?: number,
  memo: SavedTextMemo = createSavedTextMemo(),
): string {
  assertHeldSecretAdmission();
  const inNames = hiddenInNames(values);
  const masked = remembering(memo, values, (text, name) =>
    maskedForm(text, name ? inNames : values),
  );
  const isName = namingFields();
  const withPrivateKeys: string[] = [];
  const text = JSON.stringify(value, function (this: unknown, key, item: unknown) {
    if (key.includes(PRIVATE_KEY_MARK)) withPrivateKeys.push(key);
    const named = isName(this, key, item);
    if (typeof item !== "string") return item;
    if (item.includes(PRIVATE_KEY_MARK)) withPrivateKeys.push(item);
    return masked(item, named);
  }) as string | undefined;
  if (text === undefined) return stringifyRedacted(value, values, space);
  const document = JSON.parse(text) as unknown;
  if (withPrivateKeys.length === 0) return stringifyRedacted(document, [], space, memo.written);
  const swept = JSON.parse(
    stringifyRedacted([document, withPrivateKeys], [], undefined, memo.written),
  ) as unknown;
  return JSON.stringify(Array.isArray(swept) ? swept[0] : swept, null, space);
}

/**
 * Masks strings of a document before the write that will hold them, so that this write finds them in `memo`. The result
 * takes one text at a time; false means that `memo` started again with other values, and there is nothing left to do.
 */
export function maskingAhead(
  memo: SavedTextMemo,
  values: readonly string[],
): (text: string) => boolean {
  assertHeldSecretAdmission();
  if (!sameSecretValues(memo.values, values)) startAgain(memo, values);
  const forms = memo.forms;
  return (text) => {
    if (memo.forms !== forms) return false;
    if (!forms.has(text)) {
      remember(memo, forms, text, maskedForm(text, values));
      // The document to come holds these strings; without this its write would take them for left-over ones and drop them.
      memo.documentChars = Math.max(memo.documentChars, memo.heldChars);
    }
    return true;
  };
}
