# Third-party notices

## Microsoft Rocketbox Avatar Library (MIT) - only in builds made with `CROWD3D=1`

The default build (`npm run build:demo`) does NOT contain Rocketbox: its crowd is the photo crowd (AI-generated cut-outs, `assets/photo-people/`), so no
notice is embedded. A build made with `CROWD3D=1` (written to `engine/dist/Cloudscape-Engine-3dcrowd.html`, never over the demo) bundles it and appends the
notice below to the HTML. The 3D crowd uses 10 avatars and 16 motion-capture animations from the Microsoft Rocketbox Avatar Library
(https://github.com/microsoft/Microsoft-Rocketbox), Copyright (c) 2020 Microsoft, released under the MIT License.
The source files are in `assets/rocketbox/` (read-only); `tools/build-people.py` converts them to `assets/3d/people/*.glb`
(rebuilt rig, decimated LODs, resized WebP textures, trimmed loops). The full licence text is in `assets/rocketbox/LICENSE.md`
and is embedded verbatim as an HTML comment at the end of `Cloudscape-Engine.html` by `engine/scripts/copy-demo.mjs`
("Contains 3D people from Microsoft Rocketbox Avatar Library").

## three.js (MIT)

three 0.187.0 and its examples (GLTFLoader, SkeletonUtils, BufferGeometryUtils), bundled into the build.

## This public copy

The Rocketbox source files and `assets/3d/people/` are not included here, so a `CROWD3D=1` build is not possible from this repository.
