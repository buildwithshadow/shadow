import assert from 'node:assert/strict';
import test from 'node:test';
import { parseUnits } from 'viem';
import metadata from '../routeMetadata.json' with { type: 'json' };
import { mainnetRelease, otherPurchaseRelease } from '../src/mainnetRelease.ts';
import { PUBLIC_MAINNET, PUBLIC_MAINNET_SERVICE } from '../src/publicMainnet.ts';
import { LEGACY_PUBLIC_MAINNET, LEGACY_PUBLIC_MAINNET_SERVICE } from '../src/legacyPublicMainnet.ts';

test('new activity selects settled while unversioned existing line links stay legacy', () => {
  assert.equal(mainnetRelease(''), 'settled');
  assert.equal(mainnetRelease('?role=agent'), 'settled');
  assert.equal(mainnetRelease('?agent=0x1234'), 'settled');
  assert.equal(mainnetRelease('?line=0x1234'), 'legacy');
  assert.equal(mainnetRelease('?line=0x1234&deployment=settled'), 'settled');
  assert.equal(mainnetRelease('?deployment=legacy'), 'legacy');
});
test('ambiguous deployment links stop rather than selecting another contract', () => {
  for (const query of ['?deployment=', '?deployment=unknown', '?deployment=legacy&deployment=settled', '?deployment=settled&deployment=settled']) assert.equal(mainnetRelease(query), null);
});
test('new and old releases keep distinct contract, runtime and service identities', () => {
  assert.equal(PUBLIC_MAINNET.address, '0x2D868A718C5d8d6dF15E3C13c1a134C71cB0b218');
  assert.equal(PUBLIC_MAINNET.accountingModel, 'settled-v1');
  assert.equal(PUBLIC_MAINNET.maxLineSpend, 50000n);
  assert.equal(LEGACY_PUBLIC_MAINNET.address, '0xcA819e8713b04a4Bd7e437c04BB97ac9274e2ce5');
  assert.notEqual(PUBLIC_MAINNET.runtimeHash, LEGACY_PUBLIC_MAINNET.runtimeHash);
  assert.notEqual(PUBLIC_MAINNET_SERVICE.endpoint, LEGACY_PUBLIC_MAINNET_SERVICE.endpoint);
  assert.equal(PUBLIC_MAINNET_SERVICE.principal, '5000');
  assert.equal(LEGACY_PUBLIC_MAINNET.maxLineSpend, 5000n);
});

test('the shared mainnet preview distinguishes the report price from both lifetime limits', () => {
  const description = metadata.socialDescriptions['/mainnet'];
  assert.equal(PUBLIC_MAINNET.maxReserve, LEGACY_PUBLIC_MAINNET.maxReserve);
  assert.equal(PUBLIC_MAINNET_SERVICE.principal, LEGACY_PUBLIC_MAINNET_SERVICE.principal);
  const amounts = [...description.matchAll(/(\d+\.\d+) USDC/g)].map(match => parseUnits(match[1], 6));
  assert.deepEqual(amounts, [
    PUBLIC_MAINNET.maxReserve,
    BigInt(PUBLIC_MAINNET_SERVICE.principal),
    PUBLIC_MAINNET.maxLineSpend,
    LEGACY_PUBLIC_MAINNET.maxLineSpend,
  ]);
  assert.match(description, /Reports cost [\d.]+ USDC each/);
  assert.match(description, /[\d.]+ USDC for legacy lines/);
});

test('purchase routing is scoped to this wallet and known mainnet releases, with local recovery first', () => {
  const wallet = '0x' + '11'.repeat(20);
  const store = new Map<string, string>();
  const storage = { getItem: (key: string) => store.get(key) ?? null };
  const key = (contract: string) => 'shadow.public-purchase.v1:5042:' + contract + ':' + wallet;
  const current = key(PUBLIC_MAINNET.address), earlier = key(LEGACY_PUBLIC_MAINNET.address);
  store.set(key('0x' + '33'.repeat(20)), '{"stage":"submitted"}');
  assert.equal(otherPurchaseRelease('settled', wallet, storage), null);
  store.set(earlier, '{"stage":"submitted"}');
  assert.equal(otherPurchaseRelease('settled', wallet, storage), 'legacy');
  assert.equal(otherPurchaseRelease('settled', '0x' + '22'.repeat(20), storage), null);
  store.set(current, '{"stage":"prepared"}');
  assert.equal(otherPurchaseRelease('settled', wallet, storage), null);
  assert.equal(otherPurchaseRelease('legacy', wallet, storage), null);
  store.set(earlier, '{"stage":"delivered"}');
  assert.equal(otherPurchaseRelease('legacy', wallet, storage), 'settled');
  store.set(current, 'broken');
  assert.equal(otherPurchaseRelease('legacy', wallet, storage), 'settled');
  store.set(current, '{"stage":"delivered"}');
  assert.equal(otherPurchaseRelease('legacy', wallet, storage), null);
});
