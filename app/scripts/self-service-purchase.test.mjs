import assert from "node:assert/strict";
import { test } from "node:test";
import { keccak256, toHex, hashTypedData, createWalletClient, custom, defineChain } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { createSelfServicePurchase, createGuardedMainnetPurchase, createSettledMainnetPurchase } from "../src/selfServicePurchase.mjs";
import { assertPurchaseResolved } from "../src/gatewayFundingGuard.ts";
import { SETTLED_MAINNET_CANDIDATE } from "../settledMainnetCandidate.mjs";
const agent = privateKeyToAccount(`0x${"11".repeat(32)}`),
  provider = privateKeyToAccount(`0x${"22".repeat(32)}`);
const contract = `0x${"33".repeat(20)}`,
  sponsor = `0x${"44".repeat(20)}`,
  lineId = `0x${"55".repeat(32)}`,
  code = "0x6000";
const config = {
  chainId: 5042002,
  account: agent.address,
  contract,
  provider: provider.address,
  runtimeHash: keccak256(code),
  endpoint: "https://example.com/result",
  providerUrl: "https://example.com/provider",
  principal: "50000",
};
const acceptanceTypes = {
  ServiceAcceptance: [
    "digest:bytes32",
    "provider:address",
    "endpointHash:bytes32",
    "principal:uint256",
    "requestIdHash:bytes32",
    "acceptedAt:uint256",
  ].map((x) => {
    const [name, type] = x.split(":");
    return { name, type };
  }),
};
function setup({mainnet=false,providerCode='0x',bindingVersion=2n,acceptanceResponses=[],onProgress=()=>{},wait=async()=>{},monotonicNow=()=>performance.now(),onAcceptanceRequest=()=>{}}={}) {
  const selectedConfig = mainnet ? {...config,chainId:5042,principal:'5000'} : config;
  const data = new Map();
  const acceptanceRequests = [];
  let now = 1000n;
  let sends = 0,
    signs = 0,
    lost = false,
    policy = true,
    status = 0,
    receiptTamper = false;
  const storage = {
    get length() { return data.size; },
    key: index => [...data.keys()][index] ?? null,
    getItem: (k) => data.get(k) ?? null,
    setItem: (k, v) => data.set(k, v),
    removeItem: (k) => data.delete(k),
  };
  const client = {
    getChainId: async () => selectedConfig.chainId,
    getCode: async ({address}) => address.toLowerCase()===contract.toLowerCase()?code:providerCode,
    getBlock: async () => ({ number: 123n, timestamp: now }),
    readContract: async ({ functionName }) =>
      ({
        lines: {
          agent: agent.address,
          sponsor,
          epoch: 1n,
          state: 1,
          availableReserve: 100000n,
          principalOutstanding: 0n,
          lineSpendCap: 100000n,
          dailySpendCap: 100000n,
          cumulativePrincipalPaid: 0n,
          day: 0n,
          spentToday: 0n,
          expiry: 10000n,
          maximumRepaymentWindow: 3600n,
        },
        spendsPaused: false,
        sponsorAllowed: true,
        activeLineId: lineId,
        minimumRepaymentWindow: 60n,
        repaymentBindingVersion: bindingVersion,
        currentTermsHash: `0x${"66".repeat(32)}`,
        receiptStatus: status,
      })[functionName],
    simulateContract: async () => ({ result: [policy, 0] }),
    verifyTypedData: async (args) => {
      const { verifyTypedData } = await import("viem");
      return verifyTypedData(args);
    },
  };
  const wallet = {
    getChainId: async () => selectedConfig.chainId,
    getAddresses: async () => [agent.address],
    request: async ({ params }) => {
      signs++;
      const t = JSON.parse(params[1]);
      return agent.signTypedData(t);
    },
    sendTransaction: async () => {
      sends++;
      if (lost) throw new Error("wallet disconnected");
      return `0x${"77".repeat(32)}`;
    },
  };
  const fetchImpl = async (url, request) => {
    assert(url.endsWith("/accept"));
    acceptanceRequests.push(request.body);
    onAcceptanceRequest();
    if (acceptanceResponses.length) {
      const response = acceptanceResponses.shift();
      if (response) return response;
    }
    const { intent, requestId } = JSON.parse(request.body);
    const message = {
      digest: intent.digest,
      provider: provider.address,
      endpointHash: intent.typedData.message.endpointHash,
      principal: selectedConfig.principal,
      requestIdHash: keccak256(toHex(requestId)),
      acceptedAt: "1000",
    };
    const typedData = {
      domain: {
        name: "ShadowFloatMainnetProvider",
        version: "1",
        chainId: selectedConfig.chainId,
        verifyingContract: contract,
      },
      types: acceptanceTypes,
      primaryType: "ServiceAcceptance",
      message,
    };
    const signature = await provider.signTypedData(typedData);
    if (receiptTamper) message.principal = "50001";
    return new Response(JSON.stringify({ typedData, signature }));
  };
  const create = (withLock = async (_key, work) => work()) =>
    (mainnet?createGuardedMainnetPurchase:createSelfServicePurchase)({
      client,
      wallet,
      config: selectedConfig,
      storage,
      fetchImpl,
      onProgress,
      wait,
      monotonicNow,
      withLock,
      random: () => new Uint8Array(32).fill(8),
    });
  return {
    create,
    data,
    acceptanceRequests,
    storage,
    client,
    wallet,
    counts: () => ({ sends, signs }),
    paidStatus: (value) => (status = value),
    advance: (value) => (now = value),
    lose: () => (lost = true),
    block: () => (policy = false),
    tamperReceipt: () => (receiptTamper = true),
  };
}
test("temporary provider readiness hold continues the same signed mainnet purchase once", async () => {
  const progress = [], delays = [];
  const h = setup({ mainnet: true, acceptanceResponses: [new Response('', {status:503})],
    onProgress: value => progress.push(value), wait: async milliseconds => delays.push(milliseconds) });
  const flow = h.create();
  const prepared = await flow.prepare(lineId, 'readiness-same-request');
  await flow.submit();
  assert.deepEqual(h.counts(), {signs:1, sends:1});
  assert.equal(h.acceptanceRequests.length, 2);
  assert.equal(h.acceptanceRequests[0], h.acceptanceRequests[1]);
  assert.equal(flow.load().intent.digest, prepared.intent.digest);
  assert.deepEqual(delays, [10000]);
  assert.match(progress[0], /Waiting for provider checks/);
  assert.match(progress.at(-1), /separate purchase transaction/);
});
test("presentation errors cannot interrupt readiness continuation or manufacture an unknown payment", async () => {
  const h = setup({mainnet:true,acceptanceResponses:[new Response('',{status:503})],onProgress:()=>{throw new Error('render failed');}});
  const flow=h.create();await flow.prepare(lineId,'readiness-render-error');
  await flow.submit();
  assert.deepEqual(h.counts(),{signs:1,sends:1});
  assert.equal(h.acceptanceRequests.length,2);
  assert.equal(h.acceptanceRequests[0],h.acceptanceRequests[1]);
  assert.equal(flow.load().stage,'submitted');
});
test("persistent readiness holds stop within the wait budget without requesting a payment", async () => {
  const delays = [];
  const h = setup({acceptanceResponses:Array.from({length:19},()=>new Response('',{status:503})),
    wait:async milliseconds=>delays.push(milliseconds)});
  const flow = h.create(); await flow.prepare(lineId,'readiness-still-held');
  await assert.rejects(flow.submit(), /still temporarily unavailable/);
  assert.deepEqual(h.counts(), {signs:1,sends:0});
  assert.equal(h.acceptanceRequests.length,18);
  assert.equal(delays.reduce((sum,value)=>sum+value,0),180000);
  assert.equal(flow.load().stage,'prepared');
});
test("provider cooldown beyond the wait budget is respected without a second request", async () => {
  for (const retryAfter of ['240',new Date(Date.now()+240000).toUTCString()]) {
    const h = setup({acceptanceResponses:[new Response('',{status:503,headers:{'retry-after':retryAfter}})],
      wait:async()=>assert.fail('must not wait past the budget')});
    const flow=h.create();await flow.prepare(lineId,'readiness-cooldown');
    await assert.rejects(flow.submit(),/still temporarily unavailable/);
    assert.equal(h.acceptanceRequests.length,1);assert.equal(h.counts().sends,0);
  }
});
test("a receipt appearing during readiness wait stops before another provider request or payment", async () => {
  let h;
  h=setup({acceptanceResponses:[new Response('',{status:503})],wait:async()=>h.paidStatus(2)});
  const flow=h.create();await flow.prepare(lineId,'readiness-already-paid');
  await assert.rejects(flow.submit(),/recorded outcome/);
  assert.equal(h.acceptanceRequests.length,1);assert.equal(h.counts().sends,0);
});
test("expired authorization and a changed wallet network cannot continue a readiness retry", async () => {
  let expired;
  expired=setup({acceptanceResponses:[new Response('',{status:503})],wait:async()=>expired.advance(1600n)});
  const first=expired.create();await first.prepare(lineId,'readiness-expired');
  await assert.rejects(first.submit(),/authorization expired/);
  assert.equal(expired.acceptanceRequests.length,1);assert.equal(expired.counts().sends,0);
  let switched;
  switched=setup({acceptanceResponses:[new Response('',{status:503})],wait:async()=>{switched.wallet.getChainId=async()=>5042;}});
  const second=switched.create();await second.prepare(lineId,'readiness-switched');
  await assert.rejects(second.submit(),/network|testnet/i);
  assert.equal(switched.acceptanceRequests.length,1);assert.equal(switched.counts().sends,0);
});
test("a declined signature directs the agent to the same unpaid review", async () => {
  const h = setup();
  const flow = h.create();
  const saved = await flow.prepare(lineId, 'declined-signature');
  h.wallet.request = async () => { throw Object.assign(new Error('Cancelled'), {code: 4001}); };
  await assert.rejects(flow.submit(), /signature was declined.*No payment transaction was requested.*Review saved purchase/);
  assert.equal(flow.load().intent.digest, saved.intent.digest);
  assert.equal(flow.load().stage, 'prepared');
  assert.equal(h.acceptanceRequests.length, 0);
  assert.equal(h.counts().sends, 0);
});

