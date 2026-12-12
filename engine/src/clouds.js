// Volumetric clouds: deterministic 3D noise + the fullscreen raymarch pass.
// The march is depth-aware: it stops at the nearest scene geometry (uSceneDepth) and composites
// Lc + T * sceneColor there, and Lc + T * sky(rd) elsewhere. Density, lighting, sky and grade are
// ported verbatim from the single-file build (Cloudscape.html).
import * as THREE from 'three';
import { rng } from './util.js';

/* ---------- noise volume (tileable value fbm + worley), built once ---------- */
export function buildNoise() {
  const N = 64, N3 = N * N * N, r = rng(9157);
  const value = new Float32Array(N3), worleyLo = new Float32Array(N3), worleyHi = new Float32Array(N3);
  const vOct = (P, w) => {
    const lat = new Float32Array(P * P * P); for (let i = 0; i < lat.length; i++) lat[i] = r();
    const cs = N / P, L = (x, y, z) => lat[((z % P) * P + (y % P)) * P + (x % P)];
    let i = 0;
    for (let z = 0; z < N; z++) { const fz = z / cs, iz = fz | 0; let tz = fz - iz; tz = tz * tz * (3 - 2 * tz);
      for (let y = 0; y < N; y++) { const fy = y / cs, iy = fy | 0; let ty = fy - iy; ty = ty * ty * (3 - 2 * ty);
        for (let x = 0; x < N; x++, i++) { const fx = x / cs, ix = fx | 0; let tx = fx - ix; tx = tx * tx * (3 - 2 * tx);
          const a = L(ix, iy, iz) + (L(ix + 1, iy, iz) - L(ix, iy, iz)) * tx, b = L(ix, iy + 1, iz) + (L(ix + 1, iy + 1, iz) - L(ix, iy + 1, iz)) * tx;
          const c = L(ix, iy, iz + 1) + (L(ix + 1, iy, iz + 1) - L(ix, iy, iz + 1)) * tx, d = L(ix, iy + 1, iz + 1) + (L(ix + 1, iy + 1, iz + 1) - L(ix, iy + 1, iz + 1)) * tx;
          const ab = a + (b - a) * ty, cd = c + (d - c) * ty;
          value[i] += (ab + (cd - ab) * tz) * w; } } }
  };
  const wOct = (P, out, w) => {
    const pts = new Float32Array(P * P * P * 3); for (let i = 0; i < pts.length; i++) pts[i] = r();
    const cs = N / P; let i = 0;
    for (let z = 0; z < N; z++) for (let y = 0; y < N; y++) for (let x = 0; x < N; x++, i++) {
      const px = (x + 0.5) / cs, py = (y + 0.5) / cs, pz = (z + 0.5) / cs, cx = px | 0, cy = py | 0, cz = pz | 0;
      let m = 9;
      for (let dz = -1; dz <= 1; dz++) for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const gx = cx + dx, gy = cy + dy, gz = cz + dz;
        const k = ((((gz + P) % P) * P + ((gy + P) % P)) * P + ((gx + P) % P)) * 3;
        const ex = gx + pts[k] - px, ey = gy + pts[k + 1] - py, ez = gz + pts[k + 2] - pz;
        const dd = ex * ex + ey * ey + ez * ez; if (dd < m) m = dd;
      }
      out[i] += (1 - Math.min(Math.sqrt(m), 1)) * w;
    }
  };
  vOct(4, 0.55); vOct(8, 0.3); vOct(16, 0.15);
  wOct(4, worleyLo, 0.625); wOct(8, worleyLo, 0.25); wOct(16, worleyLo, 0.125);
  wOct(16, worleyHi, 0.6); wOct(32, worleyHi, 0.4);
  const data = new Uint8Array(N3 * 4);
  const fill = (arr, ch) => { let lo = 1e9, hi = -1e9; for (const v of arr) { if (v < lo) lo = v; if (v > hi) hi = v; } for (let i = 0; i < N3; i++) data[i * 4 + ch] = Math.round(255 * (arr[i] - lo) / (hi - lo)); };
  fill(value, 0); fill(worleyLo, 1); fill(worleyHi, 2);
  for (let i = 0; i < N3; i++) data[i * 4 + 3] = 255;
  return { N, data };
}

/* ---------- shaders ---------- */
export const VS = `
in vec3 position; void main(){ gl_Position = vec4(position.xy,0.,1.); }`;

