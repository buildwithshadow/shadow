import { BaseError } from 'viem';
import { useState } from 'react';
import { MemoryRouter, Routes, Route, Link } from 'react-router-dom';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { PublicPurchase } from '../src/PublicPurchase';
import { PUBLIC_MAINNET } from '../src/publicMainnet';
import { recoverySession } from '../src/purchaseRecoverySession.mjs';
import type { RecoveryResult } from '../src/purchaseRecovery.mjs';
const h = vi.hoisted(() => ({ engines: new Map<string, any>(), settled: vi.fn(), guarded: vi.fn() }));
vi.mock('../src/selfServicePurchase.mjs', () => ({
  createSelfServicePurchase: ({config}: any) => h.engines.get(config.account),
  createGuardedMainnetPurchase: ({config}: any) => { h.guarded(config); return h.engines.get(config.account); },
  createSettledMainnetPurchase: ({config}: any) => { h.settled(config); return h.engines.get(config.account); },
}));
const account = '0x1111111111111111111111111111111111111111';
const deployment: any = {chainId:5042002,address:'0x3333333333333333333333333333333333333333',runtimeHash:`0x${'44'.repeat(32)}`};
const service: any = {name:'Wallet report',provider:'0x2222222222222222222222222222222222222222',endpoint:'https://example.com/report',providerUrl:'https://example.com/provider',principal:'50000',sourcePayment:'unused'};
const openTerms = { stateName: 'OPEN', sponsorAllowed: true, spendsPaused: false, principalOutstanding: 0n,
  lineSpendCap: 100000n, cumulativePrincipalPaid: 50000n, availableReserve: 50000n,
  day: 1n, spentToday: 0n, dailySpendCap: 50000n, observedTimestamp: 86401n, expiry: 400000n };
