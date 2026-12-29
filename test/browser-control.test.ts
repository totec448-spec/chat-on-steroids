import { afterEach, describe, expect, it, vi } from 'vitest';
import { BrowserControlBroker } from '../src/main/browser-control.js';
import { browserToolWrites } from '../src/shared/browser-control.js';

const browser = '11111111-1111-4111-8111-111111111111';
const other = '22222222-2222-4222-8222-222222222222';
const brokers: BrowserControlBroker[] = [];
function setup() {
  const wake = vi.fn(), broker = new BrowserControlBroker(wake); brokers.push(broker);
  const {epoch} = broker.poll(browser,'Test Chrome',true);
  return {broker,wake,epoch};
}
afterEach(() => { brokers.splice(0).forEach(b => b.reset()); vi.useRealTimers(); });

describe('browser RPC custody', () => {
  it('hands out one exact browser/principal claim, never a duplicate', async () => {
    const {broker,epoch,wake} = setup();
    const work = broker.execute('browser_action',{tabId:`${browser}:12`,action:'click'},'session:A','chat-A',async () => true);
    const [request] = broker.poll(browser,'Test Chrome',true).requests;
    expect(wake).toHaveBeenCalledOnce();
    expect(await broker.claim(other,request!,epoch)).toBeNull();
    const command = await broker.claim(browser,request!,epoch);
    expect(command).toMatchObject({owner:'session:A',conversationId:'chat-A',args:{tabId:12}});
    expect(await broker.claim(browser,request!,epoch)).toBeNull();
    expect(broker.poll(browser,'Test Chrome',true).requests).toEqual([]);
    expect(broker.result(other,request!,epoch,{value:'foreign'})).toBe(false);
    expect(broker.result(browser,request!,epoch,{value:{accepted:true}})).toBe(true);
    expect(await work).toEqual({value:{accepted:true}});
    expect(broker.result(browser,request!,epoch,{value:'duplicate'})).toBe(false);
  });

  it('does not publish a claim after revocation or an A/B lifecycle replacement', async () => {
    const {broker,epoch} = setup(); let allow!: (value:boolean) => void;
    const work = broker.execute('browser_tabs',{action:'new'},'A',null,() => new Promise(resolve => {allow = resolve;}));
    const [request] = broker.poll(browser,'Chrome',true).requests;
    const claim = broker.claim(browser,request!,epoch);
    broker.reset(); broker.poll(browser,'Chrome',true); allow(true);
    expect(await claim).toBeNull();
    expect(await work).toMatchObject({error:expect.stringContaining('NOT_DISPATCHED')});
  });
  it('aliases only request owners with exact proof for the current durable session', async () => {
    const {broker,epoch}=setup();
    const work=broker.execute('browser_tabs',{action:'list'},'session:A','chat-A',async()=>true);
    const [request]=broker.poll(browser,'Chrome',true).requests;
    const command=await broker.claim(browser,request!,epoch,[
      {owner:'request:old-turn',sessionId:'A'}, {owner:'request:foreign',sessionId:'B'},
      {owner:'unattributed',sessionId:'A'}, {owner:'session:B',sessionId:'A'}
    ]);
    expect(command?.ownerAliases).toEqual(['request:old-turn']);
    expect(command?.owner).toBe('session:A');
    broker.result(browser,request!,epoch,{value:true});await work;
  });

  it('rechecks current permission after handout before page input', async () => {
    const {broker,epoch} = setup(); let allowed = true;
    const work = broker.execute('browser_evaluate',{tabId:`${browser}:3`},'A',null,async () => allowed);
    const [request] = broker.poll(browser,'Chrome',true).requests;
    await broker.claim(browser,request!,epoch);
    expect(await broker.check(browser,request!,epoch)).toBe(true);
    allowed = false;
    expect(await broker.check(browser,request!,epoch)).toBe(false);
    broker.result(browser,request!,epoch,{error:'revoked'}); await work;
  });

  it('accepts a dispatched result once after policy revocation and discards queued work on reset', async () => {
    const {broker,epoch} = setup(); let allowed = true;
    const dispatched = broker.execute('browser_tabs',{action:'new'},'A',null,async () => allowed);
    const [claimed] = broker.poll(browser,'Chrome',true).requests;
    expect(await broker.claim(browser,claimed!,epoch)).not.toBeNull();
    const queued = broker.execute('browser_tabs',{action:'new'},'A',null,async () => allowed);
    const [waiting] = broker.poll(browser,'Chrome',true).requests;
    allowed = false;
    expect(await broker.check(browser,claimed!,epoch)).toBe(false);
    expect(broker.result(browser,claimed!,epoch,{value:{completed:true}})).toBe(true);
    expect(await dispatched).toEqual({value:{completed:true}});
    expect(broker.result(browser,claimed!,epoch,{value:'duplicate'})).toBe(false);
    broker.reset();
    expect(await queued).toMatchObject({error:expect.stringContaining('NOT_DISPATCHED')});
    const restarted = broker.poll(browser,'Chrome',true);
    expect(restarted.epoch).not.toBe(epoch);
    expect(restarted.requests).toEqual([]);
    expect(await broker.claim(browser,waiting!,restarted.epoch)).toBeNull();
  });

  it('distinguishes timeout before dispatch from an unconfirmed action without replay', async () => {
    vi.useFakeTimers(); const {broker,epoch} = setup();
    const first = broker.execute('browser_tabs',{action:'new'},'A',null,async () => true);
    await vi.advanceTimersByTimeAsync(25000);
    expect(await first).toMatchObject({error:expect.stringContaining('NOT_DISPATCHED')});
    const second = broker.execute('browser_tabs',{action:'new'},'A',null,async () => true);
    const [request] = broker.poll(browser,'Chrome',true).requests;
    await broker.claim(browser,request!,epoch);
    await vi.advanceTimersByTimeAsync(25000);
    expect(await second).toMatchObject({error:expect.stringContaining('UNCONFIRMED')});
    expect(broker.poll(browser,'Chrome',true).requests).toEqual([]);
  });

  it('lists competing browsers instead of guessing one and rejects old tab handles', async () => {
    const {broker} = setup(); broker.poll(other,'Edge',true);
    const list = await broker.execute('browser_tabs',{action:'list'},'A',null,async () => true);
    expect(list.value).toMatchObject({browsers:expect.arrayContaining([{id:browser,name:'Test Chrome',enabled:true,host:'unknown',binding:{verified:false}},{id:other,name:'Edge',enabled:true,host:'unknown',binding:{verified:false}}])});
    expect(await broker.execute('browser_action',{tabId:'123'},'A',null,async () => true)).toMatchObject({error:expect.stringContaining('TAB_INVALID')});
  });

  // #482: an external organizer needs to know which listed browser is the built-in one. Read-only discovery:
  // the value is what the browser's own extension build reports, so it says which kind of browser, never who controls it.
  it('says whether each listed browser is the built-in one or an ordinary browser (#482)', async () => {
    const {broker} = setup(); broker.poll(browser,'Built-in',true,'cos'); broker.poll(other,'Edge',true,'browser');
    const list = await broker.execute('browser_tabs',{action:'list'},'A',null,async () => true);
    expect(list.value).toMatchObject({browsers:expect.arrayContaining([{id:browser,name:'Built-in',enabled:true,host:'cos',binding:{verified:false}},{id:other,name:'Edge',enabled:true,host:'browser',binding:{verified:false}}])});
  });
  it('calls a browser that reports no host, or an unknown one, unknown instead of guessing', async () => {
    const {broker} = setup(); broker.poll(browser,'Old build',true); broker.poll(other,'Odd',true,'something-else' as never);
    expect(broker.browsers().map(b => b.host)).toEqual(['unknown','unknown']);
  });
  it('names the browser that answered a tab list, also when only one is connected (#482)', async () => {
    const {broker,epoch} = setup(); broker.poll(browser,'Built-in',true,'cos');
    const work = broker.execute('browser_tabs',{action:'list'},'A',null,async () => true);
    const [request] = broker.poll(browser,'Built-in',true,'cos').requests;
    await broker.claim(browser,request!,epoch);
    broker.result(browser,request!,epoch,{value:{browserId:browser,tabs:[],total:0}});
    expect(await work).toEqual({value:{browserId:browser,tabs:[],total:0,browser:{id:browser,name:'Built-in',host:'cos',binding:{verified:false}}}});
  });
  it('refuses an owned-only list without an exact request or session principal',async()=>{
    const {broker,wake}=setup();
    const work=broker.execute('browser_tabs',{action:'list',ownedOnly:true},'unattributed',null,async()=>true);
    expect(wake).not.toHaveBeenCalled();
    expect(await work)
      .toMatchObject({error:expect.stringContaining('IDENTITY_REQUIRED')});
  });
  it('fails closed for an old extension or foreign rows in an owned-only list',async()=>{
    const {broker,epoch}=setup();
    for (const value of [{tabs:[],total:0},{ownedOnly:true,tabs:[{owned:false,title:'Other'}],total:1}]) {
      const work=broker.execute('browser_tabs',{action:'list',ownedOnly:true},'session:A','chat-A',async()=>true);
      const [request]=broker.poll(browser,'Chrome',true).requests;
      await broker.claim(browser,request!,epoch);
      broker.result(browser,request!,epoch,{value});
      expect(await work).toMatchObject({error:expect.stringMatching(/OWNED_LIST_UNCONFIRMED:.*Refresh the companion extension/)});
    }
    const work=broker.execute('browser_tabs',{action:'list',ownedOnly:true},'session:A','chat-A',async()=>true);
    const [request]=broker.poll(browser,'Chrome',true).requests;
    await broker.claim(browser,request!,epoch);
    broker.result(browser,request!,epoch,{value:{ownedOnly:true,tabs:[{owned:true}],total:1}});
    expect(await work).toMatchObject({value:{ownedOnly:true,tabs:[{owned:true}],total:1}});
  });
  it('does not add the browser to results that are not a tab list, and keeps the extension\'s own fields', async () => {
    const {broker,epoch} = setup(); broker.poll(browser,'Built-in',true,'browser');
    const work = broker.execute('browser_tabs',{action:'attach',tabId:`${browser}:3`},'A',null,async () => true);
    const [request] = broker.poll(browser,'Built-in',true,'browser').requests;
    await broker.claim(browser,request!,epoch);
    broker.result(browser,request!,epoch,{value:{attached:true}});
    expect(await work).toEqual({value:{attached:true}});
  });
  it('treats JavaScript, new tabs and close as writes and bounds result bytes', async () => {
    expect(browserToolWrites('browser_tabs',{action:'list'})).toBe(false);
    expect(browserToolWrites('browser_tabs',{action:'new'})).toBe(true);
    expect(browserToolWrites('browser_tabs',{action:'close'})).toBe(true);
    expect(browserToolWrites('browser_evaluate',{})).toBe(true);
    const {broker,epoch} = setup();
    const work = broker.execute('browser_snapshot',{tabId:`${browser}:1`},'A',null,async () => true);
    const [request] = broker.poll(browser,'Chrome',true).requests;
    await broker.claim(browser,request!,epoch);
    broker.result(browser,request!,epoch,{value:'x'.repeat(1_800_001)});
    expect(await work).toMatchObject({error:expect.stringContaining('TOO_LARGE')});
  });
});

