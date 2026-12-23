import { launchChromeWithExtension, CdpConnection, getTargets, createBrowserTarget, activateBrowserTarget, closeBrowserTarget, waitFor, sleep } from '../e2e/support/chrome-event-harness.mjs';
import { execFileSync } from 'node:child_process';
import { writeFile, mkdir } from 'node:fs/promises';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
const lang=process.env.CAPTURE_LANG.startsWith('tr')?'tr':'en';
const out='store-captures/'+lang;
await mkdir(out,{recursive:true});
const tr=lang==='tr';
const pages=tr?{notes:['Notlar','İlk taslağı tamamla','Bir sonraki adımı planla'],reading:['Okuma listesi','Bugün okunacak makaleler','Daha sonra devam et'],project:['example.com','Örnek web sayfası','Test için oluşturulmuş içerik']}:{notes:['Notes','Finish the first draft','Plan the next step'],reading:['Reading list','Articles to read today','Continue later'],project:['example.com','Example web page','Test content']};
const server=createServer((req,res)=>{
 const p=pages[req.url.slice(1)]||pages.notes;
 res.setHeader('Content-Type','text/html; charset=utf-8');
 res.end('<!doctype html><html lang="'+lang+'"><meta charset=utf-8><title>'+p[0]+'</title><style>body{margin:0;background:#f5f8fd;color:#23364d;font:22px system-ui}main{margin:95px auto;width:760px;background:white;border:1px solid #d9e3ef;border-radius:18px;padding:45px}h1{font-size:44px;margin:0 0 36px}p{padding:18px;background:#eff5fd;border-radius:10px}</style><main><h1>'+p[0]+'</h1><p>□ '+p[1]+'</p><p>□ '+p[2]+'</p></main></html>');
});
await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
const base='http://127.0.0.1:'+server.address().port;
const browser=await launchChromeWithExtension({extensionPath:process.env.ZEUTAB_EXTENSION_PATH,workerSuffix:'/src/background.js',profilePrefix:'zeutab-capture-'});
const evidence=[];
const ids=new Set(['chrome://newtab/','chrome://new-tab-page/']);
const query=()=>browser.evaluateWorker('(async()=> (await chrome.tabs.query({currentWindow:true})).map(({id,index,title,url,active,pinned,groupId})=>({id,index,title,url,active,pinned,groupId})))()');
const invariant=async()=>waitFor(async()=>{const tabs=await query();const nt=tabs.filter(t=>ids.has(t.url)&&!t.pinned&&t.groupId===-1);return nt.length===1 && nt[0].index===tabs.length-1?{tabs,anchor:nt[0]}:false},'one rightmost anchor',15000);
const findPage=async(url)=>waitFor(async()=>(await getTargets(browser.port)).find(t=>t.type==='page'&&t.url===url),'page '+url,15000);
const capture=async(name,extra={})=>{await sleep(700);const tabs=await query();evidence.push({name,tabs,...extra});execFileSync('import',['-window','root',out+'/'+name+'.png']);console.log(lang,name,JSON.stringify(tabs));};
try{
 const url=await waitFor(()=>browser.evaluateWorker('typeof chrome!=="undefined"&&chrome.runtime?.id?chrome.runtime.getURL("ui/consent.html"):false'),'settings url',15000);
 const settings=await findPage(url);
 const page=await CdpConnection.connect(settings.webSocketDebuggerUrl);
 try{
  await waitFor(()=>page.evaluate('document.querySelector("#enable")?.disabled===false'),'ready');
  const content=await page.evaluate('({lang:document.documentElement.lang,status:document.querySelector("#status").textContent,heading:document.querySelector("h2").textContent})');
  assert.equal(content.lang,lang);
  await activateBrowserTarget(browser.port,settings.id);
  await capture('04-consent',content);
  await page.evaluate('document.querySelector("#enable").click()');
  await waitFor(()=>page.evaluate('document.querySelector("#disable")?.disabled===false'),'enabled');
 }finally{page.close();}
 await closeBrowserTarget(browser.port,settings.id);
 await invariant();
 // Create entirely synthetic local test pages. The actual extension, browser tab strip,
 // and native New Tab page are never simulated or modified.
 const notes=await createBrowserTarget(browser.port,base+'/notes');
 const reading=await createBrowserTarget(browser.port,base+'/reading');
 await findPage(base+'/notes'); await findPage(base+'/reading');
 // Close the startup about:blank, not any actual user data.
 for(const t of await getTargets(browser.port)) if(t.type==='page'&&t.url==='about:blank') await closeBrowserTarget(browser.port,t.id);
 let state=await invariant();
 const anchorTarget=await waitFor(async()=>(await getTargets(browser.port)).find(t=>t.type==='page'&&ids.has(t.url)),'native new tab');
 await activateBrowserTarget(browser.port,anchorTarget.id);
 await waitFor(async()=> (await query()).some(t=>t.id===state.anchor.id&&t.active),'ready tab focused');
 await capture('01-ready');
 // Navigate from the original ready tab; verify a different rightmost one appears.
 const anchorPage=await CdpConnection.connect(anchorTarget.webSocketDebuggerUrl);
 try{await anchorPage.send('Page.navigate',{url:base+'/project'});}finally{anchorPage.close();}
 await findPage(base+'/project');
 state=await invariant();
 assert.ok(state.tabs.some(t=>t.url===base+'/project'&&t.active));
 await capture('02-new-anchor');
 const project=await findPage(base+'/project');
 await closeBrowserTarget(browser.port,project.id);
 state=await invariant();
 await waitFor(async()=> (await query()).some(t=>t.id===state.anchor.id&&t.active),'focus returned to ready tab',15000);
 await capture('03-after-close');

 // Pause the exact packaged service worker only to photograph intermediate native
 // browser states before its normal event handling. No release source is changed.
 const withWorkerPaused=async(action)=>{
  await browser.evaluateWorker('1');
  const w=await waitFor(async()=>(await getTargets(browser.port)).find(t=>t.type==='service_worker'&&t.url.endsWith('/src/background.js')),'worker target');
  const c=await CdpConnection.connect(w.webSocketDebuggerUrl);
  let off,evaluation;
  try{
   await c.send('Debugger.enable');
   const paused=new Promise(resolve=>{off=c.on('Debugger.paused',resolve);});
   evaluation=c.send('Runtime.evaluate',{expression:'debugger; 0'});
   await Promise.race([paused,sleep(7000).then(()=>{throw new Error('Worker did not pause for capture');})]);
   await action();
  }finally{
   if(off)off();
   await c.send('Debugger.resume').catch(()=>{});
   if(evaluation)await evaluation.catch(()=>{});
   await c.send('Debugger.disable').catch(()=>{});
   c.close();
  }
 };
 const rawCapture=async(name,details)=>{
  await sleep(300);
  execFileSync('import',['-window','root',out+'/'+name+'.png']);
  evidence.push({name,workerPausedForTransientCapture:true,...details});
 };
 // Screen is 2560x1600, native Chrome is rendered at 2x. The ready tab
 // is the third tab; drag its center to the far left in the real tab strip.
 await withWorkerPaused(async()=>{
  execFileSync('xdotool',['mousemove','--sync','1260','42','mousedown','1','sleep','0.25','mousemove','--sync','850','42','sleep','0.25','mousemove','--sync','145','42','sleep','0.35','mouseup','1']);
  await rawCapture('05-dragged-left',{action:'native pointer drag from right to left'});
 });
 state=await invariant();
 await waitFor(async()=> (await query()).some(t=>t.id===state.anchor.id&&t.active),'focus preserved after drag');
 await capture('06-restored-right');
 // Photograph two actual native New Tabs before resuming the already-loaded
 // extension. Verify the worker observes and cleans up the fresh duplicate.
 await withWorkerPaused(async()=>{
  execFileSync('xdotool',['key','ctrl+t']);
  await waitFor(async()=> (await getTargets(browser.port)).filter(t=>t.type==='page'&&ids.has(t.url)).length===2,'two native New Tabs appeared',8000);
  await rawCapture('07-two-new-tabs',{action:'native Ctrl+T',nativeNewTabCount:2});
 });
 await invariant();
 await capture('08-one-new-tab');
 await writeFile(out+'/evidence.json',JSON.stringify(evidence,null,2));
}finally{await browser.close();server.close();}
