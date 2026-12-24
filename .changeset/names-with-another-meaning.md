---
"@omega/core": patch
---

Fixed: a command line is also asked about when it gives a program's name to `omega`, or sets variables whose names it does not show, and what it then starts may be a deployment. Declaring a folder (`declare DIR=$PWD; ls $DIR`) and loading a `.env` file with `export $(cat .env | xargs)` still need no answer.
