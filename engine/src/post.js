// Post chain: HDR cloud output -> bloom (threshold + dual-filter down/up chain) -> final grade to the canvas.
// Order decision: bloom is added in LINEAR light, before the ACES tone map, so a hot light spreads its energy and is then
// compressed with the rest of the image (a bloom added after ACES would just be a pale halo). The grain/dither is the last
// step, in display space, at 1/255 so it only breaks up banding in the dark gradients.
import * as THREE from 'three';

const VS = `in vec3 position; out vec2 vUv; void main(){ vUv = position.xy*.5+.5; gl_Position = vec4(position.xy,0.,1.); }`;
const HEAD = `precision highp float; precision highp sampler2D; in vec2 vUv; out vec4 outColor;\n`;

const PRE_FS = HEAD + `
uniform sampler2D tSrc; uniform vec2 uTexel; uniform float uThr; uniform float uKnee;
vec3 fetch(vec2 o){ return min(texture(tSrc, vUv + o*uTexel).rgb, vec3(7.)); }
void main(){
  vec3 c = (fetch(vec2(-.5,-.5)) + fetch(vec2(.5,-.5)) + fetch(vec2(-.5,.5)) + fetch(vec2(.5,.5)))*.25;
  float br = max(c.r, max(c.g, c.b));
  float soft = clamp(br - uThr + uKnee, 0., 2.*uKnee); soft = soft*soft/(4.*uKnee + 1e-4);
  c *= max(soft, br - uThr)/max(br, 1e-4);
  outColor = vec4(c, 1.);
}`;
const DOWN_FS = HEAD + `
uniform sampler2D tSrc; uniform vec2 uTexel;
vec3 f(vec2 o){ return texture(tSrc, vUv + o*uTexel).rgb; }
void main(){ // 13-tap Jimenez downsample
  vec3 a=f(vec2(-2,-2)),b=f(vec2(0,-2)),c=f(vec2(2,-2)),d=f(vec2(-1,-1)),e=f(vec2(1,-1)),g=f(vec2(-2,0)),h=f(vec2(0,0)),i=f(vec2(2,0)),j=f(vec2(-1,1)),k=f(vec2(1,1)),l=f(vec2(-2,2)),m=f(vec2(0,2)),n=f(vec2(2,2));
  vec3 r = (d+e+j+k)*.125 + (a+b+g+h)*.03125 + (b+c+h+i)*.03125 + (g+h+l+m)*.03125 + (h+i+m+n)*.03125;
  outColor = vec4(r, 1.);
}`;
const UP_FS = HEAD + `
uniform sampler2D tSrc; uniform vec2 uTexel; uniform float uW;
vec3 f(vec2 o){ return texture(tSrc, vUv + o*uTexel).rgb; }
void main(){ // 9-tap tent, blended additively onto the next larger level
  vec3 r = f(vec2(-1,-1)) + 2.*f(vec2(0,-1)) + f(vec2(1,-1)) + 2.*f(vec2(-1,0)) + 4.*f(vec2(0,0)) + 2.*f(vec2(1,0)) + f(vec2(-1,1)) + 2.*f(vec2(0,1)) + f(vec2(1,1));
  outColor = vec4(r/16.*uW, 1.);
}`;
const FINAL_FS = HEAD + `
uniform sampler2D tHdr; uniform sampler2D tBloom; uniform vec2 uRes; uniform float uBloom; uniform float uGrade; uniform float uSeed;
vec3 aces(vec3 x){ return clamp((x*(2.51*x+0.03))/(x*(2.43*x+0.59)+0.14),0.,1.); }
void main(){
  vec2 uv = (gl_FragCoord.xy*2.-uRes)/uRes.y;
  vec3 col = texture(tHdr, vUv).rgb;
  col += texture(tBloom, vUv).rgb * uBloom;
  if(uGrade > 0.5){
    col = aces(col*1.1);
    float lum = dot(col, vec3(0.2126,0.7152,0.0722));
    col = mix(col, col*vec3(0.96,0.99,1.02), (1.-lum)*0.45);
    col += vec3(0.010,0.012,0.016)*(1.-lum);
    float v = 1.-smoothstep(0.35, 1.55, length(uv*vec2(0.78,1.)));
    col *= mix(0.55, 1., v);
    col = pow(col, vec3(1./2.2));
  } else {
    col = col/(1.+col); col = pow(col, vec3(1./2.2));
  }
  float n = fract(52.9829189*fract(dot(gl_FragCoord.xy + uSeed, vec2(.06711056,.00583715)))) - .5; // interleaved-gradient dither
  outColor = vec4(col + n*(1./255.), 1.);
}`;

