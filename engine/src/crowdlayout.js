// Crowd layout for free walking (pure functions, metres, root-local: x across the venue, z away from the stage, the stage front at z = 0).
//
//  * The walkable crowd: small conversational groups of 1-4 people facing the stage, irregular, denser towards the barrier, with a clear
//    gap of at least MIN_GAP between any two groups (so the visitor, a 0.44 m wide circle, can always get between them), no straight lane.
//    Instances come out in generation order, so a prefix of the list is an even thinning (the low tier shows the first half).
//  * The rear band: people far behind the reachable area (12 m or more from anywhere the visitor can stand). Only people whose photos
//    cannot stand being seen from the front or the side live there (back-only photos, jumpers), plus a few extra ordinary people.
import { rng } from './util.js';

export const MIN_GAP = 0.62;         // metres of clear floor between any two groups of people

/** persons: [{ idx, radius, cls }] pools already filtered by the caller. Returns { crowd: [...], extras: [...] } of
 *  { x, z, yaw, pi, mirror, r, group } (x, z in metres, yaw: facing heading, 0 = towards -z = the stage). */
export function layoutCrowd({ pool, extraPool, area, rects, circles, total, extraCount, seed, rear }) {
  const r = rng(seed);
  const cell = 2.0, grid = new Map(), key = (i, j) => i * 4096 + j;
  const put = o => { const k = key(Math.floor(o.x / cell + 2048), Math.floor(o.z / cell + 2048)); (grid.get(k) || grid.set(k, []).get(k)).push(o); };
  const each = (x, z, rad, fn) => { const n = Math.ceil(rad / cell) + 1, gi = Math.floor(x / cell + 2048), gj = Math.floor(z / cell + 2048);
    for (let a = -n; a <= n; a++) for (let b = -n; b <= n; b++) for (const o of grid.get(key(gi + a, gj + b)) || []) if (fn(o)) return true; return false; };
  const blocked = (x, z, rad) => {
    if (x < area.x0 + rad || x > area.x1 - rad || z < area.z0 + rad || z > area.z1 - rad) return true;
    for (const [x0, z0, x1, z1] of rects) if (x > x0 - rad && x < x1 + rad && z > z0 - rad && z < z1 + rad) return true;
    for (const [cx, cz, cr] of circles) if (Math.hypot(x - cx, z - cz) < cr + rad) return true;
    return false;
  };
  const wsum = pool.list.reduce((s, p) => s + p.w, 0);
  const placedPersons = [];
  const pick = (x, z, avoid) => {
    let best = null;
    for (let k = 0; k < 16; k++) {
      let u = r() * wsum, p = pool.list[pool.list.length - 1];
      for (const q of pool.list) { u -= q.w; if (u <= 0) { p = q; break; } }
      best = best || p;
      if (avoid.includes(p.idx)) continue;
      let ok = true;
      for (const o of placedPersons) if (o.pi === p.idx && Math.hypot(o.x - x, o.z - z) < 4.0) { ok = false; break; }
      if (ok) return p;
    }
    return best;
  };

  // ---- the walkable crowd
  const crowd = [];
  const D = area.z1 - area.z0, W = (area.x1 - area.x0) / 2, cxm = (area.x1 + area.x0) / 2;
  let tries = 0, gid = 0;
  const sizeW = [[1, 0.10], [2, 0.34], [3, 0.36], [4, 0.20]];
  while (crowd.length < total && tries++ < 60000) {
    const u = r(), z = area.z0 + u * D, x = cxm + (r() * 2 - 1) * W;
    // denser towards the stage, thinner towards the sides
    if (r() > (1 - 0.74 * u) * (1 - 0.38 * Math.abs(x - cxm) / W)) continue;
    let k = 1, q = r() * 1.0; for (const [n, w] of sizeW) { q -= w; if (q <= 0) { k = n; break; } }
    if (crowd.length + k > total) k = total - crowd.length;
    // the group faces the stage with a little spread; members stand side by side along an axis square to the facing, staggered a little
    const axis = (r() * 2 - 1) * 0.5;                      // radians off "square to the stage"
    const gap = MIN_GAP + 0.55 * u + r() * 0.35;
    const members = [];
    let okAll = true, off = 0, prev = null;
    const avoid = [];
    for (let m = 0; m < k; m++) {
      const p = pick(x, z, avoid); avoid.push(p.idx);
      const rad = p.radius;
      if (prev) off += prev.radius + rad + 0.06 + r() * 0.16; else off = 0;
      members.push({ p, rad, off }); prev = p;
    }
    const total_w = members.length ? members[members.length - 1].off : 0;
    const ca = Math.cos(axis), sa = Math.sin(axis);
    for (const m of members) {
      const t = m.off - total_w / 2, st = (r() * 2 - 1) * 0.18;      // stagger depth
      const mx = x + t * ca - st * sa, mz = z + t * sa + st * ca;
      m.x = mx; m.z = mz;
      if (blocked(mx, mz, m.rad)) { okAll = false; break; }
      if (each(mx, mz, m.rad + gap + 1.0, o => Math.hypot(o.x - mx, o.z - mz) < o.r + m.rad + gap)) { okAll = false; break; }
    }
    if (!okAll) continue;
    gid++;
    const baseYaw = (r() * 2 - 1) * 0.30;   // the whole group's heading, off the stage axis by up to ~17 degrees
    for (const m of members) {
      // face the middle of the stage: the heading towards (0, -6) from here, then the group's own turn and a personal one
      const head = Math.atan2(-m.x, 6 + m.z);
      const o = { x: m.x, z: m.z, yaw: head * 0.85 + baseYaw + (r() * 2 - 1) * 0.22, pi: m.p.idx, mirror: r() < 0.5 ? 1 : 0, r: m.rad, group: gid, extra: 0 };
      crowd.push(o); put(o); placedPersons.push(o);
    }
  }

  // ---- the rear band: far behind everything the visitor can reach
  const extras = [];
  const ex = extraPool;
  if (ex && ex.list.length) {
    const ew = ex.list.reduce((s, p) => s + p.w, 0);
    let t2 = 0;
    while (extras.length < extraCount && t2++ < 4000) {
      const x = rear.x0 + r() * (rear.x1 - rear.x0), z = rear.z0 + r() * (rear.z1 - rear.z0);
      if (Math.abs(x) < 5) continue;                                   // keep the dive's descent corridor clear
      if (extras.some(o => Math.hypot(o.x - x, o.z - z) < 1.5)) continue;
      let u = r() * ew, p = ex.list[ex.list.length - 1];
      for (const q of ex.list) { u -= q.w; if (u <= 0) { p = q; break; } }
      extras.push({ x, z, yaw: (r() * 2 - 1) * 0.5, pi: p.idx, mirror: r() < 0.5 ? 1 : 0, r: p.radius, group: -1, extra: 1 });
    }
  }
  return { crowd, extras, groups: gid };
}