test("a missing signature response is not described as a wallet refusal", async () => {
  const h = setup(), flow = h.create();
  await flow.prepare(lineId, 'interrupted-signature');
  h.wallet.request = async () => { throw Error('Wallet disconnected'); };
  await assert.rejects(flow.submit(), /Wallet disconnected/);
  assert.equal(h.counts().sends, 0);
  assert.equal(h.acceptanceRequests.length, 0);
});

test("provider policy refusals do not automatically retry or request a payment", async () => {
  const h=setup({acceptanceResponses:[new Response('',{status:422})],wait:async()=>assert.fail('must not retry a refusal')});
  const flow=h.create();await flow.prepare(lineId,'readiness-refused');
  await assert.rejects(flow.submit(), /422.*No payment transaction was requested.*Review saved purchase/);
  assert.equal(flow.load().stage, 'prepared');
  assert.equal(h.acceptanceRequests.length,1);assert.equal(h.counts().sends,0);
});
test("wallet purchase needs no enrollment token and persists the attempt before an ambiguous response", async () => {
  const h = setup(),
    flow = h.create();
  await flow.prepare(lineId, "job-1");
  h.lose();
  await assert.rejects(flow.submit(), /disconnected/);
  assert.equal(h.counts().sends, 1);
  assert.equal(flow.load().stage, "submitted");
  await assert.rejects(h.create().submit(), /reconciliation/);
  assert.equal(h.counts().sends, 1);
  assert.equal((await h.create().recover()).status, "unconfirmed");
});

