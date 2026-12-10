/**
 * @module emit/repository-assets
 *
 * Images the pages reference, copied from the repository to `assets/<repo path>`
 * (links.mjs rewrote each image's src to that path when it resolved it).
 */

export const emitter = {
  name: "repository-assets",
  order: 20,
  async emit({ gate, copyFile }) {
    for (const asset of gate.assets) await copyFile(asset, `assets/${asset}`);
  }
};
