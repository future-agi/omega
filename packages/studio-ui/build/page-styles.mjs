// The page links one stylesheet: the entry's CSS bundle. esbuild also writes a CSS file for each chunk behind a dynamic import(),
// holding the styles that chunk's modules import; the page never links those. When every input of such a file is already in the
// entry's stylesheet, the file is a copy no one loads, so the build leaves it out of the page and its size budget.

/**
 * @param {Record<string, { inputs: Record<string, unknown> }>} outputs esbuild's metafile outputs
 * @param {string} entryStyle the entry's cssBundle output path
 * @returns {string[]} the output paths of CSS files whose every input is in the entry's stylesheet
 */
export function unlinkedStyleCopies(outputs, entryStyle) {
  const linked = outputs[entryStyle];
  if (linked === undefined) throw new Error(`no output ${entryStyle}`);
  const inPage = new Set(Object.keys(linked.inputs));
  return Object.entries(outputs)
    .filter(([file, output]) => file !== entryStyle && file.endsWith(".css") && Object.keys(output.inputs).every((input) => inPage.has(input)))
    .map(([file]) => file);
}
