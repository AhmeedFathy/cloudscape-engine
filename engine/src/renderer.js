// three.js renderer for the sky canvas.
//
// Pipeline (every frame):
//   1. `scene` (rasterised world: terrain, stage, crowd ...) is drawn with `camera` into `sceneTarget`
//      (colour + DepthTexture). Skipped while the scene is empty.
//   2. A fullscreen pass (clouds.js) ray-marches the clouds only up to the per-pixel scene distance and
//      writes the final, graded sRGB image to the canvas: Lc + T * (scene | sky).
// The old draw(state, w, h) contract is kept, so the page code did not change.
import * as THREE from 'three';
import { createCloudPass } from './clouds.js';
import { createPost } from './post.js';
import { qualityTier, ablations } from './quality.js';
import { sunFor } from './camera.js';
import { sstep } from './util.js';
import { setCameraAngles } from './rotation.js';

export const NEAR = 0.008, FAR = 500; // PerspectiveCamera clip planes; the cloud pass linearises depth with the same numbers.

/** Returns null when WebGL2 is unavailable (the page then uses its 2D fallback art). */
export function createSkyRenderer(canvas, noise, opts = {}) {
  // Create the context ourselves so a missing WebGL2 is a quiet null instead of a console error from three.
  const gl = canvas.getContext('webgl2', { antialias: false, preserveDrawingBuffer: opts.preserve ?? !canvas.isConnected, powerPreference: 'high-performance' });
  if (!gl) return null;
  let renderer;
  try { renderer = new THREE.WebGLRenderer({ canvas, context: gl }); } catch (e) { console.warn('three.js renderer failed', e); return null; }
  renderer.setPixelRatio(1);
  // The cloud shader does its own tone mapping and gamma, so three.js must not touch the output.
  renderer.outputColorSpace = THREE.LinearSRGBColorSpace;
  renderer.toneMapping = THREE.NoToneMapping;

  const scene = new THREE.Scene();
  const beamScene = new THREE.Scene(); // additive light (beams, glows): drawn after the solid world, never hazed, added in the composite
  const camera = new THREE.PerspectiveCamera(50, 1, NEAR, FAR);
  camera.rotation.order = 'YXZ'; // == the old rotMat = Ry(yaw) * Rx(pitch) * Rz(roll)

  const tier = opts.quality || qualityTier();
  const abl = ablations();
  const pass = createCloudPass(noise, tier, abl);
  pass.uniforms.uNearFar.value.set(NEAR, FAR);
  const u = pass.uniforms;
  const post = createPost(tier === 'high' ? 5 : 3);
  // The bloom chain keeps the same glow radius as a fraction of the screen: one extra level per doubling of the output width over the old internal size (1400 px high tier, 700 px low).
  const bloomLevels = w => (tier === 'high' ? 5 : 3) + Math.min(2, Math.max(0, Math.round(Math.log2(w / (tier === 'high' ? 1400 : 700)))));

  // Solid-world targets: colour + shared depth; beams (additive light) in a second colour target that reuses the depth.
  const makeTargets = (w, h) => {
    const depth = new THREE.DepthTexture(w, h); // UnsignedIntType, NearestFilter
    const o = { type: THREE.HalfFloatType, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter, depthBuffer: true, depthTexture: depth, generateMipmaps: false };
    return { w, h, color: new THREE.WebGLRenderTarget(w, h, o), beam: new THREE.WebGLRenderTarget(w, h, o), depth,
      dispose() { depth.dispose(); this.color.dispose(); this.beam.dispose(); } };
  };
  let main = null, reflT = null, reflOut = null, lost = false;
  function ensureMain(w, h) {
    if (main && main.w === w && main.h === h) return;
    main && main.dispose(); main = makeTargets(w, h);
    u.uSceneColor.value = main.color.texture; u.uSceneDepth.value = main.depth; u.uBeamColor.value = main.beam.texture;
  }

  // --- planar water reflection (high tier, dive only): the world and the cloud ceiling seen from a camera mirrored in the water plane.
  // Half resolution; the cloud pass runs with a copy of the main uniforms that differ only in camera/targets.
  const ru = { ...u, uRes: { value: new THREE.Vector2() }, uCamPos: { value: new THREE.Vector3() }, uCamRot: { value: new THREE.Matrix3() }, uSceneColor: { value: null }, uSceneDepth: { value: null }, uBeamColor: { value: null } };
  const reflMat = new THREE.RawShaderMaterial({ glslVersion: THREE.GLSL3, vertexShader: pass.material.vertexShader, fragmentShader: pass.material.fragmentShader, uniforms: ru, depthTest: false, depthWrite: false });
  const rcam = new THREE.PerspectiveCamera(50, 1, NEAR, FAR);
  const fwd = new THREE.Vector3(), upv = new THREE.Vector3(), clipPlane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
  let water = null;
  function renderReflection(w, h) {
    const rw = Math.max(64, w >> 1), rh = Math.max(36, h >> 1);
    if (!reflT || reflT.w !== rw || reflT.h !== rh) {
      reflT && reflT.dispose(); reflOut && reflOut.dispose();
      reflT = makeTargets(rw, rh);
      reflOut = new THREE.WebGLRenderTarget(rw, rh, { type: THREE.HalfFloatType, minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter, depthBuffer: false, generateMipmaps: false });
      ru.uSceneColor.value = reflT.color.texture; ru.uSceneDepth.value = reflT.depth; ru.uBeamColor.value = reflT.beam.texture;
    }
    const wy = water.y;
    camera.getWorldDirection(fwd); upv.set(0, 1, 0).applyQuaternion(camera.quaternion);
    rcam.fov = camera.fov; rcam.aspect = camera.aspect; rcam.updateProjectionMatrix();
    rcam.position.set(camera.position.x, 2 * wy - camera.position.y, camera.position.z);
    rcam.up.set(upv.x, -upv.y, upv.z);
    rcam.lookAt(rcam.position.x + fwd.x, rcam.position.y - fwd.y, rcam.position.z + fwd.z);
    rcam.updateMatrixWorld(true);
    clipPlane.constant = -(wy + 0.0015); // keep only what is above the water
    renderer.clippingPlanes = [clipPlane];
    water.mesh.visible = false; water.lod && water.lod(0.5);
    renderer.setRenderTarget(reflT.color); renderer.setClearColor(0x000000, 0); renderer.clear(); renderer.render(scene, rcam);
    const beams = beamScene.children.some(c => c.visible);
    ru.uUseBeams.value = beams ? 1 : 0;
    if (beams) { renderer.setRenderTarget(reflT.beam); renderer.clear(true, false, false); renderer.autoClear = false; renderer.render(beamScene, rcam); renderer.autoClear = true; }
    renderer.clippingPlanes = []; water.mesh.visible = true; water.lod && water.lod(1);
    ru.uRes.value.set(rw, rh); ru.uCamPos.value.copy(rcam.position); ru.uCamRot.value.setFromMatrix4(rcam.matrixWorld);
    pass.mesh.material = reflMat; renderer.setRenderTarget(reflOut); renderer.render(pass.scene, pass.camera); pass.mesh.material = pass.material;
    water.uniforms.tRefl.value = reflOut.texture;
    water.uniforms.uReflVP.value.multiplyMatrices(rcam.projectionMatrix, rcam.matrixWorldInverse);
    water.uniforms.uReflAmt.value = 1 - sstep(-3.0, -1.9, camera.position.y);
  }

  canvas.addEventListener('webglcontextlost', () => { lost = true; });
  canvas.addEventListener('webglcontextrestored', () => { lost = false; main = null; reflT = null; });

  const api = {
    renderer, scene, beamScene, camera, pass,
    get lost() { return lost; },
    /** Orientation/lens from the page's camera object (degrees; vertical fov). */
    setCamera(s, w, h) {
      camera.position.set(s.x, s.y, s.z);
      setCameraAngles(camera, s.pitch, s.yaw, s.roll);
      camera.fov = s.fov; camera.aspect = w / h;
      camera.updateProjectionMatrix(); camera.updateMatrixWorld(true);
    },
    /** Draw one frame at output size w x h (the canvas backing store: native pixels). o.cs = cloud resolution as a fraction of the output (default 1),
     *  o.temporal = jittered march + accumulation (live frames; default off = one clean frame that does not depend on history, for tools),
     *  o.legacy = the old single-pass shader at output size (regression reference). */
    draw(s, w, h, o = {}) {
      if (lost) return;
      if (canvas.width !== w || canvas.height !== h) renderer.setSize(w, h, false);
      api.setCamera(s, w, h);
      const sun = sunFor(s.sunMix, s.sunDir);
      const si = s.sunI != null ? s.sunI : 1;
      u.uNight.value = s.night ?? 0; u.uGlow.value = s.glow ?? 0; u.uSlot.value = s.slot ?? 0; if (s.slotBeams) u.uSlotB.value.set(s.slotBeams[0], s.slotBeams[1], s.slotBeams[2]); else u.uSlotB.value.set(0, 0, 0); u.uRes.value.set(w, h); u.uTime.value = s.time;
      u.uCamPos.value.copy(camera.position); u.uCamRot.value.setFromMatrix4(camera.matrixWorld); u.uFov.value = s.fov;
      u.uSunDir.value.set(sun.dir[0], sun.dir[1], sun.dir[2]);
      u.uSunCol.value.set(sun.col[0] * si, sun.col[1] * si, sun.col[2] * si);
      u.uWorld.value = s.worldAmt || 0;
      u.uRays.value = s.rays != null ? s.rays : 1 - sstep(3, 8.5, s.time);
      u.uMix.value = s.sunMix;
      // Solid world -> colour + depth target (only when there is something to draw).
      const solid = scene.children.some(c => c.visible);
      u.uUseScene.value = solid ? 1 : 0;
      renderer.autoClear = true;
      if (solid) {
        ensureMain(w, h);
        const reflOn = tier === 'high' && water && (s.worldAmt || 0) > 0.01 && camera.position.y < -1.5;
        if (reflOn) renderReflection(w, h); else if (water) water.uniforms.uReflAmt.value = 0;
        renderer.setRenderTarget(main.color);
        renderer.setClearColor(0x000000, 0); renderer.clear();
        renderer.render(scene, camera);
        const beams = beamScene.children.some(c => c.visible);
        u.uUseBeams.value = beams ? 1 : 0;
        if (beams) {
          renderer.setRenderTarget(main.beam);
          renderer.setClearColor(0x000000, 0); renderer.clear(true, false, false); // colour only: keep the shared depth
          renderer.autoClear = false; renderer.render(beamScene, camera); renderer.autoClear = true;
        }
      }
      post.resize(w, h, bloomLevels(w));
      if (o.legacy) { renderer.setRenderTarget(post.hdr); renderer.render(pass.scene, pass.camera); }
      else { pass.render(renderer, w, h, Math.min(1, Math.max(0.2, o.cs ?? 1)), !!o.temporal); pass.composite(renderer, post.hdr); }
      // bloom (linear, before the tone map): a soft sun/cloud glow everywhere, stronger and lower-threshold under the clouds where the lights are
      const wa = s.worldAmt || 0;
      post.resolve(renderer, { bloom: abl.includes('bloom') ? 0 : s.bloom ?? (0.10 + 0.20 * wa), thr: 1.0 - 0.30 * wa, knee: 0.5, grade: s.grade ? 1 : 0, seed: (s.time * 37.7) % 64, aa: !abl.includes('fxaa') });
      renderer.autoClear = true;
    },
    tier,
    /** GPU bytes held by render targets right now: solid scene (colour + beams half float, depth 24), clouds chain, post chain, water reflection. */
    memory() {
      const m = main ? main.w * main.h * (8 + 8 + 4) : 0, r = reflT ? reflT.w * reflT.h * (8 + 8 + 4) + reflT.w * reflT.h * 8 : 0;
      return { scene: m, clouds: pass.bytes(), post: post.bytes(), reflection: r, total: m + pass.bytes() + post.bytes() + r, cloudRes: [pass.stats.cloudW, pass.stats.cloudH] };
    },
    /** Register the lake for planar reflection: { y, mesh, uniforms: { tRefl, uReflVP, uReflAmt } }. */
    setWater(wt) { water = wt; },
    dispose(loseContext) {
      pass.dispose(); post.dispose(); main && main.dispose(); reflT && reflT.dispose(); reflOut && reflOut.dispose();
      renderer.dispose(); if (loseContext) renderer.forceContextLoss();
    },
  };
  return api;
}
