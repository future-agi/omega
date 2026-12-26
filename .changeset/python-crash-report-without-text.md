---
"@omega/cli": patch
---

Security: a crash report of the Python client no longer holds the text of the error. It sent a shortened text from which known secrets were removed, and names of your own functions, files and classes could stand in it. It now sends the class of the error when it is one of Python's or of Omega's own, a known error code, and the lines of the client's own files; of your files it sends only how many there were. That also holds when you copied the client into your own package, unless a file of your own lies in the folder `omega_client` itself. `OMEGA_TELEMETRY=0` still turns everything off.
