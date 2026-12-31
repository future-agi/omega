---
"@omega/studio-ui": patch
---

Fixed: "If this chat is busy" in Run settings does what it says. With "Queue the new turn", "Cancel the running one" or "Cancel and delete the running one", Run stays beside Stop while a turn runs and sends the next one that way; the page refused it whatever was chosen. An agent whose input takes the chat's earlier messages is the exception: its next message still waits for the running turn's answer, and the page says so. A double click on Run sends once, and after a queued turn is stopped, Stop stays for the turn that still runs. The JSON box keeps its text and selection when the input just sent comes back from the server. The choice that holds the next turn back is called "Wait until it ends". A delay that is no whole number of seconds is named at its field; it was taken as no delay.
