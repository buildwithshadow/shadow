import assert from "node:assert/strict";
import test from "node:test";

import { createRpcReadQueue, isTransientRpcReadError } from "./rpc-read-queue.mjs";

test("opt-in send pacing excludes connection time and never overlaps reads or starts early", async t => {
  let clock = 0, active = 0;
  t.mock.method(performance, "now", () => clock);
  const starts = [], waits = [];
  const queue = createRpcReadQueue({ paceFromSend: true, spacingMs: 350, sleep: async ms => {
    waits.push(ms);
    clock += waits.length === 1 ? ms - 0.75 : ms; // Early wake, then a normal timer.
  } });
  const read = (setup, latency) => queue("eth_getLogs", async sent => {
    assert.equal(active++, 0);
    clock += setup;
    sent();
    starts.push(clock);
    await Promise.resolve();
    clock += latency;
    active--;
    return latency;
  });
  assert.deepEqual(await Promise.all([read(900, 72.5), read(0, 510), read(0, 20)]), [72.5, 510, 20]);
  assert.deepEqual(waits, [278, 1]);
  assert.deepEqual(starts, [900, 1250.75, 1760.75]);
});

test("default and unmarked reads retain the full completion cooldown", async t => {
  let clock = 0;
  t.mock.method(performance, "now", () => clock);
  t.mock.method(Date, "now", () => clock);
  for (const paceFromSend of [false, true]) {
    const queue = createRpcReadQueue({ paceFromSend, spacingMs: 350, sleep: async ms => { clock += ms; } });
    const before = clock;
    await queue("eth_call", async (...args) => { assert.equal(args.length, Number(paceFromSend)); clock += 100; });
    await queue("eth_call", async () => {});
    assert.equal(clock - before, 450);
  }
});

test("send pacing preserves quota retry budgets, jitter, stricter spacing and full cooldown after retries or failure", async t => {
  let clock = 0;
  t.mock.method(performance, "now", () => clock);
  for (const spacingMs of [350, 5000]) {
    for (const fail of [false, true]) {
      const waits = [];
      let attempts = 0;
      const queue = createRpcReadQueue({ paceFromSend: true, spacingMs, maxAttempts: 3, random: () => 0.5,
        sleep: async ms => { waits.push(ms); clock += ms; } });
      const result = queue("eth_getLogs", async sent => {
        sent();
        clock += 110;
        if (++attempts < 3 || fail) throw new Error("rate limit exceeded");
        return [];
      });
      if (fail) await assert.rejects(result, /rate limit/);
      else assert.deepEqual(await result, []);
      await queue("eth_chainId", async () => {});
      assert.equal(attempts, 3);
      assert.deepEqual(waits, [Math.max(825, spacingMs), Math.max(1650, spacingMs), spacingMs]);
    }
  }
});

test("send pacing fails closed on a stalled clock without looping or dispatching", async t => {
  t.mock.method(performance, "now", () => 0);
  let waits = 0;
  const queue = createRpcReadQueue({ paceFromSend: true, sleep: async () => { waits++; } });
  await queue("eth_chainId", async sent => sent());
  await assert.rejects(queue("eth_getLogs", async () => assert.fail("early read")), /clock did not advance/);
  assert.equal(waits, 1);
});

test("a deterministic failure gets no response-time credit on the next read", async t => {
  let clock = 0;
  t.mock.method(performance, "now", () => clock);
  const queue = createRpcReadQueue({ paceFromSend: true, spacingMs: 350, sleep: async ms => { clock += ms; } });
  await assert.rejects(queue("eth_getLogs", async sent => {
    sent();
    clock += 100;
    throw Error("block range exceeds maximum");
  }), /range exceeds/);
  await queue("eth_getLogs", async () => {});
  assert.equal(clock, 450);
});

test('retired reads neither retry nor dispatch queued work, while another scope proceeds', async () => {
  const queue = createRpcReadQueue({spacingMs: 0, baseDelayMs: 0});
  const controller = new AbortController();
  let started, finish, attempts = 0, skipped = 0;
  const entered = new Promise(resolve => { started = resolve; });
  const wire = new Promise((_, reject) => { finish = reject; });
  const first = queue('eth_getLogs', () => { attempts++; started(); return wire; }, {signal: controller.signal});
  const firstRejected = assert.rejects(first, /retired lookup/);
  await entered;
  const stale = queue('eth_getCode', async () => { skipped++; }, {signal: controller.signal});
  const staleRejected = assert.rejects(stale, /retired lookup/);
  const healthy = queue('eth_chainId', async () => 'healthy');
  controller.abort(new Error('retired lookup'));
  finish(new Error('rate limit exceeded'));
  await Promise.all([firstRejected, staleRejected]);
  assert.equal(await healthy, 'healthy');
  assert.equal(attempts, 1);
  assert.equal(skipped, 0);
});

