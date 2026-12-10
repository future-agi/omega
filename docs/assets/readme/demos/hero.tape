# Omega README hero: a team of agents works a goal, your check rejects its first answer, the tree
# grows a helper team that is told why, and the answer is accepted only when your check passes.
#
# Reproduce from the repository root, after `pnpm install && pnpm build`:
#
#     vhs docs/assets/readme/demos/hero.tape
#
# What it records: examples/docs/readme/hero-demo.ts, a terminal view of the README flagship run
# (examples/docs/readme/incident-team.ts). Scripted models play the planner and the three members; the
# society tree, the role bidding, the handoffs, your check and the growth are the real runtime,
# drawn from its live event hook. Nothing leaves the machine and no API key is read.
# hero-demo.test.ts checks that this view tells the same story as the flagship's output block.
#
# The run itself takes milliseconds; the renderer's PACE delays are reading time for the recording.
# The first frame is what GitHub shows a reader who prefers reduced motion (it pauses animated images
# on frame 0), so the command runs hidden and the recording opens once the goal, the team, your check
# and the plan are on screen. HERO_HOLD_MS keeps the finished frame up past the end of the recording.

Output docs/assets/readme/hero.gif

Require node

Set Shell "bash"
Set FontFamily "JetBrainsMono Nerd Font"
Set FontSize 19
Set LineHeight 1.0
Set Width 1200
Set Height 680
Set Padding 28
Set WindowBar Colorful
Set WindowBarSize 36
Set BorderRadius 10
Set Framerate 24
Set TypingSpeed 0
Set CursorBlink false
Set WaitTimeout 30s
Set Theme { "name": "omega-hero", "background": "#0d1117", "foreground": "#e6edf3", "cursor": "#0d1117", "selection": "#264f78", "black": "#0d1117", "red": "#ff7b72", "green": "#3fb950", "yellow": "#d29922", "blue": "#58a6ff", "magenta": "#bc8cff", "cyan": "#39c5cf", "white": "#b1bac4", "brightBlack": "#8b949e", "brightRed": "#ffa198", "brightGreen": "#56d364", "brightYellow": "#e3b341", "brightBlue": "#79c0ff", "brightMagenta": "#d2a8ff", "brightCyan": "#56d4dd", "brightWhite": "#ffffff" }

Hide
Type "export PS1='' NODE_NO_WARNINGS=1 HERO_HOLD_MS=8000 && clear"
Enter
Type "node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/readme/hero-demo.ts"
Enter
Wait+Screen /plan: logs/
Show

Wait+Screen /ACCEPTED/
Sleep 5s
