# defineMemoryView
<!-- page: type=reference status=stub -->

Reference for the `defineMemoryView` method on `HarnessHandle`, not a named export of `@omega/sdk`.

Import `defineHarness` from `@omega/sdk` (or `@omega/core` in a source checkout). Obtain the handle with `const harness = await defineHarness(config).start()`, then call `harness.defineMemoryView(...)`. Stop the handle with `await harness.stop()` when finished.

See [Governed processes](../../orchestration/governed-processes.md) for a complete handle setup.
