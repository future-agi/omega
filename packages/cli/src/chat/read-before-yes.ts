/**
 * Files whose change is read to its end before a yes to it: something runs or obeys them without being told, so a line
 * that nobody read can start by itself, and what it did then /undo does not take back.
 */
import { statSync } from "node:fs";
import path from "node:path";
import { regExpTest } from "../own-fields.js";
import { isLoadedAlone } from "./yes-kinds.js";

/** What build tools, package managers, test runners and servers read by themselves, beside the names in yes-kinds.ts. */
const READ_BY_TOOLS = new RegExp(
  `^(?:${[
    "(?:just|task|rake|gem|pod|fast|fab|guard|cap|brew|vagrant|proc|docker|container)file(?:\\..+)?",
    "makefile\\..+",
    ".+\\.(?:mk|mak|cmake|gradle|gradle\\.kts|csproj|fsproj|vbproj|vcxproj|sln|props|targets|gemspec|podspec|bazel|bzl|ninja|nix)",
    "gradlew|mvnw|pom\\.xml|build\\.xml|ivy\\.xml|settings\\.xml|gradle\\.properties",
    "cmakelists\\.txt|meson\\.build|meson_options\\.txt|configure(?:\\.ac|\\.in)?|build|workspace|module",
    "cargo\\.toml|go\\.(?:mod|work)|mix\\.exs|rebar\\.config|dune-project|stack\\.yaml|build\\.(?:sbt|zig|clj)|project\\.clj|deps\\.edn",
    "pyproject\\.toml|setup\\.cfg|tox\\.ini|noxfile\\.py|pytest\\.ini|pip\\.conf|requirements.*\\.txt|constraints.*\\.txt|pipfile|environment\\.ya?ml|manage\\.py|wsgi\\.py|asgi\\.py",
    "(?:gulp|grunt)file\\..+|binding\\.gyp|composer\\.json|deno\\.jsonc?|bunfig\\.toml|turbo\\.json|nx\\.json|lerna\\.json|pnpm-workspace\\.yaml|import_map\\.json",
    "__init__\\.py|.+\\.(?:pth|rake|tf|tfvars)|(?:jest|vitest)\\.setup\\..+|setuptests\\..+|knexfile\\..+|nodemon\\.json|config\\.ru|gradle-wrapper\\.properties|mise\\.toml|devcontainer\\.json",
    "earthfile|snakefile|scons(?:truct|cript)|wscript|buck|berksfile|pulumi(?:\\..+)?\\.ya?ml|(?:azure-pipelines|bitbucket-pipelines|cloudbuild|buildspec)\\.ya?ml",
    "(?:docker-)?compose(?:\\..+)?\\.ya?ml|serverless\\.ya?ml|template\\.ya?ml|fly\\.toml|netlify\\.toml|vercel\\.json|app\\.json|wrangler\\.(?:toml|jsonc?)",
    ".+\\.lock|.+-lock\\.(?:json|ya?ml)|npm-shrinkwrap\\.json|bun\\.lockb|go\\.sum",
    ".+\\.(?:sh|bash|zsh|fish|ksh|ps1|psm1|psd1|bat|cmd|vbs|command|service|timer|plist|desktop)",
    "(?:tasks|dodo|env|conf)\\.py|(?:pre|post)install(?:\\..+)?|(?:project|angular)\\.json|nuget\\.config|tsconfig.*\\.json",
    "skill\\.md|copilot-instructions\\.md|.+\\.instructions\\.md|crontab|\\.eslintrc\\.[cm]?js|package\\.swift|(?:karma|wdio|protractor|gunicorn)\\.conf\\..+|(?:jest|webpack|babel|rollup|vite|vitest|playwright|cypress|next|nuxt|svelte|astro|tsup|esbuild)\\..*(?:config|conf|prod|dev|common|base)\\..+|tiltfile",
  ].join("|")})$`,
  "iu",
);

export function isReadBeforeYes(file: string): boolean {
  if (isLoadedAlone(file) || regExpTest(READ_BY_TOOLS, path.basename(file))) return true;
  try {
    const stat = statSync(file, { throwIfNoEntry: false });
    // On Windows the right to run a file is in its name.
    return process.platform !== "win32" && stat?.isFile() === true && (stat.mode & 0o111) !== 0;
  } catch {
    return true;
  }
}