test('cancellation during backoff releases the queue without the next retry', async () => {
  const controller = new AbortController(); let attempts = 0;
  const queue = createRpcReadQueue({spacingMs: 0, baseDelayMs: 10000, maxDelayMs: 10000,
    onRetry: () => setTimeout(() => controller.abort(new Error('retired backoff')), 5)});
  const started = Date.now();
  const retired = assert.rejects(queue('eth_getLogs', async () => { attempts++; throw Error('rate limit'); }, {signal: controller.signal}), /retired backoff/);
  const healthy = queue('eth_chainId', async () => 'healthy');
  await retired; assert.equal(await healthy, 'healthy');
  assert.equal(attempts, 1); assert.ok(Date.now() - started < 1000);
});

test("serializes concurrent RPC reads", async () => {
  let active = 0;
  let maxActive = 0;
  const queue = createRpcReadQueue({ maxAttempts: 1, spacingMs: 0 });
  const operation = async (value) => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    await new Promise((resolve) => setTimeout(resolve, 5));
    active -= 1;
    return value;
  };

  const values = await Promise.all([
    queue("first", () => operation(1)),
    queue("second", () => operation(2)),
    queue("third", () => operation(3)),
  ]);

  assert.deepEqual(values, [1, 2, 3]);
  assert.equal(maxActive, 1);
});

test("retries nested Arc request-limit errors", async () => {
  let attempts = 0;
  const retries = [];
  const queue = createRpcReadQueue({
    maxAttempts: 4,
    baseDelayMs: 1,
    maxDelayMs: 2,
    spacingMs: 0,
    random: () => 0,
    sleep: async () => {},
    onRetry: (event) => retries.push(event),
  });

  const result = await queue("lineSponsors", async () => {
    attempts += 1;
    if (attempts < 3) {
      throw Object.assign(new Error("RPC Request failed"), {
        cause: { code: -32011, message: "request limit reached" },
      });
    }
    return "ok";
  });

  assert.equal(result, "ok");
  assert.equal(attempts, 3);
  assert.equal(retries.length, 2);
});

test("does not retry deterministic contract errors", async () => {
  let attempts = 0;
  const queue = createRpcReadQueue({
    maxAttempts: 4,
    baseDelayMs: 0,
    spacingMs: 0,
    sleep: async () => {},
  });

  await assert.rejects(
    queue("previewSpend", async () => {
      attempts += 1;
      throw new Error("execution reverted: mandate inactive");
    }),
    /mandate inactive/,
  );
  assert.equal(attempts, 1);
});

test("continues queued reads after one operation fails", async () => {
  const queue = createRpcReadQueue({ maxAttempts: 1, spacingMs: 0 });
  const failed = queue("failed", async () => {
    throw new Error("execution reverted");
  });
  const succeeded = queue("succeeded", async () => "ok");

  await assert.rejects(failed, /execution reverted/);
  assert.equal(await succeeded, "ok");
});

test("recognizes common transient transport failures", () => {
  assert.equal(isTransientRpcReadError(new Error("HTTP 429 too many requests")), true);
  assert.equal(isTransientRpcReadError(new Error("fetch failed: ETIMEDOUT")), true);
  assert.equal(isTransientRpcReadError(new Error("execution reverted")), false);
});


test("internal log-read failures retry within the existing budget", async () => {
 const queue=createRpcReadQueue({maxAttempts:3,spacingMs:0,baseDelayMs:0,sleep:async()=>{}});
 let attempts=0;
 assert.deepEqual(await queue('eth_getLogs',async()=>{
  if(++attempts<3)throw Object.assign(new Error('RPC failed'),{cause:{code:-32603,message:'internal error'}});
  return [];
 }),[]);
 assert.equal(attempts,3);
 attempts=0;
 await assert.rejects(queue('eth_getLogs',async()=>{attempts++;throw new Error('internal error');}),/internal error/);
 assert.equal(attempts,3);
});

test("internal-error retry never covers calls, sends, invalid requests or pruned history", async () => {
 const queue=createRpcReadQueue({maxAttempts:3,spacingMs:0,baseDelayMs:0,sleep:async()=>{}});
 for(const [method,message] of [['eth_call','internal error'],['eth_sendRawTransaction','internal error'],['eth_getLogs','internal error: pruned history unavailable'],['eth_getLogs','internal error: invalid argument'],['eth_getLogs','internal error: execution reverted'],['eth_getLogs','internal error: unexpected chain ID']]) {
  let attempts=0;
  await assert.rejects(queue(method,async()=>{attempts++;throw new Error(message);}));
  assert.equal(attempts,1,method+': '+message);
 }
});

for (const message of ["rate limit exceeded", "too many requests", "temporarily unavailable"]) {
 test(`internal RPC class preserves transient detail retries: ${message}`, async () => {
  const queue = createRpcReadQueue({maxAttempts: 2, spacingMs: 0, baseDelayMs: 0, sleep: async () => {}});
  let attempts = 0;
  assert.deepEqual(await queue('eth_getLogs', async () => {
   if (++attempts === 1) throw Object.assign(new Error(message), {name: 'InternalRpcError', code: -32603});
   return [];
  }), []);
  assert.equal(attempts, 2);
 });
}