test('an unrelated funding hold blocks signing but permits read only recovery and verified expiry archive',async()=>{
 const h=setup();let held=false;
 const lock=async(_key,work,operation)=>{
   if(held && (operation==='prepare'||operation==='submit'))throw Error('unresolved funding');
   return work();
 };
 const flow=h.create(lock);
 await flow.prepare(lineId,'held-funding-recovery');
 held=true;await assert.rejects(flow.submit(),/unresolved funding/);
 assert.deepEqual(h.counts(),{sends:0,signs:0});
 held=true;
 const before=h.counts();
 assert.equal((await flow.recover()).status,'unconfirmed');
 h.advance(2000n);await flow.archive();assert.equal(flow.load(),null);
 assert.deepEqual(h.counts(),before);
 await assert.rejects(flow.prepare(lineId,'another'),/unresolved funding/);
});

test('a conflicting deployment appearing after review blocks signing without blocking the current intent',async()=>{
 const h=setup();
 const lock=async(key,work,operation)=>{
   if(operation!=='recover' && operation!=='archive')assertPurchaseResolved(agent.address,h.storage,5042002,key);
   return work();
 };
 const flow=h.create(lock),otherKey=`shadow.public-purchase.v1:5042002:0x${'aa'.repeat(20)}:${agent.address}`;
 h.data.set(otherKey,JSON.stringify({stage:'submitted'}));
 await assert.rejects(flow.prepare(lineId,'cross-route'),/earlier purchase/);
 assert.deepEqual(h.counts(),{sends:0,signs:0});
 h.data.delete(otherKey);await flow.prepare(lineId,'cross-route');
 h.data.set(otherKey,JSON.stringify({stage:'submitted'}));
 await assert.rejects(flow.submit(),/earlier purchase/);
 assert.deepEqual(h.counts(),{sends:0,signs:0});
 h.data.delete(otherKey);await flow.submit();
 assert.deepEqual(h.counts(),{sends:1,signs:1});
});
test("altered signing payload or changed wallet is rejected before signing", async () => {
  const h = setup(),
    flow = h.create();
  await flow.prepare(lineId, "job-1");
  const [key, raw] = [...h.data][0];
  const value = JSON.parse(raw);
  value.intent.externalSignerTypedData = "{}";
  h.data.set(key, JSON.stringify(value));
  await assert.rejects(flow.submit(), /altered/);
  assert.equal(h.counts().signs, 0);
  h.data.set(key, raw);
  h.wallet.getAddresses = async () => [provider.address];
  await assert.rejects(flow.submit(), /Wallet changed/);
  assert.equal(h.counts().signs, 0);
});
test("invalid provider signature and policy refusal cannot reach transaction request", async () => {
  const h = setup(),
    flow = h.create();
  await flow.prepare(lineId, "job-1");
  h.tamperReceipt();
  await assert.rejects(flow.submit(), /signature/);
  assert.equal(h.counts().sends, 0);
  const j = setup(),
    other = j.create();
  await other.prepare(lineId, "job-2");
  j.block();
  await assert.rejects(other.submit(), /policy refused/);
  assert.equal(j.counts().sends, 0);
});
test("wrong agent, missing persistence and concurrent repeated submissions fail safely", async () => {
  const h = setup(),
    flow = h.create();
  const read = h.client.readContract;
  h.client.readContract = async (args) =>
    args.functionName === "lines"
      ? { ...(await read(args)), agent: provider.address }
      : read(args);
  await assert.rejects(flow.prepare(lineId, "job-1"), /not the agent/);
  h.client.readContract = read;
  h.storage.setItem = () => {
    throw new Error("storage unavailable");
  };
  await assert.rejects(flow.prepare(lineId, "job-1"), /storage unavailable/);
  assert.equal(h.counts().signs, 0);
  const j = setup(),
    f = j.create();
  await f.prepare(lineId, "job-2");
  const results = await Promise.allSettled([f.submit(), f.submit()]);
  assert.equal(results.filter((x) => x.status === "fulfilled").length, 1);
  assert.equal(j.counts().sends, 1);
});

