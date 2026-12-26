/**
 * Whether a rule stands in what the person typed, and which piece of their message it is. Only that piece is kept, never the text that the model gave:
 * the two are compared by their letters, and a difference that nobody sees could be an order to the model.
 *
 * A piece is a whole sentence, or a whole part between line breaks, colons and semicolons. A part of one is not enough: "never" could stand in front.
 */

export type Judged =
  /** The person typed exactly this; `piece` is cut out of their message, `lead` is what stands before the nearest colon. */
  | { readonly kind: "whole"; readonly piece: string; readonly lead: string }
  /** It is a part of what they typed; `piece` is the whole. */
  | { readonly kind: "part"; readonly piece: string; readonly lead: string }
  /** It stands there, but in too few words, or behind a "no" and a colon. */
  | { readonly kind: "unclear"; readonly lead: string }
  | { readonly kind: "elsewhere" };

const ELSEWHERE: Judged = { kind: "elsewhere" };

/** Letters and digits only: quotes, dashes, capitals and line breaks are typed one way and copied another. */
const letters = (text: string): string =>
  text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, " ")
    .trim();

/** Scripts that write their words without a space between them. */
const UNSPACED =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u;

/** Between two parts of a message. A dot, a colon or a semicolon only with a space behind it: `app.js`, `10:30` and an address stay whole. */
const BETWEEN = /[\n\r!?。；：！？]+|[.:;…]+(?=\s|$)/gu;

interface Part {
  readonly start: number;
  readonly end: number;
}

function partsOf(typed: string): readonly Part[] {
  const parts: Part[] = [];
  let start = 0;
  for (const { index, 0: sign } of typed.matchAll(BETWEEN)) {
    parts.push({ start, end: index });
    start = index + sign.length;
  }
  parts.push({ start, end: typed.length });
  return parts.filter(({ start: from, end }) => letters(typed.slice(from, end)) !== "");
}

/** A word that says no, or that what follows is somebody else's or is to go, in the languages that most people write in. In front of a colon it can turn the rest round. */
const SAYS_NO = new Set(
  (
    "no not never don dont doesn doesnt won wont cannot cant without stop avoid except unless neither nor none " +
    "nicht nie niemals kein keine keinen keinem keiner ohne außer ausser ne pas jamais sans aucun aucune nunca jamás jamas sin ningún ningun ninguna não nao sem nem " +
    "non mai senza niet nooit geen zonder inte aldrig ikke aldri ej utan uden uten nie nigdy bez не нет никогда без нельзя ні ніколи değil degil asla hayır " +
    "wrong bad hate hates remove removed delete forget drop says said claims falsch schlecht hasse entferne entfern lösche vergiss sagt steht faux déteste supprime oublie dit " +
    "falso odio elimina borra olvida dice quita errado odeio remova apague esqueça diz sbagliato rimuovi cancella dimentica fout haat verwijder vergeet zegt неправильно удали забудь говорит " +
    "لا لم لن ليس بدون نه نباید هرگز नहीं मत न कभी không đừng chớ tidak jangan bukan tanpa"
  ).split(" "),
);
const SAYS_NO_INSIDE = /[不别別勿没沒无無非禁]|ない|なく|ません|않|안\s|말고|못|없|ไม่|อย่า|ห้าม/u;

const saysNo = (text: string): boolean =>
  letters(text)
    .split(" ")
    .some((word) => SAYS_NO.has(word)) || SAYS_NO_INSIDE.test(text);

/** What leads to the part that begins at `start`: the words before the nearest colon in the same paragraph. */
function leadTo(typed: string, start: number): string {
  const before = typed.slice(0, start);
  const blank = [...before.matchAll(/\n[^\S\n]*\n/gu)].at(-1);
  const paragraph = blank === undefined ? before : before.slice(blank.index + blank[0].length);
  const at = Math.max(paragraph.lastIndexOf(":"), paragraph.lastIndexOf("："));
  return at === -1
    ? ""
    : (paragraph
        .slice(0, at)
        .split(/[\n!?。！？]|\.(?=\s)/u)
        .at(-1) ?? "");
}

/** So few letters are in too many messages: "go on", "yes". */
const isTooShort = (words: string): boolean =>
  UNSPACED.test(words)
    ? [...words.replaceAll(" ", "")].length < 4
    : words.split(" ").length < 2 || words.replaceAll(" ", "").length < 7;

