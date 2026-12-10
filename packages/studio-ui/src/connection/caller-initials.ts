// A person's initials for the caller chip and its popover: the first letter of the first and the last capitalised whole word of the
// display name, uppercase, at most two. Lowercase words ("of", "van", "de") give no letter unless no word is capitalised. A name is not
// split inside a word, so "D'Angelo" gives "D" and "ada.lovelace" "A"; a word after the first that ends in the server's cap marker
// ("Re…") is no whole word and gives no letter. An id (`id`: a caller with no display name, whose name is its id) is split at its
// punctuation instead: "u_8f2c41" gives "U8" and "key_ci_pipeline" "KP"; an id with no punctuation gives its first letter alone.

export function initials(name: string, id = false): string {
  let words = name.split(id ? /[^\p{L}\p{N}]+/u : /\s+/).filter((word, at) => word && !(at && word.endsWith("…")));
  const capitalised = words.filter((word) => id || /^[\p{Lu}]/u.test(word));
  if (capitalised[0]) words = capitalised;
  return words.filter((_, at) => !at || at === words.length - 1).map((word) => [...word][0]!.toUpperCase()).join("");
}