test("repayment deadline remains valid through the complete signature lifetime", async () => {
  const h = setup(),
    flow = h.create();
  const r = await flow.prepare(lineId, "job-deadline");
  const m = r.intent.typedData.message;
  assert.equal(BigInt(m.dueAt), 4600n);
  assert.ok(BigInt(m.dueAt) >= BigInt(m.signatureExpiry) + 60n);
});

test("confirmed refusal can be archived but unresolved payments remain held", async () => {
  const h = setup(),
    flow = h.create();
  await flow.prepare(lineId, "job-refusal");
  await assert.rejects(flow.archive(), /confirmed refusal/);
  h.paidStatus(1);
  assert.equal((await flow.recover()).status, "blocked");
  await flow.archive();
  assert.equal(flow.load(), null);
  h.paidStatus(0);
  await flow.prepare(lineId, "job-next");
  assert.equal(flow.load().requestId, "job-next");
});

test('history excludes refusal, other deployments and malformed archives without altering the active purchase', async()=>{
  const h=setup(),flow=h.create();const record=await flow.prepare(lineId,'history-source');
  const key=[...h.data.keys()][0],raw=h.data.get(key);
  const archive={...record,stage:'delivered',terminalStatus:'delivered',resolvedAtBlock:'123'};
  const archiveKey=`${key}:${record.intent.digest}`;
  h.data.set(archiveKey,JSON.stringify(archive));assert.equal(flow.listArchived().length,1);
  for(const altered of [{...archive,account:sponsor},{...archive,chainId:5042},{...archive,terminalStatus:'blocked'}, {...archive,resolvedAtBlock:'NaN'}]) {
    h.data.set(archiveKey,JSON.stringify(altered));assert.deepEqual(flow.listArchived(),[]);
  }
  h.data.set(archiveKey,'x'.repeat(2_000_001));assert.deepEqual(flow.listArchived(),[]);
  h.data.set(archiveKey,JSON.stringify(archive));
  await assert.rejects(flow.recoverArchived(record.intent.digest),/reconciliation/);
  assert.equal(h.data.get(key),raw);assert.deepEqual(h.counts(),{sends:0,signs:0});
});
test('history listing has an absolute storage work bound and sends nothing',()=>{
  const h=setup(),flow=h.create();for(let i=0;i<2001;i++)h.data.set(`unrelated:${i}`,'{}');
  assert.throws(()=>flow.listArchived(),/Too many browser records/);assert.deepEqual(h.counts(),{sends:0,signs:0});
});

