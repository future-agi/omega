---
"@omega/cli": patch
---

Fixed: When a tool had to ask first and the project's `app` takes no questions from Studio, the tool was refused and the page did not say why: Chat showed only the agent's own words. Chat and the step now say that Studio could not ask, about which tool, and show the line that makes it ask, `export const app = (studio) => createOmega({ ...studio, agents, providers });`, with a Copy button.
