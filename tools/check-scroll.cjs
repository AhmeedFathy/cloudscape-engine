// Run from any directory with Node.js and Chrome/Chromium (Windows, macOS or Linux; see tools/lib/chrome.cjs).
// Env: CLOUDSCAPE_FILE (page, default Cloudscape.html), CLOUDSCAPE_MODE=engine|legacy (default: inferred from the file name),
//      CLOUDSCAPE_SERVE_DIR (server root, default the repo) + CLOUDSCAPE_URL_PATH (page path, e.g. / for site/dist), CLOUDSCAPE_SERVE=1 (serve the repo over http://127.0.0.1:<port> instead of file://), CLOUDSCAPE_MODES, CLOUDSCAPE_DPR,
//      CLOUDSCAPE_FULL_TOUR, CLOUDSCAPE_QA_IMAGES, CHROME_PATH,
//      CLOUDSCAPE_CLOUD_SCALE (engine: lock the cloud scale, 0.25 on software GL), CLOUDSCAPE_TIME_SCALE (multiplies polling timeouts),
//      CLOUDSCAPE_SWIFTSHADER=1 (force software WebGL, to reproduce a GPU-less CI runner).
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {spawn}=require('node:child_process');
const http=require('node:http');
const {pathToFileURL}=require('node:url');
const {chromePath,chromeArgs,timeScale}=require('./lib/chrome.cjs');
const TS=timeScale(); // multiplies every polling timeout (CLOUDSCAPE_TIME_SCALE; slow software-GL runners)
const assert=require('node:assert/strict');
const file=path.resolve(__dirname,'..',process.env.CLOUDSCAPE_FILE||'Cloudscape.html');
const engine=process.env.CLOUDSCAPE_MODE?process.env.CLOUDSCAPE_MODE==='engine':/engine/i.test(path.basename(file)); // the three.js build has the real-3D dive (E4); Cloudscape.html still has the image dive
const chapters=['takeoff','feeling','experiences','afterglow','community','next-flight'];
const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const repoRoot=path.resolve(__dirname,'..');
const MIME={'.html':'text/html; charset=utf-8','.js':'text/javascript; charset=utf-8','.mjs':'text/javascript; charset=utf-8','.json':'application/json','.glb':'model/gltf-binary','.gltf':'model/gltf+json','.webp':'image/webp','.png':'image/png','.jpg':'image/jpeg','.jpeg':'image/jpeg','.wasm':'application/wasm','.css':'text/css; charset=utf-8','.svg':'image/svg+xml','.mp4':'video/mp4'};
const serveRoot=path.resolve(repoRoot,process.env.CLOUDSCAPE_SERVE_DIR||'.'); // CLOUDSCAPE_SERVE_DIR: server root (default the repo root; e.g. site/dist)
let server=null,origin=null; // CLOUDSCAPE_SERVE=1: tiny static server over the repo root
function startServer(){
  return new Promise((resolve,reject)=>{
    const s=http.createServer((req,res)=>{
      let rel;try{rel=decodeURIComponent(new URL(req.url,'http://x').pathname);}catch{res.writeHead(400);return res.end();}
      const full=path.resolve(serveRoot,'.'+rel+(rel.endsWith('/')?'index.html':''));
      if(full!==serveRoot&&!full.startsWith(serveRoot+path.sep)){res.writeHead(403);return res.end();}
      fs.stat(full,(err,st)=>{
        if(err||!st.isFile()){res.writeHead(404);return res.end();}
        res.writeHead(200,{'content-type':MIME[path.extname(full).toLowerCase()]||'application/octet-stream','content-length':st.size});
        fs.createReadStream(full).pipe(res);
      });
    });
    s.on('error',reject);
    s.listen(0,'127.0.0.1',()=>{server=s;origin='http://127.0.0.1:'+s.address().port;resolve();});
  });
}
async function check(mode){
  const profile=tmpProfile('cloudscape-qa-');
  const browser=spawn(chromePath(),
    chromeArgs(['--user-data-dir='+profile,...(mode==='fallback'?['--disable-webgl']:[])]),
    {windowsHide:true,stdio:['ignore','ignore','ignore','pipe','pipe']});
  let id=0,buffer='';
  const pending=new Map(),errors=[],remote=[];
  browser.stdio[4].on('data',chunk=>{
    buffer+=chunk;
    let split;
    while((split=buffer.indexOf('\0'))>=0){
      const message=JSON.parse(buffer.slice(0,split));
      buffer=buffer.slice(split+1);
      const reply=pending.get(message.id);
      if(reply){pending.delete(message.id);reply(message);}
      if(message.method==='Runtime.exceptionThrown'||(message.method==='Runtime.consoleAPICalled'&&message.params.type==='error'))errors.push(message.params);
      if(message.method==='Network.requestWillBeSent'&&/^https?:/.test(message.params.request.url)){const u=message.params.request.url;if(!origin||new URL(u).origin!==origin)remote.push(u);}
    }
  });
  const send=(method,params={},sessionId)=>new Promise(resolve=>{
    pending.set(++id,resolve);
    browser.stdio[3].write(JSON.stringify({id,method,params,sessionId})+'\0');
  });
  try{
    const {targetId}=(await send('Target.createTarget',{url:'about:blank'})).result;
    const {sessionId}=(await send('Target.attachToTarget',{targetId,flatten:true})).result;
    const cmd=(method,params)=>send(method,params,sessionId);
    const inspect=async expression=>{
      const r=(await cmd('Runtime.evaluate',{expression,returnByValue:true})).result;
      if(r.exceptionDetails)throw Error(r.exceptionDetails.exception?.description||r.exceptionDetails.text);
      return r.result.value;
    };
    // poll `expr` until truthy or the timeout (scaled by TS) passes; returns the last value, so the caller asserts exactly as before
    const until=async(expr,timeoutMs=15000,stepMs=100)=>{const end=Date.now()+timeoutMs*TS;let v;for(;;){v=await inspect(expr);if(v||Date.now()>=end)return v;await wait(stepMs);}};
    // wait for k more rendered frames (a rAF counter; the app's own loop is registered earlier, so each count means its frame ran first). A scroll or state change is only reflected after the app's next frame, which can take seconds on a software renderer.
    const frames=async(k=2,timeoutMs=60000)=>{await inspect("window.__fc||(window.__fc=0,(function t(){window.__fc++;requestAnimationFrame(t)})(),0)");const n0=await inspect('window.__fc');await until('window.__fc>='+(n0+k),timeoutMs);};
    await cmd('Runtime.enable');await cmd('Network.enable');
    if(!origin)await cmd('Network.emulateNetworkConditions',{offline:true,latency:0,downloadThroughput:0,uploadThroughput:0}); // HTTP mode: localhost must stay reachable; non-local requests are counted in `remote` instead
    await cmd('Emulation.setDeviceMetricsOverride',{width:mode==='desktop'?1200:390,height:mode==='desktop'?780:844,deviceScaleFactor:Number(process.env.CLOUDSCAPE_DPR||1),mobile:false});
    if(mode==='fallback'||mode==='reduced')await cmd('Emulation.setEmulatedMedia',{features:[{name:'prefers-reduced-motion',value:'reduce'}]});
    const target=origin?origin+(process.env.CLOUDSCAPE_URL_PATH||'/'+path.relative(repoRoot,file).split(path.sep).map(encodeURIComponent).join('/')):pathToFileURL(file).href;
    await cmd('Page.navigate',{url:target});
    await wait(1200);
    await until("document.readyState==='complete'",60000);
    // CLOUDSCAPE_CLOUD_SCALE (engine, WebGL modes; CI sets 0.25): lock the cloud render scale with the page's own tool hook, so a software
    // renderer draws a frame 2-4x faster. Cost only, and the live path is kept: quality(s,true) keeps temporal accumulation on. What the lock
    // still changes, and why no assertion depends on it: the adaptive scale stops (nothing asserts on it); the slot heartbeat is off
    // (cloudscapeState().slot reports the un-pulsed strength either way); the photo crowd's live view choice (hysteresis, 0.15 s dissolve)
    // depends on seek / live() / camera override, not on this lock, and its assertion forces live(true) itself. No assertion reads pixels.
    // 0.25, not 0.2: below 0.25 the cloud texels exceed the min-depth pass's 4x4 footprint. Unset = the normal adaptive path (GPU reference).
    const cloudScale=Number(process.env.CLOUDSCAPE_CLOUD_SCALE);
    if(engine&&mode!=='fallback'&&cloudScale>0){
      await until("typeof cloudscapeDive==='object'&&typeof cloudscapeDive.quality==='function'",30000);
      await inspect('cloudscapeDive.quality('+cloudScale+',true)');await frames(2);
      const pf=await inspect('cloudscapeDive.perf()');
      assert(Math.abs(pf.cs-cloudScale)<1e-9&&pf.temporal===true,'cloud scale lock did not apply (or turned temporal accumulation off): '+JSON.stringify(pf));
      console.log('['+mode+'] cloud scale locked at '+pf.cs+' (temporal on, output '+pf.W+'x'+pf.H+')');
    }
    assert.equal(await inspect("document.querySelectorAll('.poster').length"),3);
    assert.equal(await inspect("!!sky.getContext('webgl2')"),mode!=='fallback');
    const version=(await send('Browser.getVersion')).result?.product||'unknown';
    const gl=await inspect("(()=>{const g=document.createElement('canvas').getContext('webgl2')||document.createElement('canvas').getContext('webgl');if(!g)return 'none';const x=g.getExtension('WEBGL_debug_renderer_info');return String(x?g.getParameter(x.UNMASKED_RENDERER_WEBGL):g.getParameter(g.RENDERER))})()");
    console.log('['+mode+'] '+(engine?'engine':'legacy')+' | '+version+' | WebGL: '+gl+' | target: '+(origin?'http '+target:'file'));
    if(mode==='reduced'){await runReduced(inspect,cmd);assert.deepEqual(errors,[]);assert.deepEqual(remote,[]);console.log(mode+' passed');return;}
    for(const chapter of chapters){
      await inspect("document.getElementById("+JSON.stringify(chapter)+").scrollIntoView()");await until("document.querySelector('.rail [aria-current]')?.hash==="+JSON.stringify('#'+chapter),15000);
      assert.equal(await inspect("document.documentElement.scrollWidth<=innerWidth"),true,chapter+' overflows');
      assert.equal(await inspect("document.querySelector('.rail [aria-current]').hash"),'#'+chapter);
      if(mode==='desktop'&&process.env.CLOUDSCAPE_QA_IMAGES){
        const capture=await cmd('Page.captureScreenshot',{format:'jpeg',quality:80});
        fs.writeFileSync(path.join(os.tmpdir(),'cloudscape-review-'+chapter+'.jpg'),Buffer.from(capture.result.data,'base64'));
      }
    }
    if(engine){
      // Stage B: route 6 = #below top is reachable (the last section is at least a screen tall), at this viewport; no horizontal overflow
      await inspect("document.getElementById('below').scrollIntoView()");await until("Math.abs(scrollY-document.getElementById('below').offsetTop)<=1.5",15000);
      assert(await inspect("Math.abs(scrollY-document.getElementById('below').offsetTop)<=1.5"),'route 6 (below top) is not reachable by scrolling');
      assert.equal(await inspect('document.documentElement.scrollWidth<=innerWidth'),true,'below overflows');
      if(mode==='fallback'){
        // no WebGL (and reduced motion): the AI arrival image fades in behind the text, and there is no Walk in
        await until("(()=>{const b=document.getElementById('belowImg'),cs=getComputedStyle(b);return +cs.opacity>0.99&&cs.visibility==='visible'&&+getComputedStyle(document.querySelector('#below .in')).opacity>0.99})()",20000);
        const fb=await inspect("(()=>{const b=document.getElementById('belowImg'),cs=getComputedStyle(b);return {op:+cs.opacity,vis:cs.visibility,imgs:b.querySelectorAll('img').length,walk:document.getElementById('walkIn').hidden,txt:+getComputedStyle(document.querySelector('#below .in')).opacity}})()");
        assert(fb.op>0.99&&fb.vis==='visible'&&fb.imgs===2&&fb.walk===true&&fb.txt>0.99,'fallback arrival image at route 6: '+JSON.stringify(fb));
        await inspect("document.getElementById('next-flight').scrollIntoView()");await until("+getComputedStyle(document.getElementById('belowImg')).opacity<0.01",20000);
        assert(await inspect("+getComputedStyle(document.getElementById('belowImg')).opacity")<0.01,'fallback arrival image should be hidden at route 5');
      }
      await inspect("document.getElementById('takeoff').scrollIntoView()");await wait(300);
    }
    if(mode==='desktop'){
      const settle=async top=>{
        await inspect('scrollTo(0,'+top+')');
        // wait until the eased route has caught up (up to 90 s x CLOUDSCAPE_TIME_SCALE on a software renderer); never measure a camera that is still moving
        let ok=false;
        await frames(2);ok=await until('(()=>{const t=cloudscapeState();return Math.abs(t.rawRoute-t.route)<1e-6&&Math.abs(scrollY-'+top+')<1.5})()',90000);
        assert(ok,'route did not settle in time at scroll '+top);
        return inspect('cloudscapeState()');
      };
      const fTop=await inspect('feeling.offsetTop'),eTop=await inspect('experiences.offsetTop');
      const mid=fTop+0.5*(eTop-fTop);
      await settle(fTop);const fwd=await settle(mid);
      await settle(eTop);const rev=await settle(mid);
      for(const k of Object.keys(fwd.cam))assert(Math.abs(fwd.cam[k]-rev.cam[k])<1e-3,'Pass 2 camera '+k+' differs forward '+fwd.cam[k]+' vs reverse '+rev.cam[k]);
      assert(fwd.arrival<0.05&&fwd.cards<0.05,'horizon moment has text: '+JSON.stringify(fwd));
      assert(rev.arrival<0.05&&rev.cards<0.05,'horizon moment has text (reverse): '+JSON.stringify(rev));
      const atF=await settle(fTop);assert(atF.arrival>0.99&&atF.cards<0.01,'feeling top: '+JSON.stringify(atF));
      const atE=await settle(eTop);assert(atE.cards>0.99,'experiences top: '+JSON.stringify(atE));
      const before=await settle(fTop-2),after=await settle(fTop+2);
      assert(Math.abs(before.cam.z-after.cam.z)<0.1,'join z jump '+before.cam.z+' to '+after.cam.z);
      assert(Math.abs(before.cam.pitch-after.cam.pitch)<0.5,'join pitch jump '+before.cam.pitch+' to '+after.cam.pitch);
      // Pass 3: Experiences -> Afterglow.
      const aTop=await inspect('afterglow.offsetTop');
      const mid3=eTop+0.5*(aTop-eTop);
      await settle(eTop);const fwd3=await settle(mid3);
      await settle(aTop);const rev3=await settle(mid3);
      for(const k of Object.keys(fwd3.cam))assert(Math.abs(fwd3.cam[k]-rev3.cam[k])<1e-3,'Pass 3 camera '+k+' differs forward '+fwd3.cam[k]+' vs reverse '+rev3.cam[k]);
      const lens3=await settle(eTop+0.56*(aTop-eTop));
      assert(lens3.cards<0.05&&lens3.afterglow<0.05,'lens move has text: '+JSON.stringify(lens3));
      const atE3=await settle(eTop);assert(atE3.cards>0.99,'experiences top (pass 3): '+JSON.stringify(atE3));
      const atA3=await settle(aTop);assert(atA3.afterglow>0.99&&atA3.cards<0.01,'afterglow top: '+JSON.stringify(atA3));
      for(const top of [eTop,aTop]){
        const b=await settle(top-2),a=await settle(top+2);
        assert(Math.abs(b.cam.z-a.cam.z)<0.1,'join z jump at '+top+': '+b.cam.z+' to '+a.cam.z);
        assert(Math.abs(b.cam.pitch-a.cam.pitch)<0.5,'join pitch jump at '+top+': '+b.cam.pitch+' to '+a.cam.pitch);
      }
      // Pass 4: Afterglow -> Community.
      const cTop=await inspect('community.offsetTop');
      const mid4=aTop+0.5*(cTop-aTop);
      await settle(aTop);const fwd4=await settle(mid4);
      await settle(cTop);const rev4=await settle(mid4);
      for(const k of Object.keys(fwd4.cam))assert(Math.abs(fwd4.cam[k]-rev4.cam[k])<1e-3,'Pass 4 camera '+k+' differs forward '+fwd4.cam[k]+' vs reverse '+rev4.cam[k]);
      const lens4=await settle(aTop+0.56*(cTop-aTop));
      assert(lens4.afterglow<0.05&&lens4.community<0.05,'pass 4 climb has text: '+JSON.stringify(lens4));
      const atA4=await settle(aTop);assert(atA4.afterglow>0.99,'afterglow top (pass 4): '+JSON.stringify(atA4));
      const atC4=await settle(cTop);assert(atC4.community>0.99&&atC4.afterglow<0.01,'community top: '+JSON.stringify(atC4));
      for(const top of [aTop,cTop]){
        const b=await settle(top-2),a=await settle(top+2);
        assert(Math.abs(b.cam.z-a.cam.z)<0.1,'pass 4 join z jump at '+top+': '+b.cam.z+' to '+a.cam.z);
        assert(Math.abs(b.cam.pitch-a.cam.pitch)<0.5,'pass 4 join pitch jump at '+top+': '+b.cam.pitch+' to '+a.cam.pitch);
      }
      if(engine){
        // Pass 5 (engine only): Community -> Closing. Route 4 = #community top, route 5 = #next-flight top (reachable: it is the top of the last section).
        const nTop=await inspect("document.getElementById('next-flight').offsetTop");
        assert(await inspect('document.documentElement.scrollHeight-innerHeight')>=nTop-1,'route 5 (next-flight top) is not reachable by scrolling');
        const mid5=cTop+0.56*(nTop-cTop);
        await settle(cTop);const fwd5=await settle(mid5);
        await settle(nTop);const rev5=await settle(mid5);
        for(const k of Object.keys(fwd5.cam))assert(Math.abs(fwd5.cam[k]-rev5.cam[k])<1e-3,'Pass 5 camera '+k+' differs forward '+fwd5.cam[k]+' vs reverse '+rev5.cam[k]);
        assert(fwd5.community<0.05&&fwd5.closing<0.05&&rev5.community<0.05&&rev5.closing<0.05,'pass 5 descent has text: '+JSON.stringify([fwd5,rev5]));
        const atC5=await settle(cTop);assert(atC5.community>0.99&&atC5.closing<0.01,'community top (pass 5): '+JSON.stringify(atC5));
        const atN5=await settle(nTop);assert(atN5.closing>0.99&&atN5.community<0.01,'closing at route 5: '+JSON.stringify(atN5));
        const hold5=await settle(cTop+0.1*(nTop-cTop));assert(hold5.community>0.99,'community hold has no text: '+JSON.stringify(hold5));
        for(const top of [cTop]){
          const b=await settle(top-2),a=await settle(top+2);
          assert(Math.abs(b.cam.z-a.cam.z)<0.1,'pass 5 join z jump at '+top+': '+b.cam.z+' to '+a.cam.z);
          assert(Math.abs(b.cam.y-a.cam.y)<0.1,'pass 5 join y jump at '+top+': '+b.cam.y+' to '+a.cam.y);
          assert(Math.abs(b.cam.pitch-a.cam.pitch)<0.5,'pass 5 join pitch jump at '+top+': '+b.cam.pitch+' to '+a.cam.pitch);
        }
        // Stage A: the slot glow is a thread the visitor follows: it rises across routes 1.1 < 2 < 3 < 5 (the state reports the un-pulsed strength)
        const sl1=(await settle(fTop+0.1*(eTop-fTop))).slot,sl2=(await settle(eTop)).slot,sl3=(await settle(aTop)).slot,sl5=(await settle(nTop)).slot;
        assert(sl1>0.2&&sl1<sl2&&sl2<sl3&&sl3<sl5&&sl5>0.97,'slot glow does not rise across routes: '+[sl1,sl2,sl3,sl5]);
        // Stage A: the closing turn has room: peak yaw rate between routes 4 and 5 is at most 20 degrees per 100 px of scroll
        {let prevY=null,prevT=null,peak=0;const n=40;
          for(let k=0;k<=n;k++){const top=cTop+(nTop-cTop)*k/n,st=await settle(top);if(prevY!==null){const rate=Math.abs(st.cam.yaw-prevY)/(top-prevT)*100;if(rate>peak)peak=rate;}prevY=st.cam.yaw;prevT=top;}
          assert(peak<=20,'closing turn too fast: peak yaw rate '+peak.toFixed(1)+' deg per 100 px');}
        // Stage B: the descent into the party. Route 5 = #next-flight top, route 6 = #below top.
        const bTop=await inspect("document.getElementById('below').offsetTop");
        assert(await inspect('document.documentElement.scrollHeight-innerHeight')>=bTop-1,'route 6 (below top) is not reachable by scrolling');
        await until('cloudscapeDive.state().ready&&(cloudscapeDive.state().people||{ready:true}).ready',60000);
        const same=(a,b,what)=>{for(const k of ['x','y','z','pitch','fov'])assert(Math.abs(a[k]-b[k])<1e-3,what+' '+k+': '+a[k]+' vs '+b[k]);const dy=(((a.yaw-b.yaw)%360)+540)%360-180;assert(Math.abs(dy)<1e-3,what+' yaw: '+a.yaw+' vs '+b.yaw);};
        const atB=await settle(bTop);
        same(atB.cam,{x:2.0,y:-5.983,z:-61.5,pitch:1.5,fov:50,yaw:0},'route 6 is not the arrival pose:');
        assert(atB.below>0.99&&atB.closing<0.01&&atB.worldAmt===1,'route 6 state: '+JSON.stringify(atB));
        assert(atB.walkIn===true,'Walk in should be offered at route 6 once the world is loaded');
        for(const f of [0.55,0.8]){
          const mid=nTop+f*(bTop-nTop);
          await settle(nTop);const fw=await settle(mid);await settle(bTop);const rv=await settle(mid);
          for(const k of Object.keys(fw.cam))assert(Math.abs(fw.cam[k]-rv.cam[k])<1e-3,'Stage B camera '+k+' differs forward '+fw.cam[k]+' vs reverse '+rv.cam[k]+' at '+(5+f));
          if(f===0.8)assert(fw.tEq>0.5&&fw.worldAmt===1,'Stage B: the equivalent dive time must drive the lighting at route 5.8: '+JSON.stringify([fw.tEq,fw.worldAmt]));
          assert(Math.abs(fw.tEq-rv.tEq)<1e-4&&fw.worldAmt===rv.worldAmt,'Stage B lighting state differs forward/reverse at '+(5+f));
        }
        const mid55=await settle(nTop+0.55*(bTop-nTop));assert(mid55.closing<0.01&&mid55.below<0.01,'the descent is text-free: '+JSON.stringify(mid55));
        for(const top of [nTop,bTop]){
          const b=await settle(top-2),a=await settle(top+2);
          for(const k of ['x','y','z'])assert(Math.abs(b.cam[k]-a.cam[k])<0.1,'Stage B join '+k+' jump at '+top+': '+b.cam[k]+' to '+a.cam[k]);
          assert(Math.abs(b.cam.pitch-a.cam.pitch)<0.5&&Math.abs(b.cam.yaw-a.cam.yaw)<0.5,'Stage B join angle jump at '+top);
        }
        // the descent has room: peak yaw and pitch rates between routes 5 and 6 are at most 20 degrees per 100 px of scroll
        {let prev=null,pk=0,pp=0;const n=64;
          for(let k=0;k<=n;k++){const top=nTop+(bTop-nTop)*k/n,st=await settle(top);if(prev){const d=(top-prev.top)/100;pk=Math.max(pk,Math.abs(st.cam.yaw-prev.cam.yaw)/d);pp=Math.max(pp,Math.abs(st.cam.pitch-prev.cam.pitch)/d);}prev={top,cam:st.cam};}
          assert(pk<=20,'descent turn too fast: peak yaw rate '+pk.toFixed(1)+' deg per 100 px');
          assert(pp<=20,'descent pitch too fast: peak pitch rate '+pp.toFixed(1)+' deg per 100 px');}
        // the party comes to rest: the last 40 px of scroll move the camera almost nothing
        const nearEnd=await settle(bTop-40);
        assert(Math.abs(nearEnd.cam.y-atB.cam.y)<0.15&&Math.abs(nearEnd.cam.z-atB.cam.z)<0.15&&Math.abs(nearEnd.cam.yaw-atB.cam.yaw)<2,'party is not at rest: '+JSON.stringify([nearEnd.cam,atB.cam]));
        await settle(bTop);
        // Walk in: the dialog opens straight into free walking with no jump, and Back to the page returns to the same frame without scrolling
        await inspect("document.getElementById('walkIn').click()");
        assert.equal(await inspect('flight.open'),true,'Walk in did not open the dialog');
        await inspect('new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))');
        const w0=await inspect('cloudscapeState()');
        same(w0.cam,atB.cam,'Walk in first frame');
        assert.equal(await inspect('cloudscapeDive.state().phase'),'rest','Walk in should be at rest (walking enabled)');
        assert.equal(await inspect("getComputedStyle(document.getElementById('flightName')).opacity"),'0','Walk in must not show the dive caption');
        assert.equal(await inspect("document.getElementById('land').textContent"),'Back to the page');
        await cmd('Input.dispatchKeyEvent',{type:'keyDown',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
        await cmd('Input.dispatchKeyEvent',{type:'keyUp',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});await until("!flight.open",15000);
        assert.equal(await inspect('flight.open'),false);
        await until("!document.body.classList.contains('diveReturn')",30000,250);
        assert.equal(await inspect("document.body.classList.contains('diveReturn')"),false,'Walk in return did not finish');
        assert.equal(await inspect('scrollY'),bTop,'Walk in round trip must not move the scroll position');
        await until("(()=>{const c=cloudscapeState().cam;return Math.abs(c.x-("+atB.cam.x+"))<1e-3&&Math.abs(c.y-("+atB.cam.y+"))<1e-3&&Math.abs(c.z-("+atB.cam.z+"))<1e-3&&Math.abs(c.pitch-("+atB.cam.pitch+"))<1e-3&&Math.abs(c.fov-("+atB.cam.fov+"))<1e-3&&Math.abs((((c.yaw-("+atB.cam.yaw+"))%360)+540)%360-180)<1e-3&&cloudscapeState().worldAmt===1})()",20000);
        const w1=await inspect('cloudscapeState()');same(w1.cam,atB.cam,'after Back to the page');assert.equal(w1.worldAmt,1,'the world stays shown at route 6');
        await settle(nTop);
      }
    }
    await inspect("document.querySelector('.poster').click()");assert(await inspect('flight.open'));
    // The dive (card 01): opens, and the arrival layers are in place at the rest phase.
    assert.equal(await inspect('cloudscapeDive.state().open'),true,'dive did not open');
    // Copy direction B (2026-12-02): the engine's 3D dive captions its arrival "You found it."; the legacy page and the 2D fallback keep the flight name.
    {const nm=await inspect("document.getElementById('flightName').textContent");assert.ok(['The Canyon','You found it.'].includes(nm),'dive caption: '+nm);}
    if(mode==='desktop'&&engine){
      // E4: 3D dive. Wait for the event world, then: rest at the arrival + 1 s, glow in the sky phase, walking moves toward the stage, look, keyboard.
      await until('cloudscapeDive.state().ready',60000);
      assert.equal(await inspect('cloudscapeDive.state().mode'),'3d','engine dive should be 3D');
      const dEnd=await inspect('cloudscapeDive.end'),dSky=await inspect('cloudscapeDive.sky');
      assert(dEnd>=4.8&&dEnd<=5.5&&dSky>1.5&&dSky<dEnd,'dive timing: arrival '+dEnd+' sky end '+dSky);
      assert.equal(await inspect(`cloudscapeDive.seek(${dEnd+1})`),true);
      await until("cloudscapeDive.state().phase==='rest'&&cloudscapeDive.state().world>=0.99&&+getComputedStyle(dvFog).opacity<0.01",30000);
      const rest=await inspect('(()=>{const s=cloudscapeDive.state();return {phase:s.phase,t:s.t,world:s.world,crowd:s.crowd,fog:+getComputedStyle(dvFog).opacity}})()');
      assert.equal(rest.phase,'rest','dive phase at arrival+1: '+JSON.stringify(rest));
      assert(rest.world>=0.99&&rest.crowd>=150,'3D world not shown at rest: '+JSON.stringify(rest));
      assert(rest.fog<0.01,'dark fade still visible at rest');
      // the people (default: the AI photo crowd; ?crowd=3d bakes the Rocketbox scans in the background) must finish loading, then both tiers must be ready
      await until('(cloudscapeDive.state().people||{}).ready',120000);
      const pp=await inspect('cloudscapeDive.state().people');
      assert(pp&&pp.ready&&!pp.error,'people not ready: '+JSON.stringify(pp));
      assert(pp.kind==='photo'&&pp.persons>=32&&pp.atlasMB>0,'default crowd is not the photo crowd: '+JSON.stringify(pp));
      // multi-view atlas: more photos than people, every view fits the GPU budget of its tier (high 128 MB with mips, low 48 MB)
      assert(pp.views>pp.persons,'no extra views in the atlas: '+JSON.stringify(pp));
      assert(pp.gpuMB>0&&pp.gpuMB<=(pp.tier==='low'?48:128),'atlas GPU memory over budget: '+JSON.stringify(pp));
      assert(pp.crowdTotal>=150&&pp.extraTotal>=15&&pp.visible>=150,'crowd too small: '+JSON.stringify(pp));
      assert(pp.nearReady===pp.nearTotal&&pp.farReady===pp.farTotal,'crowd not ready: '+JSON.stringify(pp));
      assert(!(pp.vatMB>64),'VAT memory over budget: '+pp.vatMB);
      // view choice: hard choice with hysteresis (no flicker for +-3 degrees of jitter around a boundary), a 0.15 s dissolve, pure when not live
      const vw=await inspect(`(()=>{const cr=cloudscapeWorld().crowd,n=cr.find('p05')[0].n;cloudscapeDive.live(true);const out={flip:[],dis:null,pure:null};let now=1000;
        for(const b of [45,120,165,-45,-120,-165]){cr.probe(n,b-25,now);now+=500;const base=cr.probe(n,b-25,now).az;let changed=0;
          for(let i=0;i<40;i++){now+=16;const r=cr.probe(n,b+(i%2?3:-3)*(1+(i%3)*.01),now);if(r.az!==base)changed++;}out.flip.push([b,changed]);}
        cr.probe(n,0,now+=500);const a=cr.probe(n,40,now+=16);out.dis={mix:a.mix,az:a.az,old:a.old};const m=cr.probe(n,40,now+=200);out.dis2={mix:m.mix,az:m.az,old:m.old};
        cloudscapeDive.live(false);const q1=cr.probe(n,100,now+=16).az,q2=cr.probe(n,10,now+=16);out.pure=[q1,q2.az,q2.mix];cloudscapeDive.live(null);return out})()`);
      for(const [b,c] of vw.flip)assert.equal(c,0,'view choice flickers for +-3 degree jitter around azimuth '+b+': '+JSON.stringify(vw));
      assert(vw.dis.mix>0&&vw.dis.mix<1&&vw.dis.old!==vw.dis.az&&vw.dis2.mix===0&&vw.dis2.old===vw.dis2.az,'view change should dissolve over 0.15 s: '+JSON.stringify(vw));
      assert(vw.pure[0]===90&&vw.pure[1]===0&&vw.pure[2]===0,'non-live view choice must be the nearest photo with no dissolve: '+JSON.stringify(vw.pure));
      await until('Math.abs(cloudscapeState().cam.z+61.5)<0.01',20000);const z0=await inspect('cloudscapeState().cam.z');
      assert(Math.abs(z0+61.5)<0.01,'arrival camera z '+z0);
      // --- free walking
      // pos() moves the camera (world units) and state() reports it
      const p1=await inspect('cloudscapeDive.pos(2.21,-61.6)');await until('Math.abs(cloudscapeState().cam.x-2.21)<0.002',20000);
      const cx1=await inspect('cloudscapeState().cam.x'),st1=await inspect('cloudscapeDive.state().pos');
      assert(Math.abs(cx1-2.21)<0.002&&Math.abs(st1.x-p1[0])<1e-9,'pos() did not move the camera: '+cx1+' '+JSON.stringify(st1)+' '+JSON.stringify(p1));
      // compatibility: walk(1) still teleports toward the front rows
      assert.equal(await inspect('cloudscapeDive.walk(1)'),true);await until('cloudscapeState().cam.z<'+(z0-0.3),20000);
      const z1=await inspect('cloudscapeState().cam.z');
      assert(z1<z0-0.3&&z1>-62,'walk(1) should move the camera toward the stage: '+z0+' -> '+z1);
      // pressing W walks forward (towards where the camera looks), Shift is faster
      await inspect('cloudscapeDive.pos(2.0,-61.5);cloudscapeDive.look(0,0)');await until('Math.abs(cloudscapeDive.state().pos.z+61.5)<0.002',20000);
      const wz0=await inspect('cloudscapeDive.state().pos.z');
      await cmd('Input.dispatchKeyEvent',{type:'keyDown',key:'w',code:'KeyW',windowsVirtualKeyCode:87});
      await until('cloudscapeDive.state().pos.z<='+(wz0-0.004),20000);
      await cmd('Input.dispatchKeyEvent',{type:'keyUp',key:'w',code:'KeyW',windowsVirtualKeyCode:87});
      const wz1=await inspect('cloudscapeDive.state().pos.z');
      assert(wz1<wz0-0.002,'W should walk forward: '+wz0+' -> '+wz1);
      // a tap on a key shorter than one frame still takes a step
      await inspect('cloudscapeDive.pos(2.0,-61.5)');await until('Math.abs(cloudscapeDive.state().pos.z+61.5)<0.002',20000);
      await cmd('Input.dispatchKeyEvent',{type:'keyDown',key:'ArrowUp',code:'ArrowUp',windowsVirtualKeyCode:38});
      await cmd('Input.dispatchKeyEvent',{type:'keyUp',key:'ArrowUp',code:'ArrowUp',windowsVirtualKeyCode:38});await until('cloudscapeDive.state().pos.z<'+(-61.5-0.002),15000);
      assert(await inspect('cloudscapeDive.state().pos.z')<-61.5-0.002,'ArrowUp should walk forward');
      // look: yaw is unlimited (wraps to -180..180), pitch is clamped to -15..25 degrees
      await inspect('cloudscapeDive.look(200,0)');await until('Math.abs(cloudscapeDive.state().look.yaw+160)<1e-6&&Math.abs(cloudscapeState().cam.yaw+160)<0.01',20000);
      const lk=await inspect('cloudscapeDive.state().look');
      assert(Math.abs(lk.yaw+160)<1e-6&&lk.pitch===0,'look state '+JSON.stringify(lk));
      assert(Math.abs(await inspect('cloudscapeState().cam.yaw')+160)<0.01,'camera yaw should follow look()');
      await inspect('cloudscapeDive.look(0,60)');await until('cloudscapeState().cam.pitch>=24.99',20000);
      assert(await inspect('cloudscapeState().cam.pitch')<=25.001,'pitch must be clamped to 25');
      // walking into a person is blocked: stand 1.1 m behind someone, look at them and push hard (wheel); the distance to their circle never goes below the camera radius
      const tgt=await inspect(`(()=>{const w=cloudscapeWorld(),c=w.crowd.colliders();let best=-1,bd=1e9;for(let i=0;i<w.crowd.count();i++){const d=Math.hypot(c.x[i]-0,c.z[i]-30);if(d<bd){bd=d;best=i;}}
        const x=c.x[best],z=c.z[best],r=c.r[best];const cz=z+r+0.22+0.9;const p=cloudscapeDive.pos(2.0+x*0.01,-62+cz*0.01);cloudscapeDive.look(0,0);return {x,z,r,p}})()`);
      await until('Math.abs(cloudscapeDive.state().pos.z-('+tgt.p[1]+'))<1e-6',20000);
      for(let k=0;k<5;k++){await cmd('Input.dispatchMouseEvent',{type:'mouseWheel',x:300,y:300,deltaX:0,deltaY:900});await wait(500);}
      await until('cloudscapeDive.state().pos.z<'+(tgt.p[1]-0.001),30000); // the queued push is consumed per frame; on a slow renderer it takes a while
      const hit=await inspect('(()=>{const s=cloudscapeDive.state();return {pos:s.pos,clear:s.near.clearance,camR:s.camR,d:s.near.d,r:s.near.r}})()');
      assert(hit.clear>=hit.camR-0.01,'walked into a person: clearance '+hit.clear+' (camera radius '+hit.camR+') '+JSON.stringify(hit));
      assert(hit.pos.z<tgt.p[1]-0.001,'the push did not move the camera at all (test is void): '+JSON.stringify([hit,tgt]));
      // walking past the barrier is blocked
      // (people stand near the barrier too, so start where a clear lane to it exists: the x with the most room along z 3.3..9 m)
      const lane=await inspect(`(()=>{const w=cloudscapeWorld(),c=w.crowd.colliders();let bx=0,bs=-1;for(let x=-24;x<=24;x+=0.25){let m=1e9;for(let i=0;i<w.crowd.count();i++){if(c.z[i]>12)continue;const dx=Math.abs(c.x[i]-x);if(dx<m)m=dx;}if(m>bs){bs=m;bx=x;}}return bx})()`);
      await inspect(`cloudscapeDive.pos(${2.0+lane*0.01},-61.88);cloudscapeDive.look(0,0)`);await until('Math.abs(cloudscapeDive.state().pos.z+61.88)<0.002',20000);
      for(let k=0;k<30&&(await inspect('cloudscapeDive.state().pos.z'))>-61.9685;k++){await cmd('Input.dispatchMouseEvent',{type:'mouseWheel',x:300,y:300,deltaX:0,deltaY:1500});await wait(500);}
      // let the queued wheel drain: the position must stop changing for 1.5 s (clamped by the barrier), then assert
      {let prev=null,still=0;for(const end=Date.now()+60000*TS;Date.now()<end&&still<3;){const z=await inspect('cloudscapeDive.state().pos.z');still=(z===prev)?still+1:0;prev=z;await wait(500);}}
      const bz=await inspect('cloudscapeDive.state().pos.z');
      assert(bz>=-61.9695&&bz<=-61.95,'the barrier did not stop the walk: z '+bz+' (limit -61.969)');
      const sy=await inspect('scrollY');
      await cmd('Input.dispatchMouseEvent',{type:'mouseWheel',x:300,y:300,deltaX:0,deltaY:100});await wait(500*TS);
      assert.equal(await inspect('scrollY'),sy,'wheel in the dive must not scroll the page behind it');
      // touch: the on-screen stick has an accessible label and walks the camera when dragged upwards
      assert(await inspect("(()=>{const j=document.getElementById('joy');return !!j&&!!j.getAttribute('aria-label')})()"),'walk stick missing or unlabelled');
      await inspect('cloudscapeDive.look(0,0);cloudscapeDive.pos(2.0,-61.5)');await until('Math.abs(cloudscapeDive.state().pos.z+61.5)<0.002',20000);
      const jz0=await inspect('cloudscapeDive.state().pos.z');
      await inspect(`(()=>{const j=document.getElementById('joy'),r=j.getBoundingClientRect(),x=r.left+r.width/2,y=r.top+r.height/2;j.dispatchEvent(new PointerEvent('pointerdown',{pointerId:7,pointerType:'touch',clientX:x,clientY:y-45,bubbles:true}));return 1})()`);
      await until('cloudscapeDive.state().pos.z<='+(jz0-0.004),20000);
      await inspect(`document.getElementById('joy').dispatchEvent(new PointerEvent('pointerup',{pointerId:7,pointerType:'touch',bubbles:true}))`);
      assert((await inspect('cloudscapeDive.state().pos.z'))<jz0-0.002,'the stick did not walk forward');
      await inspect('cloudscapeDive.look(0,0);cloudscapeDive.pos(2.0,-61.5)');
      assert(await inspect("document.activeElement&&document.activeElement.closest('dialog')!==null"),'focus should stay in the dialog');
      await inspect('cloudscapeDive.pos(2.0,-61.5)');
      await inspect('cloudscapeDive.seek('+(dSky-0.2)+')');
      await until('cloudscapeDive.state().glow>0.6',20000);
      assert.equal(await inspect('cloudscapeDive.state().phase'),'sky');
      assert(await inspect('cloudscapeDive.state().glow')>0.6,'glow should rise during the descent');
      assert(await inspect('cloudscapeDive.state().world')>0.99,'3D world should be on during the dive');
      await inspect(`cloudscapeDive.seek(${dEnd+1})`);await wait(300);
    }
    if(mode==='desktop'&&!engine){
      assert.equal(await inspect('cloudscapeDive.seek(9.5)'),true);
      await until('+getComputedStyle(dvArr).opacity>=0.99',20000);
      const rest=await inspect('(()=>{const s=cloudscapeDive.state();return {phase:s.phase,t:s.t,root:+getComputedStyle(dive).opacity,arr:+getComputedStyle(dvArr).opacity,rev:+getComputedStyle(dvRev).opacity,fog:+getComputedStyle(dvFog).opacity}})()');
      assert.equal(rest.phase,'rest','dive phase at 9.5: '+JSON.stringify(rest));
      assert(rest.root>=0.99&&rest.arr>=0.99,'arrival layers not visible at rest: '+JSON.stringify(rest));
      assert(rest.rev<0.01&&rest.fog<0.01,'reveal/fog still visible at rest: '+JSON.stringify(rest));
      await inspect('cloudscapeDive.seek(1.5)');
      await until('cloudscapeDive.state().glow>0.6',20000);
      assert.equal(await inspect('cloudscapeDive.state().phase'),'sky');
      assert(await inspect('cloudscapeDive.state().glow')>0.6,'glow should rise during the descent');
      await inspect('cloudscapeDive.seek(9.5)');await wait(300);
    }
    if(mode==='fallback'){
      await until("cloudscapeDive.state().phase==='rest'",15000);
      assert.equal(await inspect('cloudscapeDive.state().phase'),'rest','fallback dive did not reach rest within 1.5 s');
      await until('+getComputedStyle(dvArr).opacity>=0.99',20000);
      assert(await inspect('+getComputedStyle(dvArr).opacity')>=0.99,'fallback arrival layers not visible');
    }
    await cmd('Input.dispatchKeyEvent',{type:'keyDown',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
    await cmd('Input.dispatchKeyEvent',{type:'keyUp',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});await until('!flight.open&&!cloudscapeDive.state().open',15000);
    assert.equal(await inspect('flight.open'),false);
    assert.equal(await inspect('cloudscapeDive.state().open'),false);
    if(mode==='desktop'&&engine){ // 3D: the camera reverses up through the canyon, then the page fades back and the world is hidden again
      await until("!document.body.classList.contains('diveReturn')",60000,250);
      assert.equal(await inspect("document.body.classList.contains('diveReturn')"),false,'dive return did not finish');
      assert.equal(await inspect('cloudscapeDive.state().world'),0,'3D world must be hidden after the dive');
    }
    if(mode==='desktop'&&!engine){ // the layers fade out as a ghost, then the dive hands everything back
      assert.equal(await inspect('dive.parentElement===document.body'),true,'event layers should fade out after the dialog closes');
      await until("!document.body.classList.contains('diveReturn')",60000,250);
      assert.equal(await inspect("document.body.classList.contains('diveReturn')"),false,'dive return did not finish');
      assert.equal(await inspect('dive.parentElement===flight'),true);
    }
    for(let i=0;i<3;i++){await inspect("document.querySelectorAll('[data-light]')["+i+"].click()");assert.equal(await inspect("document.querySelector('[data-light][aria-pressed=true]').dataset.light"),String(i));}
    await inspect('signal.click()');assert(await inspect('signal.disabled'));
    if(mode!=='desktop'){
      await inspect("document.querySelector('.chapter-menu summary').click();document.querySelector('.chapter-menu a').click()");
      assert.equal(await inspect("document.querySelector('.chapter-menu').open"),false);
    }
    if(mode==='fallback'){assert.equal(await inspect('motion.textContent'),'Play motion');await inspect('replay.click()');assert.equal(await inspect('scrollY'),await inspect('feeling.offsetTop'));}
    if(mode==='desktop'){
      await inspect('replay.click()');await until('scrollY>0',30000);assert(await inspect('scrollY>0'));
      await cmd('Input.dispatchMouseEvent',{type:'mouseWheel',x:200,y:300,deltaX:0,deltaY:120});
      // let the wheel's own scroll land first (on a software renderer it can arrive well after 400 ms): wait until scrollY holds still for 300 ms (a tour
      // that kept scrolling never holds still, so the assertion below still fails for it), then the position must not change
      await wait(400*TS);{let a=await inspect('scrollY');for(const end=Date.now()+30000*TS;Date.now()<end;){await wait(300);const b=await inspect('scrollY');if(b===a)break;a=b;}}
      const stopped=await inspect('scrollY');await wait(300*TS);assert.equal(await inspect('scrollY'),stopped);
      if(process.env.CLOUDSCAPE_FULL_TOUR){await inspect('replay.click()');
        await until('scrollY+innerHeight>=document.documentElement.scrollHeight-2',75000,500);
        assert(await inspect('scrollY+innerHeight>=document.documentElement.scrollHeight-2'));}
    }
    assert.deepEqual(errors,[]);assert.deepEqual(remote,[]);console.log(mode+' passed');
  }finally{await send('Browser.close');}
}
(async()=>{if(process.env.CLOUDSCAPE_SERVE)await startServer();for(const mode of (process.env.CLOUDSCAPE_MODES||'mobile,fallback,desktop'+(engine?',reduced':'')).split(',')){const t0=Date.now();await check(mode);console.log('['+mode+'] elapsed '+((Date.now()-t0)/1000).toFixed(1)+' s');}})().catch(error=>{console.error(error);process.exitCode=1;}).finally(()=>{if(server){server.close();server.closeAllConnections?.();}});

// Reduced motion with WebGL (engine): nothing moves continuously. Crossing route 5.5 downward cuts to the arrival through a 0.4 s fade through dark; crossing back cuts back to the held camera.
async function runReduced(inspect,cmd){
  const wait=ms=>new Promise(r=>setTimeout(r,ms));
  const until=async(expr,timeoutMs=15000,stepMs=100)=>{const end=Date.now()+timeoutMs*TS;let v;for(;;){v=await inspect(expr);if(v||Date.now()>=end)return v;await wait(stepMs);}};
  await until('cloudscapeDive.state().ready&&(cloudscapeDive.state().people||{ready:true}).ready',60000);
  const state=async()=>{await wait(150);return inspect('({s:cloudscapeState(),fog:+getComputedStyle(belowFog).opacity})');};
  const at=async r=>{await inspect("(()=>{const t=cloudscapeLayout().tops;scrollTo(0,t[5]+("+r+"-5)*(t[6]-t[5]))})()");
    // wait until the eased route has caught up and any cut fade through dark is over (the fade is wall-clock, 0.4 s), then read the state
    await until("(()=>{const t=cloudscapeState();return Math.abs(t.rawRoute-"+r+")<1e-3&&Math.abs(t.rawRoute-t.route)<1e-6&&t.worldAmt==="+(r>5.5?1:0)+"&&+getComputedStyle(belowFog).opacity<0.01})()",30000);
    await wait(900);return state();};
  const held=await at(5.4);assert(held.s.worldAmt===0&&held.fog<0.01,'reduced motion: before the cut the camera is held, no world: '+JSON.stringify(held));
  const cut=await at(5.6);assert(cut.fog<0.01&&cut.s.worldAmt===1,'reduced motion: after the cut the world is shown and the fade is over: '+JSON.stringify(cut));
  const arr=cut.s.cam;assert(Math.abs(arr.y+5.983)<1e-3&&Math.abs(arr.z+61.5)<1e-3&&Math.abs(arr.pitch-1.5)<1e-3,'reduced motion: the cut shows the arrival pose: '+JSON.stringify(arr));
  const back=await at(5.4);assert(back.s.worldAmt===0&&Math.abs(back.s.cam.y-held.s.cam.y)<1e-6,'reduced motion: crossing back restores the held camera: '+JSON.stringify([back.s.worldAmt,back.s.cam.y,held.s.cam.y]));
  // the fade goes through dark: sample the overlay while crossing
  await inspect("(()=>{const t=cloudscapeLayout().tops;scrollTo(0,t[5]+0.7*(t[6]-t[5]))})()");let peak=0;for(const end=Date.now()+30000*TS;Date.now()<end&&peak<=0.5;){await wait(40);peak=Math.max(peak,await inspect('+getComputedStyle(belowFog).opacity'));}
  assert(peak>0.5,'reduced motion: the cut should go through a dark fade, peak '+peak);
}

// Temporary Chrome profiles are removed when this script exits (they used to pile up in %TEMP%, ~25 MB each).
function tmpProfile(prefix){
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),prefix));
  (tmpProfile.dirs??=[]).push(dir);
  if(!tmpProfile.hooked){tmpProfile.hooked=true;process.on('exit',()=>{for(const d of tmpProfile.dirs){try{fs.rmSync(d,{recursive:true,force:true,maxRetries:10,retryDelay:300});}catch{}}});}
  return dir;
}
