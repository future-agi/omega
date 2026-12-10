/**
 * Chat and voice agent evolution, as the public `@omega/core/evolution` entry point.
 *
 * A subpath rather than the root index: these modules export generic names (`genomeToAgent`,
 * `parseScore`) that would crowd the root namespace. Import them as
 * `import { evolveChatPopulation } from "@omega/core/evolution"`.
 */
export * from "./chat-evolution.js";
export * from "./voice-evolution.js";
