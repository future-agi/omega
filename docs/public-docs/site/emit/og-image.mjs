/**
 * @module emit/og-image
 *
 * The site's one social-preview image: `docs/public-docs/_assets/og-image.png`, copied to
 * `og-image.png` when it exists and `--base-url` is absolute (og:image must be an absolute
 * URL, so a relative build has no use for it). emit/_head.mjs writes the matching tags.
 * No image in the docs tree means no og:image tag; nothing is generated in its place.
 */

import { OG_IMAGE_OUTPUT, ogImageSource } from "./_head.mjs";

export const emitter = {
  name: "og-image",
  order: 25,
  async emit(site) {
    const source = ogImageSource(site);
    if (source) await site.copyFile(source, OG_IMAGE_OUTPUT);
  }
};