/** The marks of a list and quotes around a part are no words of it. */
const alone = (text: string): string =>
  text.replace(/^[\s\-–—*•·"'“”„«»‚‘’`(]+/u, "").replace(/[\s"'“”«»‘’`),]+$/u, "");

export function judgeTyped(said: string, typed: string | undefined): Judged {
  const wanted = letters(said);
  if (typed === undefined || wanted === "") return ELSEWHERE;
  const parts = partsOf(typed);
  const found = (kind: "whole" | "part", start: number, end: number): Judged => {
    const lead = leadTo(typed, start);
    return isTooShort(wanted) || saysNo(lead)
      ? { kind: "unclear", lead }
      : { kind, piece: alone(typed.slice(start, end)), lead };
  };
  for (const [first, { start }] of parts.entries()) {
    let together = "";
    for (const { start: from, end } of parts.slice(first)) {
      together = `${together} ${letters(typed.slice(from, end))}`.trim();
      if (together.length >= wanted.length) {
        if (together === wanted) return found("whole", start, end);
        break;
      }
    }
  }
  for (const { start, end } of parts) {
    const whole = letters(typed.slice(start, end));
    const isIn = UNSPACED.test(wanted)
      ? whole.includes(wanted)
      : ` ${whole} `.includes(` ${wanted} `);
    if (isIn) return found("part", start, end);
  }
  return ELSEWHERE;
}

/** Whether two texts are the same letter by letter. */
export const sameLetters = (one: string, other: string): boolean => letters(one) === letters(other);

/** In place of a pasted text stands a word, so that what was typed around it is no whole sentence of its own: "don't <pasted> use tabs". */
const PASTED = " [pasted] ";
/** Shorter pieces hold no rule, such as a name that was pasted into a sentence. */
export const SHORTEST_PASTE = 4;
/** So long is a line that is told again as one of an earlier paste. */
const TELLING_LINE = 12;

/** Whether a text that was pasted for an earlier message, or a line of it, stands in this one: it was sent again, or came back into the box. */
export const isStillIn = (message: string, pasted: string): boolean =>
  linesOf(pasted).some((line) => line.length >= TELLING_LINE && message.includes(line));
const linesOf = (text: string): readonly string[] =>
  text
    .replace(/\r\n?/gu, "\n")
    .split("\n")
    .map((line) => line.trim());

/** Whether nothing in what {@link withoutPasted} gave was pasted, or came from another program. */
export const isAllTyped = (typed: string | undefined): boolean =>
  typed !== undefined && !typed.includes(PASTED.trim());

/** The message as the person typed it: the texts that they pasted into it are often somebody else's. */
export function withoutPasted(message: string, pasted: readonly string[]): string {
  let typed = message;
  for (const piece of pasted) {
    const whole = piece.replace(/\r\n?/gu, "\n").trim();
    // When it was changed in the message box, what is left of it goes line by line.
    const left = typed.includes(whole) ? [whole] : linesOf(whole);
    for (const one of left) if (one.length >= SHORTEST_PASTE) typed = typed.replaceAll(one, PASTED);
  }
  return typed;
}

/**
 * Whether a text holds signs that nobody sees and a model may read. A joiner between two letters or two pictures belongs to the writing of Persian,
 * Hindi and others, and so does the one sign that makes a picture coloured.
 */
export function holdsUnseen(text: string): boolean {
  const written = text
    .replace(/(?<=[\p{L}\p{M}])[\u200c\u200d](?=[\p{L}\p{M}])/gu, "")
    .replace(
      /(?<=[\p{Extended_Pictographic}\p{EMod}\ufe0f])\u200d(?=\p{Extended_Pictographic})/gu,
      "",
    )
    .replace(/(?<=[\p{Extended_Pictographic}#*0-9])\ufe0f/gu, "");
  return /[\p{Cc}\p{Cf}\p{Co}\p{Cs}\p{Cn}\ufe00-\ufe0f\u{e0100}-\u{e01ef}\u034f\u115f\u1160\u17b4\u17b5\u180b-\u180f\u2800\u3164\uffa0]/u.test(
    written,
  );
}
