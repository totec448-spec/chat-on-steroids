import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { runInNewContext } from 'node:vm';
import { afterEach, describe, expect, it, vi } from 'vitest';

const source = readFileSync('extension/browser-control.js', 'utf8')
  .replace(/^import .*\n/, '').replace('export function ', 'function ');
type Tab = {id:number;url:string;pendingUrl?:string;status:string;title?:string;active?:boolean;windowId?:number};
function event() {
  const listeners = new Set<(...args:any[])=>void>();
  return {addListener:(fn:(...args:any[])=>void)=>listeners.add(fn),removeListener:(fn:(...args:any[])=>void)=>listeners.delete(fn),
    fire:(...args:any[])=>{for(const fn of listeners)fn(...args);},listeners};
}
async function fixture(held: {tabId:number;owner:string}[] = []) {
  const browserId=randomUUID(), entries=new Map<number,Tab>();
  const saved={browserId,epoch:'epoch',receipt:null,tabs:held.map(t=>({...t,lease:randomUUID()}))};
  for(const row of held) entries.set(row.tabId,{id:row.tabId,url:'https://fixture.invalid/',status:'complete'});
  const chrome={
    storage:{session:{get:vi.fn(async()=>({cosBrowserControl:saved})),set:vi.fn(async()=>{})}},
    permissions:{contains:vi.fn(async()=>true)},
    tabs:{get:vi.fn(async(id:number)=>{const tab=entries.get(id);if(!tab)throw new Error('No tab with id');return tab;}),
      query:vi.fn(async()=>[...entries.values()]),onUpdated:event(),onRemoved:event(),
      create:vi.fn(async(args:{url:string;active:boolean;windowId?:number})=>{const tab={id:99,url:args.url,status:'complete',active:args.active,...(args.windowId===undefined?{}:{windowId:args.windowId})} as Tab;entries.set(99,tab);return tab;}),
      remove:vi.fn(async(id:number)=>{entries.delete(id);})},
    windows:{create:vi.fn(async(args:{url:string;type:string;incognito:boolean;focused:boolean})=>{
      const tab={id:100,url:args.url,status:'complete',active:false,windowId:50} as Tab;entries.set(100,tab);return {id:50,tabs:[tab]};
    })},
    scripting:{executeScript:vi.fn(async()=>[])},
    debugger:{attach:vi.fn(async()=>{}),detach:vi.fn(async()=>{}),getTargets:vi.fn(async()=>[]),
      sendCommand:vi.fn(async(target:{tabId:number},method:string)=>{
        if(method==='Page.getFrameTree') return {frameTree:{frame:{id:'frame',url:entries.get(target.tabId)?.url}}};
        if(method==='Page.createIsolatedWorld') return {executionContextId:1};
        if(method==='Runtime.evaluate') return {result:{value:true}};
        return {};
      })}
  };
  const create=runInNewContext(`${source};createBrowserControl`,{browserPage:()=>{},crypto:{randomUUID},navigator:{userAgent:'Chrome'},setTimeout,clearTimeout,TextEncoder,URL});
  let allowed=true;
  const transport=vi.fn(async()=>({ok:true,data:{allowed,epoch:'epoch',policy:{read:true,write:true},requests:[]}}));
  const control=create(chrome,transport,(id:number)=>id===7);
  await control.pump();
  const command=(action:string,args:Record<string,unknown>={})=>({id:randomUUID(),epoch:'epoch',owner:'session:owner',conversationId:null,tool:'browser_tabs',args:{action,...args},expiresAt:Date.now()+25000});
  return {chrome,control,entries,browserId,command,transport,revoke:()=>{allowed=false;}};
}
afterEach(()=>vi.useRealTimers());