let counter = 0;
function fixture(status=2n) {
  const digest = `0x${(++counter).toString(16).padStart(64,'0')}`;
  let saved: any = {stage:'submitted',requestId:`report:${counter}`,txHash:null,intent:{digest,typedData:{message:{lineId:`0x${'55'.repeat(32)}`,agent:account,sponsor:account,provider:service.provider,principal:'50000',maximumTotalDebt:'50000',dueAt:'2000000000',signatureExpiry:'2000000000'}}}};
  const delivered = () => {saved={...saved,stage:'delivered'};return {record:saved,status:'delivered' as const,bytes:new TextEncoder().encode(`original report ${counter}`)};};
  const archived: any[] = [];
  const engine={load:()=>saved,recover:vi.fn<()=>Promise<RecoveryResult>>(async()=>delivered()),prepare:vi.fn(),submit:vi.fn(),
    archive:vi.fn(async()=>{archived.push(saved);saved=null;}),listArchived:()=>archived,
    recoverArchived:vi.fn(async(digest:string)=>({record:archived.find(item=>item.intent.digest===digest),status:'delivered',bytes:new TextEncoder().encode('retained report')}))};
  h.engines.set(account,engine);
  const client: any = {getBlock:vi.fn(async()=>({number:123n,timestamp:2000000000n})),readContract:vi.fn(async({functionName}:any)=>functionName==='getLine'?{state:1n}:status)};
  return {engine,client,digest,delivered,archived,replaceSaved:(record:any)=>{saved=record;}};
}
function Host({client, wallet = account, loadedLine = null, lineId = '', onDeliveryChecked, profile = deployment, lineSelectionManaged = false, canShareLine = false, lineLoading = false, otherReleasePending = false}: {lineLoading?: boolean; otherReleasePending?: boolean; wallet?: `0x${string}`; lineSelectionManaged?: boolean; canShareLine?: boolean; profile?:any; client:any; loadedLine?:any; lineId?:string; onDeliveryChecked?:(check:any)=>void}) {
  const [busy,setBusy]=useState('');
  return <MemoryRouter initialEntries={['/start/purchase']}>
    <Link to="/other">Leave funding</Link><Link to="/start/purchase">Return to purchase</Link>
    <Routes><Route path="/other" element={<p>Other page</p>}/><Route path="/start/purchase" element={<PublicPurchase
      account={wallet} correctNetwork deployment={profile} service={service} client={client} busy={busy} setBusy={setBusy}
      lineSelectionManaged={lineSelectionManaged} canShareLine={canShareLine} lineLoading={lineLoading} otherReleasePending={otherReleasePending} fundingPending={false} lineId={lineId} loadedLine={loadedLine} onLineIdChange={()=>{}} onPurchaseChanged={async()=>{}} onDeliveryChecked={onDeliveryChecked}/>}/></Routes>
  </MemoryRouter>;
}
beforeEach(()=>{
  h.engines.clear(); window.localStorage.clear();
  Object.defineProperty(window,'ethereum',{configurable:true,value:{request:vi.fn()}});
  vi.spyOn(document,'visibilityState','get').mockReturnValue('visible');
  HTMLDialogElement.prototype.close=function(){this.removeAttribute('open');};
  HTMLDialogElement.prototype.showModal=function(){this.setAttribute('open','');};
});
afterEach(()=>{cleanup();vi.useRealTimers();vi.restoreAllMocks();});
test('a delivered report remains visible after ten complete route unmounts without another recovery or payment',async()=>{
  const f=fixture(),text=`original report ${counter}`;render(<Host client={f.client}/>);
  await screen.findByText(text);expect(f.engine.recover).toHaveBeenCalledTimes(1);
  for(let i=0;i<10;i++){
    fireEvent.click(screen.getByText('Leave funding'));fireEvent.click(screen.getByText('Return to purchase'));
    await screen.findByText(text);
  }
  expect(f.engine.recover).toHaveBeenCalledTimes(1);expect(f.engine.submit).not.toHaveBeenCalled();
});
test('the new component receives a terminal response from the old unmounted read',async()=>{
  const f=fixture(),text=`original report ${counter}`;let settle!: (value:any)=>void;
  f.engine.recover.mockImplementation(()=>new Promise(resolve=>{settle=resolve;}));
  render(<Host client={f.client}/>);await waitFor(()=>expect(f.engine.recover).toHaveBeenCalledTimes(1));
  fireEvent.click(screen.getByText('Leave funding'));fireEvent.click(screen.getByText('Return to purchase'));
  expect(f.engine.recover).toHaveBeenCalledTimes(1);
  await act(async()=>{settle(f.delivered());});await screen.findByText(text);
  expect(f.engine.recover).toHaveBeenCalledTimes(1);expect(f.engine.submit).not.toHaveBeenCalled();
});
test('invalid evidence stays stopped across route unmounts, and manual recovery retains the repaired result',async()=>{
  const f=fixture(),text=`original report ${counter}`;f.engine.recover.mockRejectedValueOnce(new Error('Invalid signed delivery.'));
  render(<Host client={f.client}/>);await screen.findByText('Invalid signed delivery.');
  fireEvent.click(screen.getByText('Leave funding'));fireEvent.click(screen.getByText('Return to purchase'));
  await screen.findByText(/Automatic checks remain stopped/);expect(f.engine.recover).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole('button',{name:'Check payment & recover result'}));await screen.findByText(text);
  fireEvent.click(screen.getByText('Leave funding'));fireEvent.click(screen.getByText('Return to purchase'));await screen.findByText(text);
  expect(f.engine.recover).toHaveBeenCalledTimes(2);expect(f.engine.submit).not.toHaveBeenCalled();
});
test('hidden initial views start their original recovery when made visible',async()=>{
  vi.spyOn(document,'visibilityState','get').mockReturnValue('hidden');const f=fixture(),text=`original report ${counter}`;
  render(<Host client={f.client}/>);expect(f.engine.recover).not.toHaveBeenCalled();
  vi.spyOn(document,'visibilityState','get').mockReturnValue('visible');fireEvent(document,new Event('visibilitychange'));
  await screen.findByText(text);expect(f.engine.recover).toHaveBeenCalledTimes(1);
});
test('a saved exhausted session cannot be restarted by remounting the component',async()=>{
  const f=fixture(0n),key=`${deployment.chainId}:${deployment.address}:${deployment.runtimeHash}:${account}:${f.digest}`;
  const session=recoverySession(key);session.attempts=6;session.stopped=true;
  render(<Host client={f.client}/>);await screen.findByText(/Automatic checks remain stopped/);
  fireEvent.click(screen.getByText('Leave funding'));fireEvent.click(screen.getByText('Return to purchase'));
  await screen.findByText(/Automatic checks remain stopped/);expect(f.engine.recover).not.toHaveBeenCalled();expect(f.engine.submit).not.toHaveBeenCalled();
});
test('the mounted UI stops after six uncertain reads and navigation cannot replenish that budget',async()=>{
  vi.useFakeTimers();const f=fixture(0n);f.engine.recover.mockImplementation(async()=>({record:f.engine.load(),status:'unconfirmed'}));
  render(<Host client={f.client}/>);
  await act(async()=>{await vi.advanceTimersByTimeAsync(61000);});
  expect(f.engine.recover).toHaveBeenCalledTimes(6);expect(screen.getByText(/Automatic checks have stopped/)).toBeTruthy();
  fireEvent.click(screen.getByText('Leave funding'));fireEvent.click(screen.getByText('Return to purchase'));
  await act(async()=>{await vi.advanceTimersByTimeAsync(61000);});
  expect(f.engine.recover).toHaveBeenCalledTimes(6);expect(f.engine.submit).not.toHaveBeenCalled();
});
test('the mounted UI retrieves the original report after a temporary provider outage',async()=>{
  vi.useFakeTimers();const f=fixture(),text=`original report ${counter}`;
  f.engine.recover.mockRejectedValueOnce(new Error('Provider unavailable (503). Keep the original purchase and retry recovery.'));
  render(<Host client={f.client}/>);await act(async()=>{await vi.advanceTimersByTimeAsync(1);});
  expect(screen.getByText(/Automatic checks are running/)).toBeTruthy();
  await act(async()=>{await vi.advanceTimersByTimeAsync(9999);});
  expect(screen.getByText(text)).toBeTruthy();expect(f.engine.recover).toHaveBeenCalledTimes(2);expect(f.engine.submit).not.toHaveBeenCalled();
});
test.each(['Another Shadow tab is using this wallet.', 'Another tab is using this purchase.'])('temporary cross-tab contention resumes the original report: %s',async(message)=>{
  vi.useFakeTimers();const f=fixture(),text=`original report ${counter}`;f.engine.recover.mockRejectedValueOnce(new Error(message));
  render(<Host client={f.client}/>);await act(async()=>{await vi.advanceTimersByTimeAsync(10000);});
  expect(screen.getByText(text)).toBeTruthy();expect(f.engine.recover).toHaveBeenCalledTimes(2);expect(f.engine.submit).not.toHaveBeenCalled();
});
test('an unreadable verified result ends automatic progress and never starts another payment',async()=>{
  const f=fixture();f.engine.recover.mockImplementation(async()=>({...f.delivered(),bytes:new Uint8Array([255])}));
  render(<Host client={f.client}/>);await screen.findByText('The verified service result is not readable UTF-8 text. Keep the original purchase.');
  await waitFor(()=>expect(screen.queryByText(/Automatic checks are running/)).toBeNull());expect(f.engine.recover).toHaveBeenCalledTimes(1);expect(f.engine.submit).not.toHaveBeenCalled();
});