export const FS = `
precision highp float; precision highp sampler3D; precision highp sampler2D;
uniform sampler3D uNoise; uniform vec2 uRes; uniform float uTime;
uniform vec3 uCamPos; uniform mat3 uCamRot; uniform float uFov;
// Depth-aware pass: the rasterised scene (colour + depth) rendered by three.js before this fullscreen pass.
uniform sampler2D uSceneColor; uniform sampler2D uSceneDepth; uniform float uUseScene; uniform vec2 uNearFar;
uniform sampler2D uBeamColor; uniform float uUseBeams;
uniform float uWorld; uniform vec3 uEvt; uniform vec3 uHits[8]; uniform float uWt;
uniform float uGlow; uniform float uSlot; uniform vec3 uSlotB; uniform float uNight; uniform vec3 uSunDir; uniform vec3 uSunCol; uniform float uRays; uniform float uGrade; uniform float uMix;
uniform sampler2D uDMin; uniform float uFrameJ; uniform vec2 uSubPix;            // march pass: conservative scene distance at cloud resolution, temporal jitter
uniform sampler2D uClouds; uniform vec2 uCloudRes; uniform float uCloudNative;   // composite pass: cloud colour (rgb) + transmittance (a) at cloud resolution
#if defined(PASS_MARCH)
layout(location=0) out vec4 outColor; layout(location=1) out vec4 outDist;
#else
out vec4 outColor;
#endif
const float SEA = 3.0;
vec3 L2(vec3 c){ return pow(c, vec3(2.2)); }
float pathX(float z){ return 1.4*sin(z*0.11); }
float remap(float v,float a,float b,float c,float d){ return c+(v-a)/(b-a)*(d-c); }
float hg(float c,float g){ float g2=g*g; return (1.-g2)/(12.566*pow(1.+g2-2.*g*c,1.5)); }
#if defined(PASS_MARCH) || defined(PASS_FULL)
// All octaves advect in world space so the camera can pass through stable forms.
// Staged volumes follow the transform used to export the Blender camera.
float ridgeEnvelope(vec3 p){
  float nearest=10.;
  nearest=min(nearest,length((p-vec3(-4.800,0.540,-2.400))*vec3(0.278,0.333,0.185)));
  nearest=min(nearest,length((p-vec3(-4.380,0.540,-7.800))*vec3(0.287,0.303,0.208)));
  nearest=min(nearest,length((p-vec3(-4.260,1.140,-12.000))*vec3(0.292,0.287,0.260)));
  nearest=min(nearest,length((p-vec3(-2.880,3.060,-14.160))*vec3(0.521,0.667,0.463)));
  nearest=min(nearest,length((p-vec3(4.200,-0.060,-5.400))*vec3(0.321,0.379,0.167)));
  nearest=min(nearest,length((p-vec3(4.620,-0.060,-11.400))*vec3(0.298,0.388,0.238)));
  nearest=min(nearest,length((p-vec3(4.680,0.240,-16.200))*vec3(0.303,0.347,0.278)));
  nearest=min(nearest,length((p-vec3(-2.400,-0.060,-20.400))*vec3(0.238,0.397,0.278)));
  nearest=min(nearest,length((p-vec3(1.200,-1.260,-24.000))*vec3(0.208,0.407,0.238)));
  return .91-nearest;
}
float gBase=-1.65; // local height of the cloud base, written by density() (the deck underside is lumpy, not a plane)
float density(vec3 p, bool coarse, float footprint){
  gBase=-1.65;
  if(p.y < -2.7 || p.y > 8.8) return 0.;
  vec3 wind = p + vec3(.042,0.,.018)*uTime;
  // Limit the hero-specific field to the physical length of the pass.
  float ridgeWeight=0., ridgeValue=0.;
  if(p.z>-27. && abs(p.x)<12.){
    float envelope=ridgeEnvelope(p);
    float deck=-.95-p.y;
    float margin=max(envelope,deck);
    if(margin<-.48 && p.z>-24. && abs(p.x)<10.)return 0.;
    vec4 baseNoise=texture(uNoise,wind*.096);
    vec4 detailNoise=texture(uNoise,wind*.23+baseNoise.rgb*.14);
    float rim=envelope+(baseNoise.g-.50)*.49+(detailNoise.r-.48)*.23;
    if(!coarse)rim+=(texture(uNoise,wind*.57+detailNoise.rgb*.17).b-.49)*.10;
    float ridge=smoothstep(-.09,.31,max(rim,deck+(baseNoise.r-.5)*1.5));
    ridgeValue=ridge*1.35;
    ridgeWeight=smoothstep(-27.,-24.,p.z)*(1.-smoothstep(10.,12.,abs(p.x)));
    if(ridgeWeight>=1.)return ridgeValue;
  }
  float side = abs(p.x-pathX(p.z));
  vec4 weather = texture(uNoise,vec3(wind.xz*.009+.17,.31));
  vec4 lobes = texture(uNoise,wind*vec3(.045,.058,.045)+weather.r*.057);
  float head = smoothstep(.33,.76,weather.g)*smoothstep(2.2,8.,side);
  float lane = 1.-smoothstep(3.,9.,abs(p.x-1.8));
  float top = 2.95 + (lobes.r-.48)*3.1 + head*3.6;
  top -= lane*smoothstep(5.,17.,-p.z)*1.65;
  float corridor = smoothstep(-19.,-12.,p.z)+smoothstep(-64.,-58.,p.z)*(1.-smoothstep(-38.,-33.,p.z));
  float width = mix(1.50,2.70,smoothstep(.2,3.6,p.y));
  float pxOffset=pathX(p.z)+1.4*smoothstep(4.,14.,-p.z);
  float edge = abs(p.x-pxOffset)-width + (lobes.r-.5)*2.1 + .29*sin(p.z*.8);
  // lumpy base: large swells (about 50 units) plus smaller billows, +-0.5 units around the old flat plane at -1.6
  float bY=-1.65, nearBase=0.;
  if(p.y<.8){
#ifndef ABL_BASE
    float b1=texture(uNoise,vec3(wind.xz*.017+.41,.62)).r;
    float b2=texture(uNoise,vec3(wind.xz*.072+.13,.27)).g;
    bY=-1.65+(b1-.5)*1.4+(b2-.5)*.62;
    nearBase=1.-smoothstep(0.,1.4,p.y-bY);
#endif
  }
  gBase=bY;
  float shape = min((top-p.y)*.68,(p.y-bY)*1.4);
  // The slot seen from BELOW (camera under the deck, uWorld on): not a hole but a thinning of the ceiling. slotFill is 0 while the camera is at or above the
  // deck base (the dive's sky phase, the Return flight and normal scrolling see the slot open: no pop) and 1 once it is clearly beneath it (y < -2.5; the base sits near -1.65).
  // Inside the carve a thin veil of the same noisy cloud (a density floor of ~25-35% in a layer ~2 units thick) is kept, feathered over several units outside the walls.
  float slotFill=smoothstep(-1.8,-2.5,uCamPos.y)*uWorld;
  float cav=slotFill*(1.-smoothstep(-1.0,3.0,edge));
  shape = mix(shape,min(shape,edge),corridor*(1.-slotFill));
  shape -= cav*.5;
  float flo=0.;
  if(cav>0.) flo=cav*(.10+.15*lobes.g)*smoothstep(bY-.3,bY+.3,p.y)*(1.-smoothstep(bY+1.4,bY+2.6,p.y));
  float field = shape + (lobes.g-.5)*1.8 - .15;
  if(field<-.65) return max(ridgeValue*ridgeWeight,flo);
  vec3 detailPos = wind*.108 + lobes.rgb*.115;
  vec4 folds = texture(uNoise,detailPos);
  field += (folds.g-.49)*1.46 + (folds.r-.5)*.62;
  if(nearBase>0.) field += nearBase*((texture(uNoise,detailPos*2.6+lobes.rgb*.2).g-.5)*1.15+(folds.b-.5)*.5); // mammatus-like pendants on the underside
  if(!coarse && field<1.6){
#ifdef ABL_EDGE
    float edgeW=1.;
#else
    float edgeW=1.-.6*smoothstep(.1,1.3,field); // erosion bites the edges, the cores stay smooth
#endif
    vec4 small = texture(uNoise,detailPos*3.71+folds.rgb*.14);
    field += (small.g-.48)*.53*edgeW*(1.-smoothstep(.16,.65,footprint));
    field += (small.b-.5)*.18*(1.-smoothstep(.09,.32,footprint));
#if defined(Q_HIGH) && !defined(ABL_CURL)
    // curl-like distortion of a third, finer octave: crisp billowy edges up close
    float fine=1.-smoothstep(.09,.46,footprint);
    if(fine>0.){
      vec4 tiny = texture(uNoise,detailPos*9.3+small.gbr*.33+folds.brg*.11);
      field += (tiny.g-.5)*.62*edgeW*fine + (tiny.r-.5)*.26*edgeW*fine;
    }
#endif
  }
  float dens=smoothstep(-.08,.62,field)*mix(.48,2.15,smoothstep(.24,.76,folds.r*.6+lobes.g*.4));
  dens*=smoothstep(bY-.32,bY+.14,p.y);
  return max(mix(dens,ridgeValue,ridgeWeight),flo);
}
float opticalDepth(vec3 p){
#ifdef Q_LOWOD
  // low tier: three light samples instead of four (same total weight)
  return density(p+uSunDir*.5,true,0.)*.95
       + density(p+uSunDir*1.6,true,0.)*1.75
       + density(p+uSunDir*4.2,true,0.)*2.96;
#else
  return density(p+uSunDir*.28,true,0.)*.48
       + density(p+uSunDir*.94,true,0.)*.93
       + density(p+uSunDir*2.15,true,0.)*1.60
       + density(p+uSunDir*4.7,true,0.)*2.65;
#endif
}
#endif
vec3 sky(vec3 rd){
  vec3 zen = L2(vec3(0.031,0.039,0.051));
  vec3 mid = L2(vec3(0.204,0.243,0.286));
  vec3 hor = L2(vec3(0.663,0.847,0.910))*0.55;
  float y = rd.y; vec3 c;
  float s = max(dot(rd,uSunDir),0.);
  float day = 1.-uNight;
  if(y > 0.){
    c = mix(hor, mid, smoothstep(0.0,0.2,y)); c = mix(c, zen, smoothstep(0.18,0.75,y));
    // Rayleigh-like: the horizon is a thin, bright, slightly warm band that thins out upward
    c += hor*.22*exp(-y*22.)*day;
  } else { c = mix(hor*0.8, L2(vec3(0.204,0.243,0.286))*0.5, smoothstep(0.,0.35,-y)); }
  c *= mix(1.,.10,uNight);
  if(y < 0.) c += L2(vec3(0.70,0.62,0.92)) * 0.65 * (uGlow+.35*uSlot) * smoothstep(0.,0.4,-y);
  // Mie-like forward scattering: a broad halo round the sun, strongest low over the horizon, plus a glow along the sun-side horizon
  vec2 hs = normalize(uSunDir.xz+1e-5), hr = normalize(rd.xz+1e-5);
  float side = pow(max(dot(hs,hr),0.),3.);
#ifndef ABL_SKY
  c += uSunCol*(hg(s,.78)*.022*(1.-.5*smoothstep(0.,.8,y)) + side*exp(-abs(y)*9.)*.075)*(1.-.85*uNight);
#endif
  c += uSunCol*(pow(s,4100.)*5. + pow(s,200.)*0.28 + pow(s,10.)*0.05 + pow(s,2.)*0.02);
  if(y > 0.04){ vec3 q = rd*260.; vec3 id = floor(q); float hsh = fract(sin(dot(id, vec3(12.9898,78.233,37.719)))*43758.5453);
    float st = step(0.9982,hsh)*(1.-smoothstep(0.,0.42,length(fract(q)-0.5))); c += vec3(0.957,0.961,0.953)*(1.+9.*uNight)*st*smoothstep(0.1,0.5,y)*(1.-uMix*0.4); }
  return c;
}
// ---- E4: the event world below the deck (all of it is gated by uWorld, which is 0 outside the dive) ----
vec3 eventHaze(vec3 P){ // night blue, lavender near the event, lifted toward the cloud ceiling
  float near=exp(-length(P.xz-uEvt.xz)*.10);
  vec3 c=mix(L2(vec3(.030,.044,.108)),L2(vec3(.30,.25,.62)),near*.85);
  return c*(.55+.9*smoothstep(-6.,-1.6,P.y));
}
vec3 underHaze(vec3 ro,vec3 rd){ // empty space under the deck: a hazy horizon that brightens toward the event
  vec2 ev=uEvt.xz-ro.xz; float de=length(ev)+1e-3;
  float az=pow(max(dot(normalize(rd.xz+vec2(1e-4)),ev/de),0.),4.);
  float lift=exp(-abs(rd.y)*5.5);
  vec3 navy=L2(vec3(.028,.040,.100)), lav=L2(vec3(.32,.26,.66));
  return navy*(.55+1.1*lift)+lav*az*lift*exp(-de*.025)*1.15;
}
// The night sky seen from under the deck (through the canyon slot): deep blue-violet with the party's lavender lifting it toward the horizon, a few stars.
vec3 underNight(vec3 ro,vec3 rd){
  float y=max(rd.y,0.);
  vec3 zen=L2(vec3(.085,.085,.270)), mid=L2(vec3(.20,.16,.46)), hor=L2(vec3(.34,.28,.66));
  vec3 c=mix(hor,mid,smoothstep(0.,.35,y)); c=mix(c,zen,smoothstep(.25,1.,y));
  vec2 ev=uEvt.xz-ro.xz; float az=pow(max(dot(normalize(rd.xz+vec2(1e-4)),normalize(ev+vec2(1e-4))),0.),2.);
  c+=L2(vec3(.40,.32,.80))*.50*az*exp(-y*2.);                                  // the party's light climbing the slot walls and the air above it
  vec3 q=rd*210.; vec3 id=floor(q); float hsh=fract(sin(dot(id,vec3(12.9898,78.233,37.719)))*43758.5453);
  float st=step(.9935,hsh)*(1.-smoothstep(0.,.40,length(fract(q)-.5)));
  c+=vec3(.80,.82,1.)*st*(.35+.65*fract(hsh*91.7))*smoothstep(.05,.35,y)*.4;
  return c;
}
// Low ground fog (exponential in height, closed-form along the ray): it makes the venue sit in air and glows round the stage.
vec3 worldFog(vec3 col,vec3 ro,vec3 rd,float D,vec3 hz){
  const float G=-6.0, B=3.2, A=.06;
  vec3 mid=ro+rd*D*.5; vec2 q=mid.xz-uEvt.xz;
  float blob=exp(-dot(q,q)/(2.*.55*.55));
  float by=B*rd.y, f=abs(by)<1e-3 ? D : (1.-exp(clamp(-by*D,-30.,30.)))/by;
  float tau=A*(1.+2.2*blob)*exp(-B*clamp(ro.y-G,0.,12.))*f;
  vec3 fc=mix(L2(vec3(.045,.060,.150)),L2(vec3(.36,.30,.72)),clamp(blob*.9+.12,0.,1.));
  fc=mix(fc*(.55+.8*blob),hz,smoothstep(30.,130.,D)); // far fog takes the horizon colour, so distance reads as lit mist and not as black
  return mix(col,fc,(1.-exp(-tau))*uWorld);
}
vec3 aces(vec3 x){ return clamp((x*(2.51*x+0.03))/(x*(2.43*x+0.59)+0.14),0.,1.); }
float phaseMS(float c,float k){ return .22 + 2.4*hg(c,.53*k) + .22*hg(c,.84*k) + 1.25*hg(c,-.22*k); }
#if defined(PASS_MARCH) || defined(PASS_FULL)
// Day lights of the party below: soft spots (ice blue and lavender) that drift slowly across the slot walls and floor, like stage lights moving around down there.
// Centres come from uTime only (deterministic for a fixed time); evaluated once per pixel by the caller, weights per sample here.
vec3 slotSpots(vec2 q, vec2 sc, vec2 c0, vec2 c1, vec3 cI, vec3 cL){
  vec2 a=(q-c0)/sc, b=(q-c1)/sc;
  return cI*exp(-dot(a,a))+cL*exp(-dot(b,b));
}
// The volumetric march. Returns the in-scattered light, the transmittance and the transmittance-weighted mean distance of the cloud that was hit
// (a pixel with no cloud reports a far distance), which the temporal pass uses to reproject the cloud image.
void marchClouds(vec3 ro, vec3 rd, float jitter, bool hit, float tMax, out vec3 oL, out float oT, out float oDist){
  float cosT = dot(rd, uSunDir);
  vec3 haze = mix(vec3(.26,.36,.43),sky(normalize(vec3(rd.x,0.03,rd.z))),.22);
  // beneath the deck (the dive): the clouds are a ceiling. Start the march where the ray enters the deck layer and skip the empty air.
  float underAmt = smoothstep(-1.1,-2.1,ro.y)*uWorld;
  bool under = ro.y < -2.65;
  vec3 hazeU = underHaze(ro,rd);
  vec3 glowC=L2(vec3(0.70,0.62,0.92)), partyL=L2(vec3(.62,.52,1.)), partyI=L2(vec3(.52,.82,1.));
  vec3 hzCol = hazeU*1.15 + glowC*.12*uGlow*uWorld; // ONE horizon colour: far ceiling, far ground and the band between all converge on it
  haze = mix(haze, hzCol, underAmt);
  float T=1.; vec3 Lc=vec3(0.); float dsum=0., wsum=0.;
  float t=.065+jitter*.085, tEnd=120.;
  if(under){
    if(rd.y<.004) tEnd=-1.;
    else { t=max(t,(-2.7-ro.y)/rd.y-.05+jitter*.25); tEnd=340.; }
  }
#ifdef ABL_MARCH
  tEnd=-1.;
#endif
  float hk=mix(.014,.0078,underAmt);
  // The slot's night beams are integrated analytically per pixel (closest approach of the view ray to each beam axis), so they stay thin and defined at any step size.
  // slotB[k] = (distance along the ray of the closest approach, brightness weight, cross-section integral); .x = 1e9 once the transmittance in front of it is folded into .y
  vec3 slotB[SLOT_N];
  float slotBA=(uSlot>.002 && !under)?1.:0.;
  vec2 spC0=vec2(0.), spC1=vec2(0.);
  if(uSlot>.002 && !under){ // pools of light moving around down below: a visible change within a second or two
    spC0=vec2(2.4+1.9*sin(uTime*.95), -48.+7.*sin(uTime*.62+.5));
    spC1=vec2(2.4+1.9*sin(uTime*.78+2.3), -48.+7.*sin(uTime*.9+2.0));
  }
  if(slotBA>.5){
    for(int k=0;k<SLOT_N;k++){
      float fk=float(k);
      slotB[k]=vec3(1e9,0.,0.);
      vec3 bo, bd; float str=1., bw0=.13, bwk=.035, gain=1., lenE=12.;
      if(k<SLOT_BEAMS){ // the night beams: a narrow fan rising out of the opening, each swaying slowly
        str=uSlotB[k]; if(str<=.002) continue;
        bo=vec3(2.4+1.5*(fk-1.),-2.,-48.+.6*(fk-1.));
        bd=normalize(vec3(.17*(fk-1.)+.07*sin(uTime*.11+fk*2.1),1.,.07*cos(uTime*.09+fk*1.7)));
      } else { // the day shafts: 2-3 short shafts that start on the floor of the cut and sweep side to side inside the shaded canyon (they fade out before the cloud tops)
        float sk=fk-float(SLOT_BEAMS);
        bo=vec3(2.4+1.3*sin(uTime*.5+sk*2.1),-2.5,-48.+5.*sin(uTime*.37+sk*1.9));
        bd=normalize(vec3(.6*sin(uTime*.85+sk*2.4),1.,.4*cos(uTime*.65+sk*1.3)));
        bw0=.10; bwk=.05; gain=1.6; lenE=3.;
      }
      vec3 w0=ro-bo; float bq=dot(rd,bd), dd0=dot(rd,w0), ee=dot(bd,w0), den=1.-bq*bq;
      if(den>2e-4){
        float tr=(bq*ee-dd0)/den, sb=(ee-bq*dd0)/den;
        vec3 dv=w0+rd*tr-bd*sb; float dist2=dot(dv,dv);
        if(tr>0. && sb>0. && sb<lenE+2.){
          float bw=bw0+bwk*sb;
          float K = (k<SLOT_BEAMS) ? min(sb*.6,1.)*exp(-sb*.27)*(1.-smoothstep(8.,13.,sb))*(.85+.15*float(k==1)) : min(sb*2.,1.)*(1.-smoothstep(1.2,lenE-.5,sb));
          slotB[k]=vec3(tr,K*str*gain,exp(-dist2/(bw*bw))*bw*1.7725/sqrt(max(den,.12)));
        }
      }
    }
  }
  float slotNext=1e9;
  if(slotBA>.5){ for(int k=0;k<SLOT_N;k++) slotNext=min(slotNext,slotB[k].x); }
  for(int i=0;i<168;i++){
    if(hit && t>=tMax) break;
    if(t>tEnd) break;
    if(!under && i>=MAX_STEPS) break;
    vec3 p=ro+rd*t;
    float dt=(.087+t*.033)*STEP_K;
    if(under) dt=min(dt,.85);
    if(hit) dt=min(dt,tMax-t);
    if((p.y>8.8 && rd.y>0.) || (p.y< -2.7 && rd.y<0.))break;
    // The canyon slot is a source of light, not a hole: the light comes from BELOW the deck, so the floor seen through the opening glows (emission only at and
    // below the deck base). The walls and lips light up in the cloud shading below; the night beams are added after the loop. Normal scrolling only.
    if(uSlot>.002 && !under && p.y<-1.6){
      vec3 sq0=p-vec3(2.4,0.,-48.);
      if(abs(sq0.x)<7. && abs(sq0.z)<16.){
        vec2 sa=vec2(sq0.x/3.4,sq0.z/9.);
        Lc+=T*(partyL*(.35*uSlot*exp(-dot(sa,sa)))+slotSpots(p.xz,vec2(1.0,2.1),spC0,spC1,partyI,partyL)*(4.2*uSlot))*(smoothstep(-1.6,-2.5,p.y)*dt);
      }
    }
    if(t>=slotNext){ slotNext=1e9; for(int k=0;k<SLOT_N;k++){ if(t>=slotB[k].x){ slotB[k].x=1e9; slotB[k].y*=T; } slotNext=min(slotNext,slotB[k].x); } } // T in front of each beam's closest approach (only when one is due)
    float d=density(p,false,dt);
    float bYs=gBase;
    if(under) d*=1.-smoothstep(130.,330.,t); // the ceiling dissolves into the horizon haze instead of ending on a line
    if(d>.003){
      float tau=opticalDepth(p);
      // multiple scattering approximation: octaves with attenuated extinction and flattening phase (Hillaire / Schneider style)
      float lt=0., aa=1., bb=1., cc=1.;
      for(int o=0;o<MS_OCT;o++){
        lt += bb*min(phaseMS(cosT,cc),1.55)*exp(-tau*1.26*aa);
        aa*=.5; bb*=.5; cc*=.5;
      }
      lt *= .88;
      // Beer-powder: the sun-facing skin of a cloud is a little darker than its shoulder (more visible away from the sun)
#ifdef ABL_POWDER
      float powder=1.;
#else
      float powder=mix(1.,clamp(.30+1.9*(1.-exp(-tau*1.4)),0.,1.),.5*(1.-max(cosT,0.)));
#endif
      float scatter=.51*exp(-tau*.32)+.19*exp(-tau*.13);
      float overhead=density(p+vec3(0.,1.,0.),true,dt);
      float openSky=exp(-.74*overhead);
      vec3 ambient=mix(vec3(.038,.053,.068),vec3(.22,.28,.34),openSky)*(1.-.55*underAmt);
#if defined(Q_HIGH) && !defined(ABL_BOUNCE)
      float below=density(p-vec3(0.,1.1,0.),true,dt);                 // sunlit cloud tops below bounce light upwards
      ambient+=vec3(.13,.16,.18)*(1.-exp(-1.1*below))*(1.-.4*openSky);
#endif
#ifdef ABL_SILVER
      float silver=0.;
#else
      float silver=.09*hg(cosT,.9)*exp(-tau*.6)*(1.-smoothstep(.05,.9,d));
#endif
      // forward-scattered rim on thin edges
      float backRim=pow(max(cosT,0.),9.)*exp(-tau*1.9);
      vec3 light=ambient*mix(1.,.14,uNight) + uSunCol*(lt*powder+scatter*.20+backRim*.28+silver);
      float acc=-log(max(T,1e-3));                                    // optical depth already crossed: deeper samples get less party light
      light += glowC * 0.55 * uGlow * exp(-max(p.y - bYs, 0.) * 0.55);
      if(uSlot>.002 && p.y<bYs+3.2 && abs(p.x-2.4)<11. && abs(p.z+48.)<21.){ // the slot lights the walls and the cloud lips round the opening: a lavender rim, brightest low on the walls, thin edges most
        vec2 sq1=(p.xz-vec2(2.4,-48.))/vec2(6.,11.);
        float wallK=exp(-max(p.y-bYs,0.)*.7)*(.2+.8*(1.-smoothstep(.06,1.2,d)))*exp(-acc*.35)*uSlot;
        float gS=exp(-dot(sq1,sq1))*wallK;
        light += (partyL*vec3(1.,.85,1.1)) * (3.6*gS) + slotSpots(p.xz,vec2(1.3,2.6),spC0,spC1,partyI,partyL)*(4.5*gS);
      }
      if(uWorld>.001){ // the party lights the underside of the deck: a wide pool above the event and a spot where each beam lands
        vec2 q=p.xz-uEvt.xz; float lowY=exp(-max(p.y-bYs,0.)*.8)*exp(-acc*.75);
        light *= mix(vec3(1.),vec3(.62,.52,1.22),uWorld*.9); // under the deck the clouds only know the party's colours
        light += partyL * 1.25 * uWorld * (exp(-dot(q,q)/(2.*4.6*4.6)) + .55*exp(-dot(q,q)/(2.*1.3*1.3))) * lowY;
        // the slot walls and thin cloud edges catch the party's light (a lavender rim round the opening, not a black cut-out)
        vec2 sq=(p.xz-vec2(2.4,-48.))/vec2(11.,17.);
        light += partyL * 2.4 * uWorld * underAmt * exp(-dot(sq,sq)) * (1.-smoothstep(.05,2.2,d)) * exp(-acc*.25);
        light += vec3(.060,.052,.150) * uWorld * lowY * underAmt;     // a faint indigo underlight so the lumpy base always reads
        for(int h=0;h<8;h++){ vec2 hq=p.xz-uHits[h].xy; light += mix(partyL,partyI,uHits[h].z) * 1.6 * uWorld * exp(-dot(hq,hq)/(2.*.85*.85)) * lowY; }
      }
      light=mix(light,haze,1.-exp(-t*hk));
      float trans=exp(-d*dt*1.65);
      float wgt=T*(1.-trans);
      Lc+=light*wgt; dsum+=wgt*t; wsum+=wgt; T*=trans;
      if(T<.009)break;
    }else if(!under && uRays>.02 && p.y<SEA+.7 && t<15.){
      float visible=exp(-density(p+uSunDir*1.6,true,dt)*2.);
      Lc+=T*uSunCol*visible*(.002+hg(cosT,.68)*.018)*dt*uRays;
    }
    t+=dt;
  }
  if(slotBA>.5){
    for(int k=0;k<SLOT_N;k++){
      float kk=slotB[k].y; if(slotB[k].x<1e8) kk*=(hit && slotB[k].x>tMax)?0.:T; // not reached inside the loop: the ray ended first
      vec3 bc=(k<SLOT_BEAMS)?mix(partyI,partyL,.25+.25*float(k)):mix(partyI,partyL,mod(float(k),2.));
      Lc+=bc*(1.8*uSlot*slotB[k].z*kk);
    }
  }
  oL=Lc; oT=T; oDist=(dsum+T*300.)/(wsum+T);
}
#endif
#if defined(PASS_COMP) || defined(PASS_FULL)
// Everything that is not cloud: sky, aerial haze and ground fog on solid geometry. Evaluated per output pixel.
vec3 shadeBase(vec3 ro, vec3 rd, bool hit, float tMax, vec3 sceneCol){
  float underAmt = smoothstep(-1.1,-2.1,ro.y)*uWorld;
  vec3 hazeU = underHaze(ro,rd);
  vec3 glowC=L2(vec3(0.70,0.62,0.92));
  vec3 hzCol = hazeU*1.15 + glowC*.12*uGlow*uWorld;
  vec3 base;
  if(hit){
    base=sceneCol;
    if(uWorld>.001){ // aerial haze on solid geometry: exponential in distance, thicker near the ground
      vec3 P=ro+rd*tMax; float k=.026*(.55+.9*exp(-max(P.y+6.,0.)*.8));
      base=mix(base,eventHaze(P),(1.-exp(-tMax*k))*uWorld);
      // far ground converges on the horizon band (aerial perspective), so the land does not end in a dark silhouette against the glow
      vec3 hzH=underHaze(ro,normalize(vec3(rd.x,.0,rd.z)))*1.15+glowC*.12*uGlow*uWorld;
      base=mix(base,hzH,(1.-exp(-max(tMax-15.,0.)*.016))*uWorld);
      base=worldFog(base,ro,rd,tMax,hzH);
    }
  } else {
    base=sky(rd);
    if(uWorld>.001){
      float underSky=smoothstep(-1.1,-2.1,ro.y)*(1.-smoothstep(0.,.42,rd.y));
      base=mix(base,underNight(ro,rd),underAmt*step(0.,rd.y));
      base=mix(base,hzCol,underSky*uWorld);
      base=worldFog(base,ro,rd,rd.y>0.?min(60.,(8.-ro.y)/rd.y):90.,hzCol);
    }
  }
  return base;
}
// Distance along this pixel's ray to the rasterised scene (hit=false when the depth buffer is empty here).
void sceneAt(ivec2 ip, vec3 rd, out bool hit, out float tMax, out vec3 sceneCol){
  hit=false; tMax=1e9; sceneCol=vec3(0.);
  if(uUseScene>.5){
    float dz=texelFetch(uSceneDepth,ip,0).r;
    if(dz<1.){
      float n=uNearFar.x, f=uNearFar.y, ndc=dz*2.-1.;
      float viewZ=2.*n*f/(f+n-ndc*(f-n));               // positive distance along the camera forward axis
      tMax=viewZ/max(dot(rd,uCamRot*vec3(0.,0.,-1.)),1e-4);  // ray distance (rd is unit length)
      sceneCol=texelFetch(uSceneColor,ip,0).rgb; hit=true;
    }
  }
}
#endif
#if defined(PASS_MARCH)
void main(){
  vec2 uv = ((gl_FragCoord.xy+uSubPix)*2.-uRes)/uRes.y;
  float th = tan(radians(uFov)*0.5);
  vec3 rd = normalize(uCamRot*vec3(uv*th, -1.));
  float jitter=fract(fract(52.9829189*fract(dot(gl_FragCoord.xy,vec2(.06711056,.00583715))))+uFrameJ);
  bool hit=false; float tMax=1e9;
  if(uUseScene>.5){ float m=texelFetch(uDMin,ivec2(gl_FragCoord.xy),0).r; if(m<1e8){ hit=true; tMax=m; } }
  vec3 L; float T, D;
  marchClouds(uCamPos, rd, jitter, hit, tMax, L, T, D);
  outColor=vec4(L,T); outDist=vec4(D,0.,0.,1.);
}
#elif defined(PASS_COMP)
void main(){
  ivec2 ip=ivec2(gl_FragCoord.xy); vec2 suv=gl_FragCoord.xy/uRes;
  vec2 uv = (gl_FragCoord.xy*2.-uRes)/uRes.y;
  float th = tan(radians(uFov)*0.5);
  vec3 rd = normalize(uCamRot*vec3(uv*th, -1.));
  vec3 ro = uCamPos;
  bool hit; float tMax; vec3 sceneCol; sceneAt(ip, rd, hit, tMax, sceneCol);
  vec4 cl;
  if(uCloudNative>.5) cl=texelFetch(uClouds,ip,0);
  else if(uUseScene>.5){
    // depth-aware (joint bilateral) upsample: a cloud texel was marched only up to the nearest geometry in its footprint, so a
    // texel is trusted for this pixel only if that distance matches this pixel's own. People and the stage keep crisp silhouettes, no halo.
    float dPix=hit?tMax:600.;
    vec2 cp=suv*uCloudRes-.5; ivec2 c0=ivec2(floor(cp)); vec2 f=cp-vec2(c0); ivec2 cmax=ivec2(uCloudRes)-1;
    vec4 acc=vec4(0.); float ws=0.;
    for(int k=0;k<4;k++){
      ivec2 o=ivec2(k&1,k>>1); ivec2 q=clamp(c0+o,ivec2(0),cmax);
      float wb=(o.x==1?f.x:1.-f.x)*(o.y==1?f.y:1.-f.y);
      float m=texelFetch(uDMin,q,0).r; m=m<1e8?m:600.;
      float r=abs(dPix-m)/max(max(dPix,m),1e-3);
      float w=wb*(exp(-14.*r)+1e-3);
      acc+=texelFetch(uClouds,q,0)*w; ws+=w;
    }
    cl=acc/ws;
  } else cl=texture(uClouds,suv);
  vec3 base=shadeBase(ro,rd,hit,tMax,sceneCol);
  vec3 col = cl.rgb + cl.a*base;
  // additive light (beams, glows) from the beam target; clouds in front only attenuate it from above the deck
  if(uUseBeams>.5) col += texelFetch(uBeamColor,ip,0).rgb*uWorld*mix(cl.a,1.,smoothstep(-1.1,-2.1,ro.y));
  outColor = vec4(col*.95, 1.);   // linear HDR: bloom, tone mapping and grade happen in the final pass (post.js)
}
#else
void main(){ // PASS_FULL: the whole thing in one pass (march + composite at the same resolution): the planar-water reflection and the legacy regression path
  ivec2 ip=ivec2(gl_FragCoord.xy);
  vec2 uv = (gl_FragCoord.xy*2.-uRes)/uRes.y;
  float th = tan(radians(uFov)*0.5);
  vec3 rd = normalize(uCamRot*vec3(uv*th, -1.));
  vec3 ro = uCamPos;
  float jitter=fract(52.9829189*fract(dot(gl_FragCoord.xy,vec2(.06711056,.00583715))));
  bool hit; float tMax; vec3 sceneCol; sceneAt(ip, rd, hit, tMax, sceneCol);
  vec3 L; float T, D;
  marchClouds(ro, rd, jitter, hit, tMax, L, T, D);
  vec3 base=shadeBase(ro,rd,hit,tMax,sceneCol);
  vec3 col = L + T*base;
  if(uUseBeams>.5) col += texelFetch(uBeamColor,ip,0).rgb*uWorld*mix(T,1.,smoothstep(-1.1,-2.1,ro.y));
  outColor = vec4(col*.95, 1.);
}
#endif
`;


