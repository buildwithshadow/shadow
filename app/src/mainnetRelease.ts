import { getAddress } from 'viem';
import { PUBLIC_MAINNET } from './publicMainnet.ts';
import { LEGACY_PUBLIC_MAINNET } from './legacyPublicMainnet.ts';

export type MainnetRelease = 'settled' | 'legacy';

// Links issued before the replacement did not name a deployment. They must
// continue to resolve against their original contract, never the new one.
export function mainnetRelease(search: string): MainnetRelease | null {
  const query = new URLSearchParams(search);
  const versions = query.getAll('deployment');
  if (versions.length > 1) return null;
  if (versions.length === 1) return versions[0] === 'settled' || versions[0] === 'legacy' ? versions[0] : null;
  return query.has('line') ? 'legacy' : 'settled';
}

// A route hint only. The wallet guard still checks every deployment and the
// destination purchase engine validates its own saved record before recovery.
export function otherPurchaseRelease(current: MainnetRelease, wallet: string, storage: Pick<Storage, 'getItem'>): MainnetRelease | null {
  const other = current === 'settled' ? 'legacy' : 'settled';
  const unfinished = (release: MainnetRelease) => {
    const contract = release === 'settled' ? PUBLIC_MAINNET.address : LEGACY_PUBLIC_MAINNET.address;
    const key = 'shadow.public-purchase.v1:5042:' + getAddress(contract) + ':' + getAddress(wallet);
    const raw = storage.getItem(key);
    if (raw === null) return false;
    try { return JSON.parse(raw)?.stage !== 'delivered'; }
    catch { return true; }
  };
  return !unfinished(current) && unfinished(other) ? other : null;
}
