// Where the built Studio page lives and what it holds: one concern, Node side. `build/build.mjs` writes the
// page into `dist/app` (index.html, hashed assets under assets/, and asset-manifest.json). In the workspace
// that directory is a sibling of this module's own `dist/node`; the standalone CLI bundle copies it next to
// its files as `studio-ui-app`, so both layouts are looked for. Nothing here reaches the network.

import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** The URL prefix of the page's hashed script and style files. */
export const STUDIO_UI_ASSET_PREFIX = "/assets/" as const;
/** Replaced in index.html with a fresh nonce on every response (the page's Content-Security-Policy nonce). */
export const STUDIO_UI_NONCE_PLACEHOLDER = "__OMEGA_STUDIO_CSP_NONCE__" as const;
/** Replaced in index.html's `studio-embedders` meta with the origins allowed to frame the page (often none). */
export const STUDIO_UI_EMBEDDERS_PLACEHOLDER = "__OMEGA_STUDIO_EMBEDDERS__" as const;
/** Replaced in index.html's `studio-serve-token` meta with where omega serve reads its token, or that a person signs in (empty under omega dev). */
export const STUDIO_UI_SERVE_TOKEN_PLACEHOLDER = "__OMEGA_STUDIO_SERVE_TOKEN__" as const;
export const STUDIO_UI_ASSET_MANIFEST = "asset-manifest.json" as const;
export const STUDIO_UI_ASSET_MANIFEST_PROTOCOL = "studio-ui-assets/1" as const;

export interface StudioUiAssetFile {
  /** The file name under assets/ (content-hashed, so it can be cached forever). */
  readonly name: string;
  readonly contentType: string;
  readonly bytes: number;
  readonly gzipBytes: number;
  /** Loaded with the page (the entry script and style), not later. */
  readonly initial: boolean;
}

export interface StudioUiAssetManifest {
  readonly protocol: typeof STUDIO_UI_ASSET_MANIFEST_PROTOCOL;
  readonly files: readonly StudioUiAssetFile[];
  /** Gzipped sizes and their limits (index.html included in `initial` and `total`). */
  readonly budgets: {
    readonly initialGzipBytes: number;
    readonly totalGzipBytes: number;
    readonly initialLimitGzipBytes: number;
    readonly totalLimitGzipBytes: number;
  };
}

export interface StudioUiApp {
  readonly directory: string;
  readonly manifest: StudioUiAssetManifest;
  /** index.html with the nonce placeholder still in it. */
  readonly indexHtml: string;
  /** An asset's bytes, or undefined when the manifest does not list that name (nothing else is ever read). */
  asset(name: string): { readonly file: StudioUiAssetFile; readonly body: Buffer } | undefined;
}

/**
 * Where omega serve read its bearer token, for the key card: the `--token-file` file, with the project folder the card's
 * command runs in, or the OMEGA_SERVE_TOKEN variable. It holds no token and no digest. `sign-in`: the project has its own
 * sign-in, so the server's token opens nothing there, and the page learns nothing of it.
 */
export type StudioUiServeTokenSource =
  | { readonly kind: "file"; readonly file: string; readonly project: string }
  | { readonly kind: "env" }
  | { readonly kind: "sign-in" };

/** Resolved home folder when it can be read and is not a filesystem root (such as `/` or `C:\`), else undefined. */
function homeFolder(): string | undefined {
  let home: string;
  try {
    home = homedir();
  } catch {
    return undefined;
  }
  if (home === "") return undefined;
  const resolved = path.resolve(home);
  return resolved === path.parse(resolved).root ? undefined : resolved;
}

/**
 * The `studio-serve-token` meta's value: `file:` and the token file's path (relative to the project when the file is in
 * it, prefixed with `./` when its first segment is `~`; else `~/` and its path relative to the home folder when the file
 * is under a non-root home folder), `outside:` and the file's name only for a file elsewhere, `env` for
 * OMEGA_SERVE_TOKEN, `sign-in` where a person signs in with a key of their own, or empty when the server names no source (the card keeps its general words). The page carries no
 * absolute path of a file outside the project.
 */
