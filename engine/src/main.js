// Page logic ported from the inline script of Cloudscape.html: scroll -> route -> camera, text choreography,
// guided tour, flights, the (still image-based) dive, light modes, community signal, dust, quality scaling.
// Camera maths lives in camera.js, the cloud march in clouds.js, the three.js pipeline in renderer.js.
import { clamp, sstep, norm, rng } from './util.js';
import { HI, LOW, NIGHT, pathX, trackAt, lerpCam, bankAt, routeCam, tEq, ROUTE_TURN, ROUTE_DIVE, DIVE_CH, DIVE_END, DIVE_SKY, DIVE_K, diveCamAt } from './camera.js';
import { loadEventWorld, EVENT_ROOT } from './event.js';
import { buildNoise } from './clouds.js';
import { createSkyRenderer } from './renderer.js';
import { addDebugCube } from './debug.js';
import eventAssetsData from './assets/eventAssets.json';

const $ = id => document.getElementById(id);
const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
const sections = [...document.querySelectorAll('main .s')];
const railLinks = [...document.querySelectorAll('.rail a')];
const chapterMenu=document.querySelector('.chapter-menu');
for(const link of railLinks){
  const item=document.createElement('a');
  item.href=link.hash;item.textContent=link.querySelector('span').textContent;
  item.onclick=()=>{chapterMenu.open=false;};
  chapterMenu.querySelector('nav').append(item);
}
document.addEventListener('keydown',e=>{if(e.key==='Escape' && chapterMenu.open){chapterMenu.open=false;chapterMenu.querySelector('summary').focus();}});
document.addEventListener('pointerdown',e=>{if(!chapterMenu.contains(e.target))chapterMenu.open=false;});
let lightIndex=0,lightLevel=0;
document.querySelectorAll('[data-light]').forEach(button=>button.onclick=()=>{
  lightIndex=Number(button.dataset.light);
  document.querySelectorAll('[data-light]').forEach(b=>b.setAttribute('aria-pressed',String(b===button)));
});
const NOTES = ['Takeoff sequence', 'Inside the canyon', 'Skimming the tops', 'Long lens on the glow', 'High above the sea', 'Night falls'];

