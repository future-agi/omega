# What a yes covers
<!-- page: type=reference status=ready applies-to=cli,chat -->

This page says how an approval card of `omega chat` takes your answer, what a yes covers and for how long, and which commands run or ask whatever you answered. [Approvals and safety](approvals-and-safety.md) says when a card comes up.

## Answer a card

You can answer in words too. `yes`, `y` or `ok` and Enter allows the call this one time; `no` or `n` and Enter denies it. A yes in other words or with a typing mistake, such as `yes, please`, `sure` or `yse`, is no answer yet: the card asks for `1` or Esc. Any other sentence and Enter denies the call and goes to Omega at once, so it can do what you wrote instead. Only that call stays denied: what you asked for gets a card of its own where it needs one. What you type stands on the card, with what Enter will do; Backspace deletes it.

Enter with nothing typed takes the marked choice, the one with `❯` in front. `Yes` is marked only on a file edit inside the folder, because `/undo` takes it back, on a web search, and on a page that you or a search named. On every other card, and for every command, `No` is marked, and Enter there is a no. On a card where a yes is marked, an Enter within three seconds of your last key for the message counts once the card has stood there for 1.2 seconds. Before that it does nothing, since it can still be for the message.

The lines have the same order on every such card: `Yes`, `No`, and then the yes that covers more, where the card has one, such as `Yes, and all edits in shop in this chat` or `Yes, always for "npm test" in this chat`. `2` marks that one, and Enter gives it. After the yes for all edits `/undo` still takes each edit back, the last row of the chat shows that edits are allowed, and `/mode default` ends it. Files that can start programs or steer Omega, such as those in `.github` or `.omega`, have no answer for the chat at all.

A sentence you were typing for the chat never answers a card:

- A card takes keys after about a third of a second, or 1.5 seconds when it comes up over another window such as `/model`. A key that came sooner is not used, and the card says so; press it again.
- Text that you were typing when the card came goes on into your message until you pause, and so does a number in it.
- While you write a message, a number alone does not answer, because it can belong to your text. The card says how to give that answer: Enter twice for `1`, and the arrow to its row and Enter for an answer that holds longer. Three seconds after the last word a number alone answers again. The left and right arrows choose nothing on the card while a message stands in the box.
- `1` marks `Yes` at once and counts when nothing follows it for 0.7 seconds, so `1 more thing` is a sentence. With Enter it counts at once; any other key takes it back. If you press it again and again, it counts 2 seconds after the first press at the latest.
- `2` and `3` only mark the choice that covers more. Enter takes it once the mark has stood there for a second. In a window with very few rows, where the numbers stand on the card, `2` answers by itself.
- The key that answered one card waits 0.8 seconds on the next one when that comes within a second behind your answer, and always on a card for something that cannot be taken back, such as a delete.
- While a message you began stands in the message line, Enter alone answers nothing until you have moved the mark. `1`, `y` or `n` and Enter does not answer at once: the card asks for a second Enter. If you write on instead, it goes into your message. `2` and Enter goes there too. Esc answers at once, and a digit alone when you have not written for three seconds.
- Pasted text goes into your message, and a key that you hold down counts once.

In line mode, type `o` or `yes` and Enter to allow the call once, `s` where the question offers it for the session, and `d` or `no` to deny. A new or rewritten file is shown whole there, up to 200 changed lines; `y` writes it, and `s` writes it and allows all edits in the folder that the question names, in this chat. `/mode default` or `/approve revoke edits` takes that back. An edit that nobody was asked about is told with its file and its first changed lines, as in `changed cart.js, +2 -1`; `/diff` shows the rest, and `/diff cart.js` one file to its end. Of a longer one the question shows the first lines and says how many there are; `v` shows all of them and asks again. A wrong key, or a yes with a typing mistake such as `yse`, is asked for once more; the second time it denies the call, as Enter alone does at once. Anything else you type, `stop` and `cancel` too, denies the call at once and goes to Omega next; if you had begun a message before the question came, the line goes back behind it.

## Long texts on a card

A card fits the terminal and keeps your scrollback. In a terminal with few rows, as inside an editor, the choices and the first lines of the request stay, and what has no row is counted, as in `Show the rest first, 12 more lines`. No terminal cuts its rows, and characters you cannot see appear as codes such as `\u200b`. An edit card drops context before changes.

