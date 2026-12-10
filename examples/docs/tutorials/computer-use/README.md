# Operate a desktop app with an agent: the code of the tutorial

The code of [Operate a desktop app with an agent](../../../../docs/public-docs/tutorials/computer-use.md).
Each step file is a complete program:

| File | What it adds |
| --- | --- |
| `01-start-the-desktop.ts` | The sandboxed desktop: a container with no network, a non-root user, a screen and four apps |
| `02-operate-an-app.ts` | An agent that opens the editor, types a note and saves it; the note is read back from the desktop |
| `03-approve-each-action.ts` | An app allow-list, and a person who approves each click, keystroke and app |

`model.ts` picks a real vision model when you run a step file yourself. The rest is test plumbing:
`checkpoint.ts` runs each step with a scripted model in place of the vision model, and
`checkpoints.test.ts` checks every step against the real desktop container.