const flights = [
  {name:'The Canyon', line:'Down to the party', chapter:1},
  {name:'Driftline', line:'Along the silver edge', chapter:2},
  {name:'Afterlight', line:'Out toward the horizon', chapter:3}
];
let paused = reduce, flying = null, flightTime = 0, flightBlend = 0, lastFlight = 0;
const pointer={x:0,y:0}, look={x:0,y:0};
window.addEventListener('pointermove', e => {
  if(e.pointerType==='mouse'){pointer.x=e.clientX/innerWidth-.5;pointer.y=e.clientY/innerHeight-.5;}
});
function motionLabel(){
  $('motion').textContent=paused?'Play motion':'Pause motion';
  document.body.classList.toggle('paused',paused);
}
motionLabel();
$('motion').onclick=()=>{paused=!paused;motionLabel();};
const art = flights.map((f,i)=>{
  const c=document.createElement('canvas'); c.width=640;c.height=540;
  const ctx=c.getContext('2d'),random=rng(91+i),g=ctx.createLinearGradient(0,0,0,540);
  g.addColorStop(0,'#080A0D');g.addColorStop(.68,'#A9D8E8');g.addColorStop(1,'#343E49');
  ctx.fillStyle=g;ctx.fillRect(0,0,640,540);
  for(let layer=0;layer<5;layer++){
    for(let x=-90;x<760;x+=18){
      const y=248+layer*55+49*Math.sin(x/135+i*2+layer*.8)+random()*24;
      const r=62+random()*40, mist=ctx.createRadialGradient(x,y,0,x,y,r);
      mist.addColorStop(0,layer<2?'rgba(244,245,243,.78)':'rgba(52,62,73,.87)');
      mist.addColorStop(1,'rgba(52,62,73,0)');ctx.fillStyle=mist;ctx.fillRect(x-r,y-r,2*r,2*r);
    }
  }
  return 'url('+c.toDataURL('image/jpeg',.84)+')';
});
function showArt(i,url){
  $('pimg'+(i+1)).style.backgroundImage=url;

}
/* ---------- the dive (card 01): sky -> canyon -> real 3D party world, then free look + walking ---------- */
// 3D path (WebGL): the camera follows DIVE_KEYS in the real event world (event.js). Image path: only without WebGL, a lavender
// flash into the AI arrival image (arrival bg/fg layers), kept as the fallback for browsers that cannot run the engine.
const eventAssets=()=>eventAssetsData;
const BEAMS=[{a:-16,w:14,h:62,o:.36,p:11,ph:0,c:'#B8A4F0'},{a:4,w:12,h:70,o:.30,p:13,ph:2,c:'#A9D8E8'},{a:18,w:14,h:58,o:.28,p:9.5,ph:4,c:'#B8A4F0'}];
const WALK_Z0=-61.50, WALK_Z1=-61.92; // behind the crowd -> the front rows (~8 m from the stage deck at z -62.0)
let diveMode=false,diveOpen=false,diveT=0,seekT=null,diveClock0=0,diveStart=null,diveSkip=0,diveRet=null,diveGhost=false,diveExtra=0,diveGlowNow=0,diveTimer=0,diveDom=null,diveSkipAt=0,diveIs3d=false,diveFromScroll=false,diveWorldAmt=0,diveWt=0,scaleLock=null,tempForce=false,legacyForce=false,liveForce=null;
// Free walking (rest phase): position in WORLD units (1 unit = 100 m, the camera's coordinates), yaw / pitch in degrees around the arrival look direction.
const ARR={x:2.0,z:-61.5};                      // the arrival point (end of the dive timeline)
const EYE_R=.0022;                              // camera collision radius in units (0.22 m)
const dv={px:ARR.x,pz:ARR.z,vx:0,vz:0,ax:0,az:0,inited:false,yaw:0,pitch:0,wheel:0,tapF:0,tapS:0,joy:{x:0,y:0},keys:new Set(),fast:false,speed:0};
const diveP={x:0,y:0},diveS={x:0,y:0};
const divePhase=t=>diveIs3d?(t<DIVE_SKY?'sky':t<DIVE_END?'descent':t<DIVE_END+.6?'arrival':'rest'):(t<2.6?'sky':t<8.4?'descent':t<9?'arrival':'rest'); // the image fallback keeps its own 8.4 s clock
function diveTime(){return seekT!==null?seekT:diveFromScroll?DIVE_END+1.1:diveSkip===1?(diveIs3d?DIVE_END+1.1:9.5):flightTime+(diveIs3d?0:7.4);}
const diveRest=()=>diveOpen&&diveIs3d&&diveT>=DIVE_END-.01;
let world=null,worldPromise=null,worldFailed=false;
const crowdFor=()=>R&&R.tier==='low'?200:400; // high 400, low 200 people (walkable crowd; a rear band of extras comes on top)
function ensureWorld(){
  if(worldPromise||!R)return worldPromise;
  worldPromise=loadEventWorld({crowdCount:crowdFor(),renderer:R.renderer,tier:R.tier,walkPath:[[0,WALK_Z0-EVENT_ROOT.z],[0,Math.max(WALK_Z1,-61.9)-EVENT_ROOT.z]]}).then(w=>{
    world=w;R.scene.add(w.group);R.beamScene.add(w.beamGroup);R.setWater(w.water);
    // compile the world's shaders once, in the same tick, so the first dive frame does not hitch (the group is hidden again below)
    w.show(true);try{R.renderer.compile(R.scene,R.camera);R.renderer.compile(R.beamScene,R.camera);}catch{}w.show(false);
  }).catch(e=>{worldFailed=true;console.warn('event world failed',e);});
  return worldPromise;
}
function diveBuild(){
  if(diveDom)return diveDom;
  const A=eventAssets();if(!A)return null;
  diveDom={A,root:$('dive'),arr:$('dvArr'),fog:$('dvFog'),wBg:$('dvBgW'),wBm:$('dvBmW'),wFg:$('dvFgW'),
    iBg:$('dvBgW').firstChild,iFg:$('dvFgW').firstChild,beams:[...$('dvBmW').children],port:null,w:1,h:1};
  diveDom.beams.forEach((b,i)=>{b.style.background='conic-gradient(from -6deg at 50% 100%,transparent 0deg,'+BEAMS[i].c+' 6deg,transparent 12deg,transparent 360deg)';b.style.opacity=BEAMS[i].o;});
  return diveDom;
}
function diveLayout(){
  const D=diveDom;if(!D)return;
  const port=innerHeight>innerWidth,key=port?'port':'land',a=D.A.arrival[key];
  if(D.port!==port){D.iBg.src=a.bg;D.iFg.src=a.fg;D.port=port;[D.iBg,D.iFg].forEach(im=>im.decode&&im.decode().catch(()=>{}));}
  const iw=port?900:1600,ih=port?1600:900,s=Math.max(innerWidth/iw,innerHeight/ih),w=iw*s,h=ih*s;
  D.w=w;D.h=h;
  const place=(el,f)=>{const st=el.style;st.width=w+'px';st.height=h+'px';st.left=(innerWidth-w)/2+'px';st.top=(innerHeight-h)/2+'px';st.transformOrigin=(f.fx*100)+'% '+(f.fy*100)+'%';};
  place(D.wBg,a);place(D.wBm,a);place(D.wFg,a);
  D.beams.forEach((b,i)=>{const B=BEAMS[i],bh=h*B.h/100,bw=bh*.5*B.w/14;b.style.width=bw+'px';b.style.height=bh+'px';b.style.left=(a.fx*w-bw/2)+'px';b.style.bottom=((1-a.fy)*h)+'px';});
}
window.addEventListener('resize',()=>{if((diveOpen||diveGhost)&&!diveIs3d)diveLayout();});
window.addEventListener('pointermove',e=>{diveP.x=e.clientX/innerWidth-.5;diveP.y=e.clientY/innerHeight-.5;});
window.addEventListener('touchmove',e=>{const t=e.touches[0];if(t){diveP.x=t.clientX/innerWidth-.5;diveP.y=t.clientY/innerHeight-.5;}},{passive:true});
// Image fallback layers (no WebGL only): a lavender flash, then the arrival image, parallax and CSS beams.
function diveLayers(t,dt){
  const D=diveDom;if(!D)return;
  const still=diveSkip===1&&seekT===null,rest=still?0:sstep(9,10,t);
  D.fog.style.background='';
  D.fog.style.opacity=(still?0:.9*(1-sstep(7.6,8.4,t))).toFixed(3);
  let arrOp=sstep(7.5,8.4,t);
  if(still)arrOp=clamp((performance.now()-diveSkipAt)/400,0,1);
  D.arr.style.opacity=arrOp.toFixed(3);D.arr.style.visibility=arrOp>0?'visible':'hidden';
  const k=1-Math.exp(-dt*4);diveS.x+=(diveP.x-diveS.x)*k;diveS.y+=(diveP.y-diveS.y)*k;
  const e=sstep(7.4,10,t),breathe=1+.005*Math.sin(t*Math.PI/4)*rest;
  const sBg=(1+.06*e)*breathe,sFg=(1+.18*e)*breathe,w=D.w,h=D.h;
  D.wBg.style.transform='translate3d('+(-diveS.x*2*.004*w*rest).toFixed(2)+'px,'+(-diveS.y*2*.004*h*rest).toFixed(2)+'px,0) scale('+sBg.toFixed(4)+')';
  D.wFg.style.transform='translate3d('+(-diveS.x*2*.014*w*rest).toFixed(2)+'px,'+((3*(1-e)/100*h)-diveS.y*2*.014*h*rest).toFixed(2)+'px,0) scale('+sFg.toFixed(4)+')';
  D.wBm.style.transform='scale('+sBg.toFixed(4)+')';
  D.wBm.style.opacity=(still?1:sstep(8,9.4,t)).toFixed(3);
  D.beams.forEach((b,i)=>{const B=BEAMS[i];b.style.transform='rotate('+(B.a+(still?0:6*Math.sin(t*2*Math.PI/B.p+B.ph))).toFixed(2)+'deg)';});
}
// The caption arrives with the visitor (the Return button stays visible for keyboard and touch users). Under reduced motion the
// cut to the arrival goes through a 0.4 s fade through dark.
function diveCaption(t){
  if(diveFromScroll){$('flightName').style.opacity=$('flightKicker').style.opacity='0';$('dvFog').style.opacity='0';return;}   // opened from the page (Walk in): the page already said "You found it."
  const still=diveSkip===1&&seekT===null,o=(still?1:diveIs3d?sstep(DIVE_END,DIVE_END+.8,t)*(1-sstep(DIVE_END+3.2,DIVE_END+4.2,t)):sstep(8.4,9.2,t)).toFixed(3);
  $('flightName').style.opacity=$('flightKicker').style.opacity=o;
  if(diveIs3d){
    const f=$('dvFog');f.style.background='#04050a';
    const e=(performance.now()-diveSkipAt)/400;
    f.style.opacity=(still&&e<1?1-Math.abs(e*2-1):0).toFixed(3);
  }
}
function diveBegin(fromScroll){
  // fromScroll (Walk in at route 6): the page's own frame is already the arrival; the dialog only hands over to free walking, with no flight and no caption
  diveFromScroll=!!fromScroll;
  diveIs3d=live()&&!worldFailed&&(!fromScroll||!!world);
  if(fromScroll&&!diveIs3d){diveFromScroll=false;return false;}
  if(diveIs3d){ensureWorld();}
  else if(!eventAssets()||!diveBuild())return false;
  diveMode=true;diveOpen=true;diveT=0;seekT=null;diveClock0=clock;diveStart={...lastCam};
  diveSkip=fromScroll?0:(paused||reduce)?1:0;diveSkipAt=performance.now();diveExtra=0;
  diveS.x=diveS.y=0;walkReset();
  $('flight').classList.toggle('dive3d',diveIs3d);
  $('land').textContent=fromScroll?'Back to the page':'Return to experiences';
  if(diveIs3d){if(world&&!fromScroll)world.setCrowd(crowdFor());diveCaption(diveTime());}
  else{diveLayout();diveLayers(diveTime(),0);}
  return true;
}
function diveRestore(){if(!diveRet&&!diveGhost)document.body.classList.remove('diveReturn');}
function diveFinishGhost(){
  diveGhost=false;const D=diveDom;
  if(D){D.root.classList.remove('ghost');D.root.style.opacity='';$('flight').prepend(D.root);}
  diveRestore();
}
function diveEndNow(){clearTimeout(diveTimer);diveRet=null;diveFromScroll=false;diveWorldAmt=0;if(world)world.show(false);if(diveGhost)diveFinishGhost();diveRestore();}
function diveExit(){
  if(!diveOpen)return;
  diveOpen=false;diveMode=false;
  document.body.classList.add('diveReturn');
  $('dvFog').style.opacity='0';
  if(diveIs3d&&diveFromScroll){
    // from the page: no flight back up the canyon. Rise a little, glide back to the arrival pose (the page's route-6 frame), keep the world, and hand over to the page
    const from={...lastCam};from.yaw=((from.yaw+180)%360+360)%360-180;
    const away=Math.hypot(dv.px-ARR.x,dv.pz-ARR.z)/.01;
    diveRet={scroll:true,t0:DIVE_END,u:0,el:0,hold:null,dur:clamp(.6+away/40,.6,1.8),from,wt:clock};
    return;
  }
  if(diveIs3d){
    // reverse the camera through the key timeline, up through the canyon; the page fades back when it has arrived
    const t0=Math.min(diveT,DIVE_END);
    const from={...lastCam};from.yaw=((from.yaw+180)%360+360)%360-180;   // the visitor may have turned all the way round: take the short way back
    // the longer the walk back, the longer the return takes (the camera also rises first, so it does not cut through the crowd at eye level)
    const away=Math.hypot(dv.px-ARR.x,dv.pz-ARR.z)/.01;
    diveRet=(diveSkip!==1&&t0>0.001)?{t0,u:0,el:0,hold:null,dur:clamp(t0*.36,1.5,2.8)+Math.min(1.2,away/40)+RET_RISE,from,wt:diveWt}:null;
    if(!diveRet){diveWorldAmt=0;if(world)world.show(false);diveRestore();}
    return;
  }
  const D=diveDom;
  if(D){document.body.append(D.root);D.root.classList.add('ghost');D.root.style.opacity='1';void D.root.offsetWidth;D.root.style.opacity='0';}
  diveGhost=true;diveRet=null;
  clearTimeout(diveTimer);diveTimer=setTimeout(diveFinishGhost,560);
}
// Walking and looking (3D, after arrival): free movement on the ground at eye height. Desktop: W A S D / arrows walk (strafing with A D and the
// left / right arrows), Shift hurries, the wheel walks along the look direction, dragging looks (yaw unlimited, pitch -15..25 deg).
// Touch: one finger dragging anywhere looks, the on-screen stick (bottom right) walks. Collisions come from event.js (world.walk).
const PITCH0=1.5; // the arrival pitch; dv.pitch is an offset from it
const clampLook=()=>{dv.yaw=((dv.yaw+180)%360+360)%360-180;dv.pitch=clamp(dv.pitch,-15-PITCH0,25-PITCH0);};
const RET_RISE=.45,RET_LIFT=.03; // the return climbs ~3 m over its first 0.45 s (x / z hold still), so it never travels through people at eye level
const WALK_MS=1.4,RUN_MS=2.6; // metres per second
function walkReset(){Object.assign(dv,{px:ARR.x,pz:ARR.z,vx:0,vz:0,ax:0,az:0,inited:false,yaw:0,pitch:0,wheel:0,tapF:0,tapS:0,speed:0});dv.joy.x=dv.joy.y=0;dv.keys.clear();}
const fwdOf=()=>{const a=dv.yaw*Math.PI/180;return [-Math.sin(a),-Math.cos(a)];};   // camera forward on the ground: Ry(yaw) * (0,0,-1)
const rightOf=()=>{const a=dv.yaw*Math.PI/180;return [Math.cos(a),-Math.sin(a)];};
function moveBy(dx,dz){ // collide against people / venue / boundary and slide; returns the displacement actually made
  let nx=dv.px+dx,nz=dv.pz+dz;
  if(world&&world.walk)[nx,nz]=world.walk.move(dv.px,dv.pz,dx,dz);
  const ax=nx-dv.px,az=nz-dv.pz;dv.px=nx;dv.pz=nz;return [ax,az];
}
function stepWalk(dt){
  walkFrame++;
  const h=Math.min(dt,.05);
  const K=dv.keys,has=(...c)=>c.some(k=>K.has(k));
  let f=(has('KeyW','ArrowUp')?1:0)-(has('KeyS','ArrowDown')?1:0)-dv.joy.y,sd=(has('KeyD','ArrowRight')?1:0)-(has('KeyA','ArrowLeft')?1:0)+dv.joy.x;
  const len=Math.hypot(f,sd);if(len>1){f/=len;sd/=len;}
  const spd=(dv.fast?RUN_MS:WALK_MS)*.01,[fx,fz]=fwdOf(),[rx,rz]=rightOf();
  const tx=(fx*f+rx*sd)*spd,tz=(fz*f+rz*sd)*spd;
  if(reduce){dv.vx=tx;dv.vz=tz;dv.ax=dv.az=0;}
  else{const w=9;dv.ax+=(w*w*(tx-dv.vx)-2*w*dv.ax)*h;dv.az+=(w*w*(tz-dv.vz)-2*w*dv.az)*h;dv.vx+=dv.ax*h;dv.vz+=dv.az*h;}
  // wheel / key taps: a pending distance (metres) along the look direction, eased out
  let wx=0,wz=0;
  if(dv.wheel){const d=(reduce?dv.wheel:dv.wheel*(1-Math.exp(-dt*9)));dv.wheel-=d;if(Math.abs(dv.wheel)<.002)dv.wheel=0;wx=fx*d*.01;wz=fz*d*.01;}
  const dx=dv.vx*h+wx,dz=dv.vz*h+wz;
  if(dx||dz){
    const [ax,az]=moveBy(dx,dz);
    if(h>0&&Math.hypot(ax,az)<Math.hypot(dx,dz)*.97){const k=Math.min(1,RUN_MS*.01/Math.max(1e-9,Math.hypot(ax,az)/h));dv.vx=ax/h*k;dv.vz=az/h*k;dv.ax=dv.az=0;dv.wheel*=.5;} // blocked: lose the speed into the obstacle
  }
  dv.speed=Math.hypot(dv.vx,dv.vz)/.01;
}
const WALKKEYS=['KeyW','KeyA','KeyS','KeyD','ArrowUp','ArrowDown','ArrowLeft','ArrowRight'];
const downAt={},downFrame={};let walkFrame=0; // walkFrame counts stepWalk calls, so a tap is also recognised by frames (slow renderers)
{
  const fl=$('flight');
  fl.addEventListener('wheel',e=>{if(!diveRest())return;e.preventDefault();dv.wheel=clamp(dv.wheel+e.deltaY*(e.deltaMode===1?33:1)*(e.shiftKey?.024:.012),-12,12);},{passive:false});
  document.addEventListener('keydown',e=>{
    if(!diveRest()||e.altKey||e.ctrlKey||e.metaKey)return;
    dv.fast=e.shiftKey;
    if(!WALKKEYS.includes(e.code))return;
    if(!dv.keys.has(e.code)){dv.keys.add(e.code);downAt[e.code]=performance.now();downFrame[e.code]=walkFrame;}
    e.preventDefault();
  });
  document.addEventListener('keyup',e=>{
    dv.fast=e.shiftKey;
    if(!dv.keys.has(e.code))return;
    dv.keys.delete(e.code);
    // a short tap still moves a full step (0.4 m): held for only a frame or two it would barely move, so keyboard users and slow machines never lose a key press.
    // A tap is under 150 ms, or held across at most 2 walk frames: on a slow renderer (a frame of 200 ms or more) a quick press spans a frame and outlasts 150 ms.
    if(performance.now()-downAt[e.code]<150||walkFrame-downFrame[e.code]<=2){
      const up=e.code==='KeyW'||e.code==='ArrowUp',dn=e.code==='KeyS'||e.code==='ArrowDown',rt=e.code==='KeyD'||e.code==='ArrowRight',lf=e.code==='KeyA'||e.code==='ArrowLeft';
      if(up)dv.wheel+=.4;if(dn)dv.wheel-=.4;
      if(rt||lf){const [rx,rz]=rightOf(),sg=rt?1:-1;moveBy(rx*sg*.004,rz*sg*.004);}
    }
  });
  window.addEventListener('blur',()=>{dv.keys.clear();dv.fast=false;dv.joy.x=dv.joy.y=0;});
  let drag=null;
  fl.addEventListener('pointerdown',e=>{
    if(!diveRest()||e.target.closest('button,#joy')||(e.pointerType==='mouse'&&e.button!==0))return;
    if(e.pointerType==='touch')document.body.classList.add('touchUI');
    drag={id:e.pointerId,x:e.clientX,y:e.clientY};
    try{fl.setPointerCapture(e.pointerId);}catch{}
    fl.classList.add('grab');
  });
  fl.addEventListener('pointermove',e=>{
    if(!drag||e.pointerId!==drag.id)return;
    const dx=e.clientX-drag.x,dy=e.clientY-drag.y;drag.x=e.clientX;drag.y=e.clientY;
    const k=(lastCam.fov||50)/innerHeight;
    dv.yaw+=dx*k;dv.pitch+=dy*k;clampLook();
  });
  const end=e=>{if(drag&&e.pointerId===drag.id){drag=null;fl.classList.remove('grab');}};
  fl.addEventListener('pointerup',end);fl.addEventListener('pointercancel',end);
  // the on-screen stick (touch): drag the knob; the vector (-1..1, y down) is read by stepWalk
  const joy=document.createElement('div');joy.id='joy';joy.setAttribute('role','group');joy.setAttribute('aria-label','Walk: drag the stick in the direction you want to go');joy.innerHTML='<i></i>';
  fl.append(joy);
  const knob=joy.firstChild;let jp=null;
  const jset=e=>{const r=joy.getBoundingClientRect(),R=r.width/2;let x=(e.clientX-(r.left+R))/R,y=(e.clientY-(r.top+R))/R;const l=Math.hypot(x,y);if(l>1){x/=l;y/=l;}
    dv.joy.x=Math.abs(x)<.12?0:x;dv.joy.y=Math.abs(y)<.12?0:y;knob.style.transform='translate('+(x*R*.55).toFixed(1)+'px,'+(y*R*.55).toFixed(1)+'px)';};
  joy.addEventListener('pointerdown',e=>{if(!diveRest())return;jp=e.pointerId;try{joy.setPointerCapture(e.pointerId);}catch{}document.body.classList.add('touchUI');jset(e);e.preventDefault();e.stopPropagation();});
  joy.addEventListener('pointermove',e=>{if(e.pointerId===jp)jset(e);});
  const jend=e=>{if(e.pointerId!==jp)return;jp=null;dv.joy.x=dv.joy.y=0;knob.style.transform='';};
  joy.addEventListener('pointerup',jend);joy.addEventListener('pointercancel',jend);
}
flights.forEach((f,i)=>{
  const b=document.createElement('button');b.className='poster';b.type='button';
  b.innerHTML='<span class="top"><span>Flight 00'+(i+1)+'</span><span>Sky atlas</span></span><span class="img" id="pimg'+(i+1)+'"><span class="no">0'+(i+1)+'</span></span><span class="body"><strong>'+f.name+'</strong><br>'+f.line+'</span><span class="foot">Enter flight <span>↗</span></span>';
  $('posters').append(b);
  showArt(i,art[i]);
  if(i===0){const setPoster=()=>{const ev=eventAssets();if(ev&&ev.poster)showArt(0,'url('+ev.poster.src+')');};if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',setPoster);else setPoster();}
  b.onclick=()=>{diveEndNow();lastFlight=i;flying=i;flightTime=0;$('flightName').textContent=f.name;$('flightName').style.opacity=$('flightKicker').style.opacity='';
    const dv=i===0&&diveBegin();$('flightKicker').textContent=dv?'Cloudscape / Under the clouds':'Cloudscape / Free flight';if(dv)$('flightName').textContent='You found it.';
    $('flight').showModal();};
});
$('land').onclick=()=>{diveExit();$('flight').close();};
$('flight').addEventListener('cancel',diveExit);
$('flight').onclose=()=>{flying=null;diveExit();diveMode=false;};
const skyMap=document.querySelector('.signals'), seed=rng(651);
function addLight(mine){const dot=document.createElement('i');dot.className=mine?'mine':'';dot.style.left=(4+92*seed())+'%';dot.style.top=(12+70*seed())+'%';dot.style.animationDelay=(-4*seed())+'s';skyMap.append(dot);}
for(let i=0;i<24;i++)addLight(false);
function ownLight(){addLight(true);$('signalStatus').textContent='Your light is in this sky.';$('signal').disabled=true;}
try{if(localStorage.getItem('cloudscape-light'))ownLight();}catch{}
$('signal').onclick=()=>{ownLight();try{localStorage.setItem('cloudscape-light','1');}catch{}};
// Automatic playback uses the same scroll positions as manual navigation.
// The glow is a thread the visitor follows: strength of the light escaping from the canyon slot, by scroll route (smooth, monotone cubic through the knots).
const SLOT_KNOTS=[[0,0],[.9,0],[1.1,.35],[2,.5],[3,.65],[4,.8],[4.8,1],[5,1]];
function slotAt(r){
  const K=SLOT_KNOTS,n=K.length;if(r<=K[0][0])return K[0][1];if(r>=K[n-1][0])return K[n-1][1];
  let i=0;while(r>K[i+1][0])i++;
  const sl=j=>(K[j+1][1]-K[j][1])/(K[j+1][0]-K[j][0]);
  const tan=j=>{if(j===0||j===n-1)return 0;const a=sl(j-1),b=sl(j);return a*b<=0?0:2*a*b/(a+b);};  // harmonic mean: monotone, no overshoot
  const h=K[i+1][0]-K[i][0],t=(r-K[i][0])/h,t2=t*t,t3=t2*t;
  return (2*t3-3*t2+1)*K[i][1]+(t3-2*t2+t)*h*tan(i)+(-2*t3+3*t2)*K[i+1][1]+(t3-t2)*h*tan(i+1);
}
// Night beams of the slot, per beam: one beam first (faint when it comes into view during the closing turn, about route 4.75: before that the camera looks away
// from the slot), then all three. Full strength by 4.9 / 5.0.
const slotBeamsAt=r=>[.4*sstep(4.5,4.72,r)+.6*sstep(4.72,4.9,r),sstep(4.82,5.0,r),sstep(4.84,5.0,r)];
let slotNow=0,slotBaseV=0;
let autoplay=null,smoothRoute=0,rawRoute=0,arrivalOpacity=0,cardsOpacity=0,afterglowOpacity=0,communityOpacity=0,closingOpacity=0,belowOpacity=0,tEqNow=0,rbState=0,rbFade=null,walkInShown=null,belowKey='',lastCam={x:0,y:0,z:0,pitch:0,yaw:0,roll:0,fov:0},holdCam=null;
function stopTour(){autoplay=null;}
for(const type of ['wheel','touchstart','pointerdown','keydown'])window.addEventListener(type,stopTour,{passive:true});
window.addEventListener('blur',stopTour);
function playTour(full){
  if(paused){$('feeling').scrollIntoView();return;}
  const horizon=$('feeling').offsetTop+0.5*($('experiences').offsetTop-$('feeling').offsetTop);
  const stops=full?[
    [0,0],[10,$('feeling').offsetTop],[12,$('feeling').offsetTop],
    [16,horizon],[18,horizon],
    [22,$('experiences').offsetTop],[25,$('experiences').offsetTop],
    [31,$('afterglow').offsetTop],[34,$('afterglow').offsetTop],
    [40,$('community').offsetTop],[43,$('community').offsetTop],
    [49,$('next-flight').offsetTop],[52,$('next-flight').offsetTop],
    [63,$('below').offsetTop],[66,$('below').offsetTop],   // the descent into the party: 11 s (the turn peaks near 20 degrees per 100 px), then a 3 s hold
    [69,document.documentElement.scrollHeight-innerHeight]
  ]:[[0,0],[10,$('feeling').offsetTop]];
  autoplay={start:performance.now(),stops};
  window.scrollTo(0,0);
}
$('replay').onclick=()=>playTour(true);
$('enterSky').onclick=e=>{e.preventDefault();playTour(false);};
let sTarget = 0, lastScrollY = window.scrollY, scrollVel = 0;
function measure() {
  const mid = window.scrollY + window.innerHeight * 0.5;
  let s = 0;
  sections.forEach((sec, i) => {
    const top = sec.offsetTop, h = sec.offsetHeight, c = top + h / 2;
    // Measure to the next chapter's top so the horizon gap after #feeling still counts as Cloud Line.
    const span = i < sections.length - 1 ? sections[i + 1].offsetTop - top : h;
    if (mid >= top) s = i + (mid - top) / span - 0.5;
    const v = 1 - clamp(Math.abs(mid - c) / (h * 0.75), 0, 1);
    sec.style.setProperty('--v', reduce ? 1 : (0.15 + 0.85 * v).toFixed(3));
  });
  sTarget = clamp(s, 0, 6);
  const idx = clamp(Math.round(sTarget), 0, 5);   // the descent (route 5-6) keeps chapter 06 lit
  railLinks.forEach((a,i)=>{a.classList.toggle('on',i===idx);if(i===idx)a.setAttribute('aria-current','location');else a.removeAttribute('aria-current');});
  $('hudCam').textContent = sections[idx].dataset.cam;
  $('hudNote').textContent = sTarget < 1 ? 'Rising through the cloud bank' : NOTES[idx];
  const max = document.documentElement.scrollHeight - window.innerHeight;
  $('progBar').style.width = (max > 0 ? window.scrollY / max * 100 : 0) + '%';
}
window.addEventListener('scroll', () => { scrollVel += window.scrollY - lastScrollY; lastScrollY = window.scrollY; measure(); }, { passive: true });
window.addEventListener('resize',()=>{stopTour();measure();});
measure();

/* ---------- dust ---------- */
const dust = $('dust'), dctx = dust.getContext('2d');
const motes = [];
function sizeDust() {
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  dust.width = Math.round(innerWidth * dpr); dust.height = Math.round(innerHeight * dpr);
  dctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  motes.length = 0; const r = rng(31), n = innerWidth < 700 ? 36 : 70;
  for (let i = 0; i < n; i++) motes.push({ x: r() * innerWidth, y: r() * innerHeight, z: 0.2 + r() * 0.8, p: r() * 6.28 });
}
sizeDust(); window.addEventListener('resize', sizeDust);
function drawDust(dt, vel) {
  dctx.clearRect(0, 0, innerWidth, innerHeight);
  for (const m of motes) {
    if (!paused) { m.y -= (6 + 14 * m.z) * dt + vel * m.z * 0.35; m.x += Math.sin(m.p += dt * 0.4) * 0.15 * m.z; }
    if (m.y < -10) m.y += innerHeight + 20; if (m.y > innerHeight + 10) m.y -= innerHeight + 20;
    const a = 0.12 + 0.35 * m.z;
    dctx.fillStyle = `rgba(200,205,209,${a.toFixed(3)})`;
    dctx.beginPath(); dctx.arc(m.x, m.y, 0.5 + m.z * 1.3, 0, 6.283); dctx.fill();
  }
}

/* ---------- render ---------- */
const canvas = $('sky');
const noise = buildNoise();
let R=createSkyRenderer(canvas,noise);
const live=()=>!!R&&!R.lost; // false after a WebGL context loss: the page shows the 2D art until the context is restored
canvas.addEventListener('webglcontextlost',e=>{e.preventDefault();});
canvas.addEventListener('webglcontextrestored',()=>{canvas.style.removeProperty('transform');});
if(R&&new URLSearchParams(location.search).has('debugCube'))addDebugCube(R);
// The event world loads once the page is up; it stays invisible (and the scene unrendered) until the dive.
if(R)setTimeout(ensureWorld,300);
const lens = fov => 12 / Math.tan(fov * Math.PI / 360);
if (!R) {document.body.style.background = 'radial-gradient(120% 80% at 50% 100%, #A9D8E8 0%, #343E49 40%, #080A0D 85%)'; drawDust(0, 0); }

// poster images from three spots in the world
if(R) setTimeout(() => {
  const off = document.createElement('canvas'); const R2 = createSkyRenderer(off, noise); if (!R2) return;
  const shots = [
    { x: pathX(-52), y: 0.8, z: -52, pitch: 48, yaw: 8, roll: 0, fov: 58, sunMix: 0, rays: 1, time: 2, sunDir: HI },
    { x: pathX(-70) + 0.5, y: 3.9, z: -70, pitch: 3, yaw: 30, roll: -2, fov: 40, sunMix: 0.8, rays: 0, time: 3 },
    { x: pathX(-82), y: 4.1, z: -82, pitch: -2, yaw: -3, roll: 0, fov: 24, sunMix: 1, rays: 0, time: 4, sunDir: LOW },
  ];
  shots.forEach((s, i) => { if (i === 0 && eventAssets() && eventAssets().poster) return; R2.draw(Object.assign({ grade: true }, s), 320, 400); showArt(i, `url(${off.toDataURL('image/jpeg', 0.85)})`); });
  R2.dispose(true);
}, 80);

// Stage B UI: the 'Walk in' button exists only when the 3D world is live; without WebGL the arrival image fades in behind the text (5.6-6.0).
function belowUI(){
  const ok=live()&&!!world&&!worldFailed;
  if(ok!==walkInShown){walkInShown=ok;$('walkIn').hidden=!ok;}
  const bi=$('belowImg'),a=live()?0:sstep(5.6,6.0,smoothRoute);
  if(a>0){
    const A=eventAssets();
    if(A&&A.arrival){const key=innerHeight>innerWidth?'port':'land';
      if(belowKey!==key){belowKey=key;const q=A.arrival[key];bi.innerHTML='<img alt="" src="'+q.bg+'"><img alt="" src="'+q.fg+'">';}}
  }
  bi.style.opacity=a.toFixed(3);bi.style.visibility=a>0?'visible':'hidden';
}
$('walkIn').onclick=()=>{
  if(!live()||!world||worldFailed)return;
  diveEndNow();lastFlight=0;$('flightName').textContent='You found it.';$('flightKicker').textContent='Cloudscape / Under the clouds';
  if(diveBegin(true))$('flight').showModal();
};
let frameNo = 0, restOn = false;
// Output is always native (canvas backing store = CSS size x devicePixelRatio, dpr capped at 2, long side capped at 3840). Frame-time adaptation lowers the CLOUD scale `cs`
// first (clouds are the only expensive, soft, temporally-accumulated part). Only the low tier (phones, weak machines) may then also reduce the output scale `os`, as a last resort.
const lowTier = !!R && R.tier === 'low';
let cs = lowTier ? 0.5 : 0.75; const csFloor = lowTier ? 0.3 : 0.5; let os = 1, coolDown = 0, csMax = 1;
let perf = { W: 0, H: 0, dpr: 1, cs, os };
let last = performance.now(), ema = 16, frames = 0, clock = 0;
function frame(now) {
  frameNo++;
  const dt = Math.min(0.1, (now - last) / 1000); last = now; if(!paused){clock += dt;if(flying!==null)flightTime += dt;}
  if(autoplay){
    const t=(now-autoplay.start)/1000,stops=autoplay.stops;
    const next=stops.findIndex(stop=>stop[0]>t);
    if(next<1){window.scrollTo(0,stops[stops.length-1][1]);stopTour();}
    else{const a=stops[next-1],b=stops[next];window.scrollTo(0,a[1]+(b[1]-a[1])*sstep(a[0],b[0],t));}

  }
  // Interpolate between the actual chapter tops so anchors and camera stops agree.
  const index=sections.reduce((n,section,i)=>scrollY+1>=section.offsetTop?i:n,0);
  const fraction=index<sections.length-1?clamp((scrollY-sections[index].offsetTop)/(sections[index+1].offsetTop-sections[index].offsetTop),0,1):0;
  rawRoute=index+fraction;
  if(Math.abs(rawRoute-smoothRoute)>0.75)smoothRoute=rawRoute;
  else smoothRoute+=(rawRoute-smoothRoute)*(paused?1:1-Math.exp(-dt*12));
  arrivalOpacity=sstep(.76,.98,smoothRoute)*(1-sstep(1.22,1.40,smoothRoute));
  cardsOpacity=sstep(1.62,1.86,smoothRoute)*(1-sstep(2.24,2.42,smoothRoute));
  afterglowOpacity=sstep(2.70,2.92,smoothRoute)*(1-sstep(3.22,3.40,smoothRoute));
  communityOpacity=sstep(3.72,3.92,smoothRoute)*(1-sstep(4.22,4.40,smoothRoute));
  closingOpacity=sstep(4.80,4.96,smoothRoute)*(1-sstep(5.10,5.22,smoothRoute));
  belowOpacity=sstep(5.90,6.0,smoothRoute);
  document.documentElement.style.setProperty('--hero-opacity',1-sstep(.06,.36,smoothRoute));
  document.documentElement.style.setProperty('--arrival-opacity',arrivalOpacity);
  document.documentElement.style.setProperty('--cards-opacity',cardsOpacity);
  document.documentElement.style.setProperty('--afterglow-opacity',afterglowOpacity);
  document.documentElement.style.setProperty('--community-opacity',communityOpacity);
  document.documentElement.style.setProperty('--closing-opacity',closingOpacity);
  document.documentElement.style.setProperty('--below-opacity',belowOpacity);
  const layout={H:[0,1,2,3,4,5].map(i=>sections[i+1].offsetTop-sections[i].offsetTop)};
  let cam=routeCam(smoothRoute,layout);
  // Reduced motion: nothing moves continuously. Crossing route 5.5 downward cuts to the arrival (the route-6 pose, the world and the dive's night) through a 0.4 s fade through dark.
  if(reduce){
    const want=smoothRoute>ROUTE_DIVE?1:0;
    if(rbFade===null&&want!==rbState)rbFade={t0:performance.now(),to:want,flipped:false};
    if(rbFade){
      const now=performance.now();let e=(now-rbFade.t0)/400;
      // the frame that cuts is always fully dark, and the second half of the fade runs from it: on a slow renderer
      // (frames over 0.4 s apart) the whole fade would otherwise fall between two frames and the cut would show no dark at all
      if(e>=.5&&!rbFade.flipped){e=.5;rbFade.t0=now-200;rbState=rbFade.to;rbFade.flipped=true;}
      if(e>=1)rbFade=null;
      $('belowFog').style.opacity=(rbFade?1-Math.abs(e*2-1):0).toFixed(3);
    }
  }
  if(paused){if(reduce&&rbState){cam=routeCam(6,layout);holdCam=null;}else{holdCam??=reduce?bankAt(1):cam;cam={...holdCam};}}else{holdCam=null;}
  const afterglow=sstep(2.25,3,smoothRoute)*(1-sstep(3,3.85,smoothRoute));
  lightLevel+=(lightIndex/2-lightLevel)*(paused?1:1-Math.exp(-dt*4));
  const twilight=afterglow*lightLevel;
  cam.sd=norm(cam.sd.map((v,i)=>v+(NIGHT[i]-v)*twilight));
  cam.I*=1-.76*twilight;
  let night=Math.max(twilight*.92,sstep(3.65,5,smoothRoute)*.85,sstep(4.4,4.95,smoothRoute)*.92);
  const targetBlend = (flying===null||diveMode) ? 0 : 1;
  flightBlend = paused ? targetBlend : flightBlend+(targetBlend-flightBlend)*(1-Math.exp(-dt*3.8));
  if(flightBlend>0.001){
    const tour=trackAt(flights[lastFlight].chapter+0.18*Math.sin(flightTime*.14));
    cam=lerpCam(cam,tour,sstep(0,1,flightBlend));
  }
  const slotBase=slotBaseV=slotAt(smoothRoute)*(1-sstep(0,1,flightBlend));   // 0 while a free flight is open (the dive keeps it)
  look.x+=(pointer.x-look.x)*Math.min(1,dt*3);look.y+=(pointer.y-look.y)*Math.min(1,dt*3);
  if(!paused&&!diveOpen){cam.yaw+=look.x*5*(1-sstep(4.4,5,smoothRoute));cam.pitch-=look.y*2.8*(1-sstep(4.4,5,smoothRoute));}
  // The dive: a time-driven camera down through the canyon slot, out under the deck and into the 3D party; then the return.
  const baseGlow=.08+.15*night;let dn=0,worldAmt=0,wt=clock,slotDive=1;
  const nightAt=tt=>.88*sstep(1*DIVE_K,3.8*DIVE_K,tt);
  if(diveOpen){
    const t=diveT=diveTime();
    if(diveIs3d){
      Object.assign(cam,diveCamAt(t,diveStart));
      if(t>=DIVE_END-.001){ // explore: free walking on the ground and free look around the arrival direction
        if(!dv.inited){dv.px=cam.x;dv.pz=cam.z;dv.inited=true;}
        stepWalk(dt);
        cam.x=dv.px;cam.z=dv.pz;cam.yaw+=dv.yaw;cam.pitch+=dv.pitch;
      }
      wt=diveWt=diveFromScroll?clock:t;worldAmt=1;dn=nightAt(t);
    }
    const g=baseGlow+(1-baseGlow)*sstep(.6*DIVE_K,2.2*DIVE_K,t);diveExtra=g-baseGlow;
    slotDive=1-sstep(.6*DIVE_K,2.2*DIVE_K,t);   // the scroll slot light hands over to the dive's own party light (the real world is below: no violet floor fog)
  }else{
    if(diveRet){
      if(diveRet.hold!==null)diveRet.el=diveRet.hold;else diveRet.el+=dt;
      diveRet.u=Math.min(1,diveRet.el/diveRet.dur);
      const e=sstep(0,1,diveRet.u),rt=diveRet.scroll?diveRet.t0:diveRet.t0*(1-e),dc=diveCamAt(rt,diveStart),wf=sstep(0,.2,diveRet.u),w=1-sstep(0,.3,rt);
      const u2=clamp((diveRet.el-RET_RISE)/Math.max(.1,diveRet.dur-RET_RISE),0,1),wxz=sstep(.04,.5,u2);     // horizontal travel starts only after the climb
      const lift=RET_LIFT*sstep(0,RET_RISE,diveRet.el)*(1-sstep(.55,.85,diveRet.u));
      for(const k of DIVE_CH){const f=(k==='x'||k==='z')?wxz:wf;let m=diveRet.from[k]+(dc[k]-diveRet.from[k])*f;if(k==='y')m=Math.max(m,diveRet.from.y+lift);cam[k]=m+(cam[k]-m)*w;}
      diveRet.wt+=dt;wt=diveWt=diveRet.scroll?clock:diveRet.wt;worldAmt=diveRet.scroll?1:1-sstep(.75,1,diveRet.u);dn=nightAt(rt);
      diveExtra=baseGlow+(1-baseGlow)*sstep(.6*DIVE_K,2.2*DIVE_K,rt)-baseGlow;slotDive=1-sstep(.6*DIVE_K,2.2*DIVE_K,rt);
      if(diveRet.u>=1){const sc=diveRet.scroll;diveRet=null;if(sc)diveFromScroll=false;else worldAmt=0;diveRestore();}
    }else{diveExtra*=Math.exp(-dt*2.2);if(diveExtra<.002)diveExtra=0;}
  }
  // Stage B: the scroll descent through the slot (route 5.12 -> 6) drives what the card dive drives from its own time: the party light (glow), the hand-over of the slot light,
  // the night darkening and the world. The dialog dive and its return keep priority (they set these above).
  tEqNow=0;let beamFade=1;
  if(!diveOpen&&!diveRet){
    const te=reduce?(rbState?DIVE_END:0):tEq(smoothRoute);   // reduced motion: nothing changes continuously, only the cut at route 5.5
    tEqNow=te;
    if(te>0){
      dn=nightAt(te);worldAmt=world?1:0;wt=clock;
      diveExtra=(1-baseGlow)*sstep(.6*DIVE_K,2.2*DIVE_K,te);
      // the lit door lets go before the camera reaches it (beams first, then the slot's floor light), so the shaft never whites out and no beam is seen along its axis
      slotDive=(1-sstep(.6*DIVE_K,2.2*DIVE_K,te))*(1-sstep(5.40,5.52,smoothRoute));
      beamFade=1-sstep(5.34,5.46,smoothRoute);
    }
  }
  if(dn>0){const f=dn/.88;cam.sd=norm(cam.sd.map((v,i)=>v+(NIGHT[i]-v)*.9*f));cam.I*=1-.93*f;}
  diveWorldAmt=worldAmt;
  if(diveRest()!==restOn){restOn=diveRest();$('flight').classList.toggle('rest',restOn);}
  if(world){
    const wantLive=liveForce!==null?liveForce:(seekT===null&&!window.cloudscapeCamOverride);   // tools (seek / cam override) get view choice as a pure function of the pose
    if(world.crowd&&world.crowd.setLive&&world.crowd.isLive()!==wantLive)world.crowd.setLive(wantLive);
    world.show(worldAmt>0);
    if(worldAmt>0)world.update(wt,(reduce||diveSkip===1)?0:1,R.pass.uniforms.uHits.value);
  }
  if(diveOpen&&window.cloudscapeCamOverride)Object.assign(cam,window.cloudscapeCamOverride); // tools only: park the dive camera anywhere
  else if(!diveOpen&&window.cloudscapePoseOverride)Object.assign(cam,window.cloudscapePoseOverride); // tools only: park the scroll camera anywhere (pose tests)
  const glow=baseGlow+diveExtra;diveGlowNow=glow;
  const vel = scrollVel; scrollVel *= 0.0;
  if (document.visibilityState === 'visible') {
    const cw = canvas.clientWidth || innerWidth, ch = canvas.clientHeight || innerHeight;
    const dpr = Math.min(window.devicePixelRatio || 1, 2) * os;
    let W = Math.max(160, Math.round(cw * dpr)), H = Math.max(90, Math.round(ch * dpr));
    if (Math.max(W, H) > 3840) { const k = 3840 / Math.max(W, H); W = Math.round(W * k); H = Math.round(H * k); }
    const tools = scaleLock !== null || seekT !== null || !!window.cloudscapeCamOverride || !!window.cloudscapePoseOverride;  // tools: no history, so a frame is a pure function of the pose
    // cloud cost budget: at most ~1.8 M cloud pixels (1920x1080 x 0.93, 2560x1440 x 0.70), measured to keep the worst view under 8 ms at 1080p / 12 ms at 1440p on an RTX 3060 Ti
    const csCap = Math.max(csFloor, Math.floor(Math.min(1, Math.sqrt(1.8e6 / (W * H))) * 20) / 20);
    if (cs > csCap) cs = csCap;
    const csNow = scaleLock ?? cs, temporal = !tools || tempForce;
    perf = { W, H, dpr, cs: csNow, os, temporal };
    // heartbeat on the slot: x(1 +- .12), 2.2 s period, off when paused / reduced motion and in tool frames (pure function of the pose)
    slotNow=slotBase*slotDive*(1+((paused||reduce||tools)?0:.12*Math.sin(clock*6.2831853/2.2)));
    if(!live()){const i=flying??Math.min(2,Math.floor(sTarget/2));canvas.style.backgroundImage="linear-gradient(rgba(8,10,13,"+(night*.67)+"),rgba(8,10,13,"+(night*.67)+")),"+art[i];canvas.style.backgroundSize="cover";canvas.style.backgroundPosition="center";canvas.style.transform=paused?"none":"scale(1.04) translate("+Math.sin(clock*.09)*1.2+"%, "+Math.cos(clock*.07)+"%)";}
    else R.draw({ x: cam.x, y: cam.y, z: cam.z, pitch: cam.pitch, yaw: cam.yaw, roll: cam.roll, fov: cam.fov * (ch > cw ? 1.35 : 1),
             night:Math.max(night*(1-flightBlend),dn), worldAmt, sunMix: cam.mix, sunDir: cam.sd, sunI: cam.I, rays: cam.rays, time: (diveOpen&&!diveFromScroll)?diveClock0+diveT:clock, grade: true, glow, slot: slotNow, slotBeams: slotBeamsAt(smoothRoute).map(b=>b*slotDive*beamFade) }, W, H, { cs: csNow, temporal, legacy: legacyForce });
    if((diveIs3d&&((diveOpen&&diveT>DIVE_SKY-.2)||diveRet))||(!diveOpen&&!diveRet&&tEqNow>DIVE_SKY-.2))dctx.clearRect(0,0,innerWidth,innerHeight);else drawDust(dt, vel);
    if(diveOpen)diveCaption(diveT);
    belowUI();
    if(diveDom&&!diveIs3d&&(diveOpen||diveGhost))diveLayers(diveT,dt);
    lastCam={x:cam.x,y:cam.y,z:cam.z,pitch:cam.pitch,yaw:cam.yaw,roll:cam.roll,fov:cam.fov};
    $('hudAlt').textContent = (cam.y >= 0 ? '+' : '') + cam.y.toFixed(2);
    $('hudLens').textContent = Math.round(lens(cam.fov)) + ' mm';
    ema = ema * 0.9 + dt * 1000 * 0.1;
    if (scaleLock===null && ++frames % 20 === 0) {
      const q = v => Math.round(v * 20) / 20;       // steps of 0.05, so the cloud targets are not reallocated (and the history reset) every adaptation
      if (coolDown > 0) coolDown--;
      if (frames % 600 === 0) csMax = Math.min(1, csMax + .05);   // the ceiling relaxes slowly, so a change of view can win quality back
      if (ema > 24) {
        if (cs > csFloor + 1e-3) { cs = Math.max(csFloor, q(cs * .9)); csMax = cs; }
        else if (lowTier && os > 0.6) os = Math.max(0.6, Math.round(os * .92 * 100) / 100);   // last resort, phones only
        coolDown = 5;
      } else if (ema < 18.5 && coolDown === 0) {
        if (os < 1) os = Math.min(1, Math.round(os * 1.06 * 100) / 100);
        else if (cs < csMax) cs = Math.min(csMax, q(cs * 1.06 + .01));
      }
    }
  }
  requestAnimationFrame(frame);
}
requestAnimationFrame(frame);
window.cloudscapeState=()=>({rawRoute,route:smoothRoute,cam:{...lastCam},arrival:arrivalOpacity,cards:cardsOpacity,afterglow:afterglowOpacity,community:communityOpacity,closing:closingOpacity,below:belowOpacity,slot:slotBaseV,worldAmt:diveWorldAmt,tEq:tEqNow,walkIn:!$('walkIn').hidden});
window.cloudscapeDive={
  end:DIVE_END,sky:DIVE_SKY,   // seconds: arrival (the last key) and the end of the slot passage
  seek(t){
    if(!diveOpen)return false;
    if(t===null||t===undefined){if(seekT!==null)flightTime=seekT-(diveIs3d?0:7.4);seekT=null;}
    else{seekT=Number(t);diveT=seekT;if(seekT<DIVE_END)walkReset();}
    return true;
  },
  /** Compatibility: v in 0..1 teleports along the old aisle (x = the arrival x, z from behind the crowd to the front rows), then pushes out of anyone there. */
  walk(v){
    const z=WALK_Z0+(WALK_Z1-WALK_Z0)*clamp(Number(v),0,1);dv.inited=true;
    [dv.px,dv.pz]=world&&world.walk?world.walk.resolve(ARR.x,z):[ARR.x,z];dv.vx=dv.vz=dv.ax=dv.az=0;dv.wheel=0;return diveRest()||seekT!==null;},
  /** Teleport to world (x, z), in WORLD units (1 unit = 100 m; the arrival point is (2.0, -61.5), the stage front (2.0, -62.0)); collisions push the camera out of anyone there. */
  pos(x,z){dv.inited=true;[dv.px,dv.pz]=world&&world.walk?world.walk.resolve(Number(x),Number(z)):[Number(x),Number(z)];dv.vx=dv.vz=dv.ax=dv.az=0;dv.wheel=0;return [dv.px,dv.pz];},
  /** Look direction in degrees: yaw around the arrival direction (positive turns left, any angle), pitch offset (clamped so the absolute pitch stays -15..25). */
  look(yaw,pitch){dv.yaw=Number(yaw)||0;dv.pitch=Number(pitch)||0;clampLook();return true;},
  /** Tools only: after Return starts, pin the return clock to `sec` seconds (null releases it). Returns the return's duration, or false when no return is running. */
  returnSeek(sec){if(!diveRet)return false;diveRet.hold=sec===null?null:Number(sec);return diveRet.dur;},
  /** Tools only: force the crowd's live view dissolve on / off (null = automatic: live unless a seek / camera override drives the frame). */
  live(b){liveForce=b===null||b===undefined?null:!!b;
    // apply now, not on the next frame, so a tool that forces live mode and probes in the same tick sees it
    const want=liveForce!==null?liveForce:(seekT===null&&!window.cloudscapeCamOverride);
    if(world&&world.crowd&&world.crowd.setLive&&world.crowd.isLive()!==want)world.crowd.setLive(want);
    return liveForce;},
  /** Tools only: lock the CLOUD scale (1 = clouds at the output resolution; the output itself is always native) so captures do not depend on frame time.
   *  A locked scale also turns temporal accumulation off (a frame is then a pure function of the pose); pass temporal=true to keep it on (cost measurements). */
  quality(s,temporal){scaleLock=s==null?null:clamp(Number(s),.2,1);tempForce=!!temporal;return scaleLock;},
  /** Tools: the sizes and scales used for the last frame, and GPU bytes held by render targets. */
  /** Tools only: render with the old single-pass shader (clouds at the output resolution, no chain) as a regression reference. */
  legacy(b){legacyForce=!!b;return legacyForce;},
  perf(){return {...perf,memory:R?R.memory():null};},
  state(){return{open:diveOpen,t:diveT,end:DIVE_END,sky:DIVE_SKY,phase:divePhase(diveT),glow:diveGlowNow,mode:diveIs3d?'3d':'images',walk:+clamp((WALK_Z0-dv.pz)/(WALK_Z0-WALK_Z1),0,1).toFixed(4),pos:{x:dv.px,z:dv.pz},speed:+dv.speed.toFixed(3),near:world&&world.walk?world.walk.nearest(dv.px,dv.pz):null,camR:EYE_R/.01,look:{yaw:dv.yaw,pitch:dv.pitch},world:diveWorldAmt,crowd:world?world.count():0,people:world?{...world.crowd.state,ready:world.crowd.ready()}:null,ready:!!world};}
};
window.cloudscapeEngine=()=>R; // tools: the sky renderer (GPU timing per pass in tools/bench-realism.cjs)
window.cloudscapeTier=()=>R?R.tier:null; // tools: the quality tier in use
window.cloudscapeWorld=()=>world; // tools/debug: the event world (lights, beams, crowd uniforms)
window.cloudscapeLayout=()=>({H:[0,1,2,3,4,5].map(i=>sections[i+1].offsetTop-sections[i].offsetTop),tops:sections.map(s=>s.offsetTop)});
// Read-only render hook for tools/render-pass2.cjs: the page's own pipeline at a fixed wind time (10), night 0, glow 0,
// grade on, no pointer sway, drawn into a private offscreen canvas. Returns a JPEG data URL (null without WebGL).
let hookR=null;
const hookLayout=()=>({H:[0,1,2,3,4,5].map(i=>sections[i+1].offsetTop-sections[i].offsetTop)});
window.cloudscapeRender=(route,W,H,csHook,temporalHook,legacyHook,fmt)=>{
  if(!hookR){hookR=createSkyRenderer(document.createElement('canvas'),noise,{preserve:true});if(!hookR)return null;}
  const cam=routeCam(route,hookLayout());
  hookR.draw({...cam,time:10,sunMix:cam.mix,sunDir:cam.sd,sunI:cam.I,night:0,glow:0,slot:window.cloudscapeHookSlot?slotAt(route):0,slotBeams:window.cloudscapeHookSlot===2?0:window.cloudscapeHookSlot?slotBeamsAt(route):0,grade:true},W,H,{cs:csHook||1,temporal:!!temporalHook,legacy:!!legacyHook});
  return fmt==='png'?hookR.renderer.domElement.toDataURL('image/png'):hookR.renderer.domElement.toDataURL('image/jpeg',.92);
};
window.cloudscapeRender.cam=route=>{const c=routeCam(route,hookLayout());return {x:c.x,y:c.y,z:c.z,pitch:c.pitch,yaw:c.yaw,roll:c.roll,fov:c.fov};};