export function studioUiServeTokenMeta(source: StudioUiServeTokenSource | undefined): string {
  if (source === undefined) return "";
  if (source.kind === "env" || source.kind === "sign-in") return source.kind;
  const project = path.resolve(source.project);
  const file = path.resolve(project, source.file);
  const relative = path.relative(project, file);
  const inside = relative !== "" && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
  if (inside) {
    const firstSegment = relative.split(path.sep)[0];
    return `file:${firstSegment === "~" ? `./${relative}` : relative}`;
  }
  const home = homeFolder();
  if (home !== undefined) {
    const fromHome = path.relative(home, file);
    const underHome = fromHome === "" || (fromHome !== ".." && !fromHome.startsWith(`..${path.sep}`) && !path.isAbsolute(fromHome));
    if (underHome) return `file:~/${fromHome.split(path.sep).join("/")}`;
  }
  return `outside:${path.basename(file)}`;
}

/** What one response fills into index.html. */
export interface StudioUiPageValues {
  /** This response's Content-Security-Policy nonce. */
  readonly nonce: string;
  /** The origins allowed to frame the page (already normalized); empty: none. */
  readonly embedders: readonly string[];
  /** omega serve only: where it read its token, for the key card. */
  readonly serveToken?: StudioUiServeTokenSource;
}

const PLACEHOLDERS = /__OMEGA_STUDIO_(?:CSP_NONCE|EMBEDDERS|SERVE_TOKEN)__/g;
const attribute = (value: string) => value.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

/** index.html as one response sends it: each placeholder filled in one pass (a filled value is not read again). */
export function studioUiPageHtml(indexHtml: string, values: StudioUiPageValues): string {
  const filled: Record<string, string> = {
    [STUDIO_UI_NONCE_PLACEHOLDER]: values.nonce,
    [STUDIO_UI_EMBEDDERS_PLACEHOLDER]: attribute(values.embedders.join(" ")),
    [STUDIO_UI_SERVE_TOKEN_PLACEHOLDER]: attribute(studioUiServeTokenMeta(values.serveToken))
  };
  return indexHtml.replace(PLACEHOLDERS, (placeholder) => filled[placeholder] ?? placeholder);
}

const LAYOUTS = ["../app/", "./studio-ui-app/", "../studio-ui-app/"] as const;

/** The directories looked in, nearest first. */
export function studioUiAppCandidates(from: string = import.meta.url): string[] {
  return LAYOUTS.map((layout) => fileURLToPath(new URL(layout, from)));
}

/** The built page, or undefined when it was not built (or its manifest is unreadable). Read once per change. */
export function findStudioUiApp(candidates: readonly string[] = studioUiAppCandidates()): StudioUiApp | undefined {
  for (const directory of candidates) {
    const manifestPath = path.join(directory, STUDIO_UI_ASSET_MANIFEST);
    if (!existsSync(manifestPath) || !existsSync(path.join(directory, "index.html"))) continue;
    return loadApp(directory, manifestPath);
  }
  return undefined;
}

const cache = new Map<string, { readonly mtimeMs: number; readonly app: StudioUiApp }>();

function loadApp(directory: string, manifestPath: string): StudioUiApp | undefined {
  const mtimeMs = statSync(manifestPath).mtimeMs;
  const cached = cache.get(directory);
  if (cached !== undefined && cached.mtimeMs === mtimeMs) return cached.app;
  let manifest: StudioUiAssetManifest;
  try { manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as StudioUiAssetManifest; } catch { return undefined; }
  if (manifest.protocol !== STUDIO_UI_ASSET_MANIFEST_PROTOCOL || !Array.isArray(manifest.files)) return undefined;
  const files = new Map(manifest.files.filter((file) => /^[A-Za-z0-9._-]+$/.test(file.name)).map((file) => [file.name, file]));
  const bodies = new Map<string, Buffer>();
  const app: StudioUiApp = {
    directory,
    manifest,
    indexHtml: readFileSync(path.join(directory, "index.html"), "utf8"),
    asset: (name) => {
      const file = files.get(name);
      if (file === undefined) return undefined;
      let body = bodies.get(name);
      if (body === undefined) {
        body = readFileSync(path.join(directory, "assets", name));
        bodies.set(name, body);
      }
      return { file, body };
    }
  };
  cache.set(directory, { mtimeMs, app });
  return app;
}
