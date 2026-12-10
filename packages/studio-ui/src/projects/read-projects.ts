// Every tracing project of the caller, read page by page (the server's cursor), up to a bound so a runaway list cannot hang a screen.

import type { StudioClient, StudioTracingProject } from "@omega/studio-protocol/client";
import { STUDIO_PROJECT_LIMITS } from "@omega/studio-protocol/client";

const MAX_PAGES = 25;

export async function readAllProjects(api: StudioClient): Promise<readonly StudioTracingProject[]> {
  const all: StudioTracingProject[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < MAX_PAGES; page++) {
    const read = await api.listProjects({ limit: STUDIO_PROJECT_LIMITS.page, ...(cursor === undefined ? {} : { cursor }) });
    all.push(...read.items);
    if (read.nextCursor === null) break;
    cursor = read.nextCursor;
  }
  return all;
}
