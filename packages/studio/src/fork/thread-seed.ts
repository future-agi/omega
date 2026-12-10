// `POST /studio/v1/threads/{threadId}/seed` (LangGraph's threads.create supersteps): the route over seedBridgeThread (bridge-thread-state.ts).
// It holds the thread's admission across the seed (the seam takes none), writes no run, and answers the thread. Under omega serve the
// thread is checked against the front's owner filter once the body is in and the admission held (SEED-1: decided on a missing id, the
// filter matched nothing, and another caller may have created the id meanwhile).

import { parseStudioThreadSeedRequest, type JsonValue } from "@omega/studio-protocol";
import { parseJsonBody, readBody } from "../http/body.js";
import type { StudioRouteContext } from "../routes/route.js";
import { threadIdOf, threadOfState } from "../routes/threads.js";
import { threadFromState } from "../threads/run-start.js";
import { admitOnThread } from "../threads/thread-admission.js";
import { assertThreadWriteInScope } from "../threads/thread-stamp.js";
import { seedBridgeThread } from "./bridge-thread-state.js";

export async function seedStudioThread(context: StudioRouteContext): Promise<void> {
  const { req, reply, state } = context;
  const thread = threadFromState(state, threadIdOf(context)); // 404 for an unknown thread, before the body is read.
  const request = parseStudioThreadSeedRequest(parseJsonBody(await readBody(req, state.maxBodyBytes)) as JsonValue);
  const release = await admitOnThread(state.devStore, thread.id);
  try {
    assertThreadWriteInScope(context, thread.id);
    await seedBridgeThread(state, thread.id, request.supersteps);
  } finally { release(); }
  reply.json(200, await threadOfState(state, thread.id));
}
