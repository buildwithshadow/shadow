import { lstatSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { historyIdentityFromBytes } from './float-mainnet-approved-history.mjs';
import { isEntrypoint } from './float-mainnet-entrypoint.mjs';
import { compareHistoryRenewal } from './float-mainnet-history-renewal.mjs';
import { inspectCompletedWorkspace, readRegular, ResumableCaptureError } from './float-mainnet-history-resumable.mjs';
import { ApprovedHistoryError, buildNormalizedContent, hashBytes, MAX_BYTES, validateApprovedBytes } from './float-mainnet-history-validation.mjs';
import { validateBaseline, digestJson } from './float-mainnet-monitor-public-policy.mjs';

const status = { kind: 'UnapprovedShadowHistoryEvidence', schemaVersion: 1, approved: false,
  requiresMaintainerReview: true, configurationChanged: false, transactionsSent: 0, rpcCalls: 0 };
const flags = ['manifest', 'baseline', 'first', 'first-workspace', 'second', 'second-workspace'];
class EvidenceError extends Error {
  constructor(code) { super(code); this.code = code; }
}
function requireThat(ok, code) { if (!ok) throw new EvidenceError(code); }

// Do not create a lock in an operator's workspace. Reject reused files (even
// hard links), and check for edits or replacements across the whole comparison.
function inventory() {
  const stamps = new Map(), seen = new Set();
  const stat = (path, code) => {
    let info;
    try { info = lstatSync(path, { bigint: true }); } catch { throw new EvidenceError(code); }
    const { dev, ino, size, mtimeNs, ctimeNs } = info;
    return { id: `${dev}:${ino}`, stamp: `${dev}:${ino}:${size}:${mtimeNs}:${ctimeNs}` };
  };
  function record(path, code) {
    const { id, stamp } = stat(path, code);
    requireThat(!stamps.has(path) && !seen.has(id), 'REUSED_INPUT');
    seen.add(id);
    stamps.set(path, stamp);
  }
  return { record,
    read(path, maxBytes, code, sizeCode) { record(path, code); return readRegular(path, maxBytes, code, sizeCode); },
    recheck() {
      for (const [path, stamp] of stamps) requireThat(stat(path, 'INPUT_CHANGED').stamp === stamp, 'INPUT_CHANGED');
    },
  };
}

// These local files establish internal consistency only. Provenance and
// finalized canonical anchors require separate operator checks.
export function historyEvidence(paths) {
  const files = inventory();
  let stage = 'baseline';
  try {
    const baselineBytes = files.read(paths.baseline, MAX_BYTES, 'BASELINE_INVALID');
    const baseline = validateBaseline(JSON.parse(baselineBytes));
    const policy = baseline.approvedHistory;
    requireThat(policy, 'NO_APPROVED_PREFIX');
    stage = 'manifest';
    const manifestBytes = files.read(paths.manifest, MAX_BYTES, 'MANIFEST_INVALID');
    const identity = historyIdentityFromBytes(manifestBytes, baseline.identity);
    requireThat(identity.runtimeCodeHash?.toLowerCase() === baseline.identity.runtimeCodeHash, 'RUNTIME_MISMATCH');
    stage = 'prefix';
    const approvedBytes = files.read(policy.file, MAX_BYTES, 'PREFIX_INVALID');
    const original = validateApprovedBytes(approvedBytes, policy.sha256, identity);
    const { anchor } = original.parsed;
    requireThat(anchor.blockNumber === policy.anchorBlock && anchor.blockHash === policy.anchorHash
      && original.logs.every(log => log.blockNumber !== anchor.blockNumber || log.blockHash === anchor.blockHash), 'PREFIX_ANCHOR_MISMATCH');
    requireThat(buildNormalizedContent(original.logs, identity, anchor).bytes.equals(approvedBytes), 'PREFIX_NOT_CANONICAL');

    function inspect(source) {
      stage = source;
      const dir = resolve(paths[`${source}-workspace`]);
      files.record(dir, 'WORKSPACE_MISSING');
      const candidateBytes = files.read(paths[source], MAX_BYTES, 'CANDIDATE_INVALID');
      const { providerDigest, ...evidence } = inspectCompletedWorkspace(dir,
        { baseline, identity, original, candidateBytes }, files.read);
      return { providerDigest, candidateBytes, evidence };
    }
    const first = inspect('first'), second = inspect('second');
    stage = 'comparison';
    requireThat(first.providerDigest !== second.providerDigest, 'REUSED_SOURCE_BINDING');
    const comparison = compareHistoryRenewal({ approvedBytes, approvedDigest: policy.sha256, identity,
      firstBytes: first.candidateBytes, secondBytes: second.candidateBytes });
    stage = 'recheck';
    files.recheck();
    return { ...status, ok: true, comparisonPassed: true, manifestSha256: hashBytes(manifestBytes),
      baselineSha256: hashBytes(baselineBytes), expectedCurrentBaselineHash: digestJson(baseline),
      previousDigest: policy.sha256, previousAnchor: anchor, prefixLogCount: original.logs.length,
      first: first.evidence, second: second.evidence, comparedThrough: comparison.comparedThrough,
      selectedCapture: first.evidence.candidateSha256 === comparison.candidate.sha256 ? 'first' : 'second',
      candidate: comparison.candidate, sourceBindingsDiffer: true, sourceIndependenceVerified: false,
      finalityVerified: false, captureExecutionVerified: false, logCompletenessVerified: false,
      limitations: 'Both sessions reuse the protected prefix. Changing a label or URL changes the combined source digest. Verify independence, capture completeness and the finalized canonical anchor separately.' };
  } catch (error) {
    // Never return raw filesystem paths, RPC labels, log contents or parser diagnostics.
    const known = error instanceof EvidenceError || error instanceof ResumableCaptureError || error instanceof ApprovedHistoryError;
    const code = known ? error.code : stage === 'comparison' ? 'CAPTURES_DISAGREE' : 'INVALID_INPUT';
    return { ...status, ok: false, comparisonPassed: false, error: { stage, code } };
  }
}

function main() {
  let paths;
  try {
    const { values } = parseArgs({ strict: true, allowPositionals: false, options:
      Object.fromEntries(flags.map(key => [key, { type: 'string', multiple: true }])) });
    paths = Object.fromEntries(flags.map(key => {
      const args = values[key];
      requireThat(args?.length === 1 && args[0].length > 0 && args[0].length <= 4096 && !/[\0\r\n]/.test(args[0]), 'USAGE');
      return [key, args[0]];
    }));
  } catch {
    console.error(JSON.stringify({ ...status, ok: false, comparisonPassed: false, error: { stage: 'arguments', code: 'USAGE' } }));
    process.exitCode = 2;
    return;
  }
  const report = historyEvidence(paths);
  if (report.ok) console.log(JSON.stringify(report));
  else { console.error(JSON.stringify(report)); process.exitCode = 1; }
}
if (isEntrypoint(import.meta)) main();
