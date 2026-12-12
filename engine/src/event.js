// The Cloudscape event as real 3D (E4): the glTF world built by tools/build-event-world.py, plus everything the engine adds:
// an instanced crowd, soft additive light beams, stage lights, dark water. Used by the dive (main.js).
//
// Units: 1 unit = 100 m. The glb root `CloudscapeEvent` sits at world (2, -6, -62); the stage faces +z (towards the visitor),
// people face -z (towards the stage). Everything animated is a pure function of the world time `wt` (seconds), so a seeked
// frame is reproducible.
import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import glbV1 from '../../assets/3d/cloudscape-event-v1.glb?url';
import { toCreasedNormals } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { rng, clamp } from './util.js';
import { createPhotoCrowd } from './photocrowd.js';
import { createWalker } from './walk.js';

// default: AI photo cut-outs (photocrowd.js). The Rocketbox 3D people (people.js, `?crowd=3d`) are only in builds made with CROWD3D=1 (see vite.config.js).
/* global __CROWD3D__ */
const CROWD_3D = __CROWD3D__ && (() => { try { return new URLSearchParams(location.search).get('crowd') === '3d'; } catch { return false; } })();

const glbUrl = glbV1; // the v0 blockout was removed from the bundle (people replaced its stylised crowd)

export const EVENT_ROOT = new THREE.Vector3(2, -6, -62);
export const CLOUD_BASE = -1.6;

const b64 = s => { const bin = atob(s), n = bin.length, a = new Uint8Array(n); for (let i = 0; i < n; i++) a[i] = bin.charCodeAt(i); return a.buffer; };
const lin = hex => new THREE.Color(hex); // sRGB hex -> working (linear) colour

/* ---------------------------------------------------------------- ground detail (procedural, no texture, no tiling) */
const GROUND_VERT_HEAD = 'varying vec3 vWp;\n';
const GROUND_FRAG_HEAD = `
uniform vec3 uRoot; uniform float uWt; varying vec3 vWp;
float gh(vec2 p){ return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
float gn(vec2 p){ vec2 i = floor(p), f = fract(p); f = f * f * (3. - 2. * f);
  return mix(mix(gh(i), gh(i + vec2(1, 0)), f.x), mix(gh(i + vec2(0, 1)), gh(i + vec2(1, 1)), f.x), f.y); }
mat2 gr = mat2(.8, -.6, .6, .8);
`;
function groundDetail(mat, U) {
  mat.onBeforeCompile = sh => {
    sh.uniforms.uRoot = { value: EVENT_ROOT }; sh.uniforms.uWt = U.uWt;
    sh.vertexShader = GROUND_VERT_HEAD + sh.vertexShader.replace('#include <begin_vertex>', '#include <begin_vertex>\n vWp = (modelMatrix * vec4(transformed, 1.0)).xyz;');
    sh.fragmentShader = GROUND_FRAG_HEAD + sh.fragmentShader
      .replace('#include <color_fragment>', `#include <color_fragment>
        vec2 gp = vWp.xz - uRoot.xz;                       // root-local, 1 unit = 100 m
        float fw = length(fwidth(gp));
        // two scales of grass-like noise (patches ~10 m, tufts ~0.7 m), rotated and warped so nothing repeats; each fades out before it aliases
        float aP = 1.0 - smoothstep(0.15, 0.6, fw * 70.0), aT = 1.0 - smoothstep(0.15, 0.6, fw * 900.0);
        vec2 w1 = gp + (vec2(gn(gp * 9.0), gn(gp * 9.0 + 17.0)) - 0.5) * 0.08;
        float pat = mix(0.5, gn(gr * w1 * 22.0) * 0.6 + gn(gr * gr * w1 * 61.0) * 0.4, aP);
        float tuft = mix(0.5, gn(gr * gp * 880.0) * 0.55 + gn(gr * gr * gp * 2100.0) * 0.45, aT);
        vec3 gA = vec3(0.86, 0.94, 0.86), gB = vec3(1.08, 1.10, 0.94);
        diffuseColor.rgb *= mix(gA, gB, pat) * (0.78 + 0.44 * tuft); // multiplies the painted COLOR_0
`)
      .replace('#include <roughnessmap_fragment>', `#include <roughnessmap_fragment>
        roughnessFactor = clamp(0.95 * (0.86 + 0.28 * tuft), 0.5, 1.0);`)
  };
}

