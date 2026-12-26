---
"@omega/cli": patch
---

Changed: `omega setup` in a terminal no longer prints all company names and waits for one to be typed. It shows the ways to connect a model as a list: an account to sign in with, an API key, a login or a model server found on this computer, a service with its own address, and the Future AGI gateway. Up, Down and Enter choose, Esc goes one step back, and typing searches the companies. Most keys show by themselves whose they are, and a service with its own address asks for the address, the key and one of its models. In a pipe, in a script and with a name such as `omega setup openai` everything is as before.
