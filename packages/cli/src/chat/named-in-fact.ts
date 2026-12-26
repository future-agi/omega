/**
 * Whether a fact names something that the person never typed in this chat: a name, a number, an address. A saved fact goes along with every later chat
 * (few-facts.ts), so once a page or a server's answer has come into the chat, such a fact is asked about: "the user's bank is ..." can be out of there.
 * "My dog is called Bello" is not, however much was searched before.
 */

/** Words that begin a sentence about the person or the project without being a name. */
const BEGINS = new Set(
  (
    "a an the this that these those they their he his she her it its i my we our you your user users project projects person people team repo repository " +
    "in on at for from to with when if and or but no not never always only every each all some there here " +
    "is are was has have does do prefers likes loves dislikes hates wants needs uses lives works speaks owns keeps calls writes drives plays studies " +
    "name names called birthday born address email phone job wife husband partner son daughter child children friend boss dog cat"
  ).split(" "),
);

const plain = (text: string): string =>
  text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, "");

/** The end of a sentence: what stands behind it has a capital letter for that alone. */
const ENDS = /[.!?:;]["'”’)]*$/u;

/** The words of a fact that name something: with a digit, with a sign of an address in them, or with a capital letter that no sentence asks for. */
function naming(fact: string): readonly string[] {
  const found: string[] = [];
  let isFirst = true;
  for (const word of fact.normalize("NFKC").split(/\s+/u)) {
    const bare = word.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "").replace(/['’]s$/u, "");
    const isBegin = isFirst && BEGINS.has(bare.toLowerCase());
    if (bare !== "") isFirst = ENDS.test(word);
    if (bare === "" || bare === "I" || isBegin) continue;
    if (/\p{N}/u.test(bare) || /[@/\\_]|\p{L}[.:]\p{L}/u.test(bare) || /\p{Lu}/u.test(bare))
      found.push(bare);
  }
  return found;
}

/** The words of a text by their letters and digits: each as it stands between spaces, its parts, and what is in Latin letters where no spaces are written. */
function wordsOf(text: string): ReadonlySet<string> {
  const pieces = text
    .normalize("NFKC")
    .split(/\s+/u)
    .flatMap((word) => [
      word,
      ...word.split(/[^\p{L}\p{M}\p{N}]+/u),
      ...(word.match(/[\p{Script=Latin}\p{M}\p{N}@._/\\:-]+/gu) ?? []),
      word.replace(/['’]s$/u, ""),
    ]);
  return new Set(pieces.map(plain).filter((word) => word !== ""));
}

/** `typed`: all that the person typed in this chat. */
export function namesUntyped(fact: string, typed: string): boolean {
  const known = wordsOf(typed);
  return naming(fact).some((name) => !known.has(plain(name)));
}