test('a wrapped RPC outage resumes the original report without a wallet request',async()=>{
  vi.useFakeTimers();const f=fixture(),text=`original report ${counter}`;
  const rpc=new BaseError('RPC read eth_call failed: HTTP request failed. Status: 503',{cause:new BaseError('HTTP request failed.',{details:'Status: 503'})});
  f.engine.recover.mockRejectedValueOnce(new BaseError('Contract function execution failed.',{cause:rpc}));
  render(<Host client={f.client}/>);await act(async()=>{await vi.advanceTimersByTimeAsync(10000);});
  expect(screen.getByText(text)).toBeTruthy();expect(f.engine.recover).toHaveBeenCalledTimes(2);expect(f.engine.submit).not.toHaveBeenCalled();
});
test('archiving retains a reachable report while opening history leaves the active purchase empty',async()=>{
  const f=fixture(),text=`original report ${counter}`;render(<Host client={f.client}/>);await screen.findByText(text);
  fireEvent.click(screen.getByRole('button',{name:'Save report in this browser'}));
  const open=await screen.findByRole('button',{name:/Open report/});expect(screen.queryByText(text)).toBeNull();
  fireEvent.click(open);await screen.findByText('retained report');expect(f.engine.load()).toBeNull();
  expect(f.engine.recoverArchived).toHaveBeenCalledWith(f.digest);expect(f.engine.prepare).not.toHaveBeenCalled();expect(f.engine.submit).not.toHaveBeenCalled();
});
test('an archived read settling after unmount wakes recovery of the new active journal',async()=>{
  const f=fixture(),text=`original report ${counter}`;const older={...f.engine.load(),stage:'delivered',intent:{...f.engine.load().intent,digest:`0x${'77'.repeat(32)}`}};
  f.archived.push(older);let settle!: (value:any)=>void;
  f.engine.recoverArchived.mockImplementation(()=>new Promise(resolve=>{settle=resolve;}));
  render(<Host client={f.client}/>);await screen.findByText(text);fireEvent.click(screen.getByRole('button',{name:/Open report/}));
  await waitFor(()=>expect(f.engine.recoverArchived).toHaveBeenCalledTimes(1));
  fireEvent.click(screen.getByText('Leave funding'));
  const next={...f.engine.load(),stage:'submitted',requestId:'second-purchase',intent:{...f.engine.load().intent,digest:`0x${'88'.repeat(32)}`}};f.replaceSaved(next);
  fireEvent.click(screen.getByText('Return to purchase'));expect(f.engine.recover).toHaveBeenCalledTimes(1);
  await act(async()=>{settle({record:older,status:'delivered',bytes:new TextEncoder().encode('old historical report')});});
  await waitFor(()=>expect(f.engine.recover).toHaveBeenCalledTimes(2));await screen.findByText(text);
  expect(screen.queryByText('old historical report')).toBeNull();expect(f.engine.load().intent.digest).toBe(next.intent.digest);expect(f.engine.submit).not.toHaveBeenCalled();
});

test('a closed line leads with retained reports and cannot prepare another purchase',async()=>{
  const f=fixture();f.delivered();await f.engine.archive();
  const original=f.archived[0];f.archived.push({...original,intent:{...original.intent,digest:`0x${'99'.repeat(32)}`,typedData:{message:{...original.intent.typedData.message,lineId:`0x${'66'.repeat(32)}`}}}});
  render(<Host client={f.client} lineId={`0x${'55'.repeat(32)}`} loadedLine={{lineId:`0x${'55'.repeat(32)}`,stateName:'CLOSED'}}/>);
  expect(screen.getByRole('heading',{name:'Reports from your completed line'})).toBeTruthy();
  expect(screen.getAllByRole('button',{name:/Open report/})).toHaveLength(1);
  expect(screen.queryByRole('button',{name:'Review service purchase'})).toBeNull();
  expect(screen.queryByRole('list',{name:'Purchase steps'})).toBeNull();
  fireEvent.click(screen.getByRole('button',{name:/Open report/}));await screen.findByText('retained report');
  expect(screen.queryByText(/Another operation for this wallet/)).toBeNull();
  expect(f.engine.prepare).not.toHaveBeenCalled();expect(f.engine.submit).not.toHaveBeenCalled();expect(f.engine.load()).toBeNull();
});
test('closed-line presentation never blocks original paid result recovery',async()=>{
  const f=fixture(),text=`original report ${counter}`;
  render(<Host client={f.client} lineId={`0x${'55'.repeat(32)}`} loadedLine={{lineId:`0x${'55'.repeat(32)}`,stateName:'CLOSED'}}/>);
  await screen.findByText(text);expect(screen.getByRole('button',{name:'Save report in this browser'})).toBeTruthy();
  expect(f.engine.recover).toHaveBeenCalledTimes(1);expect(f.engine.submit).not.toHaveBeenCalled();
});
test('a different closed line does not hide this line purchase form',async()=>{
  const f=fixture();f.delivered();await f.engine.archive();
  render(<Host client={f.client} lineId={`0x${'66'.repeat(32)}`} loadedLine={{lineId:`0x${'55'.repeat(32)}`,stateName:'CLOSED'}}/>);
  expect(screen.getByRole('button',{name:'Review service purchase'})).toBeTruthy();
  expect(screen.queryByRole('heading',{name:'Reports from your completed line'})).toBeNull();
});
test('opening history names the receipt read rather than an earlier wallet approval',async()=>{
  const f=fixture();f.delivered();await f.engine.archive();let settle!:(value:any)=>void;
  f.engine.recoverArchived.mockImplementation(()=>new Promise(resolve=>{settle=resolve;}));
  render(<Host client={f.client}/>);fireEvent.click(screen.getByRole('button',{name:/Open report/}));
  expect(screen.getByText('Checking the saved report receipt. No payment is being sent.')).toBeTruthy();
  expect(screen.queryByText(/Another operation for this wallet/)).toBeNull();
  await act(async()=>{settle({record:f.archived[0],status:'delivered',bytes:new TextEncoder().encode('retained report')});});
  await screen.findByText('retained report');expect(f.engine.submit).not.toHaveBeenCalled();
});

