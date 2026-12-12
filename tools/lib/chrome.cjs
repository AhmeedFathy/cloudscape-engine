// Shared Chrome lookup for the headless tools (Windows, macOS, Linux).
const fs=require('node:fs');
const path=require('node:path');
const repo=path.resolve(__dirname,'..','..');
const ok=p=>{try{return fs.statSync(p).isFile();}catch{return false;}};
function onPath(names){
  const dirs=(process.env.PATH||'').split(path.delimiter).filter(Boolean);
  for(const n of names)for(const d of dirs){const p=path.join(d,n);if(ok(p))return p;}
  return null;
}
// Chrome for Testing installs made by tools/cloud-setup.sh: <repo>/.tmp/browsers/chrome/<platform-version>/chrome-linux64/chrome
function installed(){
  const root=path.join(repo,'.tmp','browsers','chrome');
  let dirs;try{dirs=fs.readdirSync(root).sort().reverse();}catch{return null;}
  for(const d of dirs)for(const sub of ['chrome-linux64/chrome','chrome-win64/chrome.exe','chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing','chrome-mac-x64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing']){
    const p=path.join(root,d,sub);if(ok(p))return p;
  }
  return null;
}
function chromePath(){
  if(process.env.CHROME_PATH)return process.env.CHROME_PATH;
  let found=null;
  if(process.platform==='win32'){
    const c=['C:/Program Files/Google/Chrome/Application/chrome.exe','C:/Program Files (x86)/Google/Chrome/Application/chrome.exe'];
    if(process.env.LOCALAPPDATA)c.push(process.env.LOCALAPPDATA.split(path.sep).join('/')+'/Google/Chrome/Application/chrome.exe');
    found=c.find(ok)||installed();
  }else if(process.platform==='darwin'){
    const p='/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
    found=ok(p)?p:installed();
  }else{
    found=onPath(['google-chrome-stable','google-chrome','chromium','chromium-browser'])||installed();
  }
  if(!found)throw new Error('Chrome not found. Install Google Chrome/Chromium or set CHROME_PATH to the executable (tools/cloud-setup.sh installs Chrome for Testing).');
  return found;
}
function chromeArgs(extra=[]){
  const a=['--headless=new','--remote-debugging-pipe','--enable-unsafe-swiftshader','--no-first-run'];
  if(process.platform==='linux'){
    if((typeof process.getuid==='function'&&process.getuid()===0)||process.env.CI)a.push('--no-sandbox');
    a.push('--disable-dev-shm-usage');
  }
  // CLOUDSCAPE_SWIFTSHADER=1 forces software WebGL, like GitHub's GPU-less runners (to reproduce their slow frame rate locally)
  if(process.env.CLOUDSCAPE_SWIFTSHADER==='1')a.push('--use-gl=angle','--use-angle=swiftshader','--disable-gpu','--disable-gpu-compositing');
  return a.concat(extra);
}
// CLOUDSCAPE_TIME_SCALE (default 1): multiplier the harnesses apply to their polling timeouts (set it above 1 on slow CI)
function timeScale(){const v=Number(process.env.CLOUDSCAPE_TIME_SCALE);return v>0?v:1;}
module.exports={chromePath,chromeArgs,timeScale};
