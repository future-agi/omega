---
"@omega/studio": patch
"@omega/studio-ui": patch
---

Fixed: running tests in Omega Studio.

- One test that waited for a person held up every test behind it. Now it gives its place back: the others run, each waiting test is scored after its answer, and **Stop this test run** ends all of them. The page says how many wait for you.
- The list of test runs and **Compare with** say when each one started, and **Compare with** gives its mean score. Before, runs of the same tests had one name and nothing to tell them apart.
- The list follows a test run while the window stays open. It kept saying "0 of 9" after the end.
- A comparison says first how many tests got worse. It no longer calls the change "within noise" when a test got worse.
- A test with a split can be read and edited in a window narrower than 900 px, and long tests wrap when the window is opened from the link that shows how far the tests are.
- A saved check with a misspelled, wrong or missing setting is refused when you save it, with the settings its kind takes. A version saved before is still listed. When it is used, the refusal names the check.