/** Crowd positions in root space (CrowdArea extras: width/depth/aisle/min_spacing/exclude): denser toward the stage, a ragged aisle along
 *  x = 0 (per-row random inset 0..0.008 on each side, never closer than 0.010 to the walk line), none inside the exclude rects. */
function crowdSpots(area, max, seed) {
  const r = rng(seed), out = [], minD = area.minSpacing, minD2 = minD * minD, cell = minD;
  const w = area.width, d = area.depth, cx = area.cx, cz = area.cz, aisle = area.aisle;
  const grid = new Map(), key = (i, j) => i * 4096 + j;
  const rowInset = new Map(), inset = (row, side) => { const k = row * 2 + side; if (!rowInset.has(k)) rowInset.set(k, r() * 0.008); return rowInset.get(k); };
  let tries = 0;
  while (out.length < max && tries++ < 90000) {
    const u = r(), x = (r() - 0.5) * w + cx, z = cz - d / 2 + u * d;
    const half = Math.max(0.010, aisle - inset(Math.floor(z / 0.012), x < 0 ? 0 : 1));
    if (Math.abs(x - cx) < half) continue;
    if (area.exclude.some(([x0, z0, x1, z1]) => x > x0 && x < x1 && z > z0 && z < z1 && !(x0 <= -aisle && x1 >= aisle))) continue;
    const accept = (1 - 0.72 * u) * (1 - 0.35 * Math.abs(x - cx) / (w / 2));
    if (r() > accept) continue;
    const gi = Math.floor(x / cell), gj = Math.floor(z / cell); let ok = true;
    for (let a = -1; a <= 1 && ok; a++) for (let b = -1; b <= 1 && ok; b++) for (const o of grid.get(key(gi + a, gj + b)) || []) { const dx = o[0] - x, dz = o[2] - z; if (dx * dx + dz * dz < minD2) { ok = false; break; } }
    if (!ok) continue;
    const p = [x, 0, z]; out.push(p); const k = key(gi, gj); (grid.get(k) || grid.set(k, []).get(k)).push(p);
  }
  return out;
}

