// The photo crowd: AI-generated cut-out photographs of real-looking people (assets/photo-people, built by tools/build-photo-people.py),
// several photos per person taken from different angles (multi-view impostors), drawn as one instanced draw of upright cards.
//
//  * Every card is a full cylindrical billboard (it always faces the camera). Per frame the CPU computes each person's camera azimuth
//    (0 = camera directly behind them, 180 = in front, +90 = camera on their right) and picks the nearest photo (mirrored copies give the
//    opposite side) with 8 degrees of hysteresis; a change dissolves old -> new over 0.15 s with a screen-door dither (depth stays correct).
//  * Opaque pass: alpha >= THR writes colour AND depth (the cloud composite hazes and occludes people like any solid geometry). Blended
//    pass: the soft edge (alpha < THR), premultiplied, no depth write. Both passes pick the same photo for each pixel.
//  * People stand still by default (PEOPLE_MOTION = false); the sway / bob code is kept behind that constant.
// Units: 1 unit = 100 m. People face -Z (towards the stage) unless their own heading says otherwise.
import * as THREE from 'three';
import manifest from '../../assets/photo-people/manifest.json';
import atlasUrl from '../../assets/photo-people/atlas0.webp?url';
import atlasLowUrl from '../../assets/photo-people/atlas0-low.webp?url';
import { rng, clamp } from './util.js';
import { layoutCrowd } from './crowdlayout.js';

const M = 0.01;           // metres -> units
const THR = 0.72;         // opaque-pass alpha threshold; below it the blended pass draws the soft edge
export const PEOPLE_MOTION = false;
const DEG = 180 / Math.PI;

const VS = `
attribute vec4 aPlace, aQuad, aRA, aLA, aRB, aLB, aVar, aMot;
uniform vec3 uCamL; uniform float uWt, uMotion;
varying vec2 vLoc; varying vec4 vRA, vLA, vRB, vLB, vVar; varying vec3 vInfo;
void main(){
  vec2 s = position.xy;
  float lx = mix(aQuad.x, aQuad.z, s.x), ly = mix(aQuad.y, aQuad.w, s.y);   // local position: x across, y up from the floor, relative to the body axis
  vec2 loc = vec2(lx, ly);
  float lift = 0.0;
#ifdef PEOPLE_MOTION
  float t = uWt * uMotion, ph = aPlace.z;
  float roll = aVar.y * sin(6.2831853 * aMot.x * t + ph * 6.2831853);
  float bob = aVar.z * abs(sin(3.14159265 * aMot.y * t + ph * 6.2831853));
  float cr = cos(roll), sr = sin(roll);
  lx = loc.x * cr - loc.y * sr; ly = loc.x * sr + loc.y * cr; lift = bob;
#endif
  vec3 P = vec3(aPlace.x, 0.0, aPlace.y);
  vec2 dc = uCamL.xz - P.xz;
  float hd = length(dc);
  float elev = atan(max(uCamL.y - 0.0085, 0.0), max(hd, 1e-5));
  float tilt = clamp((elev - 0.44) * 0.95, 0.0, 1.0);             // lean back only when seen steeply from above (never at eye level)
  float yaw = atan(dc.x, dc.y);
  float z2 = -ly * sin(tilt), y2 = ly * cos(tilt);
  float cy = cos(yaw), sy = sin(yaw);
  vec3 L = P + vec3(lx * cy + z2 * sy, y2 + lift, -lx * sy + z2 * cy);
  vec4 wp = modelMatrix * vec4(L, 1.0);
  gl_Position = projectionMatrix * viewMatrix * wp;
  vLoc = loc; vRA = aRA; vLA = aLA; vRB = aRB; vLB = aLB; vVar = aVar;
  vInfo = vec3(aVar.x, P.z, s.y);
}`;
const FS = `
uniform sampler2D uAtlas; uniform float uExposure, uThr, uStageLight, uTop; uniform vec3 uTint;
varying vec2 vLoc; varying vec4 vRA, vLA, vRB, vLB, vVar; varying vec3 vInfo;
float ign(vec2 p){ return fract(52.9829189 * fract(dot(p, vec2(0.06711056, 0.00583715)))); }
void main(){
  vec2 sA = (vLoc - vLA.xy) / (vLA.zw - vLA.xy), sB = (vLoc - vLB.xy) / (vLB.zw - vLB.xy);
  vec2 uvA = mix(vRA.xy, vRA.zw, sA), uvB = mix(vRB.xy, vRB.zw, sB);
  vec2 dAx = dFdx(uvA), dAy = dFdy(uvA), dBx = dFdx(uvB), dBy = dFdy(uvB);
  bool useB = vVar.w > ign(gl_FragCoord.xy);                        // screen-door dither between the two photos
  vec2 s = useB ? sB : sA, uv = useB ? uvB : uvA, dx = useB ? dBx : dAx, dy = useB ? dBy : dAy;
  vec4 tx = vec4(0.0);
  if (s.x >= 0.0 && s.x <= 1.0 && s.y >= 0.0 && s.y <= 1.0) tx = textureGrad(uAtlas, uv, dx, dy);
  float a = tx.a;
#ifdef CARD_SOLID
  if (a < uThr) discard;
  a = 1.0;
#else
  if (a < 0.015 || a >= uThr) discard;
#endif
  vec3 c = tx.rgb * uTint * uExposure * vInfo.x;
  // the venue lights the front rows more: brighter toward the stage (root-local z 0 = the stage front), falling off to the back
  c *= mix(uStageLight, 0.80, smoothstep(0.02, 0.42, vInfo.y));
  // a touch of lavender-ice lift on the upper body (stage light from above / behind)
  c += vec3(0.020, 0.018, 0.045) * uTop * smoothstep(0.35, 1.0, vInfo.z) * dot(c, vec3(0.3, 0.5, 0.2)) * 2.0;
#ifdef CARD_SOLID
  gl_FragColor = vec4(c, 1.0);
#else
  gl_FragColor = vec4(c * a, a);                       // premultiplied
#endif
}`;

