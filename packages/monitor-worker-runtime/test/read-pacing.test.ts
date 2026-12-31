import { expect, it, vi } from 'vitest';
import { createPublicClient, custom, toHex } from 'viem';
import { collectorOptions, monitorReadProvider } from '../src/collector-options.mjs';
import { pinnedContext } from '../src/pinned-context.mjs';
import { approved } from './fixtures/public-config.mjs';
import { createReadonlyTransport } from '../../rpc-read-websocket/src/transport.ts';
import { FakeSocket } from '../../rpc-read-websocket/test/fakes.ts';
import { createReadProviderTransport } from '../../../app/scripts/rpc-read-provider-transport.mjs';
import { findLogs } from '../../../app/scripts/float-mainnet-cli.mjs';
import { discoverApprovedHistory } from '../../../app/scripts/float-mainnet-approved-history.mjs';

const address = '0x0000000000000000000000000000000000000001';

function observer(provider: ReturnType<typeof monitorReadProvider>, spacingMs: number, sleep: (ms: number) => Promise<void>) {
  const channel = createReadProviderTransport(provider, { spacingMs, queueOptions: { sleep } })();
  return createPublicClient({ transport: custom(channel, { retryCount: 0 }) });
}

it('paces serial reads from socket sends through reconnects and preserves the exact pinned log scan', async () => {
  const values = collectorOptions(pinnedContext(approved(), {}));
  const hash = (n: bigint) => toHex(n, { size: 32 });
  const pinned = { number: 20011n, hash: hash(20011n) };
  let clock = 0, changed = false;
  const timer = vi.spyOn(performance, 'now').mockImplementation(() => clock);
  const diagnostics = { requestedReads: 0, logReads: 0 };
  const sends: number[] = [], ranges: bigint[][] = [], blocks: (bigint | string)[] = [];
  const transport = createReadonlyTransport({ maxPending: 1, connect() {
    clock += 600;
    const socket = new FakeSocket();
    socket.open();
    socket.send = text => {
      const { id, method, params } = JSON.parse(text);
      sends.push(clock);
      queueMicrotask(() => {
        clock += 70;
        if (method === 'eth_getLogs') {
          const { fromBlock, toBlock } = params[0];
          ranges.push([BigInt(fromBlock), BigInt(toBlock)]);
          socket.reply(id, [{ address, blockNumber: toBlock, blockHash: hash(BigInt(toBlock)),
            transactionHash: hash(90000n + BigInt(toBlock)), transactionIndex: '0x0',
            logIndex: '0x0', data: '0x', topics: [], removed: false }]);
          if (ranges.length === 1) socket.serverClose();
        } else if (method === 'eth_getBlockByNumber') {
          const n = params[0] === 'finalized' ? pinned.number : BigInt(params[0]);
          blocks.push(params[0] === 'finalized' ? 'finalized' : n);
          socket.reply(id, { number: toHex(n), hash: hash(changed && n === 10010n ? 999n : n), transactions: [] });
        } else socket.remoteError(id, -32601, 'unexpected method');
      });
    };
    return socket;
  } });
  try {
    const provider = monitorReadProvider(transport, new AbortController().signal, diagnostics);
    const client = observer(provider, 350, async ms => { clock += ms; });
    const connection = { client, address, chainId: 5042n, deployBlock: 10n, logChunkBlocks: 10000n };
    const result = await discoverApprovedHistory(connection, pinned, values);
    expect(result.scanned).toEqual({ fromBlock: 10n, toBlock: pinned.number });
    expect(ranges).toEqual([[11n, 10010n], [10011n, 20010n], [20011n, 20011n]]);
    expect(result.logs.map(log => log.blockNumber)).toEqual([10010n, 20010n, 20011n]);
    expect(blocks).toEqual(['finalized', 10n, 10n, 10010n, 20010n, 20011n]);
    expect(sends).toEqual([600, 950, 1300, 2250, 2600, 2950, 3300, 3650, 4000]);
    expect(diagnostics).toEqual({ requestedReads: 9, logReads: 3 });
    expect(transport.stats()).toMatchObject({ pending: 0, timers: 0, slots: 0, epoch: 2 });
    changed = true;
    await expect(discoverApprovedHistory(connection, pinned, values)).rejects.toThrow(/not canonical/);
  } finally {
    transport.close();
    timer.mockRestore();
  }
});

it.each(['spacing', 'backoff'])('cancels a pending %s wait at the scan deadline without issuing a second read', async stage => {
  const controller = new AbortController();
  const diagnostics = { requestedReads: 0, logReads: 0 };
  const provider = monitorReadProvider({ async request() {
    if (stage === 'backoff') throw Error('rate limit exceeded');
    return '0x13b2';
  } }, controller.signal, diagnostics);
  const client = observer(provider, 5000, async () => { controller.abort(Error('run expired')); });
  if (stage === 'spacing') expect(await client.getChainId()).toBe(5042);
  await expect(client.getLogs({ address, fromBlock: 1n, toBlock: 1n })).rejects.toThrow(/run expired/);
  expect(diagnostics).toEqual({ requestedReads: 1, logReads: stage === 'spacing' ? 0 : 1 });
});

it('fails the entire scan on quota exhaustion without splitting, skipping or dispatching a later range', async () => {
  let clock = 0;
  const timer = vi.spyOn(performance, 'now').mockImplementation(() => clock);
  const diagnostics = { requestedReads: 0, logReads: 0 };
  const ranges: bigint[][] = [];
  const provider = monitorReadProvider({
    async request({ params }: { params: { fromBlock: string, toBlock: string }[] }, { onSent }: { onSent(): void }) {
      onSent();
      clock += 70;
      const { fromBlock, toBlock } = params[0];
      ranges.push([BigInt(fromBlock), BigInt(toBlock)]);
      if (ranges.length === 1) return [{ address, blockNumber: toBlock }];
      throw Object.assign(Error('rate limit exceeded'), { code: -32005 });
    },
  }, new AbortController().signal, diagnostics);
  try {
    const client = observer(provider, 350, async ms => { clock += ms; });
    await expect(findLogs({ client, address }, undefined, undefined, 0n, 14999n))
      .rejects.toThrow(/log scan incomplete at blocks 5000-9999/);
    expect(ranges).toEqual([[0n, 4999n], ...Array(6).fill([5000n, 9999n])]);
    expect(diagnostics).toEqual({ requestedReads: 7, logReads: 7 });
  } finally {
    timer.mockRestore();
  }
});
