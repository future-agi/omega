/**
 * First-class typed multimodal media attachments and pluggable inspection tool.
 *
 * Stores typed media metadata (`image`, `video`, `audio`, `document`) alongside
 * memory records and exposes an executable `inspect_media` tool descriptor so
 * agents can combine structured queries with on-demand visual/media inspection.
 */

export type MediaAttachmentKind = "image" | "video" | "audio" | "document";

export interface MultimodalMemoryAttachment {
  readonly id: string;
  readonly kind: MediaAttachmentKind;
  readonly uri: string;
  readonly timestamp?: string;
  readonly location?: string;
  readonly participants?: readonly string[];
  readonly caption?: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface MediaInspectionRequest {
  readonly attachment: MultimodalMemoryAttachment;
  readonly question?: string;
}

export interface MediaInspectionResponse {
  readonly attachmentId: string;
  readonly kind: MediaAttachmentKind;
  readonly uri: string;
  readonly summary: string;
  readonly details?: Readonly<Record<string, unknown>>;
}

export type MediaInspectorFn = (
  request: MediaInspectionRequest,
) => Promise<MediaInspectionResponse> | MediaInspectionResponse;

export interface MediaInspectionToolDescriptor {
  readonly name: "inspect_media";
  readonly description: string;
  readonly parameters: Readonly<Record<string, unknown>>;
  execute(args: Readonly<Record<string, unknown>>): Promise<MediaInspectionResponse>;
}

export function createMediaInspectionTool(
  resolveAttachment: (id: string) => MultimodalMemoryAttachment | undefined | Promise<MultimodalMemoryAttachment | undefined>,
  inspector: MediaInspectorFn,
): MediaInspectionToolDescriptor {
  return {
    name: "inspect_media",
    description: "Inspect a stored image, video, audio, or document attachment by ID.",
    parameters: {
      type: "object",
      required: ["attachmentId"],
      properties: {
        attachmentId: { type: "string", description: "Exact ID of the stored media attachment." },
        question: { type: "string", description: "Optional focused question for media inspection." },
      },
    },
    async execute(args) {
      const attachmentId = String(args.attachmentId ?? "");
      const attachment = await resolveAttachment(attachmentId);
      if (!attachment) {
        return {
          attachmentId,
          kind: "document",
          uri: "",
          summary: `Attachment not found: ${attachmentId}`,
        };
      }
      const req: MediaInspectionRequest = {
        attachment,
        ...(typeof args.question === "string" ? { question: args.question } : {}),
      };
      return await inspector(req);
    },
  };
}
