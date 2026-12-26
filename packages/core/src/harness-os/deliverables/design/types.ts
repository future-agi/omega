// The DESIGN deliverable spec (`omega-design-spec/v1`) — a generated visual: a poster/graphic/UI concept with
// REAL images (Vertex Imagen) plus the concept + palette the model designed. Content-addressed like every
// deliverable: the id is sha256({kind,spec}), and `render` is a pure function of the spec, so a design is
// reproducible/verifiable. Images are embedded as data URIs INSIDE the spec (self-contained, no external refs).

import type { DeliverableFacts } from "../facts.js";

export const DESIGN_SPEC_VERSION = "omega-design-spec/v1" as const;

/** One generated image asset, embedded self-contained as a data URI. */
export interface DesignImage {
  /** The concrete Imagen prompt this image was generated from (the model's, derived from the brief). */
  readonly prompt: string;
  /** `data:image/png;base64,…` — the actual bytes, so `render` needs no network and the spec is verifiable. */
  readonly dataUri: string;
  readonly mime: string;
  readonly aspectRatio?: string;
  /** A short human caption for the asset (gallery label). */
  readonly caption?: string;
}

/** A named palette swatch the model chose for the concept. */
export interface DesignSwatch {
  readonly name: string;
  /** A CSS color (`#rrggbb`). */
  readonly hex: string;
}

export interface DesignSpec extends DeliverableFacts {
  readonly version: typeof DESIGN_SPEC_VERSION;
  readonly title: string;
  /** The user's brief, echoed for provenance. */
  readonly brief: string;
  /** The model's design concept/rationale (inline-markdown-free plain text). */
  readonly concept: string;
  readonly palette?: readonly DesignSwatch[];
  /** The image prompts the model designed — ALWAYS present, so the design's value (the art direction) survives
   *  even when image rendering is unavailable. Each maps 1:1 to an entry in `images` when rendering succeeded. */
  readonly assetPrompts: readonly { readonly prompt: string; readonly caption?: string; readonly aspectRatio?: string }[];
  /** The generated image assets. EMPTY when no image provider was configured (honest degrade — never faked). */
  readonly images: readonly DesignImage[];
  readonly metadata?: {
    readonly designType?: string;
    readonly audience?: string;
    readonly prompt?: string;
    readonly generator?: string;
    /** True when the images are absent because no image provider was wired (surfaced honestly in render). */
    readonly imagesUnavailable?: boolean;
  };
}
