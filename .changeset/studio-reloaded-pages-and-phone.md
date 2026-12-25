---
"@omega/studio": patch
"@omega/studio-ui": patch
---

Fixed: a Studio page opened or reloaded on Runs, on Projects or on one project shows that page. It stayed on "Still loading Studio…" until you went to Home by hand, because only Home and an agent's page took the loading screen away.

**Stop** stops a run in Studio when you press it. While a step ran, the page held six open streams, three of them the same stream of the same run, and a browser opens no more than six connections to one server: the stop, like any other request, was sent only after the run had ended by itself. The parts of a page that follow a run now read one stream of it; only while a reloaded page still loads a long run do they read a second one, so the running step's text moves on meanwhile.

Studio's server no longer cuts the stream of a longer run while it sends the run's stored events. A few thousand streamed pieces of text were enough: the stored events filled the 1 MB a slow reader may leave unread, the server closed the stream, and the page or the client asked for the same events again and was cut again. The limit now counts only what is sent after the stored events.

Home's **Show chats** opens the agent's list on the first click. The first click after a page load only showed a closed list, and it took a second one.

On a phone:

- The header names the agent. The Help button had taken the room of the breadcrumb, so an agent called "Router" was cut to "R…" and, at 360 px, the ☰ menu lay over its name (there a name can still be shortened, but nothing covers it). Below 600 px Help is now an item of the ☰ menu; from 600 px the button stays in the header as before.
- An approval card in a low window (a small phone, or with the keyboard open) scrolls as one. Its head and its buttons were taller than the card's view together, so the call's arguments and **Edit arguments** could not be reached.
- An earlier turn's **Why?** is visible without a hover, Home's **Open newest chat** and a map card's **Show all** are 44 px targets, and picking the chat that is already shown puts keyboard focus back in it.

The empty pause ring on the map's cards has the 3:1 contrast against the map and the card that a control needs, in the light and the dark theme (it was about 2.5:1). In a step's state an empty list or object is one plain line instead of a fold with nothing in it, and Home's **Dismiss** has the look of Studio's other link buttons.