A card with more text than it has room for can always be answered. Until you have seen the text there is no yes on it, only `Show the rest first, 12 more lines` and `No`. The first one opens the text and allows nothing. In the opened text it reads `Show the next 10 lines, 22 are left`, and after the last line all choices stand there. They count a moment later, so a key you were still pressing does not answer: Enter on `No` after 2 seconds, a digit and Enter on `Yes` after 3. An arrow to `Yes` or `No` ends that wait. A change to a file in the open folder that `/undo` takes back can be allowed before the end: that yes says how many lines you have not seen. A file that programs load by themselves, such as `package.json`, is read to its end. Only a window that has no room for the choices takes no yes, and the card says so.

The diff on a card is the gate's preview of the change, at most 80 lines. For a longer change the choices name the lines that Omega does not show, and a yes covers only this one change.

In the opened text Space shows the next lines, Up and Down move the mark, and Esc goes back to the question. Like the digits, `v` is a key when nothing follows it.

## What a yes covers

| You said `2` on | It covers, in this chat | `3` keeps it |
| --- | --- | --- |
| A script or tool of the project, such as `npm test`, `pytest`, `make test` or `node app/cli.js` | The same script however it is written (`npm t`, `CI=1 npm test`, `npm test -- a.test.js`). In the folder on the card, and in the folders below it that the project's git tracks, as long as no other `package.json` or settings file lies there: the tests of another package ask once, with their own text. When the script's text or its settings file has changed, the next run asks once and shows both texts. What stands in a script file such as `app/cli.js`, in the tests or in `node_modules` can change without a question | Yes, on a computer that can hold commands inside the folder; it counts in a reduced directory too. Not for a script file |
| Any other command, and on Windows every command that is not git's | Exactly the same line. Offered the second time the same line comes. Not for a git command that changes the repository | For `terminal_exec` in a trusted directory |
| An edit, a new file or a rename | All three, in the folder the card names, also through `touch`, `mkdir`, `cp`, `mv` and output into a new file | No |
| `tar -x`, `unzip -o`, `patch` or `rsync` where a file can be lost | The same program with the options that Omega knows. A protected file or a settings file still asks | No |
| A change to one file outside the folder | Further changes to exactly this file | No |
| Reading a file on another computer that your message names (Windows) | Other files on that computer that you name | No |
| A search or a web page | Searches and public pages, in your later messages too. An address that Omega made up counts until something of yours is in the chat, such as a file it read, the instructions of your project or what it remembers about you. As soon as helpers work on your message, or Omega wants a second page that nobody named, one card can answer for the whole message. After `No, nothing else for this message` Omega neither searches nor opens anything else for it, and it asks nobody again; its own browser keeps to that too and still opens files, pages in your own network and an address that you typed. After `Yes, this page` the next page asks again. Do not give this yes in a chat in which you typed a password, a key or something private, such as a date of birth. | No |
| A tool of a connector (an MCP server) in a trusted directory, such as `search_issues` or `create_issue` | A tool that only looks: whatever it is asked. One that takes a query for a database: while the query only asks, such as `SELECT`, `SHOW` or `EXPLAIN` in one statement. One that changes something: while only the words change, such as a title, a text or a label; another project, another place or a new field asks again. A call with a command, an address elsewhere, a path from the top of the disk, a key or a person who gets something always asks | Exactly this call |
| A click, a key or a text in Omega's browser | Only this one step: the card names the page by its title and address, and the next step can be on another page | No |
| Any other tool, and a connector's tool that runs commands, acts in a browser, reads secrets or the camera, or whose name does not say what it does | The same tool with the same arguments | In a trusted directory |

These ask each time, and the card says why:

| Among | Asked about each time |
| --- | --- |
| Commands | Lines that change the git repository, delete, publish, send code away, install packages, need administrator rights, reach another computer (`kubectl`, `ssh`, `docker`), lead outside the folder, name a file with secrets, or cannot be read to their end. A script whose text or whose name publishes, deploys or works on another computer (`npm run deploy`). A program that comes from the internet and is started. Not `npm ci`, nor `npm install` when the lock file names every package already |
| Edits | `AGENTS.md`, `CLAUDE.md`, hidden settings files, `node_modules`, and files directly in your home folder. On Windows also programs and shortcuts, such as `build.cmd` and `more.lnk`, and names that Windows can take for another file, such as `a.js.` |
| Tools of a connector | Those that send, pay, delete or publish something, by their name or by what their server says about them |
| Pages | An address in your own network, one that could carry something of yours away, and one that Omega made up after it had read something of yours. An address that a helper made up and that holds a key or a password is not opened at all |