function mat(U, tex, blended) {
  const defines = blended ? {} : { CARD_SOLID: 1 };
  if (PEOPLE_MOTION) defines.PEOPLE_MOTION = 1;
  const m = new THREE.ShaderMaterial({
    vertexShader: VS, fragmentShader: FS, defines,
    uniforms: { uCamL: { value: new THREE.Vector3() }, uWt: U.uWt, uMotion: U.uMotion, uAtlas: tex.u, uExposure: tex.exposure, uThr: { value: THR },
      uStageLight: tex.stageLight, uTop: tex.top, uTint: tex.tint },
    side: THREE.DoubleSide, transparent: blended, depthWrite: !blended, depthTest: true,
  });
  if (blended) { m.blending = THREE.CustomBlending; m.blendSrc = THREE.OneFactor; m.blendDst = THREE.OneMinusSrcAlphaFactor; m.blendSrcAlpha = THREE.OneFactor; m.blendDstAlpha = THREE.OneMinusSrcAlphaFactor; }
  return m;
}

/** The set of photos of one person as the camera sees them: [{ az, mir, rect: uv rect (x,y,z,w; x > z when mirrored), loc: local rect in units/atlas-px }], sorted by azimuth. */
function viewSet(p) {
  const pxm = (p.views.find(v => v.k === 'back') || p.views[0]);
  const list = [];
  for (const v of p.views) {
    const hpx = v.baseline - v.headTop, kk = M * p.height_m / Math.max(1, hpx);       // units per atlas pixel so head-top-to-feet = the person's height
    const rect = [v.u0, 1 - v.v1, v.u1, 1 - v.v0];
    const loc = [-v.cx * kk, -(v.h - v.baseline) * kk + p.airborne_m * M, (v.w - v.cx) * kk, (v.h - (v.h - v.baseline)) * kk + p.airborne_m * M];
    const az = v.az > 180 ? v.az - 360 : v.az, a = Math.abs(az);
    list.push({ az: a === 180 ? 180 : az, mir: 0, rect, loc, sym: a === 0 || a === 180, kk });
    if (a !== 0 && a !== 180) {                                         // the mirror image shows the person from the other side
      list.push({ az: -az, mir: 1, rect: [rect[2], rect[1], rect[0], rect[3]], loc: [-loc[2], loc[1], -loc[0], loc[3]], sym: false, kk });
    }
  }
  list.sort((x, y) => x.az - y.az);
  return list;
}

/**
 * area: { x0, x1, z0, z1 } crowd rectangle, rects/circles: places no one may stand (root-local METRES, stage front at z = 0), rear: the far band.
 * Returns the crowd object used by event.js: { group, state, done, grade, count, setCrowd, update, colliders, ... }.
 */
