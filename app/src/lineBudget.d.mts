import type { CandidateLine } from './candidateFunding';
export function lineBudgetIssue(
  line: Pick<CandidateLine, 'lineSpendCap' | 'cumulativePrincipalPaid' | 'availableReserve' | 'day' | 'spentToday' | 'dailySpendCap'>,
  price: bigint,
  timestamp: bigint,
): string | null;
