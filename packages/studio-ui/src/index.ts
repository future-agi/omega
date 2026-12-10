// `@omega/studio-ui` for Node: where the built Studio page is and what it holds. The page itself is a
// browser bundle under dist/app (see build/build.mjs); omega dev serves it with a per-response CSP nonce.
export {
  findStudioUiApp, studioUiAppCandidates, STUDIO_UI_ASSET_MANIFEST, STUDIO_UI_ASSET_MANIFEST_PROTOCOL, STUDIO_UI_ASSET_PREFIX,
  STUDIO_UI_EMBEDDERS_PLACEHOLDER, STUDIO_UI_NONCE_PLACEHOLDER, STUDIO_UI_SERVE_TOKEN_PLACEHOLDER, studioUiPageHtml, studioUiServeTokenMeta,
  type StudioUiApp, type StudioUiAssetFile, type StudioUiAssetManifest, type StudioUiPageValues, type StudioUiServeTokenSource
} from "./node/app-files.js";
