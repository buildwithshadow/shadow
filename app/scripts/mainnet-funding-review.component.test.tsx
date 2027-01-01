import { MemoryRouter, useLocation, useNavigate } from 'react-router-dom';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
const h = vi.hoisted(() => ({ snapshot: vi.fn(), line: vi.fn(), receipt: vi.fn(), reconcile: vi.fn(), chain: vi.fn(), code: vi.fn(), pending: null as any, kit: null as any }));
vi.mock('../src/candidateFunding', async original => {
  const actual = await original<any>();
  return { ...actual, createCandidateFundingKit: () => h.kit, createSettledPublicMainnetFundingKit: () => h.kit, createPublicMainnetFundingKit: () => h.kit };
});
vi.mock('viem', async original => ({ ...await original<any>(), createPublicClient: () => ({ waitForTransactionReceipt: h.receipt, getChainId: h.chain, getCode: h.code }) }));
vi.mock('../src/PublicPurchase', () => ({ PublicPurchase: ({ loadedLine, onPurchaseChanged }: any) => <><output>Loaded reserve: {loadedLine ? String(loadedLine.availableReserve) : 'none'}</output><button onClick={() => void onPurchaseChanged(lineId, txHash)}>Observe confirmed purchase</button></> }));
vi.mock('../src/CircleAgentHandoff', () => ({ CircleAgentHandoff: () => null }));
vi.mock('../src/FundingCycleTracker', () => ({ LineLifecycle: () => null, useCycleReportChecks: () => ({ reports: [], deliveryChecked: () => {} }) }));
import { CandidateFundingDesk } from '../src/CandidateFundingDesk';
import { CANDIDATE_FUNDING } from '../src/candidateFunding';
import { LEGACY_PUBLIC_MAINNET as legacy } from '../src/legacyPublicMainnet';
import { PUBLIC_MAINNET } from '../src/publicMainnet';
const mainnet = PUBLIC_MAINNET;
const account = '0x1111111111111111111111111111111111111111';
const lineId = `0x${'22'.repeat(32)}`;
const txHash = `0x${'33'.repeat(32)}`;
const service: any = { name: 'Report', provider: account, endpoint: 'https://example.com/report', providerUrl: 'https://example.com', principal: '5000' };
const snapshot = { sponsor: account, sponsorAllowed: true, observedBlock: 101n, balance: 1000000n, allowance: 0n, openingsPaused: false };
const line: any = { lineId, sponsor: account, agent: account, stateName: 'OPEN', state: 1, availableReserve: 100000n, reserveCap: 100000n, recoveryAvailable: 0n, principalOutstanding: 0n, cumulativePrincipalPaid: 0n, lineSpendCap: 5000n, dailySpendCap: 5000n, expiry: 2000000000n, dueAt: 0n, epoch: 1n, sponsorAllowed: true, spendsPaused: true, observedBlock: 101n, observedTimestamp: 1000n };
function Path() { const loc=useLocation(), go=useNavigate(); return <><output data-testid="path">{loc.pathname}{loc.search}</output><button onClick={()=>go(-1)}>Browser Back</button></>; }
function mount(path = `/mainnet?deployment=settled&agent=${account}`) { render(<MemoryRouter initialEntries={[path]}><Path/><CandidateFundingDesk deployment={mainnet} service={service} mainnetRelease="settled"/></MemoryRouter>); }
beforeEach(() => {
  h.snapshot.mockReset(); h.line.mockReset(); h.reconcile.mockReset(); h.receipt.mockReset();
  h.chain.mockReset(); h.code.mockReset();
  h.receipt.mockResolvedValue({ status: 'success', blockNumber: 101n });
  h.pending = null;
  h.kit = { createCandidateJournal: () => ({ load: () => h.pending, clear: () => { h.pending = null; } }), readCandidateSnapshot: h.snapshot, readCandidateLine: h.line, reconcileCandidatePending: h.reconcile };
  h.snapshot.mockResolvedValue(snapshot); h.line.mockResolvedValue(line);
  h.reconcile.mockResolvedValue({ status: 'confirmed', txHash, lineId, confirmedBlock: 101n, message: 'Line opening confirmed.' });
  Object.defineProperty(window, 'ethereum', { configurable: true, value: { request: vi.fn(async ({ method }) => method === 'eth_accounts' ? [account] : '0x13b2') } });
  Object.defineProperty(navigator, 'locks', { configurable: true, value: { request: async (_: unknown, __: unknown, run: any) => run({}) } });
  Element.prototype.scrollIntoView = vi.fn();
  HTMLDialogElement.prototype.showModal = function () { this.setAttribute('open', ''); };
  HTMLDialogElement.prototype.close = function () { this.removeAttribute('open'); };
  window.localStorage.clear(); window.sessionStorage.clear();
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

test.each(['open', 'repay'])('the %s allowance distinguishes the USDC token from the Shadow spender', async nextAction => {
  const repay = nextAction === 'repay';
  const approval = {
    kind: 'approve', account, nextAction, to: mainnet.usdc, amount: 5000n, lineId: null,
    approvalReview: { spender: mainnet.address, repaymentLineId: repay ? lineId : undefined },
  };
  if (repay) {
    h.kit.prepareCandidateRepay = vi.fn().mockResolvedValue(approval);
    h.line.mockResolvedValue({ ...line, state: 2, stateName: 'DRAWN', principalOutstanding: 5000n, availableReserve: 95000n });
    mount(`/mainnet?deployment=settled&line=${lineId}`);
    fireEvent.click(await screen.findByRole('button', { name: 'Review full repayment' }));
  } else {
    h.kit.prepareCandidateOpen = vi.fn().mockResolvedValue(approval);
    mount(`/mainnet?deployment=settled&step=review&agent=${account}`);
    await screen.findByText('1 USDC available');
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(screen.getByRole('button', { name: 'Review funding transaction' }));
  }
  const review = within(await screen.findByRole('alertdialog', { name: 'Approve this USDC amount' }));
  expect(review.getByText('USDC token contract').nextElementSibling?.textContent).toBe(mainnet.usdc);
  expect(review.getByText('Shadow spender').nextElementSibling?.textContent).toBe(mainnet.address);
  expect(review.queryByText('Provider')).toBeNull();
  expect(review.queryByText('Repayment line ID')?.nextElementSibling?.textContent).toBe(repay ? lineId : undefined);
  expect(review.getByText(repay ? /Step 2 repays this line/ : /Step 2 deposits the reserve/)).toBeTruthy();
  if (repay) expect(review.getByText(/allowance applies across lines/)).toBeTruthy();
  expect((window.ethereum!.request as any).mock.calls.every(([r]:any)=>['eth_accounts','eth_chainId'].includes(r.method))).toBe(true);
});

test('funding review keeps the provider and line details when the allowance is sufficient', async () => {
  h.kit.prepareCandidateOpen = vi.fn().mockResolvedValue({ kind: 'open', account, to: mainnet.address, amount: 5000n, lineId });
  mount(`/mainnet?deployment=settled&step=review&agent=${account}`);
  await screen.findByText('1 USDC available');
  fireEvent.click(screen.getByRole('checkbox'));
  fireEvent.click(screen.getByRole('button', { name: 'Review funding transaction' }));
  const review = within(await screen.findByRole('alertdialog', { name: 'Open this funding line' }));
  expect(review.getByText('Provider').nextElementSibling?.textContent).toBe(service.provider);
  expect(review.getByText('Line ID').nextElementSibling?.textContent).toBe(lineId);
  expect(review.queryByText('Shadow spender')).toBeNull();
});

test('budget review is navigation only and browser Back preserves edits',async()=>{
  mount();
  await waitFor(()=>expect((screen.getByRole('button',{name:'Review funding plan'}) as HTMLButtonElement).disabled).toBe(false));
  fireEvent.change(screen.getByLabelText('Agent wallet address'),{target:{value:account}});
  fireEvent.change(screen.getByLabelText('USDC to set aside'),{target:{value:'0.01'}});
  fireEvent.click(screen.getByRole('button',{name:'Review funding plan'}));
  await screen.findByRole('heading',{name:'Review your funding plan'});
  expect(screen.getByTestId('path').textContent).toContain('deployment=settled');
  expect(screen.getByTestId('path').textContent).toContain('step=review');
  expect((screen.getByRole('button',{name:'Review funding transaction'}) as HTMLButtonElement).disabled).toBe(true);
  expect((window.ethereum!.request as any).mock.calls.every(([r]:any)=>['eth_accounts','eth_chainId'].includes(r.method))).toBe(true);
  fireEvent.click(screen.getByRole('button',{name:'Browser Back'}));
  await screen.findByLabelText('USDC to set aside');
  expect((screen.getByLabelText('USDC to set aside') as HTMLInputElement).value).toBe('0.01');
});
test('direct review without a wallet cannot prepare a transaction and can return to setup',async()=>{
  (window.ethereum!.request as any).mockImplementation(async({method}:any)=>method==='eth_accounts'?[]:'0x13b2');
  mount('/mainnet?deployment=settled&step=review');
  await screen.findByRole('heading',{name:'Review your funding plan'});
  expect((screen.getByRole('button',{name:'Review funding transaction'}) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(screen.getByRole('button',{name:'Edit budget'}));
  await screen.findByLabelText('Agent wallet address');
  expect(screen.getByTestId('path').textContent).not.toContain('step=review');
});

test('account changes clear review consent and require the new sponsor status',async()=>{
  const listeners: Record<string,()=>void> = {};
  let current = account;
  const provider: any = window.ethereum;
  provider.on = (name:string, callback:()=>void) => { listeners[name]=callback; };
  provider.removeListener = vi.fn();
  provider.request.mockImplementation(async({method}:any)=>method==='eth_accounts'?[current]:'0x13b2');
  mount(`/mainnet?deployment=settled&step=review&agent=${account}`);
  await screen.findByText('Arc mainnet connected');
  await screen.findByText('1 USDC available');
  const consent = await screen.findByRole('checkbox');
  fireEvent.click(consent);
  expect((consent as HTMLInputElement).checked).toBe(true);
  current='0x4444444444444444444444444444444444444444';
  await act(async()=>listeners.accountsChanged());
  await waitFor(()=>expect((consent as HTMLInputElement).checked).toBe(false));
  expect((screen.getByRole('button',{name:'Review funding transaction'}) as HTMLButtonElement).disabled).toBe(true);
});

test('mainnet restores only budget inputs for the same wallet and deployment after remount',async()=>{
  mount('/mainnet?deployment=settled');
  await screen.findByText('Arc mainnet connected');
  fireEvent.change(screen.getByLabelText('Agent wallet address'),{target:{value:account}});
  fireEvent.change(screen.getByLabelText('USDC to set aside'),{target:{value:'0.01'}});
  await waitFor(()=>expect(window.sessionStorage.getItem(`shadow:funding-draft:5042:${mainnet.address.toLowerCase()}:${account}`)).toContain('0.01'));
  cleanup();
  mount('/mainnet?deployment=settled&step=review');
  await screen.findByText('Arc mainnet connected');
  await waitFor(()=>expect(screen.getByText('0.01 USDC')).toBeTruthy());
  expect((screen.getByRole('checkbox') as HTMLInputElement).checked).toBe(false);
});

test('a different wallet draft cannot override the mainnet defaults',async()=>{
  window.sessionStorage.setItem(`shadow:funding-draft:5042:${mainnet.address.toLowerCase()}:0x4444444444444444444444444444444444444444`,JSON.stringify({version:1,form:{reserve:'0.09'}}));
  mount('/mainnet?deployment=settled');
  await screen.findByText('Arc mainnet connected');
  expect((screen.getByLabelText('USDC to set aside') as HTMLInputElement).value).toBe('0.005');
});

test('a shared mainnet line loads automatically but a manual edit supersedes its pending read',async()=>{
  let finish!:(value:any)=>void;
  h.line.mockImplementation(()=>new Promise(resolve=>{finish=resolve;}));
  mount(`/mainnet?deployment=settled&line=${lineId}`);
  await waitFor(()=>expect(h.line).toHaveBeenCalled());
  const other=`0x${'66'.repeat(32)}`;
  fireEvent.change(screen.getByLabelText('Funding line ID'),{target:{value:other}});
  await act(async()=>finish(line));
  expect((screen.getByLabelText('Funding line ID') as HTMLInputElement).value).toBe(other);
  expect(screen.getByText('Loaded reserve: none')).toBeTruthy();
});

test('self funding shortcut creates a setup URL that Back can restore',async()=>{
  mount('/mainnet?deployment=settled');
  await screen.findByText('Arc mainnet connected');
  fireEvent.click(screen.getByRole('button',{name:'I am the agent'}));
  const summary=screen.getByText('Ask a sponsor to fund your agent');
  (summary.closest('details') as HTMLDetailsElement).open=true;
  fireEvent.click(screen.getByRole('button',{name:'Use my wallet as the agent'}));
  await screen.findByLabelText('USDC to set aside');
  expect(screen.getByTestId('path').textContent).toContain('role=sponsor');
  expect(screen.getByTestId('path').textContent).toContain(`agent=${account}`);
  expect(screen.getByTestId('path').textContent).not.toContain('view=line');
  fireEvent.click(screen.getByRole('button',{name:'Review funding plan'}));
  await screen.findByRole('heading',{name:'Review your funding plan'});
  fireEvent.click(screen.getByRole('button',{name:'Browser Back'}));
  await screen.findByLabelText('USDC to set aside');
});

test('shared mainnet line shows the onchain overview without a load click or wallet prompt',async()=>{
  mount(`/mainnet?deployment=settled&line=${lineId}`);
  await screen.findByText('Loaded reserve: 100000');
  expect(h.line.mock.calls.some(call=>call[1]===lineId)).toBe(true);
  expect((window.ethereum!.request as any).mock.calls.every(([r]:any)=>['eth_accounts','eth_chainId'].includes(r.method))).toBe(true);
});

test('edited invitation agent remains selected after reviewing and reloading the plan',async()=>{
  mount(`/mainnet?deployment=settled&agent=${account}`);
  // Wallet connection precedes the asynchronous sponsor snapshot. Edit only once setup is ready.
  await waitFor(()=>expect((screen.getByRole('button',{name:'Review funding plan'}) as HTMLButtonElement).disabled).toBe(false));
  const chosen='0x4444444444444444444444444444444444444444';
  fireEvent.change(screen.getByLabelText('Agent wallet address'),{target:{value:chosen}});
  fireEvent.click(screen.getByRole('button',{name:'Review funding plan'}));
  await screen.findByRole('heading',{name:'Review your funding plan'});
  const path=screen.getByTestId('path').textContent!;
  expect(path).toContain(`agent=${chosen}`);
  cleanup(); mount(path);
  await screen.findByText('Arc mainnet connected');
  expect(screen.getByText(chosen)).toBeTruthy();
  fireEvent.click(screen.getByRole('button',{name:'Edit budget'}));
  await screen.findByLabelText('Agent wallet address');
  expect((screen.getByLabelText('Agent wallet address') as HTMLInputElement).value).toBe(chosen);
});

test('refreshing an unfinished invitation budget preserves its edited agent',async()=>{
  const path=`/mainnet?deployment=settled&agent=${account}`;
  mount(path); await screen.findByText('Arc mainnet connected');
  const chosen='0x4444444444444444444444444444444444444444';
  fireEvent.change(screen.getByLabelText('Agent wallet address'),{target:{value:chosen}});
  await waitFor(()=>expect(window.sessionStorage.getItem(`shadow:funding-draft:5042:${mainnet.address.toLowerCase()}:${account}`)).toContain(chosen));
  cleanup(); mount(path);
  await screen.findByText('Arc mainnet connected');
  await waitFor(()=>expect((screen.getByLabelText('Agent wallet address') as HTMLInputElement).value).toBe(chosen));
});

test('agent line reads do not compete with unused sponsor state, which loads on sponsor entry',async()=>{
  mount(`/mainnet?deployment=settled&line=${lineId}`);
  await screen.findByText('Loaded reserve: 100000');
  expect(h.snapshot).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button',{name:'I am sponsoring'}));
  await screen.findByText('1 USDC available');
  expect(h.snapshot).toHaveBeenCalled();
});

test('the original release stays pinned when a sponsor leaves an unversioned earlier line', async () => {
  render(<MemoryRouter initialEntries={['/mainnet?line=' + lineId]}><Path/><CandidateFundingDesk deployment={legacy} service={service} mainnetRelease="legacy"/></MemoryRouter>);
  await screen.findByText('Line open');
  fireEvent.click(screen.getByRole('button', {name:'I am sponsoring'}));
  const query = new URL(screen.getByTestId('path').textContent!, window.location.origin).searchParams;
  expect(query.get('role')).toBe('sponsor');
  expect(query.get('deployment')).toBe('legacy');
  expect(query.has('line')).toBe(false);
});

test.each(['settled','legacy'] as const)('recovery from %s leads to the original wallet journal without forwarding the current line', async current => {
  const other = current === 'settled' ? 'legacy' : 'settled';
  const otherContract = current === 'settled' ? legacy.address : mainnet.address;
  const key = 'shadow.public-purchase.v1:5042:' + otherContract + ':' + account;
  const saved = JSON.stringify({stage:'submitted'});
  window.localStorage.setItem(key, saved);
  render(<MemoryRouter initialEntries={['/mainnet?deployment=' + current + '&line=' + lineId]}>
    <Path/><CandidateFundingDesk deployment={current === 'settled' ? mainnet : legacy} service={service} mainnetRelease={current}/>
  </MemoryRouter>);
  const check = await screen.findByRole('button', {name:'Check payment & recover result'});
  expect(screen.getByText(/Keep this wallet connected/i)).toBeTruthy();
  fireEvent.click(check);
  const url = new URL(screen.getByTestId('path').textContent!, window.location.origin);
  expect(url.pathname).toBe('/mainnet');
  expect(url.searchParams.get('deployment')).toBe(other);
  expect(url.searchParams.get('role')).toBe('agent');
  expect(url.searchParams.has('line')).toBe(false);
  expect(window.localStorage.getItem(key)).toBe(saved);
  expect((window.ethereum!.request as any).mock.calls.every(([r]:any)=>['eth_accounts','eth_chainId'].includes(r.method))).toBe(true);
});

test('switching wallets during the confirmed line refresh releases the old loading state', async () => {
  let active = account;
  let changed!: () => void;
  let finish!: (value: any) => void;
  const agent = '0x8888888888888888888888888888888888888888';
  const other = '0x' + '66'.repeat(32);
  Object.defineProperty(window, 'ethereum', { configurable: true, value: {
    request: vi.fn(async ({method}) => method === 'eth_accounts' ? [active] : '0x13b2'),
    on: (event: string, handler: () => void) => { if (event === 'accountsChanged') changed = handler; },
  }});
  h.pending = {kind: 'open', account, nonce: '1', txHash, lineId, chainId: 5042};
  h.line.mockImplementationOnce(() => new Promise(resolve => {finish = resolve;}))
    .mockResolvedValue({...line, agent, lineId: other, spendsPaused: false, availableReserve: 75000n});
  mount('/mainnet?deployment=settled&role=agent');
  await screen.findByText(/Updating the funding line from the chain/);
  await act(async () => { active = agent; changed(); });
  await act(async () => { finish(line); });
  fireEvent.change(screen.getByLabelText('Funding line ID'), {target: {value: other}});
  fireEvent.click(screen.getByRole('button', {name:'Load line'}));
  await screen.findByText('Loaded reserve: 75000');
  expect(screen.queryByText(/Updating the funding line from the chain/)).toBeNull();
  expect(h.reconcile).toHaveBeenCalledTimes(1);
});
