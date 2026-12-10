# LangGraph adapter: native checkpoint history and replay (maintainers)

Internal adapter primitive. It moves to the public LangGraph page when a replay or fork path users can reach lands; Studio fork guards and bridge descriptors are unchanged.

`supports_native_replay(agent)` uses the same local backend gate as native thread
copy. `native_history(agent, thread_state, *, limit)` takes a positive integer
limit and returns SDK checkpoint IDs, parent IDs, root namespace, next nodes and
finite-JSON values from the thread's existing scoped database.

`replay(agent, input, thread_state, *, checkpoint_id)` verifies that SDK ID in the
thread's root namespace, then streams with native input `None`. Original input,
Omega history and Omega checkpoint IDs are not used to reconstruct state. Later
nodes execute again, creating a branch without deleting original checkpoints.
Unknown or foreign IDs do not fall back to the latest checkpoint. Stream and
saver cleanup precede the terminal frame, as for an ordinary run.

These functions are adapter-local: Studio fork guards and bridge descriptors are
unchanged. Nested checkpoint namespaces, resume and interrupts are unsupported;
callers must serialize access to the scoped thread store.
