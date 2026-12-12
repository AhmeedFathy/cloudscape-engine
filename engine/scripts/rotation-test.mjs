// Verifies that the three.js camera (Euler 'YXZ') reproduces the old rotMat basis.
// For random + corner-case cameras: compare rotMat(pitch,yaw,roll) columns (right, up, back) with the
// PerspectiveCamera's matrixWorld basis, and the view direction used by the old shader, rd = M * (0,0,-1).
import * as THREE from 'three';
import { rotMat, setCameraAngles } from '../src/rotation.js';

const cam = new THREE.PerspectiveCamera(50, 16 / 9, 0.05, 500);
let max = 0, worst = null, n = 0;
const rnd = (a, b) => a + Math.random() * (b - a);
const cases = [[0, 0, 0], [58, 4, -1], [-12, 4, 0], [16, -4, 0], [38, 0, -2], [-90, 30, 5], [89, -170, 12], [-6.5, 0.5, 0.5]];
for (let i = 0; i < 2000; i++) cases.push([rnd(-90, 90), rnd(-180, 180), rnd(-30, 30)]);
for (const [p, y, r] of cases) {
  setCameraAngles(cam, p, y, r);
  cam.position.set(rnd(-5, 5), rnd(-2, 9), rnd(-100, 0));
  cam.updateMatrixWorld(true);
  const m = rotMat(p, y, r);                 // column-major 3x3
  const e = cam.matrixWorld.elements;        // column-major 4x4: cols at 0..2, 4..6, 8..10
  const t = [e[0], e[1], e[2], e[4], e[5], e[6], e[8], e[9], e[10]];
  let err = 0; for (let k = 0; k < 9; k++) err = Math.max(err, Math.abs(m[k] - t[k]));
  // shader ray for a pixel offset: rd = normalize(M * (u*th, v*th, -1))
  const uv = [0.7, -0.4], th = Math.tan(50 * Math.PI / 360);
  const v = [uv[0] * th, uv[1] * th, -1];
  const mul = a => [0, 1, 2].map(r_ => a[r_] * v[0] + a[3 + r_] * v[1] + a[6 + r_] * v[2]);
  const d0 = mul(m), d1 = mul(t); for (let k = 0; k < 3; k++) err = Math.max(err, Math.abs(d0[k] - d1[k]));
  n++; if (err > max) { max = err; worst = [p, y, r]; }
}
console.log(`rotation convention: ${n} cameras, max basis error ${max.toExponential(3)} (worst case pitch/yaw/roll ${JSON.stringify(worst)})`);
if (max > 1e-6) { console.error('FAIL'); process.exit(1); }
console.log('PASS');