test('an unpaid saved intent on a closed line is not offered for signing',async()=>{
  const f=fixture(0n);f.replaceSaved({...f.engine.load(),stage:'prepared'});
  render(<Host client={f.client} lineId={`0x${'55'.repeat(32)}`} loadedLine={{lineId:`0x${'55'.repeat(32)}`,stateName:'CLOSED'}}/>);
  await screen.findByText('This line is closed. Check the original payment or view its saved report; no new purchase can be signed.', {selector:'#purchase-blocker'});
  expect(screen.getByRole('button',{name:'Review saved purchase'}).hasAttribute('disabled')).toBe(true);
  expect(document.querySelector('dialog')?.hasAttribute('open')).toBe(false);expect(f.engine.submit).not.toHaveBeenCalled();
});

test('an unpaid intent stays unsigned while line loading is delayed and after it proves closed',async()=>{
  const f=fixture(0n);f.replaceSaved({...f.engine.load(),stage:'prepared'});let settle!:(value:any)=>void;
  f.client.readContract.mockImplementation(async({functionName}:any)=>functionName==='getLine'?new Promise(resolve=>{settle=resolve;}):0n);
  render(<Host client={f.client}/>);await screen.findByText(/Verify that the funding line is open/,{selector:'#purchase-blocker'});
  expect(screen.getByRole('button',{name:'Review saved purchase'}).hasAttribute('disabled')).toBe(true);
  await act(async()=>{settle({state:4n});});await screen.findByText(/This line is closed/,{selector:'#purchase-blocker'});
  expect(screen.getByRole('button',{name:'Review saved purchase'}).hasAttribute('disabled')).toBe(true);expect(f.engine.submit).not.toHaveBeenCalled();
});
test('failed line lookup cannot enable a saved unpaid intent',async()=>{
  const f=fixture(0n);f.replaceSaved({...f.engine.load(),stage:'accepted'});
  f.client.readContract.mockImplementation(async({functionName}:any)=>{if(functionName==='getLine')throw Error('RPC unavailable');return 0n;});
  render(<Host client={f.client}/>);await screen.findByText('RPC unavailable');
  expect(screen.getByRole('button',{name:'Review saved purchase'}).hasAttribute('disabled')).toBe(true);expect(f.engine.submit).not.toHaveBeenCalled();
});

test('a line closed after review is checked again before requesting a signature',async()=>{
  const f=fixture(0n);f.replaceSaved({...f.engine.load(),stage:'accepted'});
  render(<Host client={f.client}/>);await waitFor(()=>expect(screen.getByRole('button',{name:'Review saved purchase'}).hasAttribute('disabled')).toBe(false));
  fireEvent.click(screen.getByRole('button',{name:'Review saved purchase'}));const submit=await screen.findByRole('button',{name:'Sign & submit in wallet'});
  f.client.readContract.mockImplementation(async({functionName}:any)=>functionName==='getLine'?{state:4n}:0n);
  fireEvent.click(submit);await screen.findByText('Funding line is not open. No signature was requested.');
  expect(f.engine.submit).not.toHaveBeenCalled();expect(document.querySelector('dialog')?.hasAttribute('open')).toBe(false);
});


test('completed receipts download only after engine verification without changing the active purchase',async()=>{
  const f=fixture();f.delivered();await f.engine.archive();
  (f.engine as any).exportArchived=vi.fn(async()=>'{"kind":"shadow.completed-service-receipt"}');
  Object.defineProperty(URL,'createObjectURL',{configurable:true,value:vi.fn(()=> 'blob:verified-report')});
  Object.defineProperty(URL,'revokeObjectURL',{configurable:true,value:vi.fn()});
  const click=vi.spyOn(HTMLAnchorElement.prototype,'click').mockImplementation(()=>{});
  render(<Host client={f.client}/>);
  fireEvent.click(screen.getByRole('button',{name:/Download report receipt/}));
  await screen.findByText('Report receipt downloaded. It includes the report and its signed delivery proof.');
  expect((f.engine as any).exportArchived).toHaveBeenCalledWith(f.digest);
  expect(click).toHaveBeenCalledTimes(1);
  expect(f.engine.load()).toBeNull();expect(f.engine.submit).not.toHaveBeenCalled();
});

test('an imported receipt displays its verified report without preparing or submitting a purchase',async()=>{
  const f=fixture();const original=f.delivered().record;await f.engine.archive();
  (f.engine as any).importCompleted=vi.fn(async()=>({record:original,status:'delivered',bytes:new TextEncoder().encode('imported original report')}));
  const file=new File(['verified receipt'],'report.json',{type:'application/json'});
  Object.defineProperty(file,'text',{value:async()=> 'verified receipt'});
  render(<Host client={f.client}/>);
  fireEvent.change(screen.getByLabelText('Import a completed report receipt'),{target:{files:[file]}});
  await screen.findByText('imported original report');
  expect((f.engine as any).importCompleted).toHaveBeenCalledWith('verified receipt',expect.objectContaining({mayCommit:expect.any(Function)}));
  expect(screen.getByText('Imported report verified and saved in this browser. No payment was sent.')).toBeTruthy();
  expect(f.engine.prepare).not.toHaveBeenCalled();expect(f.engine.submit).not.toHaveBeenCalled();
});

