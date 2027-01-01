# Resumable history capture

This maintenance tool retains validated log windows when a public RPC interrupts a complete history extension. It produces an unapproved candidate only. It does not change a protected history binding, baseline, service, incident, admission decision or transaction.

## Capture and resume

Use a new private workspace and output path for each source. The configured `ARC_RPC_URL` is consumed by the existing read only connection. Do not put credentials in `--provider-fingerprint`; use an opaque source label.

```sh
node app/scripts/float-mainnet-history-resumable.mjs \
  --manifest /protected/release.manifest.json \
  --baseline /protected/phase.baseline.json \
  --workspace /private/source-a-capture \
  --out /private/source-a.unapproved.json \
  --provider-fingerprint source-a-label
```

After a quota failure, wait for the provider cooldown and run the same command with `--resume`. There is no automatic resume loop. A fixed finalized anchor, original prefix digest, baseline hash, manifest identity, endpoint digest, source label, window width and bounds must remain unchanged. Advancing the finalized head is allowed if the fixed anchor remains finalized and canonical. Raw endpoint URLs and credentials are never written to the workspace or reports. Changing an endpoint credential also changes its digest and requires a new workspace.

Each page covers one exact inclusive window, including empty windows. Resume validates saved pages and their event blocks before fetching missing windows. Newly fetched pages are saved only after canonical checks pass. Final assembly freshly rechecks all suffix event blocks, both anchors and protected inputs. Its bytes must equal the existing uninterrupted capture for the same anchor and source data. Existing history validators are unchanged.

## Limits and failure behavior

Default limits are 200 windows, 1 MiB per page, 8 MiB total page bytes, 20,000 logs, 2,000 logical client calls and 30 minutes per invocation. Window width defaults to 10,000 blocks and cannot exceed that value. CLI flags can tighten these limits or increase them only up to the exported hard ceilings. Final history size is also bounded by the existing 8 MiB validator.

Call and time budgets are per invocation. They reset on an explicit operator resume. Logical call counts do not include connection setup or individual HTTP attempts inside the existing bounded transport retry policy. Page, byte and log limits apply to the whole workspace. Budget exhaustion retains only validated unapproved pages and returns nonzero.

Private directories, exclusive locks, regular files, no symlink traversal at file opens and exclusive atomic writes prevent accidental overlap. A crash can leave a lock or temporary file. The tool refuses that state rather than removing it automatically. Inspect and preserve evidence before manually cleaning a stale lock; never remove a live lock. Failed canonical pages require a new session if retained data is no longer canonical.

## Required independent comparison

Local page digests detect corruption and inconsistent structure. They cannot prove that a provider returned every event. A valid omitted event can evade local validation. The source label and endpoint digest do not prove that two endpoints have independent infrastructure.

Capture the entire suffix separately from another provider, using its own workspace and output. After both runs finish, leave each private workspace intact and run this offline check with the original protected inputs and both output files. No saved stdout is required.

```sh
node app/scripts/float-mainnet-history-evidence.mjs \
  --manifest /protected/release.manifest.json \
  --baseline /protected/phase.baseline.json \
  --first-workspace /private/source-a-capture --first /private/source-a.unapproved.json \
  --second-workspace /private/source-b-capture --second /private/source-b.unapproved.json
```

The check rejects locks, reused files or source bindings, and incomplete or inconsistent workspaces. It rebuilds each candidate byte for byte from the protected prefix and every planned window, including empty ones. It then runs the existing renewal comparison through the earlier anchor and selects only that candidate. The two captures may have different page widths.

Exit 0 prints one unapproved JSON report on stdout. It includes the protected input and candidate hashes, header hashes, page counts, coverage and selected capture. Each `pagesSha256` hashes the canonical JSON array of lowercase SHA-256 file digests in page index order. Exit 1 indicates failed validation and exit 2 indicates invalid arguments. Both return JSON on stderr with `error.stage` and `error.code`. The check makes no RPC calls and writes no files.

Changing either the source label or the URL changes the combined source digest. Verify successful capture, provider independence, coverage and the finalized canonical anchor separately. Both sessions reuse the same protected prefix. Preserve the original prefix and follow the [maintainer review and protected installation process](../ops/HISTORY_RENEWAL.md). A successful comparison never approves history, establishes a healthy monitor or clears a hold.

## Offline validation

```sh
node --test app/scripts/float-mainnet-history-resumable.test.mjs \
  app/scripts/float-mainnet-history-extension.test.mjs \
  app/scripts/float-mainnet-history-renewal.test.mjs
```

Tests use temporary files and fake clients, with no external RPC or wallet. They cover interrupted capture byte equality, source binding, fresh canonical checks, changed inputs, resource bounds, filesystem failures, omission limits and strict CLI parsing. Passing tests is not audit clearance.