test("lost wallet response remains held until its unpaid authorization expires", async () => {
  const h = setup(),
    flow = h.create();
  await flow.prepare(lineId, "job-expiry");
  h.lose();
  await assert.rejects(flow.submit(), /disconnected/);
  h.advance(1600n);
  await assert.rejects(flow.archive(), /confirmed refusal/);
  h.advance(1601n);
  await flow.archive();
  assert.equal(flow.load(), null);
});

test("purchase caps the due time at line expiry and rejects an unusable minimum window", async () => {
  const h=setup();
  const original=h.client.readContract;
  let expiry=3000n;
  h.client.readContract=async (args)=>args.functionName==='lines'?{...await original(args),expiry}:original(args);
  const record=await h.create().prepare(`  ${lineId}\n`, 'job-expiry');
  assert.equal(record.intent.typedData.message.lineId,lineId);
  assert.equal(BigInt(record.intent.typedData.message.dueAt),3000n);
  const short=setup();
  const read=short.client.readContract;
  short.client.readContract=async(args)=>args.functionName==='lines'?{...await read(args),expiry:1659n}:read(args);
  await assert.rejects(short.create().prepare(lineId,'job-too-short'),/repayment window is too short/);
  assert.equal(short.counts().signs,0);
});


test('guarded mainnet refuses smart providers, wrong repayment binding and network misuse before signing',async()=>{
  for(const patch of [{providerCode:'0x6001'},{bindingVersion:1n}]){
    const h=setup({mainnet:true,...patch});await assert.rejects(()=>h.create().prepare(lineId,'bounded-1'));
    assert.deepEqual(h.counts(),{sends:0,signs:0});
  }
  const h=setup({mainnet:true});const flow=h.create();await flow.prepare(lineId,'bounded-2');
  assert.equal(flow.load().intent.typedData.domain.chainId,5042);
  assert.equal(flow.load().intent.typedData.message.principal,'5000');
  assert.throws(()=>createSelfServicePurchase({config:{...config,chainId:5042}}),/testnet/);
  for(const patch of [{chainId:5042002},{principal:'5001'},{principal:'0'}]){
    assert.throws(()=>createGuardedMainnetPurchase({config:{...config,chainId:5042,principal:'5000',...patch}}));
  }
});

for (const mainnet of [false, true]) test(`wrapped wallet rejection permits explicit retry on ${mainnet ? 'mainnet' : 'testnet'}`, async () => {
  const h = setup({mainnet});
  const chainId = mainnet ? 5042 : 5042002;
  let requests = 0;
  const chain = defineChain({id: chainId, name: 'Local wallet fixture', nativeCurrency: {name:'USDC',symbol:'USDC',decimals:18}, rpcUrls:{default:{http:['http://127.0.0.1:1']}}});
  const wallet = createWalletClient({account:agent.address,chain,transport:custom({request:async ({method})=>{
    if (method === 'eth_chainId') return toHex(chainId);
    if (method === 'eth_sendTransaction') { requests++; throw Object.assign(new Error('User rejected'), {code:4001}); }
    throw new Error(`Unexpected fixture method: ${method}`);
  }})});
  h.wallet.sendTransaction = request => wallet.sendTransaction({...request,chain});
  const flow=h.create();
  await flow.prepare(lineId,'rejection-retry');
  await assert.rejects(flow.submit());
  assert.equal(requests,1);
  assert.equal(flow.load().stage,'accepted');
  const digest=flow.load().intent.digest;
  await assert.rejects(flow.submit());
  assert.equal(requests,2,'only a second explicit submit requests another approval');
  assert.equal(flow.load().stage,'accepted');
  assert.equal(flow.load().intent.digest,digest);
});

