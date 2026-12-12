// The crowd: real scanned people (Microsoft Rocketbox, MIT) dancing with motion-captured clips. See engine/THIRD-PARTY-NOTICES.md.
//
//  * near tier  : the K people closest to the camera's path are real SkinnedMesh clones (LOD0, ~8k tris) driven by an AnimationMixer.
//  * far tier   : everybody else is vertex-animation-texture (VAT) instancing of LOD1 (~2.8k tris), baked in the browser, after load, in
//                 small chunks (setTimeout), so scrolling is never blocked. One InstancedMesh per (avatar, clip, material).
//  * time       : every animation is a pure function of the world time `wt`, so `cloudscapeDive.seek(t)` is reproducible.
// Units: the glbs are in metres, an avatar is scaled by 0.01 (1 unit = 100 m). People face -Z (towards the stage).
import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { clone as cloneSkinned } from 'three/examples/jsm/utils/SkeletonUtils.js';
import { rng } from './util.js';

const AV = import.meta.glob('../../assets/3d/people/people-*.glb', { query: '?url', import: 'default', eager: true });
const url = n => Object.entries(AV).find(([k]) => k.endsWith(`/people-${n}.glb`))[1];
const b64 = s => { const bin = atob(s), n = bin.length, a = new Uint8Array(n); for (let i = 0; i < n; i++) a[i] = bin.charCodeAt(i); return a.buffer; };
const parse = u => new Promise((res, rej) => new GLTFLoader().parse(b64(u.slice(u.indexOf(',') + 1)), '', res, rej));
const tick = () => new Promise(r => setTimeout(r, 0));

export const FEMALE = ['Female_Party_01', 'Female_Party_02', 'Female_Adult_08', 'Female_Adult_12', 'Female_Adult_17'];
export const MALE = ['Male_Adult_04', 'Male_Adult_09', 'Male_Adult_12', 'Male_Adult_16', 'Male_Adult_17'];
// balanced genders, interleaved so any prefix of the crowd is balanced
const AVATARS = [FEMALE[0], MALE[0], FEMALE[1], MALE[1], FEMALE[2], MALE[2], FEMALE[3], MALE[3], FEMALE[4], MALE[4]];
const DANCE = ['dance_cool', 'dance_neutral', 'dance_silly', 'dance_alt'];
const OTHER = ['clap', 'cheer_a', 'idle', 'cheer_b', 'clap', 'cheer_a', 'idle', 'cheer_b', 'clap', 'idle'];
const gender = n => n.startsWith('Female') ? 'f' : 'm';

/* ------------------------------------------------------------------ retargeting by bone name */
function restMap(scene) {
  const m = {}; scene.traverse(o => { if (o.name.startsWith('Bip01')) m[o.name] = { q: o.quaternion.clone(), p: o.position.clone() }; }); return m;
}
const qa = new THREE.Quaternion(), qb = new THREE.Quaternion(), qd = new THREE.Quaternion();
/** Clip authored on the host skeleton -> this avatar: rotations are absolute local rotations (shared across avatars), the root keeps its offset from the host's rest height. */
function retarget(clip, host, av) {
  const tracks = clip.tracks.map(t => {
    const dot = t.name.lastIndexOf('.'), node = t.name.slice(0, dot), prop = t.name.slice(dot + 1);
    const h = host[node], a = av[node];
    if (!h || !a) return null;
    const v = t.values.slice();
    // rotations are ABSOLUTE local rotations in the shared Biped bone frames (the build bakes them so), so they pass through unchanged
    if (prop === 'position' && false) {} else if (prop === 'position') {
      for (let i = 0; i < v.length; i += 3) { v[i] += a.p.x - h.p.x; v[i + 1] += a.p.y - h.p.y; v[i + 2] += a.p.z - h.p.z; }
    }
    return new t.constructor(t.name, t.times, v);
  }).filter(Boolean);
  return new THREE.AnimationClip(clip.name, clip.duration, tracks);
}

