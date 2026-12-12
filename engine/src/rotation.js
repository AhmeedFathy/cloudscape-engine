// Camera orientation convention shared by the old single-file shader and the three.js camera.
// Angles are degrees: pitch about X, yaw about Y, roll about Z, composed as R = Ry(yaw) * Rx(pitch) * Rz(roll),
// which is THREE.Euler order 'YXZ' with (x, y, z) = (pitch, yaw, roll) in radians. The camera looks down -Z.
const D2R = Math.PI / 180;

/** Apply the page's pitch/yaw/roll (degrees) to a THREE.Object3D (camera). */
export function setCameraAngles(camera, pitch, yaw, roll) {
  camera.rotation.set(pitch * D2R, yaw * D2R, roll * D2R, 'YXZ');
}

/** The original hand-written matrix (column-major 3x3), kept as the reference for the numeric test. */
export function rotMat(pitch, yaw, roll) {
  const d = Math.PI / 180, cp = Math.cos(pitch * d), sp = Math.sin(pitch * d), cy = Math.cos(yaw * d), sy = Math.sin(yaw * d), cr_ = Math.cos(roll * d), sr = Math.sin(roll * d);
  const Ry = [[cy, 0, sy], [0, 1, 0], [-sy, 0, cy]];
  const Rx = [[1, 0, 0], [0, cp, -sp], [0, sp, cp]];
  const Rz = [[cr_, -sr, 0], [sr, cr_, 0], [0, 0, 1]];
  const mul = (A, B) => A.map((r, i) => B[0].map((_, j) => r[0] * B[0][j] + r[1] * B[1][j] + r[2] * B[2][j]));
  const M = mul(mul(Ry, Rx), Rz);
  return [M[0][0], M[1][0], M[2][0], M[0][1], M[1][1], M[2][1], M[0][2], M[1][2], M[2][2]]; // column-major
}