export function createPhotoCrowd({ root, U, area, rects, circles, rear, renderer = null, tier = 'high', total = 400, extraCount = 40, seed = 91 }) {
  const group = new THREE.Group(); group.name = 'PhotoPeople'; root.add(group);
  const r = rng(seed + 7);
  const P = manifest.persons;
  // ---- who can stand where
  const sets = P.map(viewSet);
  const multi = P.map((p, i) => ({ p, i })).filter(({ p }) => p.cls === 'multi');
  const far = P.map((p, i) => ({ p, i })).filter(({ p }) => p.cls !== 'multi');
  const W = (p) => 1 - (p.n % 5 === 0 ? 0.2 : 0);
  // fallback while views are still missing: fewer than 5 multi-view people -> everybody joins the crowd (people with one photo then always show it)
  const crowdSrc = multi.length >= 5 ? multi : P.map((p, i) => ({ p, i }));
  const pool = { list: crowdSrc.map(({ p, i }) => ({ idx: i, radius: p.radius_m, w: W(p) })) };
  const farSrc = far.length ? far : crowdSrc;
  const extraPool = { list: farSrc.map(({ p, i }) => ({ idx: i, radius: p.radius_m, w: (p.airborne_m > 0.1 ? 0.5 : 1) })) };
  const lay = layoutCrowd({ pool, extraPool, area, rects, circles, total, extraCount, seed, rear });
  const crowdN = lay.crowd.length, extraN = lay.extras.length;
  const all = lay.crowd.concat(lay.extras), N = all.length;

  const st = { kind: 'photo', persons: P.length, multi: multi.length, farOnly: far.length, views: P.reduce((s, p) => s + p.views.length, 0), images: P.length,
    crowdTotal: crowdN, extraTotal: extraN, groups: lay.groups, visible: 0, nearTotal: crowdN, farTotal: extraN, nearReady: 0, farReady: 0,
    atlasMB: 0, gpuMB: 0, loadMs: 0, done: false, tier, clearArrival: 0 };

  // ---- instance attributes (static ones here; the view-dependent ones every frame in selectViews)
  const aPlace = new Float32Array(N * 4), aQuad = new Float32Array(N * 4), aRA = new Float32Array(N * 4), aLA = new Float32Array(N * 4),
    aRB = new Float32Array(N * 4), aLB = new Float32Array(N * 4), aVar = new Float32Array(N * 4), aMot = new Float32Array(N * 4);
  const sc = new Float32Array(N), bright = new Float32Array(N);
  all.forEach((e, n) => {
    sc[n] = 0.97 + r() * 0.06; bright[n] = 0.90 + r() * 0.20;
    aPlace.set([e.x * M, e.z * M, r(), 0], n * 4);
    aVar.set([bright[n], (1 + r()) * Math.PI / 180, r() < 0.25 ? (0.015 + r() * 0.02) * M : 0, 0], n * 4);
    aMot.set([0.2 + r() * 0.3, 0.9 + r() * 0.4, 0, 0], n * 4);
  });
  const geo = new THREE.PlaneGeometry(1, 1).translate(0.5, 0.5, 0);
  const ib = (a, name) => { const at = new THREE.InstancedBufferAttribute(a, 4); at.setUsage(THREE.DynamicDrawUsage); geo.setAttribute(name, at); return at; };
  const A = { place: ib(aPlace, 'aPlace'), quad: ib(aQuad, 'aQuad'), ra: ib(aRA, 'aRA'), la: ib(aLA, 'aLA'), rb: ib(aRB, 'aRB'), lb: ib(aLB, 'aLB'), v: ib(aVar, 'aVar'), mot: ib(aMot, 'aMot') };

  // ---- view selection (CPU, every frame the camera moved)
  const lastCam = new THREE.Vector3(1e9, 1e9, 1e9);
  let visCrowd = crowdN, visExtra = extraN;
  const fillView = (dstR, dstL, i4, v, scale) => {
    dstR[i4] = v.rect[0]; dstR[i4 + 1] = v.rect[1]; dstR[i4 + 2] = v.rect[2]; dstR[i4 + 3] = v.rect[3];
    dstL[i4] = v.loc[0] * scale; dstL[i4 + 1] = v.loc[1] * scale; dstL[i4 + 2] = v.loc[2] * scale; dstL[i4 + 3] = v.loc[3] * scale;
  };
  let solo = -1;
  // Hard view choice + a short temporal dissolve (no angle-based blending, so a person is never two half-transparent photos at once):
  // every instance keeps its current photo; when another photo is clearly nearer (HYS degrees of hysteresis) it dissolves old -> new over
  // DISSOLVE_MS, dithered in the opaque pass (so depth stays right), then only the new photo is drawn.
  // live = false (tools / seek / captures): the choice is a pure function of the camera pose, nothing dissolves.
  const HYS = 8, DISSOLVE_MS = 150;
  const curV = new Int16Array(N).fill(-1), oldV = new Int16Array(N).fill(-1), dis0 = new Float32Array(N);
  let live = true, dissolving = 0;
  const angd = (a, b) => { let d = Math.abs(a - b) % 360; return d > 180 ? 360 - d : d; };
  /** the photo of person n (index into its view set) for camera azimuth phi; updates the instance's state; returns the dissolve mix (0 = old only) */
  function choose(n, set, phi, now) {
    let best = 0, bd = 1e9;
    for (let j = 0; j < set.length; j++) { const d = angd(phi, set[j].az); if (d < bd) { bd = d; best = j; } }
    if (curV[n] < 0 || !live) { curV[n] = oldV[n] = best; return 0; }
    if (best !== curV[n] && bd + HYS < angd(phi, set[curV[n]].az)) {
      const m0 = oldV[n] !== curV[n] ? Math.min(1, (now - dis0[n]) / DISSOLVE_MS) : 1;   // mid-dissolve: start from whichever photo dominates
      oldV[n] = m0 > 0.5 ? curV[n] : oldV[n]; curV[n] = best; dis0[n] = now;
    }
    if (oldV[n] === curV[n]) return 0;
    const m = (now - dis0[n]) / DISSOLVE_MS;
    if (m >= 1) { oldV[n] = curV[n]; return 0; }
    dissolving++; return Math.max(0.001, m);
  }
  function phiOf(e, cx, cz) {
    // camera azimuth around the person: 0 = behind them, +90 = on their right, 180 = in front (heading yaw: 0 faces -z)
    const dx = cx / M - e.x, dz = cz / M - e.z, d = Math.hypot(dx, dz) || 1;
    const sy = Math.sin(e.yaw), cy = Math.cos(e.yaw);                      // facing f = (sin, -cos), right = (cos, sin)
    const cf = (dx * sy - dz * cy) / d, cr = (dx * cy + dz * sy) / d;
    const phi = Math.atan2(cr, -cf) * DEG;                                 // (-180, 180]
    return e.mirror ? -phi : phi;                                          // a mirrored person: their right is our left
  }
  function selectViews(cam) {
    if (!dissolving && Math.abs(cam.x - lastCam.x) + Math.abs(cam.z - lastCam.z) < 1e-7 && st.selected) return;
    lastCam.copy(cam); st.selected = 1; dissolving = 0;
    const now = performance.now();
    const n1 = visCrowd, n2 = visExtra;
    for (let q = 0; q < n1 + n2; q++) {
      const n = q < n1 ? q : crowdN + (q - n1), e = all[n], set = sets[e.pi], i4 = n * 4, scl = sc[n];
      let ia = 0, ib2 = 0, mix = 0;
      if (set.length > 1) { mix = choose(n, set, phiOf(e, cam.x, cam.z), now); ia = oldV[n]; ib2 = curV[n]; }
      fillView(aRA, aLA, i4, set[ia], scl);
      fillView(aRB, aLB, i4, set[ib2], scl);
      // a mirrored person (looked up at the negated azimuth above) shows every chosen photo flipped
      if (e.mirror) for (const [R, L] of [[aRA, aLA], [aRB, aLB]]) { const t = R[i4]; R[i4] = R[i4 + 2]; R[i4 + 2] = t; const l0 = L[i4]; L[i4] = -L[i4 + 2]; L[i4 + 2] = -l0; }
      aQuad[i4] = Math.min(aLA[i4], aLB[i4]); aQuad[i4 + 1] = Math.min(aLA[i4 + 1], aLB[i4 + 1]);
      aQuad[i4 + 2] = Math.max(aLA[i4 + 2], aLB[i4 + 2]); aQuad[i4 + 3] = Math.max(aLA[i4 + 3], aLB[i4 + 3]);
      aVar[i4 + 3] = mix;
      if (solo >= 0 && n !== solo) aQuad[i4] = aQuad[i4 + 1] = aQuad[i4 + 2] = aQuad[i4 + 3] = 0;
    }
    A.quad.needsUpdate = A.ra.needsUpdate = A.la.needsUpdate = A.rb.needsUpdate = A.lb.needsUpdate = A.v.needsUpdate = true;
  }

  // ---- grade (tunable live through cloudscapeWorld().crowd.grade)
  const empty = new THREE.DataTexture(new Uint8Array([0, 0, 0, 0]), 1, 1); empty.needsUpdate = true;
  const grade = { u: { value: empty }, exposure: { value: 0.80 }, stageLight: { value: 1.2 }, top: { value: 1.0 }, tint: { value: new THREE.Vector3(0.97, 0.94, 1.08) } };
  const mOpaque = mat(U, grade, false), mBlend = mat(U, grade, true);
  const imO = new THREE.InstancedMesh(geo, mOpaque, N), imB = new THREE.InstancedMesh(geo, mBlend, N);
  const camL = new THREE.Vector3();
  for (const im of [imO, imB]) {
    im.frustumCulled = false; im.instanceMatrix.needsUpdate = false;
    im.onBeforeRender = (_r, _s, camera) => {
      camL.copy(camera.position); group.worldToLocal(camL);
      im.material.uniforms.uCamL.value.copy(camL);
      // the CPU view selection follows the visitor's camera; mirrored (reflection) cameras share its x / z so they reuse it
      selectViews(camL);
    };
  }
  imB.renderOrder = 3;
  group.add(imO, imB);

  // ---- contact shadows: a soft dark ellipse under every pair of feet
  const blobMat = new THREE.ShaderMaterial({
    transparent: true, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2,
    vertexShader: 'varying vec2 vP; void main(){ vP = position.xy * 2.0; gl_Position = projectionMatrix * modelViewMatrix * instanceMatrix * vec4(position, 1.0); }',
    fragmentShader: 'varying vec2 vP; void main(){ float r = length(vP); gl_FragColor = vec4(0.0, 0.0, 0.0, 0.66 * exp(-r * r * 3.0) * (1.0 - smoothstep(0.8, 1.0, r))); }',
  });
  const blobs = new THREE.InstancedMesh(new THREE.PlaneGeometry(1, 1).rotateX(-Math.PI / 2), blobMat, N); blobs.frustumCulled = false; blobs.renderOrder = 2;
  const m4 = new THREE.Matrix4(), q = new THREE.Quaternion(), v3 = new THREE.Vector3(), s3 = new THREE.Vector3();
  all.forEach((e, n) => { s3.set(Math.max(0.005, e.r * M * 2.7), 1, e.r * M * 1.5); m4.compose(v3.set(e.x * M, 0.00012, e.z * M + 0.0004), q.identity(), s3); blobs.setMatrixAt(n, m4); });
  blobs.instanceMatrix.needsUpdate = true; group.add(blobs);

  // ---- the atlas (decoded without premultiplication so the bled edge colours survive); the low tier loads the half-resolution page
  const t0 = performance.now();
  const b64 = s => { const bin = atob(s), n = bin.length, a = new Uint8Array(n); for (let i = 0; i < n; i++) a[i] = bin.charCodeAt(i); return a; };
  const url = tier === 'low' ? atlasLowUrl : atlasUrl;
  const done = (async () => {
    const bytes = b64(url.slice(url.indexOf(',') + 1)); st.atlasMB = +(bytes.length / 1048576).toFixed(2);
    const bmp = await createImageBitmap(new Blob([bytes], { type: 'image/webp' }), { premultiplyAlpha: 'none', colorSpaceConversion: 'none', imageOrientation: 'flipY' });
    st.gpuMB = +(bmp.width * bmp.height * 4 * 4 / 3 / 1048576).toFixed(1); st.atlasPx = [bmp.width, bmp.height];
    const tex = new THREE.Texture(bmp); tex.colorSpace = THREE.SRGBColorSpace; tex.flipY = false; tex.generateMipmaps = true;
    tex.minFilter = THREE.LinearMipmapLinearFilter; tex.magFilter = THREE.LinearFilter; tex.anisotropy = renderer ? Math.min(4, renderer.capabilities.getMaxAnisotropy()) : 2; tex.needsUpdate = true;
    if (renderer && renderer.initTexture) renderer.initTexture(tex);
    grade.u.value = tex;
    st.nearReady = st.nearTotal; st.farReady = st.farTotal; st.loadMs = performance.now() - t0; st.done = true;
  })().catch(e => { st.error = String(e && e.stack || e); console.warn('photo people failed', e); });

  let want = total, fullCount = 0;
  function apply() {
    visCrowd = Math.min(crowdN, want); visExtra = Math.round(extraN * (visCrowd / Math.max(1, crowdN)));
    // draw order: the crowd first (instances 0..crowdN-1), the rear band after it; the instance count covers both ranges
    const n = visExtra ? crowdN + visExtra : visCrowd;
    fullCount = n; imO.count = imB.count = blobs.count = n; st.visible = visCrowd; st.selected = 0; lastCam.set(1e9, 1e9, 1e9);
    // a thinned crowd leaves the instances between visCrowd and crowdN drawn too (a count is a prefix): hide them by collapsing their quad
    for (let q = visCrowd; q < crowdN && q < n; q++) { aQuad.fill(0, q * 4, q * 4 + 4); }
    A.quad.needsUpdate = true;
    if (api.onCount) api.onCount(visCrowd);
  }
  const api = {
    group, state: st, done, grade,
    ready: () => st.done,
    count: () => visCrowd,
    /** Everybody who can be bumped into, in generation order: Float32Arrays of root-local x, z, radius in METRES (the rear band is out of reach). */
    colliders() { return { x: Float32Array.from(lay.crowd, e => e.x), z: Float32Array.from(lay.crowd, e => e.z), r: Float32Array.from(lay.crowd, e => e.r), n: crowdN }; },
    people: all, crowdN,
    /** the multi-view person ids and where they stand (tools: orbit one person) */
    find(id) { const pi = P.findIndex(p => p.id === id); return all.map((e, n) => ({ e, n })).filter(o => o.e.pi === pi && !o.e.extra && o.n < visCrowd).map(o => ({ x: o.e.x, z: o.e.z, yaw: o.e.yaw, n: o.n })); },
    setCrowd(n) { want = n; apply(); },
    // the water's reflection pass draws a thinned crowd (a prefix of the generation order); nothing but the draw count changes, so restoring it is free
    setLod(f) { const n = f < 1 ? Math.max(1, Math.round(visCrowd * f)) : fullCount; imO.count = imB.count = blobs.count = n; },
    triangles: () => (imO.count) * 4,
    update() {},
    /** tools / debugging: the per-instance attributes of person n as last uploaded */
    inspect(n) { const g = a => Array.from(a.slice(n * 4, n * 4 + 4)).map(v => +v.toFixed(5)); return { person: P[all[n].pi].id, mirror: all[n].mirror, place: g(aPlace), quad: g(aQuad), ra: g(aRA), la: g(aLA), rb: g(aRB), lb: g(aLB), v: g(aVar) }; },
    solo(n) { solo = n; st.selected = 0; },
    /** live = true: the view choice has hysteresis and dissolves over 0.15 s; false: a pure function of the camera pose (tools, seek, captures) */
    setLive(b) { live = !!b; st.selected = 0; lastCam.set(1e9, 1e9, 1e9); curV.fill(-1); oldV.fill(-1); },
    isLive: () => live,
    /** test hook: put a synthetic camera at azimuth phi (degrees) around person n and return the chosen photo's azimuth (and its dissolve state) */
    probe(n, phi, now = performance.now()) {
      const e = all[n], set = sets[e.pi]; if (set.length < 2) return null;
      const p = e.mirror ? -phi : phi, cf = -Math.cos(p / DEG), cr = Math.sin(p / DEG), sy = Math.sin(e.yaw), cy = Math.cos(e.yaw);
      const dx = (cf * sy + cr * cy) * 300, dz = (-cf * cy + cr * sy) * 300;
      const m = choose(n, set, phiOf(e, (e.x + dx) * M, (e.z + dz) * M), now);
      return { az: set[curV[n]].az, old: set[oldV[n]].az, mix: m, phi: phiOf(e, (e.x + dx) * M, (e.z + dz) * M) };
    },
    onCount: null,
  };
  apply();
  return api;
}
