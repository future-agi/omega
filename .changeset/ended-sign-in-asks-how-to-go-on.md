---
"@omega/cli": patch
---

Fixed: when your provider ends your sign-in, refuses your key, or says that your plan is used up or that your account has no access, the full-screen chat says so in one sentence and asks how to go on: sign in again, go on with another provider that is already connected, named with its model and who pays for it, or not now. Your message is kept. Sign in again or go on with another provider, and it is sent once; choose not now, and it goes back to the input line and nothing is sent. The next chat says it before you type anything, and `/model` marks the provider. A busy provider and everything a script gets are as before.
