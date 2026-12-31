---
"@omega/agent-server": patch
---

Fixed: the summary view of a swarm's board stays less than two seconds behind a swarm that settles members faster than the 20 frames a second a viewer is sent. Up to 128 frames could wait for a viewer, which is more than six seconds at that pace; now the viewer gets a fresh snapshot when events keep arriving while the oldest waiting frame is more than a second and a half old. A short burst still arrives frame by frame.
