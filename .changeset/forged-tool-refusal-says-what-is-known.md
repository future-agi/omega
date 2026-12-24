---
"@omega/core": patch
---

Fixed: when a tool written at run time is refused in a sandbox, the message no longer says that the tool did not run when Omega cannot know it. This happens when the start ended the way Node ends on an option it does not know, and the sandbox did not answer Omega's question about its Node. The message now says so, and what to do.

Fixed: a call of such a tool is no longer refused because another call beside it was stopped while Omega asked the sandbox's Node which options it knows. The call that goes on now asks for itself.