/** The cloud shader with the quality tier as compile-time defines (high: curl detail octave, 3 scattering octaves, ground bounce).
 *  pass: 'MARCH' (clouds at cloud resolution -> colour+transmittance and mean distance), 'COMP' (native composite), 'FULL' (both in one pass). */
export const cloudSource = (tier, abl = [], pass = 'FULL') => '#define PASS_' + pass + ' 1\n' + (tier === 'high' ? '#define Q_HIGH 1\n#define MS_OCT ' + (abl.includes('ms') ? 1 : 3) + '\n#define MAX_STEPS 132\n#define STEP_K 1.0\n#define SLOT_BEAMS 3\n#define SLOT_N 5\n' : '#define MS_OCT 1\n#define MAX_STEPS 100\n#define STEP_K 1.2\n#define Q_LOWOD 1\n#define SLOT_BEAMS 2\n#define SLOT_N 4\n')
  + abl.map(a => '#define ABL_' + a.toUpperCase() + ' 1\n').join('') + FS;

/* ---------- conservative scene distance at cloud resolution ---------- */
// For every cloud texel: the NEAREST ray distance to rasterised geometry over the native pixels it covers (1e9 = none).
// The march stops there, so a cloud texel never marches through a person; the composite uses the same value to pick the texels that belong to a pixel.
const DMIN_FS = `precision highp float; precision highp sampler2D;
uniform sampler2D uSceneDepth; uniform vec2 uRes; uniform vec2 uNativeRes; uniform float uFov; uniform vec2 uNearFar;
out vec4 outColor;
void main(){
  ivec2 p=ivec2(gl_FragCoord.xy); vec2 s=uNativeRes/uRes; ivec2 b=ivec2(floor(vec2(p)*s)); ivec2 nmax=ivec2(uNativeRes)-1;
  float th=tan(radians(uFov)*.5); float n=uNearFar.x, f=uNearFar.y; float m=1e9;
  vec2 cnt=ceil(s);
  for(int j=0;j<4;j++){ if(float(j)>=cnt.y) break;
    for(int i=0;i<4;i++){ if(float(i)>=cnt.x) break;
      ivec2 q=min(b+ivec2(i,j),nmax); float dz=texelFetch(uSceneDepth,q,0).r;
      if(dz<1.){ float ndc=dz*2.-1.; float viewZ=2.*n*f/(f+n-ndc*(f-n));
        vec2 uv=((vec2(q)+.5)*2.-uNativeRes)/uNativeRes.y; m=min(m,viewZ*length(vec3(uv*th,-1.))); }
    } }
  outColor=vec4(m,0.,0.,1.);
}`;

