# Vendored: noVNC 1.6.0 and pako

The computer-use provider's browser viewer (`src/viewer-bridge.ts`) serves these files to the person who watches or takes over a desktop. They are vendored unmodified.

- **noVNC 1.6.0**, under the Mozilla Public License 2.0 (MPL-2.0). See `LICENSE.txt` and `AUTHORS`. Upstream: https://github.com/novnc/noVNC. This copy comes from the v1.6.0 release tarball, https://github.com/novnc/noVNC/archive/refs/tags/v1.6.0.tar.gz (sha256 5066103959ef4e9b10f37e5a148627360dd8414e4cf8a7db92bdbd022e728aaa).
- **pako**, which noVNC bundles under `vendor/pako/`, under the MIT license (MIT). See `vendor/pako/LICENSE`. Upstream: https://github.com/nodeca/pako.

`src/novnc-manifest.ts` pins every file here by sha256, except this README and `VERSION.txt`. The pins match the upstream release. The viewer refuses to start if a file differs, and `src/viewer-url.test.ts` fails on any modification, addition or removal. The served notices are in `../THIRD-PARTY-NOTICES`.

Do not edit these files. A new noVNC or pako version needs a new owner decision.
