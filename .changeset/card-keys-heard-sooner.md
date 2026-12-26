---
"@omega/cli": patch
---

Fixed: an approval card hears you. Tapping a number no longer starts the wait anew; the same number works on the next card right away. Until now, who pressed `1` or `2` again because nothing happened yet was not heard as long as they went on. And the key that answered the card before waited 0.8 seconds on each later one. Now it counts after 0.3 seconds, as every key does, unless the next card comes within a second behind your answer. On a card for something that cannot be taken back, such as a delete, it still waits 0.8 seconds, and a number in a message that you are typing stays text there until you pause. Who goes on tapping is heard on the first card; the next one says to wait a moment and press once.

With an unsent message in the box, `1` and Enter went into that message and the card stayed open without a word. Now the first Enter does not answer: the card says "Enter again: yes, this one time", and the second one answers. If you write on instead, the digit goes into your message. With an empty box, a digit and Enter answer at once, as before.
