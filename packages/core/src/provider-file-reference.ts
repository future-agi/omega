import type { ContentPart, Message } from "./types.js";

/**
 * Thrown when a content part carries a `providerFileId` and the provider cannot read files by id.
 * `provider` names the provider that refused the part.
 */
export class ProviderFileReferenceError extends Error {
  constructor(readonly provider: string, reason?: string) {
    super(
      reason !== undefined ? `${provider} ${reason}` :
        `${provider} cannot read a file by provider file id: send the content as data or url, ` +
        "or use AnthropicMessagesProvider for a file uploaded to the Anthropic Files API."
    );
    this.name = "ProviderFileReferenceError";
  }
}

/** True for an image or file part that refers to an uploaded provider file and carries no data or url. */
export function isProviderFileReference(part: ContentPart): boolean {
  return (part.type === "image" || part.type === "file") && part.providerFileId !== undefined &&
    part.data === undefined && !(Object.hasOwn(part, "url") && part.url !== undefined);
}

/** Refuses a provider file reference on a provider that cannot read one; other parts pass through. */
export function refuseProviderFileReference(provider: string, part: ContentPart, reason?: string): void {
  if (isProviderFileReference(part)) throw new ProviderFileReferenceError(provider, reason);
}

/** Refuses every provider file reference in a message's content. */
export function refuseProviderFileReferences(provider: string, message: Message, reason?: string): void {
  if (typeof message.content === "string") return;
  for (const part of message.content) refuseProviderFileReference(provider, part, reason);
}

const withoutFilesApi = new WeakSet<object>();

/** Marks an Anthropic Messages provider whose route has no Files API (Claude on Vertex AI). */
export function markProviderWithoutFilesApi<T extends object>(provider: T): T {
  withoutFilesApi.add(provider);
  return provider;
}

/** True for a provider marked with {@link markProviderWithoutFilesApi}. */
export function providerHasNoFilesApi(provider: object): boolean {
  return withoutFilesApi.has(provider);
}

/** The code a serve boundary answers with when request input carries a provider file id. */
export const PROVIDER_FILE_ID_NOT_ALLOWED_CODE = "provider_file_id_not_allowed";
/** The constant message of a refused request: it does not echo the id or its place in the input. */
export const PROVIDER_FILE_ID_NOT_ALLOWED_MESSAGE = "Content parts from a request cannot carry providerFileId.";

/**
 * Thrown when request input, or a value stored from a request, carries a `providerFileId`. A provider file belongs to the
 * provider account, so any caller that could name an id could read any file in it: only server code sets one.
 * `path` is a JSON pointer to the first occurrence, for logs; the message is constant.
 */
export class ProviderFileIdNotAllowedError extends Error {
  readonly code = PROVIDER_FILE_ID_NOT_ALLOWED_CODE;
  constructor(readonly path: string) {
    super(PROVIDER_FILE_ID_NOT_ALLOWED_MESSAGE);
    this.name = "ProviderFileIdNotAllowedError";
  }
}

const REFERENCE_KEYS = ["providerFileId", "provider_file_id"] as const;

/**
 * Finds a content part that carries a provider file id anywhere in `value`: an object, at any depth in plain objects and
 * arrays, with an own `providerFileId` (or `provider_file_id`) key that is not `undefined`. Returns the JSON pointer of the
 * first such object, or `undefined` when there is none. The walk is iterative and cycle-safe, reads own properties only and
 * does not call getters on a prototype.
 */
export function findProviderFileReference(value: unknown): string | undefined {
  const seen = new Set<object>();
  const stack: Array<[unknown, string]> = [[value, ""]];
  while (stack.length > 0) {
    const [node, path] = stack.pop()!;
    if (typeof node !== "object" || node === null || seen.has(node)) continue;
    seen.add(node);
    if (!Array.isArray(node)) {
      for (const key of REFERENCE_KEYS) {
        const descriptor = Object.getOwnPropertyDescriptor(node, key);
        if (descriptor !== undefined && descriptor.value !== undefined) return `${path}/${key}`;
        if (descriptor !== undefined && descriptor.get !== undefined) return `${path}/${key}`;
      }
    }
    for (const key of Object.keys(node)) {
      const child = Object.getOwnPropertyDescriptor(node, key)?.value;
      if (typeof child === "object" && child !== null) stack.push([child, `${path}/${key.replaceAll("~", "~0").replaceAll("/", "~1")}`]);
    }
  }
  return undefined;
}

/** Throws {@link ProviderFileIdNotAllowedError} when `value` carries a provider file id (see {@link findProviderFileReference}). */
export function assertNoProviderFileReference(value: unknown): void {
  const path = findProviderFileReference(value);
  if (path !== undefined) throw new ProviderFileIdNotAllowedError(path);
}
