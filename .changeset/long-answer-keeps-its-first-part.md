---
"@omega/core": patch
"@omega/cli": patch
---

Fixed: an answer longer than the model's output limit no longer loses its first part. Omega already asked the model again when a reply was cut there, but it asked for a short summary and kept only that last reply, so a long text could come back as only its second half. Now the model is asked to go on exactly where it stopped, and the answer is all parts joined in order: in the run's output, the stream, `--json`, the terminal chats, `omega serve` and saved chats. Text that is already on the screen stays there. When the model still repeats the end of the last part, an exact repeat of 40 characters or more is left out. When a JSON answer is cut and the model writes the whole value again instead, the new value is the answer, also with `omega chat --output-schema`, and also for a plain value such as a number or `true` that follows a cut sentence or code fence. Only a cut number that is written again as a different one cannot be told from a number that goes on, so the two are joined. When the reply that should go on is empty, the run's one final call asks for the rest.

When the model calls and the cost limit are used up before the answer is whole, the joined text so far is delivered and marked as cut, as a cut answer was before.

Upgrade: nothing to do. The number of extra model calls (at most two in a run) and every limit stay the same, and so do the options that end a run at a cut. In `@omega/core`, a cut reply that the model goes on with is no longer followed by a `model.stream.retracted` event: a program that adds up the text deltas has the whole answer. If you worked around the lost part by joining the messages of a run yourself, read `output.content` instead.
