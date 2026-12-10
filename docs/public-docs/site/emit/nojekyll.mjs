/**
 * @module emit/nojekyll
 *
 * `.nojekyll`: stops GitHub Pages from reprocessing the output. Written last, because
 * it also marks the directory as a finished build that the next build may clear.
 */

export const emitter = {
  name: "nojekyll",
  order: 1000,
  async emit({ writeFile }) {
    await writeFile(".nojekyll", "");
  }
};
