---
"@omega/memory": patch
---

Fixed: An episode that `persistTrajectoryEpisode` keeps leads back to its trajectory also when the id of the trajectory, run, agent or receipt is a run of digits. Before, an id in the shape of a card, phone or social security number was stored masked, so `recallTrajectoryEpisodes` returned an id that no trajectory has, and an agent with such an id did not find its own episodes. An episode stored with a masked id stays as it is; keep its trajectory again to get one with the true id. The text of an episode, its tags and any key, email address or value you named as sensitive are scrubbed as before.
