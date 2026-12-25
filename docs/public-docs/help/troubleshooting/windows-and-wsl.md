# Windows and WSL
<!-- page: type=troubleshooting status=ready applies-to=cli,sdk -->

## Running Omega from Windows against a WSL repository

Omega can run from Windows with a project stored in WSL. Point `--workspace` at the repository's UNC path, for example `omega chat --workspace '\\wsl.localhost\Ubuntu-22.04\home\me\project'` in PowerShell.

Omega detects the distribution in that path. Git and shell commands are routed through `wsl.exe -d <distribution>`, and the working directory is converted to its Linux form before the command starts. Windows drive paths used as command arguments are converted to `/mnt/<drive>/...`.

The older `\\wsl$\<distribution>\...` spelling works as well. Keep the distribution name in the workspace path; Omega uses it to select the WSL distribution.

## Running Omega inside WSL

For the fewest boundary crossings, install and run Omega inside the WSL distribution: open the WSL terminal, change to the repository with its Linux path (for example `~/project`), and run `omega chat` there.

Do not pass a Windows path as the WSL process's working directory. Convert it first with `wslpath -u`, or start from the repository directory inside WSL.

## If Git still reports a path error

1. Confirm the distribution name in the UNC path is installed: `wsl.exe --list --verbose`.
2. Confirm the repository is readable from WSL: `wsl.exe -d Ubuntu-22.04 --cd /home/me/project --exec git status`.
3. Prefer running Omega inside WSL for repositories that use Linux-only hooks or toolchains.

WSL routing applies to commands started by Omega. It does not change the host's Windows path APIs or make Windows-only executables available inside the distribution.

## Which programs Omega starts

On Windows, Omega starts its helper programs, such as `git`, only from the folders on your `PATH`. The same holds for the programs your settings name: your editor, a notification command and an MCP server. A program in the project folder is not used for them. A folder of the project that is on your `PATH`, such as an active Python environment (`.venv\Scripts`), counts for the programs your settings name once you trust the project folder.

Commands that you or the agent run in the shell, and the hooks of a project, may use a program of the project as before. A program that the agent starts directly by its name, without a shell, may be one of the project once you trust the folder.

## Use a program from the project folder

For an MCP server, an editor or a notification command, write the path of the program instead of its name, for example `.\tools\server.exe`.

An MCP server with an absolute `cwd` of its own may also lie in that folder. A server written as `cmd /c npx ...` finds `npx` on your `PATH`. A server without a `cwd` of its own that starts programs itself needs the path of one in the project folder, for example `.\own.bat`.