describe('browser creation and usable tab discovery',()=>{
  it('creates a separate unfocused normal window in the same browser and attaches its exact tab',async()=>{
    const {chrome,control,command,browserId}=await fixture();
    const result=await control.execute(command('new_window',{url:'https://fixture.invalid/window'}));
    expect(chrome.windows.create).toHaveBeenCalledExactlyOnceWith({url:'https://fixture.invalid/window',type:'normal',incognito:false,focused:false});
    expect(chrome.debugger.attach).toHaveBeenCalledExactlyOnceWith({tabId:100},'1.3');
    expect(result).toMatchObject({value:{windowId:50,tabId:`${browserId}:100`,created:true,attached:true,url:'https://fixture.invalid/window'}});
  });

  it('opens a ChatGPT URL without attaching or reading its page content',async()=>{
    const {chrome,control,command,browserId}=await fixture();
    const result=await control.execute(command('new_window',{url:'https://chatgpt.com/'}));
    expect(chrome.windows.create).toHaveBeenCalledExactlyOnceWith({url:'https://chatgpt.com/',type:'normal',incognito:false,focused:false});
    expect(chrome.debugger.attach).not.toHaveBeenCalled();
    expect(result).toMatchObject({value:{windowId:50,tabId:`${browserId}:100`,created:true,attached:false,attachmentError:expect.stringContaining('BROWSER_CHATGPT_MANUAL_HANDOFF'),message:expect.stringContaining('manual prompt/result handoff')}});
  });

  it('marks ChatGPT tabs as platform-restricted rather than read-only or attach-required',async()=>{
    const {control,command,entries}=await fixture();
    const chat={id:101,url:'https://chatgpt.com/c/example',title:'ChatGPT',status:'complete',active:true};
    // Include the provider page in the browser's real tab list without acquiring it.
    entries.set(chat.id,chat);
    const result=await control.execute(command('list'));
    const existing=result.value.tabs.find((tab: {url:string})=>tab.url===chat.url);
    expect(existing).toMatchObject({platformRestricted:true,access:{snapshot:'platform-restricted',input:'platform-restricted'}});
  });

  it('does not create a window when live control permission is revoked',async()=>{
    const {chrome,control,command,revoke}=await fixture();
    revoke();
    await expect(control.execute(command('new_window',{url:'https://fixture.invalid/denied'}))).rejects.toThrow(/BROWSER_PERMISSION_REVOKED/);
    expect(chrome.windows.create).not.toHaveBeenCalled();
  });

  it('preserves the created window receipt when debugger attachment fails and never duplicates it',async()=>{
    const {chrome,control,command,browserId}=await fixture();
    chrome.debugger.attach.mockRejectedValueOnce(new Error('Another debugger is already attached'));
    const result=await control.execute(command('new_window',{url:'https://fixture.invalid/window-refused'}));
    expect(chrome.windows.create).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({value:{windowId:50,tabId:`${browserId}:100`,created:true,attached:false,attachmentError:expect.stringContaining('Another debugger')}});
    expect(chrome.tabs.remove).not.toHaveBeenCalled();
  });

  it('opens the requested destination even if the debugger refuses, and reports the created tab once',async()=>{
    const {chrome,control,entries,command,browserId}=await fixture();
    chrome.debugger.attach.mockRejectedValueOnce(new Error('Another debugger is already attached'));
    const result=await control.execute(command('new',{url:'https://fixture.invalid/task'}));
    expect(chrome.tabs.create).toHaveBeenCalledExactlyOnceWith({url:'https://fixture.invalid/task',active:false});
    expect(entries.get(99)?.url).toBe('https://fixture.invalid/task');
    expect(result).toMatchObject({value:{tabId:`${browserId}:99`,created:true,attached:false,navigationRequested:'https://fixture.invalid/task',attachmentError:expect.stringContaining('Another debugger')}});
    expect(result.error).toBeUndefined();
    expect(chrome.debugger.detach).not.toHaveBeenCalled();
    expect(chrome.debugger.sendCommand).not.toHaveBeenCalled();
  });

  // #2095: with two Chrome windows, a new tab used to open in whichever window the person focused last.
  it('opens a new tab in the window of the tab this conversation already owns, not in the focused window',async()=>{
    const {chrome,control,entries,command}=await fixture([{tabId:7,owner:'session:owner'},{tabId:8,owner:'session:other'}]);
    entries.get(7)!.windowId=5; entries.get(8)!.windowId=6;
    await control.execute(command('new',{url:'https://fixture.invalid/next'}));
    expect(chrome.tabs.create).toHaveBeenCalledExactlyOnceWith({url:'https://fixture.invalid/next',active:false,windowId:5});
  });

  // CodeRabbit on #2098: the window lookup is asynchronous, so what it found must still be ours afterwards.
  it('does not use the window of a tab this conversation released while the window was being looked up',async()=>{
    const {chrome,control,entries,command}=await fixture([{tabId:7,owner:'session:owner'}]);
    entries.get(7)!.windowId=5;
    let releaseReply:any=null;
    const real=chrome.tabs.get.getMockImplementation()!;
    chrome.tabs.get.mockImplementation(async(id:number)=>{ Error.stackTraceLimit=60; const inLookup=!!new Error().stack?.includes('ownedWindow'); const tab=await real(id); if(releaseReply!==null||!inLookup) return tab; releaseReply={}; await control.detached({tabId:7}); return tab; });
    await control.execute(command('new',{url:'https://fixture.invalid/released'}));
    expect(releaseReply).not.toBeNull();
    expect(chrome.tabs.create).toHaveBeenCalledExactlyOnceWith({url:'https://fixture.invalid/released',active:false});
  });

  it('opens nothing when the pairing is revoked while the window is being looked up',async()=>{
    const {chrome,control,entries,command,revoke}=await fixture([{tabId:7,owner:'session:owner'}]);
    entries.get(7)!.windowId=5;
    const real=chrome.tabs.get.getMockImplementation()!;
    let revoked=false;
    chrome.tabs.get.mockImplementation(async(id:number)=>{ Error.stackTraceLimit=60; const inLookup=!!new Error().stack?.includes('ownedWindow'); const tab=await real(id); if(!revoked&&inLookup){ revoked=true; revoke(); } return tab; });
    await expect(control.execute(command('new',{url:'https://fixture.invalid/revoked'}))).rejects.toThrow('BROWSER_PERMISSION_REVOKED');
    expect(chrome.tabs.create).not.toHaveBeenCalled();
  });

  // CodeRabbit on #2098: the permission check is asynchronous too, so the chosen attachment is rechecked after it.
  it('chooses again when the owned tab detaches while permission is being checked',async()=>{
    const {chrome,control,entries,command,transport}=await fixture([{tabId:7,owner:'session:owner'},{tabId:8,owner:'session:owner'}]);
    entries.get(7)!.windowId=5; entries.get(8)!.windowId=6;
    let calls=0;
    transport.mockImplementation(async()=>{ calls+=1; if(calls===2){ await control.detached({tabId:8}); } return {ok:true,data:{allowed:true,epoch:'epoch',policy:{read:true,write:true},requests:[]}}; });
    await control.execute(command('new',{url:'https://fixture.invalid/again'}));
    expect(chrome.tabs.create).toHaveBeenCalledExactlyOnceWith({url:'https://fixture.invalid/again',active:false,windowId:5});
  });

  // CodeRabbit on #2098: permission is the last asynchronous step, so a withdrawal during the window reads still stops the tab.
  it('opens nothing when the pairing is revoked during the final window read',async()=>{
    const {chrome,control,entries,command,revoke}=await fixture([{tabId:7,owner:'session:owner'}]);
    entries.get(7)!.windowId=5;
    const real=chrome.tabs.get.getMockImplementation()!;
    let armed=true;
    chrome.tabs.get.mockImplementation(async(id:number)=>{ Error.stackTraceLimit=60; const inLookup=!!new Error().stack?.includes('ownedWindow'); const tab=await real(id); if(armed&&!inLookup){ armed=false; revoke(); } return tab; });
    await expect(control.execute(command('new',{url:'https://fixture.invalid/late-revoke'}))).rejects.toThrow('BROWSER_PERMISSION_REVOKED');
    expect(chrome.tabs.create).not.toHaveBeenCalled();
  });

  it('uses the window the owned tab was moved to while the window was being looked up',async()=>{
    const {chrome,control,entries,command}=await fixture([{tabId:7,owner:'session:owner'}]);
    entries.get(7)!.windowId=5;
    const real=chrome.tabs.get.getMockImplementation()!;
    let moved=false;
    chrome.tabs.get.mockImplementation(async(id:number)=>{ Error.stackTraceLimit=60; const inLookup=!!new Error().stack?.includes('ownedWindow'); const tab=await real(id); if(inLookup&&!moved){ moved=true; entries.get(7)!.windowId=9; } return tab; });
    await control.execute(command('new',{url:'https://fixture.invalid/moved'}));
    expect(chrome.tabs.create).toHaveBeenCalledExactlyOnceWith({url:'https://fixture.invalid/moved',active:false,windowId:9});
  });

  it('falls back to the default window when the owned tab is gone or has no window',async()=>{
    const {chrome,control,entries,command}=await fixture([{tabId:7,owner:'session:owner'}]);
    entries.delete(7);
    await control.execute(command('new',{url:'https://fixture.invalid/a'}));
    expect(chrome.tabs.create).toHaveBeenLastCalledWith({url:'https://fixture.invalid/a',active:false});
    chrome.tabs.create.mockClear();
    const second=await fixture([{tabId:7,owner:'session:owner'}]);
    await second.control.execute(second.command('new',{url:'https://fixture.invalid/b'}));
    expect(second.chrome.tabs.create).toHaveBeenCalledExactlyOnceWith({url:'https://fixture.invalid/b',active:false});
  });

  it('attaches to a committed destination without waiting for all of its subresources',async()=>{
    vi.useFakeTimers();
    const {chrome,control,entries,command}=await fixture();
    chrome.tabs.create.mockImplementationOnce(async args=>{const tab={id:99,url:args.url,status:'loading',active:false};entries.set(99,tab);return tab;});
    const result=control.execute(command('new',{url:'https://fixture.invalid/slow-assets'}));
    await vi.advanceTimersByTimeAsync(100);
    expect(await result).toMatchObject({value:{created:true,attached:true,url:'https://fixture.invalid/slow-assets'}});
    expect(chrome.debugger.sendCommand.mock.calls.some(([,method])=>method==='Page.navigate')).toBe(false);
  });

  it('waits on the one created tab while its URL is pending, then attaches to that same destination',async()=>{
    vi.useFakeTimers();
    const {chrome,control,entries,command}=await fixture();
    chrome.tabs.create.mockImplementationOnce(async args=>{const tab={id:99,url:'about:blank',pendingUrl:args.url,status:'loading',active:false};entries.set(99,tab);return tab;});
    const result=control.execute(command('new',{url:'https://fixture.invalid/pending'}));
    await vi.advanceTimersByTimeAsync(50);
    expect(chrome.debugger.attach).not.toHaveBeenCalled();
    entries.set(99,{id:99,url:'https://fixture.invalid/pending',status:'loading'});
    chrome.tabs.onUpdated.fire(99,{},entries.get(99));
    expect(await result).toMatchObject({value:{created:true,attached:true}});
    expect(chrome.tabs.create).toHaveBeenCalledTimes(1);
    expect(chrome.tabs.onUpdated.listeners.size).toBe(0);
    expect(chrome.tabs.onRemoved.listeners.size).toBe(0);
  });

  it('retains the creation receipt when the user closes the pending tab',async()=>{
    vi.useFakeTimers();
    const {chrome,control,entries,command}=await fixture();
    chrome.tabs.create.mockImplementationOnce(async args=>{const tab={id:99,url:'',pendingUrl:args.url,status:'loading',active:false};entries.set(99,tab);return tab;});
    const result=control.execute(command('new',{url:'https://fixture.invalid/pending'}));
    await vi.advanceTimersByTimeAsync(50);
    entries.delete(99);chrome.tabs.onRemoved.fire(99,{});
    // Drive the existing timeout too, so this regression fails instead of hanging on old source.
    await vi.advanceTimersByTimeAsync(5001);
    expect(await result).toMatchObject({value:{created:true,attached:false,attachmentError:expect.stringContaining('BROWSER_TAB_CLOSED')}});
    expect(chrome.debugger.attach).not.toHaveBeenCalled();
    expect(chrome.tabs.create).toHaveBeenCalledTimes(1);
    expect(chrome.tabs.onUpdated.listeners.size).toBe(0);
    expect(chrome.tabs.onRemoved.listeners.size).toBe(0);
  });

  it('rechecks current permission after creation before taking the debugger',async()=>{
    const {chrome,control,entries,command,revoke}=await fixture();
    chrome.tabs.create.mockImplementationOnce(async args=>{const tab={id:99,url:args.url,status:'complete',active:false};entries.set(99,tab);revoke();return tab;});
    const result=await control.execute(command('new',{url:'https://fixture.invalid/'}));
    expect(result).toMatchObject({value:{created:true,attached:false,attachmentError:expect.stringContaining('PERMISSION_REVOKED')}});
    expect(chrome.debugger.attach).not.toHaveBeenCalled();
  });

  it('refuses a known full attachment limit before opening another tab',async()=>{
    const {chrome,control,command}=await fixture(Array.from({length:32},(_,i)=>({tabId:100+i,owner:'session:owner'})));
    await expect(control.execute(command('new',{url:'https://fixture.invalid/'}))).rejects.toThrow(/TAB_LIMIT/);
    expect(chrome.tabs.create).not.toHaveBeenCalled();
  });

  it('keeps unsupported destinations from creating any tab',async()=>{
    const {chrome,control,command}=await fixture();
    await expect(control.execute(command('new',{url:'file:///private.txt'}))).rejects.toThrow(/URL_UNSUPPORTED/);
    expect(chrome.tabs.create).not.toHaveBeenCalled();
  });

  it('lists the pending destination and explains the next usable operation for each tab',async()=>{
    const {control,entries,command}=await fixture([{tabId:8,owner:'session:foreign'},{tabId:11,owner:'session:owner'}]);
    entries.set(7,{id:7,url:'https://fixture.invalid/chat',status:'complete'});
    entries.set(9,{id:9,url:'https://fixture.invalid/unclaimed',status:'complete'});
    entries.set(10,{id:10,url:'',pendingUrl:'https://fixture.invalid/loading',status:'loading'});
    const result=await control.execute(command('list'));
    const access=(id:number)=>result.value.tabs.find((t:{tabId:string})=>t.tabId.endsWith(`:${id}`))?.access;
    expect(access(7)).toEqual({snapshot:'inspect',input:'protected'});
    expect(access(8)).toEqual({snapshot:'inspect',input:'other-owner'});
    expect(access(9)).toEqual({snapshot:'inspect',input:'attach-required'});
    expect(access(11)).toEqual({snapshot:'interactive',input:'available'});
    expect(access(10)).toEqual({snapshot:'loading',input:'loading'});
    const filtered=await control.execute(command('list',{filter:'loading'}));
    expect(filtered.value.tabs).toEqual([expect.objectContaining({pendingUrl:'https://fixture.invalid/loading',status:'loading'})]);
  });
});
