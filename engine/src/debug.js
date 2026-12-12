// Temporary depth-compositing proof, enabled only by the URL flag ?debugCube.
// A lit cube at x 2.4, y 2, z -40 inside the carved flight corridor: clouds in front of it must fog/occlude it,
// clouds behind it must not show through.
import * as THREE from 'three';

export function addDebugCube(sky) {
  const cube = new THREE.Mesh(new THREE.BoxGeometry(3, 3, 3), new THREE.MeshLambertMaterial({ color: 0xff6a3d }));
  cube.position.set(2.4, 2, -40);
  const light = new THREE.DirectionalLight(0xffffff, 3);
  const ambient = new THREE.AmbientLight(0x8899aa, 1.2);
  // Follow the page's sun so the cube is lit like the clouds around it.
  cube.onBeforeRender = () => { light.position.copy(sky.pass.uniforms.uSunDir.value).multiplyScalar(10); light.updateMatrixWorld(); };
  sky.scene.add(cube, light, ambient);
  return cube;
}