/* ---------------------------------------------------------------- beams */
const BEAM_VS = `
varying float vT; varying float vA; varying vec3 vN; varying vec3 vV;
void main(){
  vT = uv.x; vA = uv.y;
  vec4 mv = modelViewMatrix * vec4(position, 1.0);
  vN = normalize(normalMatrix * normal); vV = normalize(-mv.xyz);
  gl_Position = projectionMatrix * mv;
}`;
const BEAM_FS = `
uniform vec3 uColor; uniform float uWt; uniform float uSeed; uniform float uGain;
varying float vT; varying float vA; varying vec3 vN; varying vec3 vV;
float h21(vec2 p){ return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
float vn(vec2 p){ vec2 i = floor(p), f = fract(p); f = f * f * (3. - 2. * f);
  return mix(mix(h21(i), h21(i + vec2(1, 0)), f.x), mix(h21(i + vec2(0, 1)), h21(i + vec2(1, 1)), f.x), f.y); }
void main(){
  float f = abs(dot(normalize(vN), normalize(vV)));
  float soft = pow(f, 2.1);                                   // bright on the axis, gone at the silhouette (soft edges)
  // haze in the air: drifting noise along and across the beam (the azimuth wraps, so use cos/sin of the angle as the cross coordinate)
  float ang = vA * 6.2831853;
  vec2 cc = vec2(cos(ang), sin(ang));
  float n = .55 * vn(vec2(vT * 13. - uWt * .33 + uSeed * 7., cc.x * 2.3 + cc.y * 1.7 + uSeed * 5.)) + .45 * vn(vec2(vT * 34. - uWt * .6, cc.x * 5. - cc.y * 4. + uSeed * 3.));
  float haze = .62 + .78 * n;
  float toCeil = smoothstep(.5, .88, vT);                     // stronger where the beam meets the cloud ceiling
  float along = smoothstep(0.0, 0.03, vT) * mix(1.0, 0.38, vT) * (1.0 + 1.1 * toCeil) * (1.0 - smoothstep(0.88, 1.0, vT));
  float flick = 0.90 + 0.10 * sin(uWt * 9.0 + uSeed * 6.283) * sin(uWt * 2.3 + uSeed * 3.1);
  float a = soft * along * haze * flick * uGain;
  gl_FragColor = vec4(uColor * a, 1.0);                      // additive: rgb carries the light
}`;
function coneGeometry(len, halfDeg) {
  const seg = 24, ring = 12, r0 = 0.0035, tn = Math.tan(halfDeg * Math.PI / 180);
  const pos = [], nor = [], uv = [], idx = [];
  const ca = Math.cos(Math.atan(tn)), sa = Math.sin(Math.atan(tn));
  for (let j = 0; j <= ring; j++) {
    const t = j / ring, rad = r0 + len * t * tn;
    for (let i = 0; i <= seg; i++) {
      const a = i / seg * Math.PI * 2, cx = Math.cos(a), sz = Math.sin(a);
      pos.push(cx * rad, len * t, sz * rad); nor.push(cx * ca, -sa, sz * ca); uv.push(t, i / seg);
    }
  }
  for (let j = 0; j < ring; j++) for (let i = 0; i < seg; i++) {
    const a = j * (seg + 1) + i, b = a + seg + 1;
    idx.push(a, b, a + 1, b, b + 1, a + 1);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  g.setIndex(idx);
  return g;
}

/* ---------------------------------------------------------------- water */
const WATER_VS = `
varying vec3 vW;
void main(){ vec4 w = modelMatrix * vec4(position, 1.0); vW = w.xyz; gl_Position = projectionMatrix * viewMatrix * w; }`;
const WATER_FS = `
uniform float uWt; uniform vec3 uStage; uniform sampler2D tRefl; uniform mat4 uReflVP; uniform float uReflAmt;
varying vec3 vW;
float h21(vec2 p){ return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
float vn(vec2 p){ vec2 i = floor(p), f = fract(p); f = f * f * (3. - 2. * f);
  return mix(mix(h21(i), h21(i + vec2(1, 0)), f.x), mix(h21(i + vec2(0, 1)), h21(i + vec2(1, 1)), f.x), f.y); }
void main(){
  vec3 V = normalize(cameraPosition - vW);
  vec2 q = vW.xz;
  float t = uWt;
  // gentle ripples: a few travelling noise layers -> a perturbed normal
  float e = 0.012;
  vec2 g = vec2(
    vn(q * 38. + vec2(t * .35, t * .21)) + .6 * vn(q * 91. - vec2(t * .5, -t * .3)) - vn((q + vec2(e, 0.)) * 38. + vec2(t * .35, t * .21)) - .6 * vn((q + vec2(e, 0.)) * 91. - vec2(t * .5, -t * .3)),
    vn(q * 38. + vec2(t * .35, t * .21)) + .6 * vn(q * 91. - vec2(t * .5, -t * .3)) - vn((q + vec2(0., e)) * 38. + vec2(t * .35, t * .21)) - .6 * vn((q + vec2(0., e)) * 91. - vec2(t * .5, -t * .3)));
  float dist = length(cameraPosition - vW);
  float calm = 1. - smoothstep(.4, 3., dist); // far ripples would only alias
  vec3 n = normalize(vec3(g.x * 3.2 * calm, 1., g.y * 3.2 * calm));
  float fres = 0.03 + 0.97 * pow(1. - clamp(dot(n, V), 0., 1.), 4.);
  vec3 r = reflect(-V, n);
  // what the water mirrors: the lavender-blue cloud ceiling, brighter over the event
  vec3 ceilC = mix(vec3(.016, .021, .072), vec3(.20, .16, .46), smoothstep(-.1, .55, r.y)) * 0.40;
  vec3 deep = vec3(.0016, .0042, .0105);
  // fake reflection of the stage and beams (the low-tier fallback): tall streaks that line up with the azimuth of the party
  vec2 toS = normalize(uStage.xz - vW.xz);
  float az = max(dot(normalize(r.xz + 1e-4), toS), 0.);
  float lobe = pow(az, 10.) * exp(-max(r.y, 0.) * 2.5);
  float streak = smoothstep(.25, .95, vn(vec2(q.x * 150. + g.x * 40., q.y * 7. - t * .25)));
  vec3 glowC = mix(vec3(.55, .42, 1.), vec3(.40, .75, 1.), vn(q * 30.));
  vec3 fake = deep + ceilC * fres * mix(0.9, 0.5, smoothstep(2., 14., dist)) * (0.7 + 0.6 * vn(vec2(q.x * 40., q.y * 6.) + t * .05)) + glowC * lobe * (.25 + 1.4 * mix(.5, streak, calm)) * (.15 + fres) * 0.55;
  vec3 col = fake;
  if (uReflAmt > .001) {
    // planar reflection: project this point through the mirrored camera; ripples stretch the image sideways, a short vertical blur softens it
    vec4 c = uReflVP * vec4(vW, 1.);
    vec2 ruv = c.xy / c.w * .5 + .5;
    float spread = .008 + .03 * calm;
    ruv += vec2(g.x * 4.5, g.y * 1.2) * spread;
    float bl = .0035 + .012 * (1. - calm);
    vec3 rf = texture(tRefl, ruv).rgb * .4 + texture(tRefl, ruv + vec2(0., bl)).rgb * .2 + texture(tRefl, ruv - vec2(0., bl)).rgb * .2
            + texture(tRefl, ruv + vec2(bl * 1.6, 0.)).rgb * .1 + texture(tRefl, ruv - vec2(bl * 1.6, 0.)).rgb * .1;
    // far water: the mirror image is darker and more broken up (reflectivity falls with distance, ripples scatter it), so it never reads as a flat lit fill
    float far = smoothstep(2., 14., dist);
    vec3 refl = deep + rf * (0.035 + 0.965 * fres) * mix(1.05, 0.30, far) * (1. - 0.55 * far * vn(vec2(q.x * 60., q.y * 9.) + t * .1));
    col = mix(fake, refl, uReflAmt);
  }
  gl_FragColor = vec4(col, 1.);
}`;

/* ---------------------------------------------------------------- glows (additive billboards and ground pools) */
const GLOW_VS = `
uniform float uSize; uniform float uFlat;
varying vec2 vP; varying float vD;
void main(){
  vP = position.xy * 2.0;
  vec4 mv;
  if (uFlat > 0.5) { mv = modelViewMatrix * vec4(position.x * uSize, 0.0, -position.y * uSize, 1.0); }
  else { mv = modelViewMatrix * vec4(0.0, 0.0, 0.0, 1.0); mv.xy += position.xy * uSize; }
  vD = length(mv.xyz);
  gl_Position = projectionMatrix * mv;
}`;
const GLOW_FS = `
uniform vec3 uColor; uniform float uGain; uniform float uWt; uniform float uNear; uniform float uTight;
varying vec2 vP; varying float vD;
void main(){
  float r = length(vP);
  float g = exp(-r * r * uTight) * (1.0 - smoothstep(0.82, 1.0, r));
  float nearFade = smoothstep(uNear * 0.25, uNear, vD);      // no wash-out when the camera is right at the stage
  float pulse = 0.94 + 0.06 * sin(uWt * 1.7 + vP.x);
  gl_FragColor = vec4(uColor * g * uGain * nearFade * pulse, 1.0);
}`;
function glowMesh(color, size, gain, { flat = false, near = 0.8, tight = 3.2 } = {}, U) {
  const mat = new THREE.ShaderMaterial({
    vertexShader: GLOW_VS, fragmentShader: GLOW_FS, transparent: true, depthWrite: false, depthTest: true, blending: THREE.AdditiveBlending, side: THREE.DoubleSide,
    uniforms: { uColor: { value: new THREE.Vector3(color.r, color.g, color.b) }, uSize: { value: size }, uGain: { value: gain }, uFlat: { value: flat ? 1 : 0 }, uNear: { value: near }, uTight: { value: tight }, uWt: U.uWt },
  });
  const m = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), mat); m.frustumCulled = false; m.renderOrder = 4;
  return m;
}

