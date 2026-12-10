// The layers drawn inside the graph canvas (over the laid-out nodes), each given the graph document: a feature adds one
// registration line here. They load with the map (Canvas.tsx), a chunk of its own after the page's first load.

import type { ComponentType } from "react";
import type { StudioGraphDocument } from "@omega/studio-protocol/client";
import { HandoffsLayer } from "../handoffs/HandoffsLayer.js";

export interface CanvasLayerRegistration {
  readonly id: string;
  readonly Layer: ComponentType<{ readonly graph: StudioGraphDocument }>;
}

export const STUDIO_CANVAS_LAYERS: readonly CanvasLayerRegistration[] = [
  { id: "handoffs", Layer: HandoffsLayer }
];