test('an oversized receipt file is rejected before engine verification',async()=>{
  const f=fixture();f.delivered();await f.engine.archive();(f.engine as any).importCompleted=vi.fn();
  const file=new File(['x'.repeat(2_000_001)],'too-large.json');
  render(<Host client={f.client}/>);
  fireEvent.change(screen.getByLabelText('Import a completed report receipt'),{target:{files:[file]}});
  await screen.findByText('Completed receipt is too large. Choose a file smaller than 2 MB.');
  expect((f.engine as any).importCompleted).not.toHaveBeenCalled();expect(f.engine.submit).not.toHaveBeenCalled();
});


test('leaving the route during import cancels its commit permission before the old read settles',async()=>{
  const f=fixture();const original=f.delivered().record;await f.engine.archive();
  let settle!:(value:any)=>void, options:any;
  (f.engine as any).importCompleted=vi.fn((_raw,opts)=>{options=opts;return new Promise(resolve=>{settle=resolve;});});
  const file=new File(['receipt'],'report.json');Object.defineProperty(file,'text',{value:async()=> 'receipt'});
  render(<Host client={f.client}/>);
  fireEvent.change(screen.getByLabelText('Import a completed report receipt'),{target:{files:[file]}});
  await waitFor(()=>expect((f.engine as any).importCompleted).toHaveBeenCalledTimes(1));
  expect(options.mayCommit()).toBe(true);
  fireEvent.click(screen.getByText('Leave funding'));
  expect(options.mayCommit()).toBe(false);
  await act(async()=>{settle({record:original,status:'delivered',bytes:new TextEncoder().encode('canceled import')});});
  expect(screen.queryByText('canceled import')).toBeNull();expect(f.engine.submit).not.toHaveBeenCalled();
});

test('an expired unpaid authorization offers safe clearing and cannot request a new signature', async () => {
  const f = fixture(0n);
  f.replaceSaved({...f.engine.load(), stage:'prepared', intent:{...f.engine.load().intent, typedData:{message:{...f.engine.load().intent.typedData.message, signatureExpiry:'1'}}}});
  render(<Host client={f.client}/>);
  await screen.findByText('Authorization expired, payment check required');
  expect(screen.getByRole('button', {name:'Review saved purchase'}).hasAttribute('disabled')).toBe(true);
  fireEvent.click(screen.getByRole('button', {name:'Check and clear expired authorization'}));
  await screen.findByText('The original purchase was confirmed unpaid or refused and cleared. You can review a new purchase when the line permits it.');
  expect(f.engine.archive).toHaveBeenCalledTimes(1);
  expect(f.engine.prepare).not.toHaveBeenCalled();
  expect(f.engine.submit).not.toHaveBeenCalled();
});

test('expiry alone cannot clear a payment when the finalized archive check fails', async () => {
  const f = fixture(0n);
  f.replaceSaved({...f.engine.load(),stage:'prepared',intent:{...f.engine.load().intent,typedData:{message:{...f.engine.load().intent.typedData.message,signatureExpiry:'1'}}}});
  f.engine.archive.mockRejectedValue(new Error('Only a confirmed refusal, expired unpaid intent or delivered purchase can be archived.'));
  render(<Host client={f.client}/>);
  await screen.findByText('Authorization expired, payment check required');
  fireEvent.click(screen.getByRole('button',{name:'Check and clear expired authorization'}));
  await screen.findByText('Only a confirmed refusal, expired unpaid intent or delivered purchase can be archived.');
  expect(screen.queryByText('The original purchase was confirmed unpaid or refused and cleared. You can review a new purchase when the line permits it.')).toBeNull();
  expect(f.engine.load()).not.toBeNull();
  expect(f.engine.submit).not.toHaveBeenCalled();
});


test('a fast device clock cannot expire an authorization whose confirmed chain time is still valid', async()=>{
  vi.spyOn(Date,'now').mockReturnValue(3000000000000);
  const f=fixture(0n);f.replaceSaved({...f.engine.load(),stage:'prepared'});
  render(<Host client={f.client}/>);
  await screen.findByText('Ready for wallet review');
  await waitFor(()=>expect(screen.getByRole('button',{name:'Review saved purchase'}).hasAttribute('disabled')).toBe(false));
  expect(screen.queryByText('Authorization expired, payment check required')).toBeNull();
  expect(f.client.readContract.mock.calls.some(([args]:any)=>args.functionName==='receiptStatus' && args.blockNumber===123n)).toBe(true);
});

test('only a chain timestamp strictly after signature expiry enables clearing',async()=>{
  const f=fixture(0n);f.replaceSaved({...f.engine.load(),stage:'prepared'});
  f.client.getBlock.mockResolvedValue({number:123n,timestamp:2000000000n});
  render(<Host client={f.client}/>);
  await screen.findByText('Ready for wallet review');
  expect(screen.queryByRole('button',{name:'Check and clear expired authorization'})).toBeNull();
  expect(f.engine.archive).not.toHaveBeenCalled();
});