/* ---------------------------------------------------------------- the world */
/** Loads and prepares the event. Resolves to the world object (group is invisible until `show()`). */
export async function loadEventWorld({ crowdCount = 500, seed = 4242, renderer = null, tier = 'high', walkPath = null } = {}) {
  const gltf = await new Promise((res, rej) => new GLTFLoader().parse(b64(glbUrl.slice(glbUrl.indexOf(',') + 1)), '', res, rej));
  const group = new THREE.Group(); group.name = 'EventWorld'; group.visible = false;
  // the glb's scene and its root node are both called CloudscapeEvent (three renames the node to CloudscapeEvent_1): take the node
  const root = gltf.scene.children.find(c => c.position.distanceTo(EVENT_ROOT) < 1e-3) || gltf.scene.children[0] || gltf.scene;
  group.add(gltf.scene);
  const U = { uWt: { value: 0 }, uMotion: { value: 1 }, uRim: { value: 1.25 } };

  // --- hide templates and markers, tidy materials
  const get = n => gltf.scene.getObjectByName(n);
  const areaNode = get('CrowdArea');
  const ex = (areaNode && areaNode.userData) || {};
  // the venue's stylised crowd templates are never drawn: the people are photo cut-outs (photocrowd.js) or the Rocketbox scans (people.js)
  ['Person', 'PersonArmsUp', 'Person_01', 'Person_02', 'Person_03', 'Person_04', 'Person_05', 'Person_06'].forEach(n => { const t = get(n); if (t) t.visible = false; });
  if (areaNode) areaNode.visible = false;
  const beamNodes = [];
  gltf.scene.traverse(o => { if (/^Beam_\d+$/.test(o.name)) beamNodes.push(o); });
  beamNodes.sort((a, b) => a.name.localeCompare(b.name));
  beamNodes.forEach(o => { o.visible = false; });

  // metals get a little environment light from a tiny PMREM of a night-blue / lavender gradient (no texture, built once)
  let env = null;
  if (renderer) {
    const es = new THREE.Scene();
    es.add(new THREE.Mesh(new THREE.SphereGeometry(10, 24, 12), new THREE.ShaderMaterial({ side: THREE.BackSide, depthWrite: false,
      vertexShader: 'varying vec3 vP; void main(){ vP = position; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }',
      fragmentShader: 'varying vec3 vP; void main(){ float y = normalize(vP).y; vec3 top = vec3(.010,.016,.060), hor = vec3(.20,.16,.42), low = vec3(.012,.014,.030); vec3 c = y > 0. ? mix(hor, top, smoothstep(0., .8, y)) : mix(hor * .5, low, smoothstep(0., -.4, y)); gl_FragColor = vec4(c, 1.); }' })));
    const pm = new THREE.PMREMGenerator(renderer); env = pm.fromScene(es, 0.04).texture; pm.dispose();
  }
  const matSeen = new Set();
  gltf.scene.traverse(o => {
    if (!o.isMesh || matSeen.has(o.material)) return;
    matSeen.add(o.material);
    const m = o.material;
    if (env && m.isMeshStandardMaterial && m.metalness > 0.2) { m.envMap = env; m.envMapIntensity = 0.9; m.needsUpdate = true; }
  });

  for (const name of ['Ground', 'Hills']) {
    const m = get(name); if (!m) continue;
    // base colour is white in v1 (colour comes from COLOR_0) and a dark tint in v0: vertexColors multiplies either
    const mat = new THREE.MeshStandardMaterial({ vertexColors: true, color: m.material.color.clone(), roughness: 0.95, metalness: 0 });
    if (name === 'Ground') { mat.polygonOffset = true; mat.polygonOffsetFactor = 1; mat.polygonOffsetUnits = 1; groundDetail(mat, U); }
    m.material = mat;
  }

  // --- emissive animation, all pure functions of the world time: LED wall (mirrored UV drift + slow lavender/ice shift), fixtures, warm bulbs
  const led = get('Stage_LED')?.material, fixL = get('Fixtures_Lavender')?.material, fixI = get('Fixtures_Ice')?.material, djl = get('DJ_BoothLED')?.material, warm = get('Lights_Warm')?.material;
  const emis = [led, fixL, fixI, djl, warm].map(m => m && { k: m.emissiveIntensity });
  if (led && led.emissiveMap) { led.emissiveMap.wrapS = led.emissiveMap.wrapT = THREE.MirroredRepeatWrapping; led.emissiveMap.needsUpdate = true; }
  const lavC = new THREE.Color(0.55, 0.43, 1), iceC = new THREE.Color(0.49, 0.85, 1), tmpC = new THREE.Color();
  // LED wall peak x0.55: at the walk view it must read as a screen with content, not a white blob
  function animateEmissive(wt) {
    const [eL, eF1, eF2, eD, eW] = emis;
    if (eL) { if (led.emissiveMap) led.emissiveMap.offset.set(0.04 * Math.sin(wt * 0.21), 0.003 * wt); led.emissive.copy(tmpC.copy(lavC).lerp(iceC, 0.5 + 0.5 * Math.sin(wt * 0.35))); led.emissiveIntensity = eL.k * 0.55 * (0.88 + 0.12 * Math.sin(wt * 0.9)); }
    if (eF1) fixL.emissiveIntensity = eF1.k * (0.9 + 0.1 * Math.sin(wt * 2.1));
    if (eF2) fixI.emissiveIntensity = eF2.k * (0.9 + 0.1 * Math.sin(wt * 2.1 + 2.0));
    if (eD) djl.emissiveIntensity = eD.k * (0.92 + 0.08 * Math.sin(wt * 3.3));
    if (eW) warm.emissiveIntensity = eW.k * (0.9 + 0.06 * Math.sin(wt * 6.1) + 0.04 * Math.sin(wt * 13.7 + 1.3));
  }

  // --- crowd: real scanned people (people.js). Positions come from the CrowdArea rules below; the near tier is chosen along the visitor's path.
  const parseRects = s => String(s || '').split(';').filter(Boolean).map(t => t.split(',').map(Number));
  const area = { width: ex.width || 0.5, depth: ex.depth || 0.4, cx: areaNode ? areaNode.position.x : 0, cz: areaNode ? areaNode.position.z : 0.23,
    aisle: ex.aisle || 0.018, minSpacing: ex.min_spacing || 0.0105, exclude: parseRects(ex.exclude) };
  // venue obstacles and walk boundary, root-local METRES (stage front at z = 0, x across, z away from the stage)
  const toM = v => v * 100;
  let barrierZ = 0.0288; const bar = get('Barrier'); if (bar) { bar.geometry.computeBoundingBox(); barrierZ = bar.geometry.boundingBox.max.z; }
  const boxOf = n => { const o = get(n); if (!o) return null; o.geometry.computeBoundingBox(); const b = o.geometry.boundingBox; return [toM(b.min.x), toM(b.min.z), toM(b.max.x), toM(b.max.z)]; };
  const walkRects = [boxOf('FOH_Tent')].filter(Boolean);
  const walkCircles = ['LightTower_L', 'LightTower_R'].map(boxOf).filter(Boolean).map(b => [(b[0] + b[2]) / 2, (b[1] + b[3]) / 2, Math.max(b[2] - b[0], b[3] - b[1]) / 2]);
  const walkBounds = { x0: toM(-area.width / 2) - 2, x1: toM(area.width / 2) + 2, z0: toM(barrierZ) + 0.34, z1: 54 };
  const crowdArea = { x0: toM(-area.width / 2), x1: toM(area.width / 2), z0: toM(barrierZ) + 0.9, z1: toM(area.cz + area.depth / 2) - 3 };
  const placeRects = area.exclude.filter(([x0, z0, x1, z1]) => !(x0 <= -area.aisle && x1 >= area.aisle)).map(r => r.map(toM));
  const rearBand = { x0: -35, x1: 35, z0: 66, z1: 105 };
  const walker = createWalker({ origin: { x: EVENT_ROOT.x, z: EVENT_ROOT.z }, bounds: walkBounds, rects: walkRects, circles: walkCircles });
  let crowd;
  if (CROWD_3D) {
    const spots = crowdSpots(area, ex.count || 500, seed);
    const crowdPath = walkPath || [[0, 0.5], [0, 0.08]];
    crowd = (await import('./people.js')).createCrowd({ root, U, spots, path: crowdPath, tier, total: crowdCount });
  } else {
    crowd = createPhotoCrowd({ root, U, area: crowdArea, rects: placeRects, circles: walkCircles.map(c => [c[0], c[1], c[2] + 0.9]), rear: rearBand, renderer, tier, total: crowdCount, extraCount: tier === 'low' ? 24 : 40, seed });
    const c = crowd.colliders(); walker.setPeople(c.x, c.z, c.r);
    crowd.onCount = n => walker.setVisible(n);
    crowd.onCount(crowd.count());
  }
  const setCrowd = n => crowd.setCrowd(n), crowdLod = f => crowd.setLod(f);

  // closest the walking camera may get to the barrier (root-local z + 1.5 m), numerically from the Barrier mesh
  const walkLimitZ = EVENT_ROOT.z + barrierZ + 0.015;

  // --- lights (hemisphere + 3 point lights = 4 dynamic lights)
  const hemi = new THREE.HemisphereLight(0x303c8a, 0x04040a, 0.28);
  const lights = [
    new THREE.PointLight(lin('#B8A4F0'), 0.30, 0, 2),
    new THREE.PointLight(lin('#A9D8E8'), 0.16, 0, 2),
    new THREE.PointLight(lin('#A9D8E8'), 0.16, 0, 2),
  ];
  lights[0].position.set(0, 0.105, 0.05);
  lights[1].position.set(-0.20, 0.09, 0.05);
  lights[2].position.set(0.20, 0.09, 0.05);
  root.add(hemi, ...lights);

  // --- beams and glows live in their own group (rendered additively after the solid world, in the same space as the root)
  const beamGroup = new THREE.Group(); beamGroup.position.copy(EVENT_ROOT); beamGroup.visible = false;
  const beams = beamNodes.map((node, i) => {
    const x = node.userData || {};
    const len = x.length || 5, half = x.width || 3, col = new THREE.Color(x.color || '#B8A4F0');
    const dir = new THREE.Vector3().fromArray(x.dir || [0, 1, 0]).normalize();
    const mat = new THREE.ShaderMaterial({
      vertexShader: BEAM_VS, fragmentShader: BEAM_FS, transparent: true, depthWrite: false, depthTest: true, blending: THREE.AdditiveBlending, side: THREE.DoubleSide,
      uniforms: { uColor: { value: new THREE.Vector3(Math.pow(col.r, 1.5), Math.pow(col.g, 1.5), Math.pow(col.b, 1.5)) }, uWt: U.uWt, uSeed: { value: (i * 0.37) % 1 }, uGain: { value: 0.24 } },
    });
    const mesh = new THREE.Mesh(coneGeometry(len, half), mat);
    mesh.position.copy(node.position); mesh.frustumCulled = false; mesh.renderOrder = 5;
    const base = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 1, 0), dir);
    beamGroup.add(mesh);
    const mix = (col.b > 0.9 && col.r < 0.7) ? 1 : 0; // ice beams land with an ice-blue spot, lavender ones with lavender
    return { mesh, base, dir, len, origin: node.position.clone(), period: 11 + (i * 2.3) % 9, ph: i * 1.7, ph2: i * 0.9 + 1, mix, hit: new THREE.Vector3() };
  });
  const qa = new THREE.Quaternion(), qb = new THREE.Quaternion(), axX = new THREE.Vector3(1, 0, 0), axZ = new THREE.Vector3(0, 0, 1), dd = new THREE.Vector3();

  // halo behind the stage, a haze glow above it, and light pools on the ground in front of it
  const lav = lin('#B8A4F0'), ice = lin('#A9D8E8');
  const halo = glowMesh(lav, 1.1, 0.34, { near: 1.7, tight: 3.0 }, U); halo.position.set(0, 0.075, -0.14);
  const halo2 = glowMesh(ice, 0.55, 0.30, { near: 1.1, tight: 4.0 }, U); halo2.position.set(0, 0.07, -0.13);
  const sky = glowMesh(lav, 1.6, 0.12, { near: 2.0, tight: 2.4 }, U); sky.position.set(0, 0.55, -0.1);
  // (no flat light pools on the ground: they were centred on the aisle and made it read as a lit runway)
  beamGroup.add(halo, halo2, sky);

  // --- water
  const lake = get('Lake'); let water = null; gltf.scene.updateMatrixWorld(true);
  const stageWorld = EVENT_ROOT.clone().add(new THREE.Vector3(0, 0.06, 0));
  if (lake) {
    const waterU = { uWt: U.uWt, uStage: { value: stageWorld }, tRefl: { value: null }, uReflVP: { value: new THREE.Matrix4() }, uReflAmt: { value: 0 } };
    lake.geometry.computeBoundingBox();
    water = { y: new THREE.Vector3().setFromMatrixPosition(lake.matrixWorld).y + lake.geometry.boundingBox.max.y, mesh: lake, uniforms: waterU, lod: crowdLod };
    lake.material = new THREE.ShaderMaterial({ vertexShader: WATER_VS, fragmentShader: WATER_FS, uniforms: waterU, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2 });
    lake.renderOrder = 1;
  }

  const world = {
    group, beamGroup, root, U, beams, water, crowd, count: () => crowd.count(), setCrowd, crowdLod, walkLimitZ, walk: walker, animateEmissive,
    triangles: () => crowd.triangles(),
    show(v) { group.visible = !!v; beamGroup.visible = !!v; },
    /** wt: world time (s); motion 0 freezes bob/sweep for reduced motion; hits: THREE.Vector3[8] filled with (x, z, iceMix) for the cloud glow. */
    update(wt, motion, hits) {
      U.uWt.value = motion ? wt : 0; U.uMotion.value = motion; animateEmissive(motion ? wt : 0); crowd.update(motion ? wt : 0);
      beams.forEach((b, i) => {
        const w = motion ? wt : 0, a = 6 * Math.PI / 180 * Math.sin(w * 2 * Math.PI / b.period + b.ph), c = 3 * Math.PI / 180 * Math.sin(w * 2 * Math.PI / (b.period * 1.7) + b.ph2);
        qa.setFromAxisAngle(axZ, a); qb.setFromAxisAngle(axX, c);
        b.mesh.quaternion.copy(qa).multiply(qb).multiply(b.base);
        // where the sweeping beam meets the cloud base (world space) -> glow pool on the underside of the deck
        dd.set(0, 1, 0).applyQuaternion(b.mesh.quaternion);
        const oy = EVENT_ROOT.y + b.origin.y, s = dd.y > 0.05 ? (CLOUD_BASE - oy) / dd.y : 0;
        b.hit.set(EVENT_ROOT.x + b.origin.x + dd.x * s, EVENT_ROOT.z + b.origin.z + dd.z * s, b.mix);
        if (hits && hits[i]) hits[i].set(b.hit.x, b.hit.z, b.mix);
      });
    },
  };
  return world;
}
