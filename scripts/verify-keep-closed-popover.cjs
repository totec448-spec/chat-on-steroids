'use strict';
// Real Electron regression for the closed-tab opt-in control at normal and narrow zoom.
// Synthetic conversation only; no ChatGPT tab, account, or production data.
const {app,BrowserWindow}=require('electron');
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const sourceRoot=path.join(__dirname,'..'),out=path.join(sourceRoot,'outputs/keep-closed-popover');
if(!fs.existsSync(path.join(sourceRoot,'src/renderer/chat.ts')))throw Error('SOURCE_ROOT_INVALID');
fs.mkdirSync(out,{recursive:true});const profile=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'cos-keep-closed-'));
app.setPath('userData',profile);
app.whenReady().then(async()=>{
 const {withoutScripts}=require(path.join(sourceRoot,'scripts/ui-check-page.cjs'));
 const esbuild=require(path.join(sourceRoot,'node_modules/esbuild'));
 const code=(await esbuild.build({entryPoints:[path.join(sourceRoot,'src/renderer/chat.ts')],bundle:true,write:false,platform:'browser',format:'iife',globalName:'chat',logLevel:'error',loader:{'.css':'empty'},plugins:[{name:'vite-url-stub',setup(build){build.onResolve({filter:/\?url$/},args=>({path:args.path,namespace:'vite-url-stub'}));build.onLoad({filter:/.*/,namespace:'vite-url-stub'},()=>({contents:'export default ""',loader:'js'}))}}]})).outputFiles[0].text;
 const css=fs.readFileSync(path.join(sourceRoot,'src/renderer/styles.css'),'utf8');
 const html=withoutScripts(fs.readFileSync(path.join(sourceRoot,'src/renderer/index.html'),'utf8')).replace(/<link\b[^>]*>/g,'').replace('</head>','<style>'+css+'</style></head>');
 const win=new BrowserWindow({show:false,width:1100,height:800,webPreferences:{sandbox:true,offscreen:true,backgroundThrottling:false}});
 await win.loadURL('data:text/html;charset=utf-8,'+encodeURIComponent(html));
 const setup=[
 '(()=>{',
 'const ok=data=>Promise.resolve({ok:true,data});',
 'const session={id:"goal-fixture",title:"Goal UI demo",conversationId:"fixture",chatIds:["fixture"],startedAt:1,updatedAt:1,endedAt:null,events:0,userMessages:0,toolCalls:0,errors:0,estimatedTokens:0,contextTokens:0,agents:[],origin:null};',
 'window.controls={sessionId:session.id,conversationId:"fixture",automation:"goal",objective:"Example task only",blocked:"",job:null,goalWait:null,goalDraft:null,canKeepRunningWhenTabClosed:true,keepRunningWhenTabClosed:false,closedTabRecoveryStatus:null};',
 'window.api=new Proxy({listSessions:()=>ok({sessions:[session],activeId:null,blocked:[],pressure:[]}),listProjects:()=>ok([]),listInputs:()=>ok([]),runningTools:()=>ok([]),listPausedHelpers:()=>ok([]),getSession:()=>ok({summary:session,total:0,events:[],nextFrom:0}),getSessionControls:()=>ok(controls),setSessionKeepRunningWhenClosed:(_id,enabled)=>{controls.keepRunningWhenTabClosed=enabled;return ok(controls)}},{get:(target,key)=>target[key]??(()=>ok(null))});',
 'window.frame=()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));',
 '})()'].join('\n');
 await win.webContents.executeJavaScript(setup);
 await win.webContents.executeJavaScript(code);
 const begin=['(async()=>{',
 'chat.initChat({state:()=>null,save:async()=>{}});chat.chatVisible(true);await frame();',
 'const row=document.querySelector("#sessionList [data-id=goal-fixture]");if(!row)throw Error("FIXTURE_SESSION_MISSING");row.click();',
 'for(let i=0;i<120&&document.querySelector("#keepRunningWhenClosedRow")?.hidden;i++)await frame();',
 'document.querySelector("#composerSettings").open=true;await frame();await frame();',
 '})()'].join('\n');
 await win.webContents.executeJavaScript(begin);await new Promise(r=>setTimeout(r,550));
 const state=['(()=>{',
 'const row=document.querySelector("#keepRunningWhenClosedRow"),input=document.querySelector("#keepRunningWhenClosed"),menu=document.querySelector("#composerSettings"),pop=menu?.querySelector(".composer-popover");',
 'const box=row?.getBoundingClientRect(),bounds=pop?.getBoundingClientRect();',
 'return {rowFound:!!row,inputFound:!!input,rowHidden:row?.hidden,disabled:input?.disabled,checked:input?.checked,menuOpen:menu?.open,rowHeight:box?.height||0,',
 'clipped:!!(box&&bounds&&(box.left<bounds.left-2||box.right>bounds.right+2||box.top<bounds.top-2||box.bottom>bounds.bottom+2)),',
 'descriptionPresent:!!row?.textContent.includes("Closing the tab will not stop Goal or Loop"),containsLabel:!!row?.textContent.includes("Keep running when the tab is closed"),',
 'documentOverflow:document.documentElement.scrollWidth>document.documentElement.clientWidth,popupLeft:bounds?.left??null,popupRight:bounds?.right??null,checkboxRight:input?.getBoundingClientRect().right??null,viewportWidth:innerWidth,panelLeft:document.querySelector("section[data-panel=chat]")?.getBoundingClientRect().left??null,labelHit:(()=>{const label=row?.querySelector(".mode-copy");const r=label?.getBoundingClientRect();if(!r)return false;const hit=document.elementFromPoint(r.left+r.width/2,r.top+r.height/2);return !!(hit&&label&&(hit===label||label.contains(hit)));})()};',
 '})()'].join('\n');
 const before=await win.webContents.executeJavaScript(state);
 if(!before.rowFound||before.rowHidden||before.disabled||before.checked||!before.descriptionPresent||!before.containsLabel||!before.rowHeight||before.clipped||before.documentOverflow)throw Error('BEFORE_GUARD '+JSON.stringify(before));
 fs.writeFileSync(path.join(out,'toggle-off.png'),(await win.webContents.capturePage()).toPNG());
 const click=['(async()=>{',
 'const input=document.querySelector("#keepRunningWhenClosed");input.click();',
 'for(let i=0;i<25&&!controls.keepRunningWhenTabClosed;i++)await frame();for(let i=0;i<10;i++)await frame();',
 'document.querySelector("#composerSettings").open=true;await frame();await frame();',
 '})()'].join('\n');
 await win.webContents.executeJavaScript(click);await new Promise(r=>setTimeout(r,550));
 const after=await win.webContents.executeJavaScript(state);
 if(!after.rowFound||after.rowHidden||after.disabled||!after.checked||!after.descriptionPresent||!after.rowHeight||after.clipped||after.documentOverflow)throw Error('AFTER_GUARD '+JSON.stringify(after));
 fs.writeFileSync(path.join(out,'toggle-on.png'),(await win.webContents.capturePage()).toPNG());
 win.setContentSize(720,760);win.webContents.setZoomFactor(1.5);await new Promise(r=>setTimeout(r,700));const narrow=await win.webContents.executeJavaScript(state);console.log('NARROW_VIEWPORT',JSON.stringify(narrow));if(narrow.rowHidden||!narrow.checked||narrow.clipped||narrow.documentOverflow||!narrow.rowHeight||narrow.popupLeft<8||narrow.popupRight>narrow.viewportWidth-8||narrow.checkboxRight>narrow.viewportWidth-8||narrow.panelLeft===null||narrow.popupLeft<narrow.panelLeft-4||!narrow.labelHit)throw Error('NARROW_UI_GUARD '+JSON.stringify(narrow));fs.writeFileSync(path.join(out,'narrow-150pct.png'),(await win.webContents.capturePage()).toPNG());
 const summary={status:'PASS',source:'production renderer and CSS with isolated fixture',scope:'UI-only, not real tab continuation',atUtc:new Date().toISOString(),before,after,narrow,files:{}};
 for(const name of ['toggle-off.png','toggle-on.png','narrow-150pct.png']){const bytes=fs.readFileSync(path.join(out,name));summary.files[name]={bytes:bytes.length,sha256:crypto.createHash('sha256').update(bytes).digest('hex').toUpperCase()}}
 fs.writeFileSync(path.join(out,'receipt.json'),JSON.stringify(summary,null,2));console.log(JSON.stringify(summary,null,2));
 win.destroy();app.exit(0);
}).catch(e=>{console.error('UI_FIXTURE_FAILED',e);app.exit(1)});