/* ------------------------------------------------------------------ materials */
const RIM = `
{ // light from the stage: lavender/ice wash on the sides that face it, a rim on every silhouette, a soft fill so backs still read
  vec3 wN = inverseTransformDirection(normal, viewMatrix);
  float fr = pow(1.0 - saturate(dot(normalize(normal), normalize(vViewPosition))), 2.0);
  float towardStage = saturate(0.45 - wN.z * 0.55);
  vec3 rimC = mix(vec3(0.60, 0.46, 1.0), vec3(0.40, 0.76, 1.0), saturate(0.5 + wN.x * 0.6));
  float up = saturate(wN.y * 0.5 + 0.5);
  float lum = dot(diffuseColor.rgb, vec3(0.3, 0.5, 0.2));
  outgoingLight += rimC * fr * uRim * (0.16 + towardStage) * (0.30 + lum * 1.6);
  outgoingLight += vec3(0.016, 0.019, 0.042) * (0.4 + up) * (0.4 + lum * 2.5);
}
#include <opaque_fragment>`;
const VAT_HEAD = `
attribute float aPh; attribute float aRate;
uniform sampler2D tVatP; uniform sampler2D tVatN; uniform float uWt; uniform float uVatF; uniform float uVatDur;
`;
const VAT_NORMAL = `
float vPh = fract(uWt * aRate / uVatDur + aPh) * uVatF;
int vF0 = int(floor(vPh)) % int(uVatF); int vF1 = (vF0 + 1) % int(uVatF); float vFr = fract(vPh);
vec3 objectNormal = normalize(mix(texelFetch(tVatN, ivec2(gl_VertexID, vF0), 0).xyz, texelFetch(tVatN, ivec2(gl_VertexID, vF1), 0).xyz, vFr) * 2.0 - 1.0);
`;
const VAT_POS = `vec3 transformed = mix(texelFetch(tVatP, ivec2(gl_VertexID, vF0), 0).xyz, texelFetch(tVatP, ivec2(gl_VertexID, vF1), 0).xyz, vFr);`;

function litMaterial(base, U, vat, kind) {
  const m = base.clone();
  m.envMap = null;
  if (kind !== 'hair') { m.roughness = kind === 'skin' ? 0.62 : 0.86; m.metalness = 0; }
  else { m.alphaTest = 0.5; m.transparent = false; m.side = THREE.DoubleSide; m.roughness = 0.8; }
  m.onBeforeCompile = sh => {
    sh.uniforms.uRim = U.uRim;
    sh.fragmentShader = 'uniform float uRim;\n' + sh.fragmentShader.replace('#include <opaque_fragment>', RIM);
    if (vat) {
      sh.uniforms.uWt = U.uWt; sh.uniforms.tVatP = { value: vat.p }; sh.uniforms.tVatN = { value: vat.n }; sh.uniforms.uVatF = { value: vat.F }; sh.uniforms.uVatDur = { value: vat.dur };
      sh.vertexShader = VAT_HEAD + sh.vertexShader.replace('#include <beginnormal_vertex>', VAT_NORMAL).replace('#include <begin_vertex>', VAT_POS);
    }
  };
  m.customProgramCacheKey = () => vat ? 'people-vat' : 'people-skin';
  return m;
}
const kindOf = (mat, i) => /hair/i.test(mat.name) || mat.alphaTest > 0 || mat.alphaMode === 'MASK' ? 'hair' : /head/i.test(mat.name) ? 'skin' : 'cloth';

/* ------------------------------------------------------------------ the crowd */
const MAX_NEAR_REACH = 1.0;
/**
 * spots: [[x,0,z]...] root-space positions in generation order (a prefix is an even thinning).
 * path:  two root-space points [x,z] the visitor passes (arrival, end of the walk): the near tier is chosen once from these.
 */
