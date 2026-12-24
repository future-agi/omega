---
"@omega/computer-use-provider": minor
---

Fixed: opening an app on a computer-use desktop no longer says it worked when nothing opened. The program is looked up first and watched for a short time after its start: a missing program and one that ends with an error are failures that name the program and the apps that can be opened, and an app that is slow, has no window or handed over to a running copy is reported as started with no window yet. A cancel or a stop during that time gives the desktop half a second more to answer; without an answer the call fails, because it is not known whether the app opened. While a viewer is open that takes up to about a second, or two on a slow desktop, and the call always fails.

Upgrade: `perform` with `open_app` or `open_url` now rejects with the reason `app_not_installed` or `app_start_failed` where it used to resolve although nothing had opened, and it takes up to 3 seconds when no window comes, or half of your own `commandTimeoutMs` or `timeoutMs` when that is shorter; the start itself gets 3 seconds more than that limit. A script that opens an app which may be missing can catch the error and go on. A `signal` that aborts during that time makes the call reject, although the app may have opened: give the signal at least those 3 seconds.
