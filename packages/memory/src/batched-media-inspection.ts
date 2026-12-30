export interface MediaAttachmentDescriptor {
  readonly id: string;
  readonly mimeType: string;
  readonly uri?: string;
  readonly timestamp?: string;
  readonly caption?: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface BatchedMediaInspectionInput {
  readonly attachmentIds: readonly string[];
  readonly question?: string;
}

export interface SingleMediaInspectionPayload {
  readonly id: string;
  readonly found: boolean;
  readonly mimeType?: string;
  readonly timestamp?: string;
  readonly caption?: string;
  readonly inspection?: unknown;
  readonly error?: string;
}

export interface BatchedMediaInspectionOutput {
  readonly requestedCount: number;
  readonly inspectedCount: number;
  readonly truncatedCount: number;
  readonly maxBatchSize: number;
  readonly results: readonly SingleMediaInspectionPayload[];
}

export interface BatchedMediaInspectionOptions {
  readonly maxBatchSize?: number;
  readonly resolveAttachment: (
    id: string,
  ) => Promise<MediaAttachmentDescriptor | undefined> | MediaAttachmentDescriptor | undefined;
  readonly inspectAttachment: (
    attachment: MediaAttachmentDescriptor,
    question?: string,
  ) => Promise<unknown> | unknown;
}

const DEFAULT_MAX_BATCH_SIZE = 6;

export function createBatchedMediaInspectionTool(options: BatchedMediaInspectionOptions) {
  const maxBatchSize = Math.max(1, Math.min(12, options.maxBatchSize ?? DEFAULT_MAX_BATCH_SIZE));

  return {
    name: "inspect_media_batch",
    description: `Inspect up to ${maxBatchSize} media attachments in a single tool call, returning per-attachment metadata and inspection payloads.`,
    parameters: {
      type: "object",
      properties: {
        attachmentIds: {
          type: "array",
          items: { type: "string" },
          maxItems: maxBatchSize,
          description: "Ordered list of media attachment IDs to inspect together.",
        },
        question: {
          type: "string",
          description: "Optional focused question or visual detail to extract across the batch.",
        },
      },
      required: ["attachmentIds"],
    },
    async execute(input: BatchedMediaInspectionInput): Promise<BatchedMediaInspectionOutput> {
      const uniqueIds: string[] = [];
      const seen = new Set<string>();
      for (const rawId of input.attachmentIds ?? []) {
        const id = rawId.trim();
        if (!id || seen.has(id)) continue;
        seen.add(id);
        uniqueIds.push(id);
      }

      const selected = uniqueIds.slice(0, maxBatchSize);
      const truncatedCount = Math.max(0, uniqueIds.length - selected.length);

      const results = await Promise.all(
        selected.map(async (id): Promise<SingleMediaInspectionPayload> => {
          try {
            const attachment = await options.resolveAttachment(id);
            if (!attachment) {
              return { id, found: false, error: `Attachment '${id}' not found` };
            }
            const inspection = await options.inspectAttachment(attachment, input.question);
            return {
              id: attachment.id,
              found: true,
              mimeType: attachment.mimeType,
              ...(attachment.timestamp !== undefined ? { timestamp: attachment.timestamp } : {}),
              ...(attachment.caption !== undefined ? { caption: attachment.caption } : {}),
              inspection,
            };
          } catch (err) {
            return {
              id,
              found: false,
              error: err instanceof Error ? err.message : String(err),
            };
          }
        }),
      );

      return {
        requestedCount: uniqueIds.length,
        inspectedCount: results.filter((r) => r.found && !r.error).length,
        truncatedCount,
        maxBatchSize,
        results,
      };
    },
  };
}
