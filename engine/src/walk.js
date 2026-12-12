// Free walking on the ground plane: circle-vs-circle collisions against every standing person, circle-vs-box / circle-vs-circle against the
// venue (barrier line, FOH tent, light towers) and a walk boundary. The visitor slides along whatever blocks them.
// All coordinates here are WORLD units (1 unit = 100 m, like the camera); radii are in metres (converted inside).
const M = 0.01;

export function createWalker({ origin, bounds, rects, circles }) {
  // origin: world (x, z) of the venue root (people are stored root-local, in metres); bounds / rects / circles: root-local metres.
  const people = { x: new Float32Array(0), z: new Float32Array(0), r: new Float32Array(0), n: 0 };
  const cell = 2.0, grid = new Map(), key = (i, j) => i * 4096 + j;
  let visible = 0;
  const api = {
    CAM_R: 0.22,
    /** colliders: Float32Arrays root-local metres (x, z, radius), `n` valid entries in generation order. */
    setPeople(xs, zs, rs) {
      people.x = xs; people.z = zs; people.r = rs; people.n = xs.length; visible = xs.length;
      grid.clear();
      for (let i = 0; i < people.n; i++) { const k = key(Math.floor(xs[i] / cell + 2048), Math.floor(zs[i] / cell + 2048)); (grid.get(k) || grid.set(k, []).get(k)).push(i); }
    },
    setVisible(n) { visible = Math.min(people.n, n); },
    /** Push a root-local metre position out of everything; returns [x, z]. */
    resolveLocal(x, z, rc = api.CAM_R) {
      for (let pass = 0; pass < 4; pass++) {
        let moved = false;
        // people
        const gi = Math.floor(x / cell + 2048), gj = Math.floor(z / cell + 2048);
        for (let a = -1; a <= 1; a++) for (let b = -1; b <= 1; b++) {
          const lst = grid.get(key(gi + a, gj + b)); if (!lst) continue;
          for (const i of lst) {
            if (i >= visible) continue;
            const dx = x - people.x[i], dz = z - people.z[i], rr = people.r[i] + rc, d2 = dx * dx + dz * dz;
            if (d2 < rr * rr) { const d = Math.sqrt(d2); if (d < 1e-6) x += rr; else { const k = (rr - d) / d; x += dx * k; z += dz * k; } moved = true; }
          }
        }
        for (const [cx, cz, cr] of circles) {
          const dx = x - cx, dz = z - cz, rr = cr + rc, d2 = dx * dx + dz * dz;
          if (d2 < rr * rr) { const d = Math.sqrt(d2) || 1e-6, k = (rr - d) / d; x += dx * k; z += dz * k; moved = true; }
        }
        for (const [x0, z0, x1, z1] of rects) {
          if (x > x0 - rc && x < x1 + rc && z > z0 - rc && z < z1 + rc) {
            // nearest point of the box; outside the box it is a circle against a corner, inside it exits through the closest side
            const nx = Math.max(x0, Math.min(x, x1)), nz = Math.max(z0, Math.min(z, z1));
            const dx = x - nx, dz = z - nz, d2 = dx * dx + dz * dz;
            if (d2 > 1e-10) { if (d2 < rc * rc) { const d = Math.sqrt(d2), k = (rc - d) / d; x += dx * k; z += dz * k; moved = true; } }
            else {
              const l = x - x0, rgt = x1 - x, t = z - z0, bt = z1 - z, m = Math.min(l, rgt, t, bt);
              if (m === l) x = x0 - rc; else if (m === rgt) x = x1 + rc; else if (m === t) z = z0 - rc; else z = z1 + rc; moved = true;
            }
          }
        }
        x = Math.max(bounds.x0, Math.min(bounds.x1, x)); z = Math.max(bounds.z0, Math.min(bounds.z1, z));
        if (!moved) break;
      }
      return [x, z];
    },
    /** World units: resolve a position (e.g. after a teleport). */
    resolve(wx, wz) { const [x, z] = api.resolveLocal((wx - origin.x) / M, (wz - origin.z) / M); return [origin.x + x * M, origin.z + z * M]; },
    /** World units: move by (dx, dz) with sliding; steps never exceed 0.12 m so nobody is tunnelled through. Returns [x, z]. */
    move(wx, wz, dx, dz) {
      let x = (wx - origin.x) / M, z = (wz - origin.z) / M; const ex = dx / M, ez = dz / M;
      const n = Math.max(1, Math.ceil(Math.hypot(ex, ez) / 0.12));
      for (let i = 0; i < n; i++) { x += ex / n; z += ez / n; [x, z] = api.resolveLocal(x, z); }
      return [origin.x + x * M, origin.z + z * M];
    },
    /** Distance (metres) from a world position to the nearest visible person's centre, and that person's radius + the margin to touching. */
    nearest(wx, wz) {
      const x = (wx - origin.x) / M, z = (wz - origin.z) / M; let best = 1e9, br = 0, bi = -1;
      for (let i = 0; i < visible; i++) { const d = Math.hypot(x - people.x[i], z - people.z[i]); if (d - people.r[i] < best - br) { best = d; br = people.r[i]; bi = i; } }
      return { d: best, r: br, i: bi, clearance: best - br };
    },
    bounds,
  };
  return api;
}
