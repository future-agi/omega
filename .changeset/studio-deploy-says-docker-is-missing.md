---
"@omega/cli": patch
"@omega/studio": minor
"@omega/studio-protocol": patch
"@omega/studio-ui": patch
---

Fixed: on a computer without Docker, Deploy in Studio says before you deploy that Docker is not installed, and what to do. It said "Ready to deploy." and then only "Failure category: deployment failure." A deployment that fails for another reason now says in plain words which step failed, and that the terminal that runs `omega dev` has the reason. A double click on Deploy no longer opens the list of deployments. `StudioServerOptions` takes an optional `deployRefusal`, which says why no deploy can start on this computer.