test('manual unconfirmed recovery preserves expiry and never reopens wallet review',async()=>{
  const f=fixture(0n);
  f.replaceSaved({...f.engine.load(),stage:'prepared',intent:{...f.engine.load().intent,typedData:{message:{...f.engine.load().intent.typedData.message,signatureExpiry:'1'}}}});
  f.engine.recover.mockImplementation(async()=>({record:f.engine.load(),status:'unconfirmed'}));
  render(<Host client={f.client}/>);
  await screen.findByText('Authorization expired, payment check required');
  fireEvent.click(screen.getByRole('button',{name:'Check payment & recover result'}));
  await waitFor(()=>expect(f.engine.recover).toHaveBeenCalledTimes(1));
  await screen.findByText('No confirmed payment found yet. Finish any wallet prompt, then check again. This does not resend a transaction.');
  expect(screen.getByText('Authorization expired, payment check required')).toBeTruthy();
  expect(screen.getByRole('button',{name:'Review saved purchase'}).hasAttribute('disabled')).toBe(true);
  expect(f.engine.submit).not.toHaveBeenCalled();
});

test('a failed recovery status refresh also preserves the finalized expiry guard',async()=>{
  const f=fixture(0n);
  f.replaceSaved({...f.engine.load(),stage:'accepted',intent:{...f.engine.load().intent,typedData:{message:{...f.engine.load().intent.typedData.message,signatureExpiry:'1'}}}});
  f.engine.recover.mockRejectedValue(new Error('Provider unavailable'));
  render(<Host client={f.client}/>);
  await screen.findByText('Authorization expired, payment check required');
  fireEvent.click(screen.getByRole('button',{name:'Check payment & recover result'}));
  await screen.findByText('Provider unavailable');
  await waitFor(()=>expect(screen.getByRole('button',{name:'Review saved purchase'}).hasAttribute('disabled')).toBe(true));
  expect(screen.getByText('Authorization expired, payment check required')).toBeTruthy();
  expect(f.engine.submit).not.toHaveBeenCalled();
});


test('a failed second import cannot retain the previous report or its success message',async()=>{
  const f=fixture();const original=f.delivered().record;await f.engine.archive();
  (f.engine as any).importCompleted=vi.fn().mockResolvedValueOnce({record:original,status:'delivered',bytes:new TextEncoder().encode('first imported report')}).mockRejectedValueOnce(new Error('Provider receipt signature is invalid.'));
  const file=new File(['receipt'],'report.json');Object.defineProperty(file,'text',{value:async()=> 'receipt'});
  render(<Host client={f.client}/>);
  fireEvent.change(screen.getByLabelText('Import a completed report receipt'),{target:{files:[file]}});
  await screen.findByText('first imported report');
  expect(screen.getByText('Imported report verified and saved in this browser. No payment was sent.')).toBeTruthy();
  fireEvent.change(screen.getByLabelText('Import a completed report receipt'),{target:{files:[file]}});
  await screen.findByText('Provider receipt signature is invalid.');
  expect(screen.queryByText('first imported report')).toBeNull();
  expect(screen.queryByText('Imported report verified and saved in this browser. No payment was sent.')).toBeNull();
  expect(f.engine.submit).not.toHaveBeenCalled();expect(f.engine.load()).toBeNull();
});

test('cycle delivery evidence is published only after the original report is recovered and readable',async()=>{
  const f=fixture(),checked=vi.fn();render(<Host client={f.client} onDeliveryChecked={checked}/>);
  await screen.findByText(`original report ${counter}`);
  expect(checked).toHaveBeenCalledWith(expect.objectContaining({chainId:5042002,contract:deployment.address,digest:f.digest,principal:'50000'}));
  expect(checked.mock.calls[0][0]).not.toHaveProperty('signature');
  expect(f.engine.submit).not.toHaveBeenCalled();
});
test('failed report recovery cannot publish delivery into the cycle tracker',async()=>{
  const f=fixture(),checked=vi.fn();f.engine.recover.mockRejectedValue(new Error('Provider receipt signature is invalid.'));
  render(<Host client={f.client} onDeliveryChecked={checked}/>);
  await screen.findByText('Provider receipt signature is invalid.');
  expect(checked).not.toHaveBeenCalled();expect(f.engine.submit).not.toHaveBeenCalled();
});

test('settled and earlier mainnet receipt recovery use their matching purchase engines', async () => {
  const f = fixture();
  h.settled.mockClear(); h.guarded.mockClear();
  const view = render(<Host client={f.client} profile={{...deployment, chainId:5042, drawBoundRepayment:true, accountingModel:'settled-v1'}}/>);
  await screen.findByText(`original report ${counter}`);
  expect(h.settled).toHaveBeenCalledTimes(1);
  expect(h.guarded).not.toHaveBeenCalled();
  view.unmount();
  render(<Host client={f.client} profile={{...deployment, chainId:5042, drawBoundRepayment:true}}/>);
  await screen.findByText(`original report ${counter}`);
  expect(h.guarded).toHaveBeenCalledTimes(1);
  expect(f.engine.submit).not.toHaveBeenCalled();
});


test('workspace owns line selection while purchase review waits for a selected line', async () => {
  const f = fixture();
  f.replaceSaved(null);
  render(<Host client={f.client} lineSelectionManaged />);
  expect(screen.queryByLabelText('Funding line ID')).toBeNull();
  expect(screen.getByText('Choose a funding line above')).toBeTruthy();
  const review = screen.getByRole('button', { name: 'Review service purchase' }) as HTMLButtonElement;
  expect(review.disabled).toBe(true);
  fireEvent.click(review);
  expect(f.engine.prepare).not.toHaveBeenCalled();
});