// FXAA 3.11 (quality variant with the edge-direction search) on the final graded image. It only touches high-contrast edges (stage, barrier, horizon, cut-out
// silhouettes, the cloud/geometry composite seams) and keeps texture detail (low sub-pixel amount).
const FXAA_FS = HEAD + `
uniform sampler2D tSrc; uniform vec2 uTexel;
float lum(vec3 c){ return dot(c, vec3(0.299,0.587,0.114)); }
float L(vec2 uv){ return lum(texture(tSrc, uv).rgb); }
void main(){
  vec2 uv=vUv; vec2 px=uTexel;
  vec3 cM=texture(tSrc,uv).rgb; float lM=lum(cM);
  float lN=L(uv+vec2(0.,px.y)), lS=L(uv-vec2(0.,px.y)), lE=L(uv+vec2(px.x,0.)), lW=L(uv-vec2(px.x,0.));
  float lMax=max(max(lN,lS),max(max(lE,lW),lM)), lMin=min(min(lN,lS),min(min(lE,lW),lM)); float range=lMax-lMin;
  if(range < max(0.0312, lMax*0.125)){ outColor=vec4(cM,1.); return; }
  float lNW=L(uv+vec2(-px.x,px.y)), lNE=L(uv+vec2(px.x,px.y)), lSW=L(uv+vec2(-px.x,-px.y)), lSE=L(uv+vec2(px.x,-px.y));
  float lNS=lN+lS, lWE=lW+lE; float lNESE=lNE+lSE, lNWNE=lNW+lNE, lNWSW=lNW+lSW, lSWSE=lSW+lSE;
  float eH=abs(-2.*lW+lNWSW)+abs(-2.*lM+lNS)*2.+abs(-2.*lE+lNESE);
  float eV=abs(-2.*lS+lSWSE)+abs(-2.*lM+lWE)*2.+abs(-2.*lN+lNWNE);
  bool horz=eH>=eV;
  float lengthSign=horz?px.y:px.x;
  float lA=horz?lN:lW, lB=horz?lS:lE;
  float gA=lA-lM, gB=lB-lM; float lAA=lA+lM, lBB=lB+lM;
  bool pairA=abs(gA)>=abs(gB); float gradient=max(abs(gA),abs(gB));
  if(pairA) lengthSign=-lengthSign;
  float subpixB=((lNS+lWE)*2.+lNWSW+lNESE)*(1./12.)-lM;
  float subpixC=clamp(abs(subpixB)/range,0.,1.);
  vec2 posB=uv; vec2 offNP=horz?vec2(px.x,0.):vec2(0.,px.y);
  if(horz) posB.y+=lengthSign*.5; else posB.x+=lengthSign*.5;
  vec2 posN=posB-offNP, posP=posB+offNP;
  float subpixF=(-2.*subpixC+3.)*subpixC*subpixC;
  float eN=L(posN), eP=L(posP);
  if(!pairA) lAA=lBB;
  float gScaled=gradient*.25; float lMM=lM-lAA*.5; bool mmNeg=lMM<0.;
  eN-=lAA*.5; eP-=lAA*.5;
  bool doneN=abs(eN)>=gScaled, doneP=abs(eP)>=gScaled;
  float stp[8]=float[8](1.5,2.,2.,2.,2.,4.,8.,8.);
  for(int i=0;i<8;i++){
    if(doneN&&doneP) break;
    if(!doneN){ posN-=offNP*stp[i]; eN=L(posN)-lAA*.5; doneN=abs(eN)>=gScaled; }
    if(!doneP){ posP+=offNP*stp[i]; eP=L(posP)-lAA*.5; doneP=abs(eP)>=gScaled; }
  }
  float dN=horz?uv.x-posN.x:uv.y-posN.y, dP=horz?posP.x-uv.x:posP.y-uv.y;
  bool goodN=(eN<0.)!=mmNeg, goodP=(eP<0.)!=mmNeg;
  bool dirN=dN<dP; float dst=min(dN,dP); bool good=dirN?goodN:goodP; float span=dN+dP;
  float off=good?(dst*(-1./span)+.5):0.;
  off=max(off,subpixF*subpixF*0.5);
  vec2 pos=uv; if(horz) pos.y+=off*lengthSign; else pos.x+=off*lengthSign;
  outColor=vec4(texture(tSrc,pos).rgb,1.);
}`;

