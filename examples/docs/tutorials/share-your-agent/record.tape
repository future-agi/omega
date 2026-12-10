# Record the translation team's run as a GIF, with no API key. Install VHS, then run this from
# the repository root:
#
#     vhs examples/docs/tutorials/share-your-agent/record.tape
#
# Scripted models play the agents; the runtime and your check are real.

Output translation-team.gif

Require node

Set Shell "bash"
Set FontSize 16
Set Width 1200
Set Height 480
Set Padding 24
Set Theme "Catppuccin Mocha"
Set TypingSpeed 30ms

Hide
Type "export PS1='$ ' NODE_NO_WARNINGS=1 OMEGA_NO_UPDATE_CHECK=1 && clear"
Enter
Show

Type "node --import tsx examples/docs/tutorials/share-your-agent/06-record.ts --pace 700"
Sleep 300ms
Enter
Sleep 6s
