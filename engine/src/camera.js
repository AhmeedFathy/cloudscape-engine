// Camera model: ascent keys, chapter track, scroll route spline and the dive keys.
// Ported verbatim from Cloudscape.html (browser units, angles in degrees, fov = vertical).
import bankFrames from './assets/bankFrames.json';
import { clamp, sstep, lin, norm } from './util.js';

export const DUR = 14;
// Camera keyframes: z forward, y height, angles in degrees, fov = vertical
export const KEYS = [
  { t: 0,    z: 0,     y: 0.9, pitch: 38, yaw: 0,    roll: 0,    fov: 54 },
  { t: 3.5,  z: -4.8,  y: 1.3, pitch: 24, yaw: 5,    roll: -1.5, fov: 51 },
  { t: 6.5,  z: -11,   y: 2.4, pitch: 8,  yaw: 3,    roll: 1,    fov: 47 },
  { t: 8.5,  z: -15.5, y: 3.7, pitch: 1,  yaw: -1,   roll: 0.5,  fov: 44 },
  { t: 11.5, z: -21.5, y: 4.6, pitch: -5, yaw: -3,   roll: 0,    fov: 40 },
  { t: 14,   z: -24.5, y: 4.75, pitch: -6, yaw: -3.5, roll: 0,   fov: 38 },
];
export const pathX = z => 1.4 * Math.sin(z * 0.11);

export function cr(p0, p1, p2, p3, u) {
  const u2 = u * u, u3 = u2 * u;
  return 0.5 * ((2 * p1) + (-p0 + p2) * u + (2 * p0 - 5 * p1 + 4 * p2 - p3) * u2 + (-p0 + 3 * p1 - 3 * p2 + p3) * u3);
}
export function camAt(t) {
  t = clamp(t, 0, DUR);
  let i = 0; while (i < KEYS.length - 2 && t > KEYS[i + 1].t) i++;
  const k0 = KEYS[Math.max(0, i - 1)], k1 = KEYS[i], k2 = KEYS[i + 1], k3 = KEYS[Math.min(KEYS.length - 1, i + 2)];
  const u = (t - k1.t) / (k2.t - k1.t);
  const o = {};
  for (const f of ['z', 'y', 'pitch', 'yaw', 'roll', 'fov']) o[f] = cr(k0[f], k1[f], k2[f], k3[f], u);
  o.x = pathX(o.z);
  o.sunMix = sstep(3.5, 9.5, t);
  return o;
}
export { rotMat } from './rotation.js';
export function sunFor(a, override) {
  const dHigh = [0.3, 0.8, -0.75], dLow = [-0.05, 0.06, -1];
  const dir = override || norm(dHigh.map((v, i) => v + (dLow[i] - v) * a));
  const cHigh = [0.957, 0.961, 0.953], cLow = [0.663, 0.847, 0.910];
  const col = cHigh.map((v, i) => lin(v + (cLow[i] - v) * a) * (1 + 0.25 * a));
  return { dir, col };
}