/* ---------- temporal accumulation of the cloud image ---------- */
// fresh (jittered, noisy, cloud resolution) + history (reprojected with the cloud's own mean distance) -> new history.
// History is clamped to the 3x3 neighbourhood of the fresh frame (no ghosts) and replaced outright after a camera cut.
const RESOLVE_FS = `precision highp float; precision highp sampler2D;
uniform sampler2D uFresh; uniform sampler2D uFreshD; uniform sampler2D uHist; uniform sampler2D uHistD;
uniform vec2 uRes; uniform float uBlend; uniform vec3 uCamPos; uniform mat3 uCamRot; uniform float uFov;
uniform vec3 uPrevPos; uniform mat3 uPrevRot; uniform float uPrevFov;
layout(location=0) out vec4 o0; layout(location=1) out vec4 o1;
void main(){
  ivec2 p=ivec2(gl_FragCoord.xy); ivec2 mx=ivec2(uRes)-1;
  vec4 c=texelFetch(uFresh,p,0); float d=texelFetch(uFreshD,p,0).r;
  float w=1.; vec4 h=c; float hd=d;
  if(uBlend<1.){
    vec2 uv=(gl_FragCoord.xy*2.-uRes)/uRes.y; vec3 rd=normalize(uCamRot*vec3(uv*tan(radians(uFov)*.5),-1.));
    vec3 q=transpose(uPrevRot)*(uCamPos+rd*d-uPrevPos);
    if(q.z<-1e-3){
      vec2 s=q.xy/(-q.z)/tan(radians(uPrevFov)*.5); vec2 huv=(s*uRes.y+uRes)*.5/uRes;
      if(huv.x>0. && huv.x<1. && huv.y>0. && huv.y<1.){
        vec4 mn=c, mxc=c;
        for(int j=-1;j<=1;j++) for(int i=-1;i<=1;i++){ vec4 n=texelFetch(uFresh,clamp(p+ivec2(i,j),ivec2(0),mx),0); mn=min(mn,n); mxc=max(mxc,n); }
        h=clamp(texture(uHist,huv),mn,mxc); hd=texture(uHistD,huv).r; w=uBlend;
      }
    }
  }
  o0=mix(h,c,w); o1=vec4(mix(hd,d,w),0.,0.,1.);
}`;

