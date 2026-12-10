/** Resolver-only preload for live examples in a built source checkout. No network policy is changed. */
import * as nodeModule from "node:module";
import { resolveSync } from "./workspace-resolve.mjs";

if (typeof nodeModule.registerHooks === "function") nodeModule.registerHooks({ resolve: resolveSync });
else nodeModule.register("./workspace-resolve.mjs", import.meta.url);
