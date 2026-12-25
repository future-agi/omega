---
"@omega/cli": patch
---

Fixed: the keys on an approval card always answer. One letter, a digit pressed too early or two quick presses switched `1`, `2`, `3` and Enter off for as long as the card stood, and the card did not say so.

- `1`, `2`, `3` and Esc answer whenever they stand on the card. A key that comes before the card could be read is not used, and the card says so.
- `yes` or `no` and Enter answers too. For `yes, please` or `sure` the card asks for `1` or Esc. Any other sentence is a no that Omega reads at once, so you can write what it should do instead. What you type stands on the card.
- Enter on a "no" that the card had marked can be taken back: press `1` within four seconds.
- The key that answered one card answers the next one only after 0.8 seconds, so nobody allows a second command unread.
- The card marks a key at once and says what it does; another key takes it back.
- Enter alone is a yes only for a file edit inside the folder, which `/undo` takes back. Every other card opens on no, so Enter alone never runs `terraform destroy`.
- A key pressed while Omega stood still counts. Pasted text, a key that is held down and a message you were typing when the card came answer nothing.
- The number pad works in iTerm2 and Alacritty, on the card and everywhere else.
- The folder question takes `1`, `2`, `yes` and `no`. The question before signing out takes `1`, or `yes` and Enter; `y` alone no longer signs out.
- The line chat (`--no-tui`) takes `yes`, `no` and `1` as well (its folder question still wants the word `trust`), and a sentence typed at its question is no longer lost.