/* ---------- scroll camera track ---------- */
export const HI = norm([0.3, 0.8, -0.75]), LOW = norm([-0.06, 0.025, -1]), NIGHT = norm([-0.05, -0.02, -1]);
export const hero = camAt(12.5);
// s = chapter coordinate (0 = Takeoff centred … 5 = Next flight centred)
export const TRACK = [
  { s: 0,    z: hero.z, y: hero.y, pitch: hero.pitch, yaw: hero.yaw, roll: 0, fov: hero.fov, mix: 1, rays: 0, sun: null, I: 1 },
  { s: 0.55, z: -31,   y: 2.9,  pitch: -10, yaw: -2, roll: 2,  fov: 48, mix: 0.7, rays: 0.3, sun: null, I: 1 },
  { s: 1,    z: -52,   y: 0.65, pitch: 58,  yaw: 4,  roll: -1, fov: 62, mix: 0,   rays: 1, sun: HI, I: 1 },
  { s: 1.5,  z: -60,   y: 2.5,  pitch: 16,  yaw: 10, roll: 1,  fov: 50, mix: 0.4, rays: 0.4, sun: null, I: 1 },
  { s: 2, z: -52, y: 4.3, pitch: 0.5, yaw: 10, roll: -0.6, fov: 42, mix: 0.7, rays: 0, sun: null, I: 1 },
  { s: 3,    z: -80,   y: 5.1, pitch: -1.5, yaw: -2, roll: 0, fov: 27, mix: 1, rays: 0, sun: LOW, I: 1 },
  { s: 4, z: -92, y: 12, pitch: -12, yaw: 4, roll: 0, fov: 50, mix: 0.95, rays: 0, sun: null, I: 0.9 },
  { s: 5,    z: -101,  y: 4.6,  pitch: 16,  yaw: -4, roll: 0,  fov: 48, mix: 1, rays: 0, sun: NIGHT, I: 0.45 },
];
TRACK.forEach(k => { const def = sunFor(k.mix).dir; k.sd = k.sun || def; });
export function trackAt(s) {
  s = clamp(s, 0, 5);
  let i = 0; while (i < TRACK.length - 2 && s > TRACK[i + 1].s) i++;
  const k0 = TRACK[Math.max(0, i - 1)], k1 = TRACK[i], k2 = TRACK[i + 1], k3 = TRACK[Math.min(TRACK.length - 1, i + 2)];
  const u = clamp((s - k1.s) / (k2.s - k1.s), 0, 1), us = u * u * (3 - 2 * u);
  const o = {};
  for (const f of ['z', 'y', 'pitch', 'yaw', 'roll', 'fov']) o[f] = cr(k0[f], k1[f], k2[f], k3[f], u);
  for (const f of ['mix', 'rays', 'I']) o[f] = k1[f] + (k2[f] - k1[f]) * us;
  o.sd = norm(k1.sd.map((v, j) => v + (k2.sd[j] - v) * us));
  o.x = pathX(o.z);
  return o;
}
export function lerpCam(a, b, w) {
  const o = {};
  for (const f of ['x', 'y', 'z', 'pitch', 'yaw', 'roll', 'fov', 'mix', 'rays', 'I']) o[f] = a[f] + (b[f] - a[f]) * w;
  o.sd = norm(a.sd.map((v, j) => v + (b.sd[j] - v) * w));
  return o;
}
export function introCam(t) {
  const c = camAt(t), sun = sunFor(c.sunMix);
  return { x: c.x, y: c.y, z: c.z, pitch: c.pitch, yaw: c.yaw, roll: c.roll, fov: c.fov, mix: c.sunMix, rays: 1 - sstep(3, 8.5, t), I: 1, sd: sun.dir };
}

export const DIVE_KEYS=[ // camera over time (s) through the carved slot, out under the deck, down to the crowd (browser units, degrees)
  {t:0.65,x:2.4,y:4.9,z:-48.5,pitch:-58,yaw:0,roll:0,fov:52},
  {t:1.25,x:2.4,y:1.2,z:-49.1,pitch:-62,yaw:0,roll:0,fov:58},
  {t:1.75,x:2.4,y:-2.4,z:-50.6,pitch:-40,yaw:0,roll:0,fov:60},   // out of the slot: end of the 'sky' phase
  {t:2.55,x:2.3,y:-4.6,z:-56.5,pitch:-13,yaw:0,roll:-2,fov:56},  // the open-air drop: the fastest part (about 8 units/s)
  {t:3.5,x:2.1,y:-5.8,z:-60.0,pitch:-5,yaw:0,roll:1,fov:52},
  {t:4.25,x:2.03,y:-5.96,z:-61.2,pitch:-2,yaw:0,roll:0,fov:50},
  {t:5.0,x:2.0,y:-5.983,z:-61.50,pitch:1.5,yaw:0,roll:0,fov:50}   // arrival, eye level behind the crowd; the last ~1.2 s ease in
];
export const DIVE_END=DIVE_KEYS[DIVE_KEYS.length-1].t;
export const DIVE_SKY=DIVE_KEYS[2].t;      // end of the slot passage ('sky' phase)
export const DIVE_K=DIVE_END/8.4;          // scale of the original 8.4 s timeline: other dive timings (glow, night) are written against it
export const DIVE_CH=['x','y','z','pitch','yaw','roll','fov'];
/** Smooth Hermite through the keys, velocity-continuous (finite-difference tangents), at rest at both ends. */
export function diveCamAt(t,s){
  const ks=[Object.assign({t:0},s),...DIVE_KEYS];
  t=clamp(t,0,DIVE_END);
  let i=0;while(i<ks.length-2&&t>ks[i+1].t)i++;
  const A=ks[i],B=ks[i+1],h=B.t-A.t,u=(t-A.t)/h,u2=u*u,u3=u2*u;
  const h00=2*u3-3*u2+1,h10=u3-2*u2+u,h01=-2*u3+3*u2,h11=u3-u2,o={};
  for(const k of DIVE_CH){
    const tan=j=>(j===0||j===ks.length-1)?0:(ks[j+1][k]-ks[j-1][k])/(ks[j+1].t-ks[j-1].t);
    o[k]=h00*A[k]+h10*h*tan(i)+h01*B[k]+h11*h*tan(i+1);
  }
  return o;
}

