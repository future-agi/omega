---
"@omega/cli": patch
---

Changed: with Qwen, `/model auto` and `--model auto` now send a question with a picture to `qwen3.7-plus` and no longer to `qwen3-vl-plus`, which Alibaba ends on 1 March 2027. Prices in USD per million tokens (input/output):

| Input tokens of the request | `qwen3-vl-plus`, before | `qwen3.7-plus`, now |
| --- | --- | --- |
| up to 32,000 | 0.20/1.60 | 0.40/1.60 |
| up to 128,000 | 0.30/2.40 | 0.40/1.60 |
| up to 256,000 | 0.60/4.80 | 0.40/1.60 |
| above | not possible | 1.20/4.80 |

So a short chat with a picture costs more per input token than before, up to twice as much. These are Alibaba's list prices for Singapore, the address that Omega calls. `qwen3.7-plus` thinks before it answers, and Alibaba bills that as output.

Upgrade: to stay on the older model until then, choose it yourself with `/model qwen3-vl-plus`.
