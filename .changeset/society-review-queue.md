---
"@omega/core": minor
"@omega/studio-protocol": minor
"@omega/studio": minor
"@omega/studio-ui": minor
"@omega/agent-server": minor
"@omega/cli": minor
---

Added: a society run with member copies can be reviewed member by member. When the card at the end of `omega society run --member-copies` is not approved, `omega society review` lists each member's result, failed first, then unverified, then verified, and accepts or rejects it; the Society screen of `omega dev` shows the same queue. `--accept-verified` and Studio's "Accept verified" take verified results only. An accepted result's files are applied in the version that member made, also when a rejected member wrote over them later. A version that builds on a rejected one never is, and a file that an undecided member also changed waits. A symbolic link that leads out of the workspace or into `.git` or `.omega` is never applied, nor is a name that some systems take for one of these; the queue says so, and nothing is written through a link. Hosts can use `createSocietyReviewRecorder`, `writeSocietyReview`, `listSocietyReviews` and `decideSocietyReview` from `@omega/core`. Studio adds `GET /studio/v1/society/reviews` and `POST /studio/v1/society/reviews/{reviewId}/decide`, the second open only to the configured society approvers.
