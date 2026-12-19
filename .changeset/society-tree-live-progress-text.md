---
"@omega/core": minor
"@omega/cli": patch
---

Fixed: `runSocietyTree`'s `onEvent` (and `delegate_to_society`'s `onSocietyEvent`) again receives the same canonical event objects that are traced, journaled and returned in `events`. A member's streamed progress text is no longer merged into the live copy of an `agent.task.progress` event; it comes as a second, live-only `live: { text }` argument and is never traced, journaled or kept. The CLI society view and chat delegate panel read it from there, so live member output still shows.

Upgrade: `onEvent` and `onSocietyEvent` add an optional second `live` parameter. Existing one-argument handlers keep working; a handler that read `metadata.text` on `agent.task.progress` should read `live?.text` instead.

<!-- api-compatible: @omega/core#RunSocietyTreeOptions.onEvent - the hook gains only an optional trailing `live` parameter, so every existing one-argument handler stays assignable and every caller passing one argument still type-checks -->
<!-- api-compatible: @omega/core#DelegateSocietyOptions.onSocietyEvent - the hook gains only an optional trailing `live` parameter, so every existing one-argument handler stays assignable and every caller passing one argument still type-checks -->