export function createCrowd({ root, U, spots, path, tier = 'high', total = 500, seed = 91 }) {
  const high = tier === 'high';
  const K = high ? 40 : 16, F = high ? 32 : 24;
  const group = new THREE.Group(); group.name = 'People'; root.add(group);
  const r = rng(seed);
  const [pa, pb] = path;
  const segD = (x, z) => { const dx = pb[0] - pa[0], dz = pb[1] - pa[1], L = dx * dx + dz * dz || 1; let t = ((x - pa[0]) * dx + (z - pa[1]) * dz) / L; t = Math.max(0, Math.min(1, t)); return Math.hypot(x - pa[0] - t * dx, z - pa[1] - t * dz); };
  const maxZ = Math.max(...spots.map(s => s[2])), minZ = Math.min(...spots.map(s => s[2]));

  // --- one record per person
  const people = spots.map((s, i) => {
    const avatar = AVATARS[i % AVATARS.length], k = AVATARS.indexOf(avatar);
    const back = (s[2] - minZ) / (maxZ - minZ || 1);
    const other = r() < 0.17 + 0.18 * back;
    const clip = other ? OTHER[k] : DANCE[k % 4];
    return { i, s, avatar, clip, yaw: (r() * 2 - 1) * 25 * Math.PI / 180, sc: 0.97 + r() * 0.06, ph: r(), rate: 0.9 + r() * 0.2, d: segD(s[0], s[2]) };
  });
  // far tier: each avatar uses exactly two clips (its dance and its "other"); near people vary their dance a little
  const inFirst = people.filter(p => p.i < total);
  const near = new Set(inFirst.slice().sort((a, b) => a.d - b.d).slice(0, K));
  people.forEach(p => { p.near = near.has(p); if (p.near && !OTHER.includes(p.clip) && r() < 0.5) p.clip = DANCE[(AVATARS.indexOf(p.avatar) + 1 + Math.floor(r() * 3)) % 4]; });

  const st = { nearTotal: near.size, farTotal: people.filter(p => !p.near).length, nearReady: 0, farReady: 0, bakeMs: 0, bakeMaxChunkMs: 0, vatMB: 0, pairs: 0, loadMs: 0, done: false, avatarsReady: 0 };
  const nearMeshes = []; const farMeshes = []; let want = total, lod = 1;

  // --- contact darkening: a soft dark blob under every person (one instanced draw)
  const blobMat = new THREE.ShaderMaterial({
    transparent: true, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2,
    vertexShader: 'varying vec2 vP; void main(){ vP = position.xy * 2.0; gl_Position = projectionMatrix * modelViewMatrix * instanceMatrix * vec4(position, 1.0); }',
    fragmentShader: 'varying vec2 vP; void main(){ float r = length(vP); gl_FragColor = vec4(0.0, 0.0, 0.0, 0.62 * exp(-r * r * 3.2) * (1.0 - smoothstep(0.8, 1.0, r))); }',
  });
  const blobGeo = new THREE.PlaneGeometry(1, 1).rotateX(-Math.PI / 2);
  const blobs = new THREE.InstancedMesh(blobGeo, blobMat, people.length); blobs.frustumCulled = false; blobs.renderOrder = 2; blobs.count = Math.min(people.length, total);
  group.add(blobs);
  const m4 = new THREE.Matrix4(), q = new THREE.Quaternion(), e = new THREE.Euler(), v3 = new THREE.Vector3(), s3 = new THREE.Vector3();
  people.forEach((p, n) => { s3.set(0.0062 * p.sc, 1, 0.0062 * p.sc); m4.compose(v3.set(p.s[0], 0.00012, p.s[2]), q.identity(), s3); blobs.setMatrixAt(n, m4); });
  blobs.instanceMatrix.needsUpdate = true;

  const t0 = performance.now();
  let hostF, hostM; const restByGender = {};
  const proto = {};

  async function ensureAnims() {
    const [af, am] = await Promise.all([parse(url('anims-f')), parse(url('anims-m'))]);
    restByGender.f = restMap(af.scene); restByGender.m = restMap(am.scene);
    hostF = af.animations; hostM = am.animations;
    st.clips = { f: hostF.map(c => `${c.name}:${c.tracks[0].times.length}`), m: hostM.map(c => `${c.name}:${c.tracks[0].times.length}`) };
  }
  const clipFor = (av, name, restAv) => {
    const g = gender(av), src = (g === 'f' ? hostF : hostM).find(c => c.name === name);
    return retarget(src, restByGender[g], restAv);
  };
  const findLod = (scene, name) => { let f = null; scene.traverse(o => { if (!f && (o.name === name || o.name.startsWith(name + '_'))) f = o; }); return f; };
  const skinned = o => { const l = []; o.traverse(c => { if (c.isSkinnedMesh) l.push(c); }); return l; };

  // ---------------- near tier
  function buildNear(av, gltf, restAv) {
    const list = people.filter(p => p.near && p.avatar === av);
    if (!list.length) return;
    const mats = new Map();
    const lit = (m, i) => { if (!mats.has(m)) mats.set(m, litMaterial(m, U, null, kindOf(m, i))); return mats.get(m); };
    const clips = {};
    for (const p of list) {
      const inst = cloneSkinned(gltf.scene);
      const l1 = findLod(inst, 'LOD1'); if (l1) l1.removeFromParent();
      skinned(inst).forEach((m, i) => { m.frustumCulled = false; m.material = Array.isArray(m.material) ? m.material.map(lit) : lit(m.material, i); });
      const g = new THREE.Group(); g.add(inst);
      g.position.set(p.s[0], 0, p.s[2]); g.rotation.y = p.yaw; g.scale.setScalar(0.01 * p.sc);
      g.userData.p = p; g.visible = p.i < want;
      const mixer = new THREE.AnimationMixer(inst);
      clips[p.clip] = clips[p.clip] || clipFor(av, p.clip, restAv);
      mixer.clipAction(clips[p.clip]).play();
      g.userData.mixer = mixer; g.userData.dur = clips[p.clip].duration;
      group.add(g); nearMeshes.push(g); st.nearReady++;
    }
  }

  // ---------------- far tier (VAT)
  const Mi = [new THREE.Matrix4(), new THREE.Matrix4()];
  function bakeSub(sub, F, frameFn) {
    // returns {p: DataTexture (RGBA16F), n: DataTexture (RGBA8)} for one skinned submesh and one clip (frameFn(f) poses the skeleton)
    const g = sub.geometry, pos = g.attributes.position, nor = g.attributes.normal, si = g.attributes.skinIndex, sw = g.attributes.skinWeight;
    const V = pos.count, P = new Uint16Array(V * F * 4), N = new Uint8Array(V * F * 4);
    const sk = sub.skeleton, nb = sk.bones.length, M = new Float32Array(nb * 16);
    const tmp = new THREE.Matrix4(), bm = new THREE.Matrix4();
    const half = THREE.DataUtils.toHalfFloat;
    for (let f = 0; f < F; f++) {
      frameFn(f); sk.update();
      for (let b = 0; b < nb; b++) { bm.fromArray(sk.boneMatrices, b * 16); tmp.copy(sub.bindMatrixInverse).multiply(bm).multiply(sub.bindMatrix); tmp.toArray(M, b * 16); }
      for (let v = 0; v < V; v++) {
        const px = pos.getX(v), py = pos.getY(v), pz = pos.getZ(v), nx = nor.getX(v), ny = nor.getY(v), nz = nor.getZ(v);
        let ox = 0, oy = 0, oz = 0, mx = 0, my = 0, mz = 0;
        for (let k = 0; k < 4; k++) {
          const w = sw.getComponent(v, k); if (w === 0) continue; const o = si.getComponent(v, k) * 16;
          ox += w * (M[o] * px + M[o + 4] * py + M[o + 8] * pz + M[o + 12]); oy += w * (M[o + 1] * px + M[o + 5] * py + M[o + 9] * pz + M[o + 13]); oz += w * (M[o + 2] * px + M[o + 6] * py + M[o + 10] * pz + M[o + 14]);
          mx += w * (M[o] * nx + M[o + 4] * ny + M[o + 8] * nz); my += w * (M[o + 1] * nx + M[o + 5] * ny + M[o + 9] * nz); mz += w * (M[o + 2] * nx + M[o + 6] * ny + M[o + 10] * nz);
        }
        const ln = Math.hypot(mx, my, mz) || 1, i = (f * V + v) * 4;
        P[i] = half(ox); P[i + 1] = half(oy); P[i + 2] = half(oz); P[i + 3] = half(1);
        N[i] = Math.round((mx / ln * 0.5 + 0.5) * 255); N[i + 1] = Math.round((my / ln * 0.5 + 0.5) * 255); N[i + 2] = Math.round((mz / ln * 0.5 + 0.5) * 255); N[i + 3] = 255;
      }
    }
    const tp = new THREE.DataTexture(P, V, F, THREE.RGBAFormat, THREE.HalfFloatType); const tn = new THREE.DataTexture(N, V, F, THREE.RGBAFormat, THREE.UnsignedByteType);
    for (const t of [tp, tn]) { t.minFilter = t.magFilter = THREE.NearestFilter; t.generateMipmaps = false; t.needsUpdate = true; }
    st.vatMB += (P.byteLength + N.byteLength) / 1048576;
    return { p: tp, n: tn };
  }

  async function buildFar(av, gltf, restAv) {
    const lod1 = findLod(gltf.scene, 'LOD1'), subs = skinned(lod1);
    const mixer = new THREE.AnimationMixer(gltf.scene);
    const clipsHere = [...new Set(people.filter(p => !p.near && p.avatar === av).map(p => p.clip))];
    for (const cname of clipsHere) {
      const list = people.filter(p => !p.near && p.avatar === av && p.clip === cname);
      const clip = clipFor(av, cname, restAv), act = mixer.clipAction(clip); act.play();
      for (const sub of subs) {
        const c0 = performance.now();
        const tex = bakeSub(sub, F, f => { mixer.setTime(f / F * clip.duration); gltf.scene.updateMatrixWorld(true); });
        const mat = litMaterial(sub.material, U, { p: tex.p, n: tex.n, F, dur: clip.duration }, kindOf(sub.material, 0));
        const geo = sub.geometry.clone();
        const ph = new Float32Array(list.length), rt = new Float32Array(list.length);
        geo.setAttribute('aPh', new THREE.InstancedBufferAttribute(ph, 1)); geo.setAttribute('aRate', new THREE.InstancedBufferAttribute(rt, 1));
        const im = new THREE.InstancedMesh(geo, mat, list.length); im.frustumCulled = false;
        list.forEach((p, n) => { m4.compose(v3.set(p.s[0], 0, p.s[2]), q.setFromEuler(e.set(0, p.yaw, 0)), s3.setScalar(0.01 * p.sc)); im.setMatrixAt(n, m4); ph[n] = p.ph; rt[n] = p.rate; });
        im.userData.list = list; im.userData.full = list.length; im.userData.tris = (geo.index ? geo.index.count : geo.attributes.position.count) / 3;
        im.count = list.filter(p => p.i < want).length; im.instanceMatrix.needsUpdate = true;
        group.add(im); farMeshes.push(im); st.pairs++;
        st.bakeMs += performance.now() - c0; st.bakeMaxChunkMs = Math.max(st.bakeMaxChunkMs, performance.now() - c0);
        await tick();
      }
      act.stop(); mixer.uncacheClip(clip);
      st.farReady += list.length;
    }
  }

  const done = (async () => {
    await ensureAnims();
    // near people first (they matter most for the walk), then far: the avatars are processed in turn
    for (const av of AVATARS) {
      const gltf = await parse(url(av)); const restAv = restMap(gltf.scene);
      buildNear(av, gltf, restAv); await tick();
      await buildFar(av, gltf, restAv); st.avatarsReady++;
      proto[av] = true;
    }
    st.loadMs = performance.now() - t0; st.done = true;
  })().catch(e => { st.error = String(e && e.stack || e); console.warn('people failed', e); });

  // the blob order is the person order; show blobs for all `want` people as soon as the first avatar is ready
  function applyWant() {
    blobs.count = Math.min(people.length, want);
    for (const g of nearMeshes) g.visible = g.userData.p.i < want;
    for (const im of farMeshes) im.count = Math.ceil(im.userData.list.filter(p => p.i < want).length * lod);
  }

  return {
    group, state: st, done,
    ready: () => st.done,
    count() { const seen = new Set(); let n = nearMeshes.filter(g => g.visible).length; for (const im of farMeshes) { if (!seen.has(im.userData.list)) { seen.add(im.userData.list); n += im.count; } } return n; },
    setCrowd(n) { want = n; applyWant(); },
    setLod(f) { lod = f; applyWant(); },
    triangles() { return nearMeshes.filter(g => g.visible).length * 8000 + farMeshes.reduce((n, m) => n + m.count * m.userData.tris, 0); },
    /** wt: world time in seconds (0 when motion is off). */
    update(wt) {
      for (const g of nearMeshes) if (g.visible) { const p = g.userData.p; g.userData.mixer.setTime(wt * p.rate + p.ph * g.userData.dur); }
    },
  };
}
