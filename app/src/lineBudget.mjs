// Compare base units at a chain timestamp. Repayment restores reserve only.
export function lineBudgetIssue(line, price, timestamp) {
  if (line.lineSpendCap - line.cumulativePrincipalPaid < price) {
    return 'The remaining total limit cannot cover this service. Repayment restores the reserve but does not reset that limit.';
  }
  if (line.availableReserve < price) return 'The available reserve cannot cover this service.';
  // Arc contract days start at midnight UTC, independent of the browser clock.
  const spent = line.day === timestamp / 86400n ? line.spentToday : 0n;
  if (line.dailySpendCap - spent < price) return 'The remaining daily limit cannot cover this service.';
  return null;
}