const halton = (i, b) => { let f = 1, r = 0; while (i > 0) { f /= b; r += f * (i % b); i = Math.floor(i / b); } return r; };

/* ---------- three.js fullscreen passes ---------- */
// Returns the post scene/camera pair plus the uniform table. renderer.js fills the shared uniforms each frame.
//   pass.material      the single-pass shader (march + composite at one resolution): planar water reflection and the legacy regression path
//   pass.render(...)   the real chain:  [min-depth] -> march (cloud res) -> [temporal resolve] ;  pass.composite(...)  native composite
export function createCloudPass(noise, tier = 'high', abl = []) {
  const tex = new THREE.Data3DTexture(noise.data, noise.N, noise.N, noise.N);
  tex.format = THREE.RGBAFormat; tex.type = THREE.UnsignedByteType;
  tex.minFilter = tex.magFilter = THREE.LinearFilter;
  tex.wrapS = tex.wrapT = tex.wrapR = THREE.RepeatWrapping;
  tex.generateMipmaps = false; tex.unpackAlignment = 1; tex.needsUpdate = true;
  const uniforms = {
    uNoise: { value: tex }, uRes: { value: new THREE.Vector2(1, 1) }, uTime: { value: 0 },
    uCamPos: { value: new THREE.Vector3() }, uCamRot: { value: new THREE.Matrix3() }, uFov: { value: 50 },
    uGlow: { value: 0 }, uSlot: { value: 0 }, uSlotB: { value: new THREE.Vector3() }, uNight: { value: 0 }, uSunDir: { value: new THREE.Vector3(0, 1, 0) }, uSunCol: { value: new THREE.Vector3(1, 1, 1) },
    uRays: { value: 0 }, uGrade: { value: 1 }, uMix: { value: 0 },
    uWorld: { value: 0 }, uEvt: { value: new THREE.Vector3(2, -1.6, -62) }, uWt: { value: 0 }, uHits: { value: Array.from({ length: 8 }, () => new THREE.Vector3(0, 0, 0)) },
    uSceneColor: { value: null }, uBeamColor: { value: null }, uUseBeams: { value: 0 }, uSceneDepth: { value: null }, uUseScene: { value: 0 }, uNearFar: { value: new THREE.Vector2(0.05, 500) },
  };
  const mk = (fs, u) => new THREE.RawShaderMaterial({ glslVersion: THREE.GLSL3, vertexShader: VS, fragmentShader: fs, uniforms: u, depthTest: false, depthWrite: false });
  const material = mk(cloudSource(tier, abl, 'FULL'), uniforms);
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array([-1, -1, 0, 3, -1, 0, -1, 3, 0]), 3));
  const mesh = new THREE.Mesh(geometry, material); mesh.frustumCulled = false;
  const scene = new THREE.Scene(); scene.add(mesh);
  const camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);

  // ---- the chain ----
  const cres = { value: new THREE.Vector2(1, 1) };                      // cloud resolution
  const U = { ...uniforms, uRes: cres, uDMin: { value: null }, uFrameJ: { value: 0 }, uSubPix: { value: new THREE.Vector2() } };
  const marchM = mk(cloudSource(tier, abl, 'MARCH'), U);
  const dminM = mk(DMIN_FS, { uSceneDepth: uniforms.uSceneDepth, uRes: cres, uNativeRes: { value: uniforms.uRes.value }, uFov: uniforms.uFov, uNearFar: uniforms.uNearFar });
  const RU = { uFresh: { value: null }, uFreshD: { value: null }, uHist: { value: null }, uHistD: { value: null }, uRes: cres, uBlend: { value: 1 },
    uCamPos: uniforms.uCamPos, uCamRot: uniforms.uCamRot, uFov: uniforms.uFov, uPrevPos: { value: new THREE.Vector3() }, uPrevRot: { value: new THREE.Matrix3() }, uPrevFov: { value: 50 } };
  const resolveM = mk(RESOLVE_FS, RU);
  const CU = { ...uniforms, uClouds: { value: null }, uCloudRes: cres, uCloudNative: { value: 1 }, uDMin: U.uDMin };
  const compM = mk(cloudSource(tier, abl, 'COMP'), CU);

  const hf = { type: THREE.HalfFloatType, minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter, depthBuffer: false, generateMipmaps: false };
  // colour (Lc.rgb, transmittance) + mean cloud distance as a second attachment
  const mrt = (w, h) => { const rt = new THREE.WebGLRenderTarget(w, h, { ...hf, count: 2 }); const t1 = rt.textures[1]; t1.format = THREE.RedFormat; t1.minFilter = t1.magFilter = THREE.NearestFilter; return rt; };
  let cw = 0, ch = 0, fresh = null, hist = [null, null], dmin = null, hi = 0, histOK = false, frame = 0;
  const prev = { pos: new THREE.Vector3(), rot: new THREE.Matrix3(), fov: 50, time: 0, world: 0, night: 0, glow: 0 };
  function ensure(w, h) {
    if (cw === w && ch === h) return;
    cw = w; ch = h; histOK = false;
    fresh && fresh.dispose(); hist.forEach(r => r && r.dispose()); dmin && dmin.dispose();
    fresh = mrt(w, h); hist = [null, null];
    dmin = new THREE.WebGLRenderTarget(w, h, { type: THREE.FloatType, format: THREE.RedFormat, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter, depthBuffer: false, generateMipmaps: false });
  }
  const run = (renderer, m, target) => { mesh.material = m; renderer.setRenderTarget(target); renderer.autoClear = false; renderer.render(scene, camera); renderer.autoClear = true; mesh.material = material; };
  const stats = { cloudW: 0, cloudH: 0, temporal: false, reset: false };

  return {
    scene, camera, uniforms, material, geometry, mesh, texture: tex, stats,
    /** Cloud march at scale cs of the output size (w,h). temporal: jitter + accumulate (live frames only); otherwise one clean, history-free frame. */
    render(renderer, w, h, cs, temporal) {
      const nw = Math.max(8, Math.round(w * cs)), nh = Math.max(8, Math.round(h * cs));
      ensure(nw, nh); cres.value.set(nw, nh);
      const solid = uniforms.uUseScene.value > 0.5;
      if (solid) { run(renderer, dminM, dmin); U.uDMin.value = dmin.texture; }
      if (temporal) {
        frame++; U.uFrameJ.value = (frame * 0.6180339887) % 1;
        U.uSubPix.value.set(halton(frame % 8 + 1, 2) - 0.5, halton(frame % 8 + 1, 3) - 0.5);
      } else { U.uFrameJ.value = 0; U.uSubPix.value.set(0, 0); }
      run(renderer, marchM, fresh);
      let out = fresh.textures[0];
      if (temporal) {
        const cp = uniforms.uCamPos.value, cr = uniforms.uCamRot.value.elements, pr = prev.rot.elements;
        let dot = 0; for (let i = 0; i < 9; i++) dot += Math.abs(cr[i] - pr[i]);
        const cut = !histOK || cp.distanceTo(prev.pos) > 6 || dot > 1.2 || Math.abs(uniforms.uFov.value - prev.fov) > 15
          || Math.abs(uniforms.uTime.value - prev.time) > 1 || Math.abs(uniforms.uWorld.value - prev.world) > 0.4
          || Math.abs(uniforms.uNight.value - prev.night) > 0.25 || Math.abs(uniforms.uGlow.value - prev.glow) > 0.4;
        if (!hist[0]) { hist[0] = mrt(nw, nh); hist[1] = mrt(nw, nh); }
        const src = hist[hi], dst = hist[1 - hi];
        RU.uFresh.value = fresh.textures[0]; RU.uFreshD.value = fresh.textures[1]; RU.uHist.value = src.textures[0]; RU.uHistD.value = src.textures[1];
        RU.uBlend.value = cut ? 1 : 0.12; RU.uPrevPos.value.copy(prev.pos); RU.uPrevRot.value.copy(prev.rot); RU.uPrevFov.value = prev.fov;
        run(renderer, resolveM, dst);
        hi = 1 - hi; histOK = true; out = dst.textures[0]; stats.reset = cut;
        prev.pos.copy(cp); prev.rot.copy(uniforms.uCamRot.value); prev.fov = uniforms.uFov.value; prev.time = uniforms.uTime.value;
        prev.world = uniforms.uWorld.value; prev.night = uniforms.uNight.value; prev.glow = uniforms.uGlow.value;
      } else histOK = false;
      CU.uClouds.value = out; CU.uCloudNative.value = (nw === w && nh === h) ? 1 : 0;
      stats.cloudW = nw; stats.cloudH = nh; stats.temporal = !!temporal;
    },
    /** Native-resolution composite (sky, haze, fog, scene, beams + the clouds, depth-aware upsampled) into `target`. */
    composite(renderer, target) { run(renderer, compM, target); },
    /** GPU bytes held by the chain (render targets only). */
    bytes() { const px = cw * ch; return fresh ? px * (8 + 2) + (hist[0] ? 2 * px * (8 + 2) : 0) + px * 4 : 0; },
    dispose() { tex.dispose(); [material, marchM, dminM, resolveM, compM].forEach(m => m.dispose()); geometry.dispose(); fresh && fresh.dispose(); hist.forEach(r => r && r.dispose()); dmin && dmin.dispose(); },
  };
}