After you said no to a change of a file, a script of the project asks again in the same message, because it could make the change too. The card names the file.

`tar -x`, `unzip -o`, `patch` and `rsync` ask only when a file can be lost: one that you changed since git had it, one that git does not know and does not ignore, or one with a protected name. Omega reads the list of files itself before it asks and names them on the card. Into a new or an empty folder they run without a question. When it cannot see the list, because the files come through a pipe for example, it does not ask. `env`, `timeout`, `nice`, `command` or `xargs` in front of `cp` changes nothing: it is asked about like `cp`.

A company rule, plan mode, hidden characters and input for the command come before every answer.

| What you do | What it ends |
| --- | --- |
| `/approve clear` | Every `2` |
| Close Omega, `/new`, `/clear context`, `/resume` or `/cd` | Every `2`; those for scripts, tools and edits hold again in the same chat (below) |
| `/approve revoke <command>`, or a row of `/approve list` in its place | Every yes that covers it, the one kept with `3` too |
| `/mode default` | The yes for edits, also for a file outside the folder |
| `/clear` in the full-screen interface, `/model`, `/trust` | Nothing |

When you open the same chat again on this computer, in the same folder, your yes to scripts and tools of the project and to edits in a folder holds again, and the chat says so at its start. It is kept in Omega's folder in your home, not with the chat. Where the computer cannot hold commands inside the folder, a yes to a script or tool holds again only when the folder is trusted and the project is as it was: the same commit of git is checked out, and the lock files of its packages are the same. Without git it ends when you close Omega. It does not hold for a script file such as `app/cli.js`, in a copy of the chat, in a chat that something else than Omega changed, in plan mode, while another window has the chat open, or when nobody sits at it (`-p`, pipes, `--json`, Telegram and the other channels). After such a run went on with the chat, you are asked again too. It ends when the folder is no longer trusted, when you say no to the script, and after 30 days without use. When you delete the chat, it goes with it. A folder and a home that you put back together from a backup bring it back.

An answer counts while the directory's trust and the shell's confinement are at least as good as when you gave it. A background task or a team member has answers of its own.

`/approve <prefix>` covers `terminal_exec` commands that begin with the prefix, in a trusted directory, until you close the chat. A saved exact command matches only itself: `npm install` does not cover `npm install other-pkg`. A rules file is HMAC-chained with a key under your Omega home, so one committed to a repository unlocks nothing.

## One file outside the folder

Omega's file tools work in the open folder and in folders that you added with `/add-dir --write`. For a new file or a change to one file elsewhere, such as `~/notes/todo.txt`, Omega asks you. The card shows the whole path, says where a link leads, and opens on no.

- A yes covers this one change. `2` covers further changes to exactly this file, in this chat; `/approve revoke <file>` takes that back. Deletes, moves and copies outside the folder stay refused.
- A yes to a change does not let the model read the file. It hears whether the change worked and how many lines changed. To let it read and work there, type `/add-dir --write <folder>`.
- These ask each time: a text that replaces the whole file (the card says how many lines go), a file that can be started, a file in another project (one with a `.git` or `.omega` folder), and the edits in the table above that always ask.
- Omega never changes these, and does not ask: files with keys or sign-ins, its own folder, hidden files and folders, `~/Library`, `~/Applications`, `~/bin`, `AppData`, PowerShell profiles, what starts by itself when you sign in, folders in your `PATH`, the home folder of another person, system folders, the top of a disk. The same holds for a file that is no text, is larger than 8 MB, has a second name (a hard link), belongs to another person, may not be changed by you or lies on another computer.
- `/undo` takes the change back. When the file has changed since, `/undo --force` first keeps a copy in `undo-copies` in Omega's folder in your home, not in the project; copies older than 30 days go when the next one is made.
- Only you can say yes, at the terminal of this chat. Background agents, `-p`, pipes and `--json` get a refusal, and so does full access, which asks nobody. `/mode auto-edit` asks as well.

## A command that writes a file outside the folder

