# Cloudscape engine

A real-time 3D event website. One continuous scroll flies from above the clouds, through a canyon in the cloud deck, and down into a party world, where the visitor lands in the crowd and can walk around freely.

**Live:** [cloudscape-creates.com](https://cloudscape-creates.com)

Built for Cloudscape (client project) by [Ahmed Fathy Hussien](https://github.com/AhmeedFathy), directing AI coding agents (Claude Code and Codex) and reviewing every change. This repository is a public copy of the engine, the site shell, the Blender build scripts and the test harness. Deployment settings and project planning stay in the private working repository.

## Live site

<p align="center">
  <img src="media/cloudscape-clouds.gif" alt="Flying through the clouds to the portal" width="49%">
  <img src="media/cloudscape-party.gif" alt="Descending into the Cloud 001 party" width="49%">
</p>

| | |
|---|---|
| ![Hero](media/hero.jpg) | ![Clouds](media/clouds.jpg) |
| ![Descent](media/descent.jpg) | ![Party](media/party.jpg) |

Live: https://cloudscape-creates.com/

## What's interesting here

- **Custom rendering pipeline on three.js.** Volumetric clouds are ray-marched in a fullscreen pass from 3D noise (value fbm plus Worley) and composited against the scene's depth buffer, so clouds wrap around the stage and the people instead of being painted on top. HDR bloom runs in linear light before ACES tone mapping, followed by grain and dithering.
- **A party world from Blender, built by script.** `tools/build-event-world.py` generates the venue (truss stage, sails, light towers, lake) in Blender and exports glTF. The engine adds instanced light beams, stage lights and dark water.
- **A walkable crowd.** People are AI-generated photo cut-outs shot from several angles (multi-view impostors), all drawn in one instanced draw call. Each person shows the photo nearest to the camera angle, with 8° of hysteresis and a 0.15 s dither dissolve between views. The visitor walks among them with circle collisions.
- **Runs on real devices.** Phones and low-core machines get a lighter quality tier automatically (`?quality=low|high` overrides it). Every animation is a pure function of world time, so any frame can be reproduced by seeking.
- **Ships like a product.** In the working repository every commit builds once; headless Chrome (software WebGL) scrolls the whole journey on desktop, mobile and fallback in parallel; `main` deploys to staging on Cloudflare Workers; going live is a manual step that only accepts a commit whose checks passed and verifies the served build. This copy keeps the build and the scroll checks (`.github/workflows/ci.yml`).

## How it was built

The work ran as a small team of AI agents with one human owner:

- **Claude Opus** plans each step and says what the approach is before code is written, then reviews the result.
- **Claude Sonnet** builds.
- **Codex** gets the big decisions too: both agents write a plan, argue it out, and only the agreed version is built.
- A shared handoff file, which both agents read and update after every verified step, lets either one pick the work up mid-task.

## Layout

| Path | What it is |
| --- | --- |
| `engine/src/clouds.js` | Noise, cloud ray-march and composite shaders |
| `engine/src/renderer.js` | WebGL renderer, depth target, frame composition |
| `engine/src/post.js` | Bloom, tone mapping, grain |
| `engine/src/camera.js` | The scroll-driven camera route and the dive |
| `engine/src/event.js` | The 3D party world, beams, lights, water |
| `engine/src/photocrowd.js` | Multi-view photo crowd in one instanced draw |
| `engine/src/walk.js` | Free walking with collisions |
| `engine/src/quality.js` | Device quality tiers |
| `site/` | Astro site shell |
| `tools/build-event-world.py` | Builds the party world in Blender and exports glTF |
| `tools/build-photo-people.py` | Turns the crowd cut-outs into texture atlases |
| `tools/check-scroll.cjs` | Headless-Chrome check of the whole scroll journey |

## Run it

Needs Node 22 or later.

```bash
npm ci
cd engine
npm run dev          # local dev server
npm run build:demo   # single offline file: ../Cloudscape-Engine.html
```

Scroll checks (needs Chrome or Chromium):

```bash
CLOUDSCAPE_FILE=Cloudscape-Engine.html node tools/check-scroll.cjs
```

## Credits

three.js (MIT). The working repository also has an optional 3D-crowd build (`CROWD3D=1`) using the Microsoft Rocketbox Avatar Library (MIT); those files are not in this copy, and the default build does not use them. See `engine/THIRD-PARTY-NOTICES.md`.

## Licence

Copyright © 2026 Cloudscape. All rights reserved. Not licensed for reuse.