test('unknown cyclic wallet errors retain the purchase reconciliation barrier', async()=>{
  const h=setup(); const error=new Error('Unknown wallet failure'); error.cause=error;
  h.wallet.sendTransaction=async()=>{throw error};
  const flow=h.create(); await flow.prepare(lineId,'cyclic-wallet-error');
  await assert.rejects(flow.submit());
  assert.equal(flow.load().stage,'submitted');
  await assert.rejects(flow.submit(),/reconciliation/);
});

test('locked submission refuses a different valid intent from the one reviewed',async()=>{
  const h=setup(),flow=h.create();const original=await flow.prepare(lineId,'review-original');
  h.advance(1700n);await flow.archive();const replacement=await flow.prepare(lineId,'review-replacement');
  assert.notEqual(original.intent.digest,replacement.intent.digest);
  await assert.rejects(flow.submit(original.intent.digest),/saved purchase changed after review/);
  assert.deepEqual(h.counts(),{sends:0,signs:0});assert.equal(flow.load().intent.digest,replacement.intent.digest);
});
test('a closed line is rejected inside the submission lock before any signature',async()=>{
  const h=setup(),flow=h.create();const prepared=await flow.prepare(lineId,'line-closes');
  const read=h.client.readContract;h.client.readContract=async request=>request.functionName==='lines'?{...(await read(request)),state:4}:read(request);
  await assert.rejects(flow.submit(prepared.intent.digest),/Funding line is not open/);assert.deepEqual(h.counts(),{sends:0,signs:0});
});
test('a failed locked line lookup cannot request a signature',async()=>{
  const h=setup(),flow=h.create();const prepared=await flow.prepare(lineId,'line-unavailable');
  const read=h.client.readContract;h.client.readContract=async request=>{if(request.functionName==='lines')throw Error('line RPC unavailable');return read(request);};
  await assert.rejects(flow.submit(prepared.intent.digest),/line RPC unavailable/);assert.deepEqual(h.counts(),{sends:0,signs:0});
});

test("settled mainnet pins its deployment and keeps legacy purchase caps isolated", async () => {
  const c = {...config,chainId:5042,contract:SETTLED_MAINNET_CANDIDATE.address,runtimeHash:SETTLED_MAINNET_CANDIDATE.runtimeHash,principal:"10000"};
  for (const patch of [{chainId:5042002},{contract},{runtimeHash:keccak256(code)},{principal:"50001"},{principal:"0"}])
    assert.throws(()=>createSettledMainnetPurchase({config:{...c,...patch}}), /pinned candidate/);
  assert.throws(()=>createGuardedMainnetPurchase({config:c}),/at most 0.005/);
  for (const principal of ["10000","50000"]) {
    let signs=0,sends=0;
    const flow=createSettledMainnetPurchase({config:{...c,principal},storage:{getItem:()=>null},
      client:{getChainId:async()=>5042,getCode:async()=>"0x"},
      wallet:{request:async()=>{signs++},sendTransaction:async()=>{sends++}},withLock:async(_,work)=>work()});
    await assert.rejects(()=>flow.prepare(lineId,"undeployed"),/approved release/);
    assert.equal(signs,0);assert.equal(sends,0);
  }
});

test("a full monitor cycle longer than sixty seconds continues the identical signed purchase",async()=>{
 const delays=[];const h=setup({mainnet:true,acceptanceResponses:Array.from({length:11},()=>new Response('',{status:503})),wait:async ms=>delays.push(ms)});
 const flow=h.create();await flow.prepare(lineId,'readiness-full-monitor-cycle');await flow.submit();
 assert.equal(h.acceptanceRequests.length,12);assert.equal(new Set(h.acceptanceRequests).size,1);assert.deepEqual(h.counts(),{signs:1,sends:1});assert.equal(delays.reduce((a,b)=>a+b,0),110000);
});
test("real elapsed provider time consumes the readiness budget without another request or payment",async()=>{
 let clock=0;const h=setup({acceptanceResponses:[new Response('',{status:503})],monotonicNow:()=>clock,onAcceptanceRequest:()=>{clock=180001;},wait:async()=>assert.fail('expired wait must not run')});
 const flow=h.create();await flow.prepare(lineId,'readiness-real-time-budget');await assert.rejects(flow.submit(),/still temporarily unavailable/);
 assert.equal(h.acceptanceRequests.length,1);assert.deepEqual(h.counts(),{signs:1,sends:0});assert.equal(flow.load().stage,'prepared');
});
test("a receipt discovered after a long readiness wait prevents another request and transaction",async()=>{
 let h,waited=0;h=setup({acceptanceResponses:Array.from({length:12},()=>new Response('',{status:503})),wait:async ms=>{waited+=ms;if(waited>=100000)h.paidStatus(2);}});
 const flow=h.create();await flow.prepare(lineId,'readiness-long-wait-paid');await assert.rejects(flow.submit(),/recorded outcome/);
 assert.equal(h.acceptanceRequests.length,10);assert.deepEqual(h.counts(),{signs:1,sends:0});
});