Where the system keeps commands inside the folder, a command that writes a file elsewhere asks first, such as `npm test > ~/notes/test.log` or `curl -o ~/Downloads/page.html https://example.com`. The card has a line `writes outside workspace:` for each such file. Your yes opens exactly these files, for exactly this run; the same line asks again the next time.

- The files are the ones that the line names: behind `>`, for `cp`, `tee` and `touch`, behind an option such as `-o`, and in the code of `node -e` or `python3 -c`. What a program writes outside without a name in its line is refused, whatever you answered.
- No yes opens a whole folder. So Omega does not run `mkdir`, `mv`, `rm` or `sed -i` outside the folder and does not ask about them; it says why, and you can type the line in a terminal of your own. The same holds for the files that Omega never changes (the list above) and for a file with a second name.
- For what commands need only in between they have a folder of their own, `$TMPDIR`. Omega sends the agent there instead of asking about `/tmp`. It asks when the agent sends the same line again because you want exactly that place.
- On Linux Omega makes a new file, empty, before the command starts, and takes it away again when the command has not written it. The output then ends with a line about it that begins with `omega:`. So a line that first looks whether the file is there (`test -f`) finds it.
- A place that only the shell can read, such as `../$NAME.txt`, stands on the card as closed, and the command cannot write it.
- Only you can say yes, at the terminal of this chat. Everywhere else, and under full access, such a write is refused as before. In a folder you trust, a line that you type yourself with `!` in front opens its files too.

## Lines that only look

While you are at the chat, a line that only shows something needs no card in any directory: `ls`, `cat`, `find` by name, `grep`, `git status`, `git diff`, `git clean -n`, `node --version`, `node --check a.js`, `bash -n a.sh`, a test such as `[ -f a.txt ]`, a `sleep` of up to 30 seconds in the whole line, and the like, joined with `&&`, `;` or `|`. The same holds for brackets, an `if`, and a `for` loop over up to 20 words that are written out, when every command in them only shows something: Omega puts each word into the loop and judges each command by itself. A `while` loop, and a loop over `*` or over what another command prints, asks. On Windows this rule is not there: in a reduced directory every command asks. Every option has to be on Omega's list and every path inside the folder, links followed. A file with secrets still asks: `.env` files, keys and certificates, `credentials.json`, service accounts, Terraform states, the folder `secrets`, and what programs sign in with, such as `.npmrc`, `.pgpass` or `.aws`.

In a directory that runs reduced, Omega changes two things when it runs them. Git starts none of the project's hooks, file monitor or pager, stays out of repositories inside the project, and leaves files with secrets out of the changes it shows (`git diff`, `git show`, `git log -p`). A search through whole folders leaves them out too and does not follow links.

## Git commands

A git command that changes the repository of the open folder asks first, and works after your yes: `add`, `commit`, `branch`, `tag`, `rm`, `mv`, `init`, `fetch` and `push`, `switch -c` and `checkout -b` for a new branch from where you are, and `restore` or `reset` for files, which takes an `add` back. So do `git config` for names, mail addresses and settings that start nothing, and `git remote add` with an ordinary address.

