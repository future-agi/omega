---
"@omega/cli": patch
---

Fixed: `omega login --provider <name>` answers an unknown name as `omega login <name>` does. It exits 2 instead of 1, names the closest vendor (`opneai`: `Closest: openai.`) and lists every vendor. A vendor that only `omega login <vendor>` takes, such as `mistral`, is refused with that command, and `--provider=` with no name exits 2 too. A script that checks for exit code 1 here should check for 2.