test('switching from the agent to a separate sponsor closes review and preserves the agent purchase', async () => {
  const f = fixture(0n);
  const sponsor = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const saved = f.engine.load();
  saved.intent.typedData.message.sponsor = sponsor;
  f.replaceSaved({ ...saved, stage: 'prepared' });
  const sponsorEngine = { load: () => null, listArchived: () => [], prepare: vi.fn() };
  h.engines.set(sponsor, sponsorEngine);
  const line = { ...openTerms, lineId: saved.intent.typedData.message.lineId, agent: account };
  const host = (wallet: typeof account | typeof sponsor) => <Host client={f.client} profile={PUBLIC_MAINNET} wallet={wallet}
    lineSelectionManaged canShareLine={wallet === sponsor} lineId={line.lineId} loadedLine={line}/>;
  const view = render(host(account));
  const savedReview = await screen.findByRole('button', { name: 'Review saved purchase' });
  await waitFor(() => expect(savedReview.hasAttribute('disabled')).toBe(false));
  fireEvent.click(savedReview);
  await screen.findByRole('alertdialog');
  view.rerender(host(sponsor));
  const review = await screen.findByRole('button', { name: 'Review service purchase' });
  expect(screen.queryByRole('alertdialog')).toBeNull();
  expect(review.hasAttribute('disabled')).toBe(true);
  const hint = document.getElementById(review.getAttribute('aria-describedby')!);
  expect(hint?.textContent).toContain('agent wallet');
  expect(hint?.textContent).toContain(account);
  expect(hint?.textContent).toContain('Funding line overview');
  expect(hint?.textContent).toContain('Send this link to your agent');
  fireEvent.submit(review.closest('form')!);
  expect(sponsorEngine.prepare).not.toHaveBeenCalled();
  view.rerender(host(account));
  await screen.findByText(f.digest);
  await waitFor(() => expect(screen.getByRole('button', { name: 'Review saved purchase' }).hasAttribute('disabled')).toBe(false));
  expect(screen.queryByRole('alertdialog')).toBeNull();
  expect(f.engine.prepare).not.toHaveBeenCalled();
  expect(f.engine.submit).not.toHaveBeenCalled();
});

test('a different agent on the selected line does not block recovery of an earlier paid purchase', async () => {
  const f = fixture();
  const line = { ...openTerms, lineId: `0x${'66'.repeat(32)}`, agent: '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' };
  render(<Host client={f.client} lineSelectionManaged profile={PUBLIC_MAINNET} lineId={line.lineId} loadedLine={line}/>);
  await screen.findByText(`original report ${counter}`);
  expect(screen.getByRole('button', { name: 'Save report in this browser' }).hasAttribute('disabled')).toBe(false);
  expect(f.engine.recover).toHaveBeenCalledTimes(1);
  expect(f.engine.submit).not.toHaveBeenCalled();
});

test('only the matching loaded line can require a different agent wallet', () => {
  const f = fixture(0n);
  f.replaceSaved(null);
  const line = { ...openTerms, lineId: `0x${'ab'.repeat(32)}`, agent: '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' };
  const host = (lineId: string, agent = line.agent) => <Host client={f.client} profile={PUBLIC_MAINNET} lineSelectionManaged
    lineId={lineId} loadedLine={{...line, agent}}/>;
  const view = render(host(` 0x${'AB'.repeat(32)} `));
  const review = screen.getByRole('button', { name: 'Review service purchase' });
  expect(review.hasAttribute('disabled')).toBe(true);
  expect(document.getElementById(review.getAttribute('aria-describedby')!)?.textContent).not.toContain('link');
  view.rerender(host(`0x${'cd'.repeat(32)}`));
  expect(review.hasAttribute('disabled')).toBe(false);
  view.rerender(host(line.lineId, account));
  expect(review.hasAttribute('disabled')).toBe(false);
  expect(review.hasAttribute('aria-describedby')).toBe(false);
});

test('a pending provider check cannot continue after leaving and returning to the purchase', async () => {
  const f = fixture(0n);
  f.replaceSaved({ ...f.engine.load(), stage: 'prepared' });
  let finish!: () => void;
  f.engine.submit.mockImplementation(() => new Promise<void>(resolve => { finish = resolve; }));
  const profile = { ...deployment, chainId: 5042, drawBoundRepayment: true, accountingModel: 'settled-v1' };
  render(<Host client={f.client} profile={profile} />);
  const review = await screen.findByRole('button', { name: 'Review saved purchase' });
  await waitFor(() => expect(review.hasAttribute('disabled')).toBe(false));
  fireEvent.click(review);
  fireEvent.click(await screen.findByRole('button', { name: 'Sign & submit in wallet' }));
  await waitFor(() => expect(f.engine.submit).toHaveBeenCalledTimes(1));
  const [digest, options] = f.engine.submit.mock.calls[0];
  expect(digest).toBe(f.digest);
  expect(options.isCurrent()).toBe(true);
  fireEvent.click(screen.getByText('Leave funding'));
  fireEvent.click(screen.getByText('Return to purchase'));
  expect(options.isCurrent()).toBe(false);
  await act(async () => { finish(); });
  expect(f.engine.submit).toHaveBeenCalledTimes(1);
  expect(f.engine.prepare).not.toHaveBeenCalled();
});

test('provider timeout returns keyboard focus to the error beside the original purchase action', async () => {
  const f = fixture(0n);
  f.replaceSaved({ ...f.engine.load(), stage: 'prepared' });
  f.engine.submit.mockRejectedValueOnce(new Error('The provider is still temporarily unavailable.'));
  render(<Host client={f.client} />);
  const review = await screen.findByRole('button', { name: 'Review saved purchase' });
  await waitFor(() => expect(review.hasAttribute('disabled')).toBe(false));
  fireEvent.click(review);
  fireEvent.click(await screen.findByRole('button', { name: 'Sign & submit in wallet' }));
  const alert = await screen.findByRole('alert');
  expect(alert.textContent).toBe('The provider is still temporarily unavailable.');
  // The alert can render before the effect closes the dialog and moves focus.
  await waitFor(() => {
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(document.activeElement).toBe(alert);
    expect(review.hasAttribute('disabled')).toBe(false);
  });
  expect(alert.nextElementSibling?.contains(review)).toBe(true);
  expect(f.engine.submit).toHaveBeenCalledTimes(1);
  expect(f.engine.prepare).not.toHaveBeenCalled();
});