const tri = (() => { const g = new THREE.BufferGeometry(); g.setAttribute('position', new THREE.BufferAttribute(new Float32Array([-1, -1, 0, 3, -1, 0, -1, 3, 0]), 3)); return g; })();
const mk = (fs, uniforms, extra = {}) => new THREE.RawShaderMaterial({ glslVersion: THREE.GLSL3, vertexShader: VS, fragmentShader: fs, uniforms, depthTest: false, depthWrite: false, ...extra });

export function createPost(levels = 5) {
  const scene = new THREE.Scene(), cam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  const mesh = new THREE.Mesh(tri, null); mesh.frustumCulled = false; scene.add(mesh);
  const U = { tSrc: { value: null }, uTexel: { value: new THREE.Vector2() }, uThr: { value: 1 }, uKnee: { value: .5 }, uW: { value: 1 } };
  const pre = mk(PRE_FS, U), down = mk(DOWN_FS, U), up = mk(UP_FS, U, { blending: THREE.AdditiveBlending, transparent: true });
  const FU = { tHdr: { value: null }, tBloom: { value: null }, uRes: { value: new THREE.Vector2() }, uBloom: { value: .2 }, uGrade: { value: 1 }, uSeed: { value: 0 } };
  const fin = mk(FINAL_FS, FU);
  const AU = { tSrc: { value: null }, uTexel: { value: new THREE.Vector2() } };
  const fxaa = mk(FXAA_FS, AU);
  const rtOpts = { type: THREE.HalfFloatType, minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter, depthBuffer: false, generateMipmaps: false };
  let mips = [], hdr = null, ldr = null, w = 0, h = 0, lv = 0;
  /** Output size W x H; `bloomLevels` (default the constructor's) = number of half-size bloom levels, more levels for bigger outputs keeps the glow the same fraction of the screen. */
  function resize(W, H, bloomLevels = levels) {
    if (w === W && h === H && lv === bloomLevels) return;
    const same = w === W && h === H; w = W; h = H; lv = bloomLevels;
    mips.forEach(m => m.dispose()); mips = [];
    if (!same) { hdr && hdr.dispose(); ldr && ldr.dispose(); hdr = new THREE.WebGLRenderTarget(W, H, rtOpts); ldr = new THREE.WebGLRenderTarget(W, H, { ...rtOpts, type: THREE.UnsignedByteType }); }
    for (let i = 1, mw = W, mh = H; i <= lv; i++) { mw = Math.max(2, mw >> 1); mh = Math.max(2, mh >> 1); mips.push(new THREE.WebGLRenderTarget(mw, mh, rtOpts)); if (mw <= 4) break; }
  }
  const run = (renderer, material, target) => { mesh.material = material; renderer.setRenderTarget(target); renderer.autoClear = false; renderer.render(scene, cam); };
  return {
    get hdr() { return hdr; }, resize,
    /** Bloom of the current hdr target, then the graded image to the canvas. */
    resolve(renderer, o) {
      const { bloom = .2, thr = .95, knee = .5, grade = 1, seed = 0, aa = true } = o;
      if (bloom > .001) {
        U.tSrc.value = hdr.texture; U.uTexel.value.set(1 / w, 1 / h); U.uThr.value = thr; U.uKnee.value = knee; run(renderer, pre, mips[0]);
        for (let i = 1; i < mips.length; i++) { U.tSrc.value = mips[i - 1].texture; U.uTexel.value.set(1 / mips[i - 1].width, 1 / mips[i - 1].height); run(renderer, down, mips[i]); }
        for (let i = mips.length - 1; i >= 1; i--) { U.tSrc.value = mips[i].texture; U.uTexel.value.set(1 / mips[i].width, 1 / mips[i].height); U.uW.value = 1; run(renderer, up, mips[i - 1]); }
      }
      FU.tHdr.value = hdr.texture; FU.tBloom.value = bloom > .001 ? mips[0].texture : hdr.texture; FU.uBloom.value = bloom > .001 ? bloom : 0;
      FU.uRes.value.set(w, h); FU.uGrade.value = grade; FU.uSeed.value = seed;
      if (aa) {
        run(renderer, fin, ldr);
        AU.tSrc.value = ldr.texture; AU.uTexel.value.set(1 / w, 1 / h); run(renderer, fxaa, null);
      } else run(renderer, fin, null);
    },
    /** GPU bytes of the render targets held here (hdr half float, ldr, bloom chain). */
    bytes() { return hdr ? w * h * (8 + 4) + mips.reduce((a, m) => a + m.width * m.height * 8, 0) : 0; },
    dispose() { hdr && hdr.dispose(); ldr && ldr.dispose(); mips.forEach(m => m.dispose()); [pre, down, up, fin, fxaa].forEach(m => m.dispose()); },
  };
}
