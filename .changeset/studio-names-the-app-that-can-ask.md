---
"@omega/studio-ui": patch
"@omega/cli": patch
---

Fixed: for an agent or a workflow without an app, Studio's start page and `omega dev` named a form of `app` with which a tool that needs a yes is refused and nobody is asked. They now name the function form, with the line to copy: `export const app = (studio) => createOmega({ ...studio, agents: [agent] });`. The documents for a first agent show the same form.