test.each([
  [{ cumulativePrincipalPaid: 100000n }, 'remaining total limit'],
  [{ cumulativePrincipalPaid: 50001n }, 'remaining total limit'],
  [{ availableReserve: 49999n }, 'available reserve'],
  [{ spentToday: 1n }, 'daily limit'],
  [{ spendsPaused: true }, 'restricted'],
  [{ sponsorAllowed: false }, 'restricted'],
  [{ expiry: 86401n }, 'expired'],
  [{ stateName: 'DRAWN', principalOutstanding: 50000n }, 'repay'],
  [{ stateName: 'DEFAULTED' }, 'defaulted'],
] as const)('a line that cannot cover a new service gives a reason before suggesting another wallet: %o', (change, reason) => {
  const f = fixture(0n);
  f.replaceSaved(null);
  const line = { ...openTerms, lineId: '0x' + 'ab'.repeat(32), agent: '0x' + 'aa'.repeat(20), ...change };
  const host = (agent: string) => <Host client={f.client} profile={PUBLIC_MAINNET} lineSelectionManaged
    canShareLine lineId={line.lineId} loadedLine={{ ...line, agent }}/>;
  const view = render(host(line.agent));
  for (const agent of [line.agent, account]) {
    view.rerender(host(agent));
    expect(screen.queryByText(/switch to the agent wallet/i)).toBeNull();
    const review = screen.getByRole('button', { name: 'Review service purchase' });
    expect(review.hasAttribute('disabled')).toBe(true);
    expect(document.getElementById(review.getAttribute('aria-describedby')!)?.textContent?.toLowerCase()).toContain(reason);
    fireEvent.submit(review.closest('form')!);
    expect(f.engine.prepare).not.toHaveBeenCalled();
  }
});

test('the exact remaining budget is usable on a new chain day, with the original line still selected', () => {
  const f = fixture(0n);
  f.replaceSaved(null);
  const line = { ...openTerms, lineId: '0x' + 'ab'.repeat(32), agent: account, spentToday: 50000n };
  const host = (timestamp: bigint) => <Host client={f.client} profile={PUBLIC_MAINNET} lineSelectionManaged
    lineId={line.lineId} loadedLine={{ ...line, observedTimestamp: timestamp }}/>;
  const view = render(host(172799n));
  const review = screen.getByRole('button', { name: 'Review service purchase' });
  expect(review.hasAttribute('disabled')).toBe(true);
  view.rerender(host(172800n));
  expect(review.hasAttribute('disabled')).toBe(false);
  expect(review.hasAttribute('aria-describedby')).toBe(false);
});

test('a depleted line still allows recovery of its saved, paid purchase', async () => {
  const f = fixture();
  const line = { ...openTerms, lineId: f.engine.load().intent.typedData.message.lineId, agent: account, cumulativePrincipalPaid: 100000n };
  render(<Host client={f.client} profile={PUBLIC_MAINNET} lineSelectionManaged lineId={line.lineId} loadedLine={line}/>);
  await screen.findByText('original report ' + counter);
  expect(f.engine.recover).toHaveBeenCalledTimes(1);
  expect(f.engine.submit).not.toHaveBeenCalled();
  expect(screen.getByRole('button', { name: 'Save report in this browser' }).hasAttribute('disabled')).toBe(false);
});

test('an earlier release purchase takes priority over a suggestion to change wallets', () => {
  const f = fixture(0n);
  f.replaceSaved(null);
  const line = { ...openTerms, lineId: '0x' + 'ab'.repeat(32), agent: '0x' + 'aa'.repeat(20) };
  render(<Host client={f.client} profile={PUBLIC_MAINNET} lineSelectionManaged otherReleasePending
    lineId={line.lineId} loadedLine={line}/>);
  expect(screen.queryByText(/switch to the agent wallet/i)).toBeNull();
  expect(screen.getByText(/original release/i)).toBeTruthy();
  const review = screen.getByRole('button', { name: 'Review service purchase' });
  expect(review.hasAttribute('disabled')).toBe(true);
  fireEvent.submit(review.closest('form')!);
  expect(f.engine.prepare).not.toHaveBeenCalled();
});

test('purchase review waits for the first shared line read without interrupting recovery', () => {
  const f = fixture(0n);
  f.replaceSaved(null);
  const lineId = '0x' + 'aa'.repeat(32);
  const view = render(<Host client={f.client} profile={PUBLIC_MAINNET} lineSelectionManaged lineLoading lineId={lineId}/>);
  const review = screen.getByRole('button', {name: 'Review service purchase'});
  expect(review.hasAttribute('disabled')).toBe(true);
  expect(document.getElementById(review.getAttribute('aria-describedby')!)?.textContent).toMatch(/Checking the selected line/);
  fireEvent.submit(review.closest('form')!);
  expect(f.engine.prepare).not.toHaveBeenCalled();
  view.rerender(<Host client={f.client} profile={PUBLIC_MAINNET} lineSelectionManaged lineId={lineId}
    loadedLine={{...openTerms, lineId, agent: account}}/>);
  expect(review.hasAttribute('disabled')).toBe(false);
});
