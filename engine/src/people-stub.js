// Stand-in for people.js in builds without the Rocketbox crowd (the default). `CROWD3D=1 npm run build:demo` bundles the real one.
export function createCrowd() { throw new Error('this build does not include the Rocketbox crowd (build with CROWD3D=1)'); }