- `git switch NAME` and `git checkout NAME` go to another branch that is on this computer, so after `switch -c` you come back with `git switch main`.
- `merge`, `cherry-pick`, `revert`, `stash`, `reset` and files of another commit work in one plain form each: `git merge NAME` (with `--ff-only`, `--no-ff`, `--no-edit` or `-m`) and `git merge --abort`; `git cherry-pick COMMIT` and `git revert --no-edit COMMIT`; `git stash` (with `-u` or `-m`), `git stash pop`, `apply` and `drop`; `git reset --soft`, `git reset`, `git reset --keep` and `git reset --hard` with a commit; `git checkout COMMIT -- FILE` and `git restore --source COMMIT FILE`. Merges, `cherry-pick`, `revert` and `stash pop` need git 2.40 or later.
- Each of these asks every time, and the card says before anything changes which files change, and where git will stop at conflicts. Where git would stop at once, because a file that is changed here is in the way, the chat says so and asks nothing: commit it or put it aside first. When a file such as `AGENTS.md` is among them, the card says that it tells Omega how to work. Each works as the only git command of the line that changes something. Omega refuses it and says why when a file changes that holds secrets, or one that can start programs or allow more, such as a file in `.omega`; when git would write over something that is in no commit, also a file that git ignores; and when the project has hooks in `.omega/hooks.json` or a setup command in `.omega/worktree.json`. Then type the command in a terminal of your own.
- The same holds where `.git` is a file: in a linked worktree, in a submodule and after `git init --separate-git-dir`. The repository lies outside the open folder there, so where the system keeps commands inside the folder, git can read it and `git clean` works, and Omega says at once that the rest has to be done in a terminal. A `.git` file that names no repository of this folder is only read from.
- `pull` and `rebase` are not in the chat, and neither is any other form of the commands above. For a pull, ask for `git fetch` and then `git merge --ff-only origin/main`: the card of the merge names the files that come.
- For what can lose work, such as `git clean -f`, `git branch -D`, `git stash drop` or `git restore` of a changed file, the card names what is gone afterwards: the files, the commits that no other branch holds, or which stash it is and what is in it. If more would go by the time you say yes, because you saved a file meanwhile, a new card comes. These ask under full access too. Where there is nothing to do, as with `git stash` when no file is changed, a trusted folder needs no question. The card of a push names the address it goes to, and every card says when a command goes to one that is no remote of the project.
- One yes can hold for the chat. It covers the commands that lose nothing, with the remotes of the project. A push and a switch to another branch ask each time, and so does every command that can lose something, that changes a branch or a remote which is there, that goes to an address which is no remote of the project, or that takes a file along that holds secrets or that `.gitignore` keeps out.
- A protected file stays out of git and as it is: `git add -A`, `git restore .` and `git clean` leave `.env` alone, and the result says so. Other files that hold secrets by their names, such as `prod.env`, `server.key` or a `.env` further down, are named on the card, also when a commit finds them staged already or takes its message from one.
- Omega starts no hook of your project. Where there is one, such as husky's `pre-commit`, the first card for git says that the project's own checks do not run here, and so does the result of every commit. Both name the command that runs them after the commit, such as `npx lint-staged --diff=HEAD~1`, when the hook file says it plainly: run it before you push. You decide: git works without them, and `2` holds for the chat as long as this sentence stays the same. A command stays refused, and the answer says why, when the repository's own settings name a program for it, when git-lfs has to send large files from its hook, and when a push goes to a folder of this computer, where git would start the hooks of the other repository. Run those in a terminal of your own.
- A line may mix git with other commands, as in `npm test && git commit -am "…"`. The words of its git commands have to stand there as they are. A line with a variable or a loop around them is refused, and the model is told to write them out.
- Isolated commands cannot see your ssh keys, your ssh agent and saved sign-ins. There `fetch` and `push` fail for a repository that asks who you are, and the result says so. Run them in a terminal of your own, or start Omega with `OMEGA_SHELL_CONFINEMENT=off`.

## Commands that ask each time

In every directory, each command of this list asks: it publishes something, deploys or deletes on another computer, sends a message, or deletes data outside the project.

| Program | Asks each time |
| --- | --- |
| `npm`, `pnpm`, `yarn`, `bun`, `cargo`, `gem`, `twine`, `uv`, `poetry` | `publish`, `unpublish`, `push`, `upload`, `yank` |
| `mvn`, `gradle`, `sbt`, `dotnet nuget`, `mix`, `pod` and other build tools | `deploy`, `release`, `publish`, `push`; not `gradle publishToMavenLocal` |
| `docker`, `podman` | `push`, `build --push`, `system prune`, `volume prune`, `volume rm`, `compose down -v`, changes on another Docker host |
| `psql`, `mysql`, `mongosh`, `redis-cli`, `dropdb` | `drop`, `truncate`, `flushall`, `flushdb`, on another host also `delete from` and `update` |
| `manage.py`, `rails`, `artisan`, `prisma`, `alembic`, `flyway`, `dbt` | what empties, resets or takes back a database, `manage.py migrate`, `prisma migrate deploy`, `dbt run` |
| `rclone`, `aws s3`, `gsutil` | `delete`, `purge`, `move`, and `copy` or `sync` into the store; not a copy from there |
| `aws`, `gcloud`, `az`, `doctl`, `hcloud`, `oci` | what creates, changes or deletes something, such as `delete`, `create`, `deploy`, `terminate-instances` |
| `stripe`, `twilio`, `mail`, `sendmail`, `mutt` | `create`, `update`, `delete`, `cancel`, a message to somebody |
| `gh` | `repo delete` and `archive`, `pr merge` and `close`, `workflow run`, `release create`, `upload`, `edit` and `delete`, `gist create`, a repository made public, `api` with `PUT` or `DELETE` |
| `terraform`, `tofu`, `kubectl`, `helm`, `pulumi` | `apply`, `destroy`, `import`, `delete`, `install`, `upgrade`, `uninstall`, `up` |
| `ansible-playbook`, `ansible` | every run but `--check`, `--syntax-check`, `--list-hosts` and `-m ping` |
| `vercel`, `netlify`, `fly`, `heroku`, `railway`, `wrangler`, `firebase`, `supabase` | a deploy to production, `destroy`, `db push` |