test("late provider success beyond the readiness deadline cannot request a payment",async()=>{
 let clock=0;const h=setup({monotonicNow:()=>clock,onAcceptanceRequest:()=>{clock=180001;}});
 const flow=h.create();await flow.prepare(lineId,'readiness-late-success');await assert.rejects(flow.submit(),/still temporarily unavailable/);
 assert.equal(h.acceptanceRequests.length,1);assert.deepEqual(h.counts(),{signs:1,sends:0});assert.equal(flow.load().stage,'prepared');
});

for (const phase of ['wallet signature', 'retry delay', 'provider response', 'simulation']) {
  test(`a new payment record during the ${phase} blocks the old attempt and stays intact`, async () => {
    let h, changedRecord;
    function markSubmitted() {
      const [key, raw] = [...h.data][0];
      changedRecord = JSON.stringify({ ...JSON.parse(raw), stage: 'submitted', txHash: null });
      h.data.set(key, changedRecord);
    }
    h = setup({
      mainnet: true,
      acceptanceResponses: [new Response('', { status: 503 })],
      wait: async () => { if (phase === 'retry delay') markSubmitted(); },
      onAcceptanceRequest: () => {
        if (phase === 'provider response' && h.acceptanceRequests.length === 2) markSubmitted();
      },
    });
    if (phase === 'wallet signature') {
      const sign = h.wallet.request;
      h.wallet.request = async args => {
        const signature = await sign(args);
        markSubmitted();
        return signature;
      };
      h.client.verifyTypedData = async () => assert.fail('A stale signature must be discarded immediately');
    }
    if (phase === 'simulation') h.client.simulateContract = async () => {
      markSubmitted();
      return { result: [true, 0] };
    };
    const flow = h.create();
    const prepared = await flow.prepare(lineId, 'check-saved-stage');
    await assert.rejects(flow.submit(prepared.intent.digest), /saved purchase changed/);
    assert.deepEqual(h.counts(), { signs: 1, sends: 0 });
    assert.equal(h.acceptanceRequests.length, phase === 'wallet signature' ? 0 : phase === 'retry delay' ? 1 : 2);
    assert.equal([...h.data.values()][0], changedRecord);
    await assert.rejects(flow.submit(prepared.intent.digest), /reconciliation/);
  });
}

test('leaving review during a provider hold stops the retry without requesting payment', async () => {
  let current = true;
  const h = setup({
    mainnet: true,
    acceptanceResponses: [new Response('', { status: 503 })],
    wait: async () => { current = false; },
  });
  const flow = h.create();
  const { intent } = await flow.prepare(lineId, 'leave-review');
  await assert.rejects(flow.submit(intent.digest, { isCurrent: () => current }), /review ended/);
  assert.equal(h.acceptanceRequests.length, 1);
  assert.deepEqual(h.counts(), { signs: 1, sends: 0 });
  assert.equal(flow.load().stage, 'prepared');
  assert.equal(flow.load().intent.digest, intent.digest);
});

test('leaving review after the wallet request preserves the original transaction for recovery', async () => {
  let current = true;
  const h = setup({ mainnet: true });
  const send = h.wallet.sendTransaction;
  h.wallet.sendTransaction = async () => { current = false; return send(); };
  const flow = h.create();
  const { intent } = await flow.prepare(lineId, 'leave-after-wallet-request');
  await flow.submit(intent.digest, { isCurrent: () => current });
  assert.equal(current, false);
  assert.equal(flow.load().stage, 'submitted');
  assert.equal(flow.load().txHash, `0x${'77'.repeat(32)}`);
  await assert.rejects(flow.submit(intent.digest), /reconciliation/);
  assert.deepEqual(h.counts(), { signs: 1, sends: 1 });
});

