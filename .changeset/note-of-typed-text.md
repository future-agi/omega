---
"@omega/core": minor
"@omega/cli": patch
---

Fixed: the note that a chat keeps of your message now holds only what you typed. Facts from memory, the content of a file you mentioned with `@` and other text that Omega puts in front of a message for the model are no longer saved in it, so a memory you erase does not stay behind in the note of the same turn. The goal of `/goal run` and of `/plan` is saved once, as you typed it, and not the prompts that Omega makes from it, whenever one of them runs. A prompt that a command such as `/retry` puts in the queue is saved as the line you typed. When something is erased while such a goal runs, the rest of it leaves no notes. Notes that were saved before stay as they are.

`/forget` now also says when the goal of a running `/goal run` or the plan file of the session still holds what you forgot. It changes neither: `/goal stop` ends the goal, and the plan file is named with its path. The goal set with `/goal <text>` is named too, with `/goal clear`, and the answer of the `forget` tool says the same.

After something was erased, what Omega saves by itself in that chat (notes, lessons, summaries, the records of past turns and the shared brain) leaves out what holds the forgotten text, until you say it again. What you save yourself is always saved. The comparison goes by names, numbers and whole words: the same thing said in quite other words, or a text with only one ordinary word of it, is still saved. Omega keeps what was forgotten only while the chat runs: after the next start, and in other chats and processes with the same memory, it is not compared. With `--json`, `/forget` marks a memory that was erased because it was made from a fact with `derived`.

When more than ten other memories still say what you erased, the answer says how many more there are. In code, `OmegaRuntimeRunOptions.typedInput` gives a run the text the person typed; the automatic memory of the user's message then holds that text instead of the run's input.
