// The cross-run checkpoint comparison drawer's registration (app/registry.ts). Its view is a separate chunk (app/lazy-chunk.ts);
// it opens in its drawer frame while the chunk loads or if it fails.

import { createElement } from "react";
import { ModalDrawerShell } from "../app/chunk-frame.js";
import { importChunk, lazyChunk } from "../app/lazy-chunk.js";
import type { DrawerProps, DrawerRegistration } from "../app/registry.js";
import { isGraphRoute, parseRoute, routeHash } from "../router/routes.js";
import { CROSS_RUN_COMPARE_FRAME } from "./checkpoint-compare-frame.js";

/** Closing the shell of a linked comparison also clears its link. */
function unlink(): void {
  const route = parseRoute(window.location.hash);
  if (!isGraphRoute(route) || route.compare === undefined) return;
  const { compare: _compare, ...rest } = route;
  window.history.replaceState(null, "", `${window.location.pathname}${window.location.search}${routeHash(rest)}`);
  window.dispatchEvent(new Event("popstate"));
}

const Drawer = lazyChunk<DrawerProps>((retry) => importChunk(retry, "checkpointcompare", () => import("./CheckpointCompare.js")).then((module) => module.CheckpointCompareDrawer),
  { label: CROSS_RUN_COMPARE_FRAME.title, whenShown: true, Shell: ({ close, failed, retry }) => createElement(ModalDrawerShell,
    { ...CROSS_RUN_COMPARE_FRAME, close: () => { unlink(); close(); }, failed, retry, beneath: true }) });

export const checkpointCompareDrawer: DrawerRegistration = { id: "compare-run-checkpoints", label: CROSS_RUN_COMPARE_FRAME.title, Drawer };