export function bankAt(progress) {
  const frame=clamp(progress,0,1)*(bankFrames.length-1), i=Math.floor(frame);
  const a=bankFrames[i], b=bankFrames[Math.min(i+1,bankFrames.length-1)];
  const [x,y,z,pitch,yaw,roll,fov]=a.map((v,k)=>v+(b[k]-v)*(frame-i));
  const mix=sstep(.35,.95,progress);
  return {x,y,z,pitch,yaw,roll,fov,mix,sd:norm([-.39,.32,-.85]),I:1,rays:1-sstep(.3,.85,progress)};
}
// Stage B: route 6 = #below top (the party). The scroll descent mirrors the card dive: route ROUTE_DIVE is where the camera reaches DIVE_KEYS[0] (above the slot),
// ROUTE_TURN is where the descent starts to move; tEq(route) is the equivalent dive time (seconds) that drives the lighting and the world.
export const ROUTE_TURN = 5.12, ROUTE_DIVE = 5.55;
export function tEq(route) {
  const t0 = DIVE_KEYS[0].t;
  if (route <= ROUTE_TURN) return 0;
  if (route < ROUTE_DIVE) return t0 * sstep(ROUTE_TURN, ROUTE_DIVE, route);
  return Math.min(DIVE_END, t0 + (route - ROUTE_DIVE) * (DIVE_END - t0) / (6 - ROUTE_DIVE));
}
// The scroll copies of DIVE_KEYS look a little higher after the slot (the card dive itself is unchanged): the stage lights and beams come into frame as soon as the camera is out of the slot.
const SCROLL_PITCH = { 1.25: -50, 1.75: -30, 2.55: -10 };
export function routeCam(route, layout = { H: [1, 1, 1, 1, 1, 1] }) {
  if (route <= 1) return bankAt(Math.max(0, route));
  route = Math.min(route, 6);
  const CH = ['x', 'y', 'z', 'pitch', 'yaw', 'roll', 'fov'];
  // older callers pass 5 segments: the last one repeats
  const H = layout.H.length >= 6 ? layout.H : [...layout.H, ...Array(6 - layout.H.length).fill(layout.H[layout.H.length - 1])], hk = H.join();
  if (!routeCam.poses) {
    // Pass 2: Cloud Line -> Experiences. Route 1 = #feeling top, route 2 = #experiences top.
    const PASS2 = [
      // Pitch stays near -2.6 through the glide so the sun disc sits just above frame (glow only).
      { r: 1.18, x: 2.1, y: 5.3, z: -27.8, pitch: -9.0, yaw: -2.5, roll: 1.0, fov: 39.5 }, // clear the ridge
      { r: 1.36, x: 1.5, y: 5.8, z: -32.8, pitch: -8.4, yaw: 0.0, roll: 0.3, fov: 40.5 },  // settle into the glide
      { r: 1.62, x: 0.9, y: 5.9, z: -40.0, pitch: -5.0, yaw: 2.0, roll: 0.0, fov: 41.0 },  // end of the horizon moment
    ];
    // Pass 3: Experiences -> Afterglow. Route 2 = #experiences top, route 3 = #afterglow top.
    const PASS3 = [
      { r: 2.25, x: 0.55, y: 4.40, z: -54.6, pitch: 0.2,  yaw: 7.5,  roll: -0.4, fov: 41.0 }, // reading hold: slow drift while the cards are read
      { r: 2.55, x: -0.2, y: 4.95, z: -63.5, pitch: -0.6, yaw: 2.5,  roll: 0.3,  fov: 35.0 }, // lift over the tops, lens starts to lengthen
      { r: 2.80, x: -0.7, y: 5.10, z: -74.0, pitch: -1.3, yaw: -1.2, roll: 0.1,  fov: 29.5 }, // long lens toward the low sun
    ];
    // Pass 4: Afterglow -> Community. Route 3 = #afterglow top, route 4 = #community top. A pull-back reveal.
    const PASS4 = [
      { r: 3.25, x: -0.75, y: 5.25, z: -82.0, pitch: -2.0,  yaw: -1.8, roll: 0.0, fov: 28.0 }, // hold: slow drift while the light modes are tried
      { r: 3.55, x: -0.20, y: 7.60, z: -86.0, pitch: -6.5,  yaw: 0.5,  roll: 0.5, fov: 36.0 }, // climb, lens widening
      { r: 3.80, x: 0.30,  y: 10.6, z: -90.0, pitch: -10.5, yaw: 3.0,  roll: 0.3, fov: 45.0 }, // high above the cloud sea
    ];
    // Pass 5: Community -> Closing. Route 4 = #community top, route 5 = #next-flight top. "Back to earth": a descent into night.
    const PASS5 = [
      // The turn is spread evenly over 4.25-5: peak yaw rate about 17 deg per 100 px at 1280x720 once .closing-gap is 110svh (was 36).
      { r: 4.25, x: 1.0,  y: 11.7, z: -92.8, pitch: -12.4, yaw: 6.0,   roll: 0.0, fov: 49.6 }, // hold: slow drift
      { r: 4.40, x: 1.24, y: 9.97, z: -90.5, pitch: -9.32, yaw: 44.0,  roll: 0.0, fov: 47.97 }, // the descent starts to turn toward the doorway
      { r: 4.55, x: 1.47, y: 8.23, z: -86.4, pitch: -6.22, yaw: 83.0,  roll: 0.0, fov: 46.34 },
      { r: 4.70, x: 1.72, y: 6.40, z: -80.7, pitch: -2.97, yaw: 125.0, roll: 0.0, fov: 44.63 },
      { r: 4.85, x: 1.90, y: 5.05, z: -77.4, pitch: -2.4, yaw: 156.0, roll: 0.0, fov: 43.3 },  // Stage B: the descent keeps moving through route 5 (it no longer comes to rest there)
    ];
    // Stage B: Closing -> the party. Route 5 = #next-flight top, route 6 = #below top. A spiral descent into the lit doorway: the camera glides toward the slot over the night deck,
    // pitching steeply down while the yaw keeps turning (174 -> 360, the same direction as Pass 5), then plunges through it along DIVE_KEYS (scroll mirrors dive time).
    const PASS6 = [
      { r: 5.04, x: 2.06, y: 3.62, z: -71.58, pitch: -3.4, yaw: 184.2, roll: 0.0, fov: 42 },
      { r: 5.08, x: 1.11, y: 3.67, z: -68.67, pitch: -5, yaw: 197.9, roll: 0.0, fov: 42.1 },
      { r: 5.12, x: -1.44, y: 3.76, z: -65.32, pitch: -7.1, yaw: 215.7, roll: 0.0, fov: 42.5 },
      { r: 5.16, x: -4.84, y: 3.87, z: -60.84, pitch: -9.6, yaw: 235.4, roll: 0.0, fov: 43.2 },
      { r: 5.2, x: -7.45, y: 3.99, z: -55.33, pitch: -12.3, yaw: 255.1, roll: 0.0, fov: 44.1 },
      { r: 5.24, x: -7.88, y: 4.13, z: -49.51, pitch: -14.9, yaw: 274.8, roll: 0.0, fov: 45.1 },
      { r: 5.28, x: -5.72, y: 4.27, z: -45.09, pitch: -17.8, yaw: 294.6, roll: 0.0, fov: 46.3 },
      { r: 5.32, x: -2.86, y: 4.41, z: -43.46, pitch: -21.3, yaw: 313.8, roll: 0.0, fov: 47.5 },
      { r: 5.36, x: -0.48, y: 4.54, z: -43.38, pitch: -25.3, yaw: 330.7, roll: 0.0, fov: 48.7 },
      { r: 5.4, x: 1.13, y: 4.66, z: -44.08, pitch: -29.9, yaw: 344, roll: 0.0, fov: 49.8 },
      { r: 5.44, x: 2, y: 4.76, z: -45.19, pitch: -35.4, yaw: 353, roll: 0.0, fov: 50.7 },
      { r: 5.48, x: 2.33, y: 4.84, z: -46.38, pitch: -42.1, yaw: 358, roll: 0.0, fov: 51.5 },
      { r: 5.52, x: 2.4, y: 4.89, z: -47.74, pitch: -51.7, yaw: 359.8, roll: 0.0, fov: 51.9 },
    ];
    const e0 = bankAt(1), e4 = trackAt(2), e6 = trackAt(3), e8 = trackAt(4), e10 = Object.assign(trackAt(5), { x: 2.1, y: 3.6, z: -74.0, pitch: -2.0, yaw: 174, roll: 0, fov: 42 }); // closing: low over the night deck, looking back at the lavender doorway
    routeCam.poses = [Object.assign({ r: 1 }, e0), ...PASS2, Object.assign({ r: 2 }, e4), ...PASS3, Object.assign({ r: 3 }, e6), ...PASS4, Object.assign({ r: 4 }, e8), ...PASS5, Object.assign({ r: 5 }, e10), ...PASS6, ...DIVE_KEYS.map((k, i) => Object.assign({}, k, { r: i === DIVE_KEYS.length - 1 ? 6 : ROUTE_DIVE + (k.t - DIVE_KEYS[0].t) * (6 - ROUTE_DIVE) / (DIVE_END - DIVE_KEYS[0].t), yaw: 360 }, SCROLL_PITCH[k.t] !== undefined ? { pitch: SCROLL_PITCH[k.t] } : null))];
    routeCam.e10 = routeCam.poses.find(k => k.r === 5);
  }
  if (routeCam.hk !== hk) {
    // Tangents in units per scroll pixel; u = scroll distance from the top of the page.
    const keys = routeCam.poses;
    const uOf = r => {
      const f = Math.min(Math.floor(r), 5);
      let s = 0; for (let j = 0; j < f; j++) s += H[j];
      return s + (r - f) * H[f];
    };
    keys.forEach(k => { k.u = uOf(k.r); });
    const last = bankFrames.length - 1;
    const m = keys.map(() => ({}));
    CH.forEach((k, c) => {
      m[0][k] = (bankFrames[last][c] - bankFrames[last - 1][c]) * last / H[0];
      // The party is the end of the page: every channel arrives at rest at route 6.
      m[keys.length - 1][k] = 0;
    });
    for (let i = 1; i < keys.length - 1; i++)
      for (const k of CH) m[i][k] = (keys[i + 1][k] - keys[i - 1][k]) / (keys[i + 1].u - keys[i - 1].u);
    routeCam.m = m; routeCam.hk = hk;
  }
  const keys = routeCam.poses, m = routeCam.m;
  const uq = (() => { const f = Math.min(Math.floor(route), 5); let s = 0; for (let j = 0; j < f; j++) s += H[j]; return s + (route - f) * H[f]; })();
  let i = 0; while (i < keys.length - 2 && uq > keys[i + 1].u) i++;
  const A = keys[i], B = keys[i + 1], h = B.u - A.u, t = (uq - A.u) / h;
  const t2 = t * t, t3 = t2 * t;
  const h00 = 2 * t3 - 3 * t2 + 1, h10 = t3 - 2 * t2 + t, h01 = -2 * t3 + 3 * t2, h11 = t3 - t2;
  const o = {};
  for (const k of CH) o[k] = h00 * A[k] + h10 * h * m[i][k] + h01 * B[k] + h11 * h * m[i + 1][k];
  // Hold the ascent's sun through the horizon moment, then ease to the Experiences light, then to the Afterglow light.
  const L = route < 2 ? [keys[0], keys[4], sstep(1.55, 2, route)]
    : route < 3 ? [keys[4], keys[8], sstep(2.3, 2.95, route)]
    : route < 4 ? [keys[8], keys[12], sstep(3.35, 3.95, route)]
    : [keys[12], routeCam.e10, sstep(4.35, 4.95, route)]; // the closing (night) light holds through the descent; main.js adds the dive's darkening
  for (const f of ['mix', 'I', 'rays']) o[f] = L[0][f] + (L[1][f] - L[0][f]) * L[2];
  o.sd = norm(L[0].sd.map((v, j) => v + (L[1].sd[j] - v) * L[2]));
  return o;
}
