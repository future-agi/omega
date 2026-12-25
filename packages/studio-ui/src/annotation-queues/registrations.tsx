// The Review and Add to review queue registrations. Each sheet loads when it is first opened, so the page's first
// load stays inside its size budget (build/budgets.mjs). While a sheet's chunk is held, its drawer frame shows.
import type { ReactElement } from "react";
import { ModalDrawerShell } from "../app/chunk-frame.js";
import { importChunk, lazyChunk } from "../app/lazy-chunk.js";
import type { DrawerProps, DrawerRegistration, MenuItemRegistration } from "../app/registry.js";

const ReviewDrawer = lazyChunk<DrawerProps>((retry) => importChunk(retry, "reviewsheet", () => import("./ReviewSheet.js")).then((found) => found.ReviewSheet), {
  label: "Review", whenShown: true, Shell: (props): ReactElement => <ModalDrawerShell title="Review" close={props.close} failed={props.failed} retry={props.retry} />
});
const AddToQueueDrawer = lazyChunk<DrawerProps>((retry) => importChunk(retry, "addtoqueuesheet", () => import("./AddToQueueSheet.js")).then((found) => found.AddToQueueSheet), {
  label: "Add to review queue", whenShown: true, Shell: (props): ReactElement => <ModalDrawerShell title="Add to review queue" close={props.close} failed={props.failed} retry={props.retry} />
});

export const reviewDrawer: DrawerRegistration = { id: "review", label: "Review", Drawer: ReviewDrawer };
export const reviewMenuItem: MenuItemRegistration = { id: "review", label: "Review…", viewOnly: true, available: () => true, select: (context) => context.openDrawer("review") };
export const addToQueueDrawer: DrawerRegistration = { id: "add-to-queue", label: "Add to review queue", Drawer: AddToQueueDrawer };
export const addToQueueMenuItem: MenuItemRegistration = {
  id: "add-to-queue", label: "Add to review queue…", viewOnly: true, available: (run) => run !== undefined, select: (context) => context.openDrawer("add-to-queue")
};
