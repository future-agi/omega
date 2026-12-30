/**
 * The text of markup that `renderToStaticMarkup` made: everything outside its tags and comments, with entities as they
 * stand. React writes `<` and `>` of a text or an attribute as entities, so each `<` here opens a tag and the next `>` ends it.
 */
export function markupText(markup: string): string {
  const [first = "", ...tags] = markup.split("<");
  return first + tags.map((tag) => tag.slice(tag.indexOf(">") + 1)).join("");
}
