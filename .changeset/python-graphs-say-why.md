---
"@omega/cli": patch
"@omega/studio": minor
---

Fixed: a Python graph or agent that does not load now says why in Omega Studio, in the terminal and in the API: the kind of the error, the file and line in your project, and what to do next. For a missing package that is the Python Studio runs and how to install it. The text of an error is never shown, because it can hold what the project read, such as a password in a settings file; the step has the command that shows it in your own terminal. Before, every such project said only "Adapter discovery failed", and one graph that did not load took the good ones away; now the others stay and run.

The projects that `langgraph new` makes open: a module such as `simple_agent.graph:graph` is found in the `src` folder too, a missing `.env` names the `.env.example` to copy, and a graph whose package `langgraph-checkpoint-sqlite` is missing says so before its first run instead of failing in every run.