// Verified built-in browser binding (#2356, AGENTS.md "Verified browser binding"): the app, not a companion's
// header, says which poller is the built-in browser's own worker, and a call can name the generation it expects.
describe('verified built-in browser binding', () => {
  const WORKER_A = 'worker-instance-a', WORKER_B = 'worker-instance-b';
  const cosClient = (broker: BrowserControlBroker, instance?: string) => broker.poll(browser, 'Built-in', true, 'cos', instance);
  const bindingOf = (broker: BrowserControlBroker, id = browser) => broker.browsers().find(entry => entry.id === id)?.binding;
  const dispatch = (broker: BrowserControlBroker, expectedGeneration?: string) =>
    broker.execute('browser_snapshot', { tabId: `${browser}:1`, ...(expectedGeneration === undefined ? {} : { expectedGeneration }) }, 'session:A', 'chat-A', async () => true);

  it('shows a generation only for a poll carrying the worker instance the app minted', () => {
    const { broker } = setup();
    cosClient(broker, WORKER_A);
    expect(bindingOf(broker)).toEqual({ verified: true, generation: expect.stringMatching(/^[a-f\d-]{36}$/i) });
  });
  it('does not verify a companion that only reports host cos, and does not let one take over the built-in browser id', () => {
    const { broker, epoch } = setup();
    cosClient(broker, WORKER_A);
    const generation = bindingOf(broker)!.generation;
    broker.poll(other, 'Edge', true, 'cos');
    expect(bindingOf(broker, other)).toEqual({ verified: false });
    expect(bindingOf(broker, other)).not.toHaveProperty('generation');
    // Another companion reporting the verified browser's id, without the app's instance proof: it gets nothing and
    // changes nothing (name, host, binding), and it does not keep a dead worker looking alive either.
    expect(broker.poll(browser, 'Impostor', true, 'cos')).toEqual({ epoch, requests: [], unproven: true });
    expect(broker.browsers().find(entry => entry.id === browser)).toMatchObject({ name: 'Built-in', host: 'cos', binding: { verified: true, generation } });
  });
  it('keeps one generation while the same worker keeps polling, and mints a new one for a replacement', () => {
    const { broker } = setup();
    cosClient(broker, WORKER_A);
    const first = bindingOf(broker)!.generation;
    cosClient(broker, WORKER_A);
    expect(bindingOf(broker)!.generation).toBe(first);
    cosClient(broker, WORKER_B);
    expect(bindingOf(broker)!.generation).not.toBe(first);
  });
  it('mints a new generation after the browser disconnected and after the broker was reset', () => {
    vi.useFakeTimers();
    const { broker } = setup();
    cosClient(broker, WORKER_A);
    const first = bindingOf(broker)!.generation;
    vi.advanceTimersByTime(80_000);
    cosClient(broker, WORKER_A);
    const second = bindingOf(broker)!.generation;
    expect(second).not.toBe(first);
    broker.reset();
    cosClient(broker, WORKER_A);
    expect(bindingOf(broker)!.generation).not.toBe(second);
  });
  it('refuses a call naming a stale generation without dispatching it', async () => {
    const { broker, wake } = setup();
    cosClient(broker, WORKER_A);
    const stale = bindingOf(broker)!.generation!;
    cosClient(broker, WORKER_B);
    expect(await dispatch(broker, stale)).toMatchObject({ error: expect.stringContaining('BROWSER_BINDING_STALE') });
    expect(wake).not.toHaveBeenCalled();
    expect(broker.poll(browser, 'Built-in', true, 'cos', WORKER_B).requests).toEqual([]);
  });
  it('refuses a call naming a generation for an unverified browser', async () => {
    const { broker, wake } = setup();
    expect(await dispatch(broker, 'made-up-generation')).toMatchObject({ error: expect.stringContaining('BROWSER_BINDING_STALE') });
    expect(wake).not.toHaveBeenCalled();
  });
  it('refuses at the claim when the generation went stale after queueing, and runs nothing', async () => {
    const { broker, epoch } = setup();
    cosClient(broker, WORKER_A);
    const generation = bindingOf(broker)!.generation!;
    const work = dispatch(broker, generation);
    const [request] = cosClient(broker, WORKER_A).requests;
    expect(request).toBeDefined();
    cosClient(broker, WORKER_B);
    expect(await broker.claim(browser, request!, epoch)).toBeNull();
    expect(await work).toMatchObject({ error: expect.stringContaining('BROWSER_BINDING_STALE') });
  });
  it('keeps an outcome unknown when the host is replaced after dispatch, and never accepts or replays the late result', async () => {
    const { broker, epoch } = setup();
    cosClient(broker, WORKER_A);
    const generation = bindingOf(broker)!.generation!;
    const work = dispatch(broker, generation);
    const [request] = cosClient(broker, WORKER_A).requests;
    expect(await broker.claim(browser, request!, epoch)).not.toBeNull();
    const replacement = cosClient(broker, WORKER_B);
    expect(replacement.requests).toEqual([]);
    expect(broker.result(browser, request!, epoch, { value: 'late success from the old host' })).toBe(false);
    expect(await work).toMatchObject({ error: expect.stringContaining('BROWSER_RESULT_UNCONFIRMED') });
    expect(cosClient(broker, WORKER_B).requests).toEqual([]);
  });
  it('accepts the result of a call whose generation is still current', async () => {
    const { broker, epoch } = setup();
    cosClient(broker, WORKER_A);
    const generation = bindingOf(broker)!.generation!;
    const work = dispatch(broker, generation);
    const [request] = cosClient(broker, WORKER_A).requests;
    await broker.claim(browser, request!, epoch);
    expect(broker.result(browser, request!, epoch, { value: { ok: true } })).toBe(true);
    expect(await work).toEqual({ value: { ok: true } });
  });
  it('behaves as before for a call that names no generation, verified or not, even across a replacement', async () => {
    const { broker, epoch } = setup();
    cosClient(broker, WORKER_A);
    cosClient(broker, WORKER_B);
    const work = dispatch(broker);
    const [request] = cosClient(broker, WORKER_B).requests;
    expect(await broker.claim(browser, request!, epoch)).toMatchObject({ args: { tabId: 1 } });
    expect(broker.result(browser, request!, epoch, { value: 'fine' })).toBe(true);
    expect(await work).toEqual({ value: 'fine' });
    const plain = setup();
    const unverified = dispatch(plain.broker);
    const [plainRequest] = plain.broker.poll(browser, 'Test Chrome', true).requests;
    expect(await plain.broker.claim(browser, plainRequest!, plain.epoch)).not.toBeNull();
    plain.broker.result(browser, plainRequest!, plain.epoch, { value: 'fine' });
    expect(await unverified).toEqual({ value: 'fine' });
  });
  it('names the binding of the host that claimed a tab list, not the one that was connected when it queued', async () => {
    const { broker, epoch } = setup();
    cosClient(broker, WORKER_A);
    const work = broker.execute('browser_tabs', { action: 'list', browserId: browser }, 'session:A', 'chat-A', async () => true);
    const [request] = cosClient(broker, WORKER_A).requests;
    cosClient(broker, WORKER_B);
    const replacement = bindingOf(broker)!;
    const command = await broker.claim(browser, request!, epoch);
    expect(command).not.toBeNull();
    // Another replacement after the claim must not rewrite who answered.
    cosClient(broker, 'worker-instance-c');
    expect(broker.result(browser, request!, epoch, { value: { browserId: browser, tabs: [], total: 0 } })).toBe(true);
    expect(await work).toMatchObject({ value: { browser: { id: browser, binding: replacement } } });
  });
  it('names the host that began the claim when a replacement lands during the permission wait', async () => {
    const { broker, epoch } = setup();
    cosClient(broker, WORKER_A);
    const first = bindingOf(broker)!;
    let release!: (value: boolean) => void;
    const gate = new Promise<boolean>(resolve => { release = resolve; });
    const work = broker.execute('browser_tabs', { action: 'list', browserId: browser }, 'session:A', 'chat-A', () => gate);
    const [request] = cosClient(broker, WORKER_A).requests;
    const claiming = broker.claim(browser, request!, epoch);
    cosClient(broker, WORKER_B);
    expect(bindingOf(broker)).not.toEqual(first);
    release(true);
    expect(await claiming).not.toBeNull();
    expect(broker.result(browser, request!, epoch, { value: { browserId: browser, tabs: [], total: 0 } })).toBe(true);
    expect(await work).toMatchObject({ value: { browser: { id: browser, binding: first } } });
  });
  it('drops a claim whose request expired during the permission wait, and refuses its late result', async () => {
    vi.useFakeTimers();
    const { broker, epoch } = setup();
    cosClient(broker, WORKER_A);
    let release!: (value: boolean) => void;
    const gate = new Promise<boolean>(resolve => { release = resolve; });
    const work = broker.execute('browser_tabs', { action: 'list', browserId: browser }, 'session:A', 'chat-A', () => gate);
    const [request] = cosClient(broker, WORKER_A).requests;
    const claiming = broker.claim(browser, request!, epoch);
    await vi.advanceTimersByTimeAsync(25_000);
    release(true);
    expect(await claiming).toBeNull();
    expect(await work).toMatchObject({ error: expect.stringContaining('BROWSER_NOT_DISPATCHED') });
    expect(broker.result(browser, request!, epoch, { value: { browserId: browser, tabs: [], total: 0 } })).toBe(false);
  });
  it('does not let a rejected poll keep a dead verified worker listed as present', () => {
    vi.useFakeTimers();
    const { broker } = setup();
    cosClient(broker, WORKER_A);
    vi.advanceTimersByTime(74_000);
    broker.poll(browser, 'Impostor', true, 'cos');
    vi.advanceTimersByTime(2_000);
    expect(broker.browsers().find(entry => entry.id === browser)).toBeUndefined();
  });
  it('never forwards the expected generation to the extension', async () => {
    const { broker, epoch } = setup();
    cosClient(broker, WORKER_A);
    const work = dispatch(broker, bindingOf(broker)!.generation!);
    const [request] = cosClient(broker, WORKER_A).requests;
    const command = await broker.claim(browser, request!, epoch);
    expect(command!.args).not.toHaveProperty('expectedGeneration');
    broker.result(browser, request!, epoch, { value: 1 });
    await work;
  });
});