for (const [outcome, stage] of [['hash', 'delivered'], ['rejection', 'delivered'], ['hash', 'submitted']]) {
  test(`a late wallet ${outcome} preserves a newer ${stage} purchase record`, async () => {
    const h = setup({ mainnet: true });
    const send = h.wallet.sendTransaction;
    let updated;
    h.wallet.sendTransaction = async request => {
      const hash = await send(request);
      const [key, raw] = [...h.data][0];
      const pending = JSON.parse(raw);
      assert.equal(pending.stage, 'submitted');
      assert.equal(pending.txHash, null);
      updated = JSON.stringify({ ...pending, stage, txHash: `0x${'99'.repeat(32)}`,
        ...(stage === 'delivered' ? { result: { result: 'cmVwb3J0' } } : {}) });
      h.data.set(key, updated);
      if (outcome === 'rejection') throw Object.assign(new Error('User rejected'), { code: 4001 });
      return hash;
    };
    const flow = h.create();
    const { intent } = await flow.prepare(lineId, 'late-wallet-response');
    await assert.rejects(flow.submit(intent.digest), /saved purchase changed/);
    assert.equal([...h.data.values()][0], updated);
    await assert.rejects(flow.submit(intent.digest), /reconciliation/);
    assert.deepEqual(h.counts(), { signs: 1, sends: 1 });
  });
}

for (const [label, changes, expected] of [
  ['exhausted total', { lines: { cumulativePrincipalPaid: 100000n } }, /remaining total limit/],
  ['insufficient total', { lines: { cumulativePrincipalPaid: 95001n } }, /remaining total limit/],
  ['daily limit', { lines: { spentToday: 95001n } }, /remaining daily limit/],
  ['paused', { spendsPaused: true }, /restricted/],
  ['sponsor disabled', { sponsorAllowed: false }, /restricted/],
]) {
  test('manual purchase preparation and later signing honor the same ' + label + ' check', async () => {
    const h = setup({mainnet: true}), flow = h.create();
    const read = h.client.readContract;
    let restricted = true;
    h.client.readContract = async args => {
      const original = await read(args);
      if (!restricted || !(args.functionName in changes)) return original;
      assert.equal(args.blockNumber, 123n);
      return args.functionName === 'lines' ? {...original, ...changes.lines} : changes[args.functionName];
    };
    await assert.rejects(flow.prepare(lineId, 'direct-id'), expected);
    assert.equal(h.data.size, 0);
    restricted = false;
    const prepared = await flow.prepare(lineId, 'now-allowed');
    restricted = true;
    await assert.rejects(flow.submit(prepared.intent.digest), expected);
    assert.deepEqual(h.counts(), {sends:0, signs:0});
    assert.equal(flow.load().intent.digest, prepared.intent.digest);
    assert.equal(h.acceptanceRequests.length, 0);
  });
}

test('the exact budget works after UTC rollover with all review reads on one block', async () => {
  const h = setup({mainnet: true}), flow = h.create();
  const read = h.client.readContract;
  h.advance(86400n);
  h.client.readContract = async args => {
    const original = await read(args);
    if (args.functionName === 'repaymentBindingVersion') return original;
    assert.equal(args.blockNumber, 123n);
    return args.functionName === 'lines'
      ? {...original, expiry: 100000n, cumulativePrincipalPaid: 95000n, spentToday: 100000n} : original;
  };
  const prepared = await flow.prepare(lineId, 'next-day');
  assert.equal(prepared.stage, 'prepared');
  assert.deepEqual(h.counts(), {sends:0, signs:0});
});

test('a failed line read leaves no following checks queued during preparation or signing', async () => {
  for (const stage of ['prepare', 'submit']) {
    const h = setup({mainnet: true}), flow = h.create();
    const record = stage === 'submit' ? await flow.prepare(lineId, 'first') : null;
    const calls = [], read = h.client.readContract;
    h.client.readContract = async args => {
      if (args.functionName !== 'repaymentBindingVersion') calls.push(args.functionName);
      if (args.functionName === 'lines') throw Error('Line temporarily unavailable');
      return read(args);
    };
    await assert.rejects(record ? flow.submit(record.intent.digest) : flow.prepare(lineId, 'direct'), /Line temporarily unavailable/);
    assert.deepEqual(calls, ['lines']);
    assert.deepEqual(h.counts(), {sends:0, signs:0});
  }
});