The card offers this one time only, and `/approve` does not cover it. An "always" that you saved earlier for exactly this line still counts; `/permissions` shows it and takes it back. Dry runs and commands that only read, such as `terraform plan`, do not ask. On macOS and Windows `kill`, `pkill` and `killall` ask as well, unless the line started that process itself. A program that Omega does not know asks when one of its first words says that it can act elsewhere, such as `acme deploy` or `acme users delete 5`.

Omega also reads the scripts that a line starts, from `package.json`, `composer.json`, `deno.json`, a Makefile, a justfile, a Taskfile or a shell file: `npm run deploy` asks when the script is `vercel --prod`, and `npm run db:reset` when it is `dropdb shop`. A script of that kind that is too large to read asks too. A script that starts containers with `docker compose` may stop them with `down -v`, and one may drop a database on this computer with `test` in its name: that does not ask, because tests do it every day. The list is not complete, and what a program does by itself, such as `node deploy.js`, Omega does not see. In full access, and where nobody can answer, these commands run as before.

## Commands and protected names

[The sandbox](sandbox-and-safety.md#the-sandbox) lists the protected paths.

A command in which a protected name only stands runs:

- one that leaves it out, such as `grep -rn TODO . --exclude-dir=.git` or `find . -name .git -prune -o -type f -print`
- one that lists names or tests one, such as `ls *`, `find . -name '.env*'` or `[ -f .env ]`
- one that prints it or searches for it, such as `echo .env >> .gitignore`, and a commit message, the text of a pull request, the name of a test or a comment

Leaving a path out never makes a command stricter: it is judged as the same command without that option. Where the output goes to a program that may open the names, as in `ls | xargs cat`, a protected one is refused as before.

Some commands ask first, and run without a question under full access:

- one that creates or changes a file under a name that is protected in any folder, such as `cp config packages/api/.ssh/config`
- one that has a program load such a file, such as `docker build --secret id=key,src=packages/api/.ssh/id .`: that program can read the file and may show its values

Name the file directly in these. A line that reaches it through a variable, a loop or `bash -c`, or with `install` or `rsync`, is refused. The `.env` at the root of the workspace stays refused in both, apart from `docker build --secret`.

Where commands run without a kernel sandbox, a line can ask too when a variable in it makes its program start or load something else that the line does not show. A program that runs your project's code anyway is not affected: `PATH=node_modules/.bin:$PATH eslint .` runs as before. With another folder of your project in front of `PATH`, any program asks. In a kernel sandbox these lines run without a question.

<details><summary>Source</summary>

What a command line is, and why some lines are asked about each time: `packages/cli/src/chat/yes-kinds.ts`, with the closed lists in `packages/cli/src/chat/command-families.ts` and `packages/cli/src/chat/looking-commands.ts`. The answers of a chat: `packages/cli/src/chat/session-tool-approvals.ts`. Edits: `packages/cli/src/chat/edit-yes.ts`. One file outside the folder: `packages/cli/src/chat/outside-file-yes.ts`. A command that writes one: `packages/cli/src/chat/refused-anyway.ts` and `packages/cli/src/chat/opened-files.ts`. Searches and pages: `packages/cli/src/chat/web-yes.ts` and `packages/cli/src/chat/card-facts.ts`. What Omega changes in a line that runs on an answer: `packages/cli/src/chat/changed-run.ts`. The rule store, its key and its fail-closed checks: `packages/cli/src/chat/approval-rules.ts:9-26`; how a script is written in it: `packages/cli/src/chat/kept-families.ts`. Git commands: tested in `packages/core/src/sandbox-git-work.test.ts`.

</details>
