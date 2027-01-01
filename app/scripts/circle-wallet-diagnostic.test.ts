import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { hashTypedData } from "viem";
import { build } from "vite";
import {
  assertDiagnosticContext, assertDiagnosticSignature, diagnosticDigest, diagnosticJson,
  DIAGNOSTIC_CHAIN_ID, DIAGNOSTIC_RP_ID, WALLET_DIAGNOSTIC,
} from "../src/walletDiagnosticPayload.ts";

test("the public entry defers both the wallet check and the Circle SDK", async (t) => {
  // The metadata plugin removes gated images on close, even for in-memory builds.
  const outDir = await mkdtemp(join(tmpdir(), "shadow-wallet-check-"));
  t.after(() => rm(outDir, { recursive: true, force: true }));
  const result = await build({
    root: fileURLToPath(new URL("../", import.meta.url)),
    logLevel: "silent", envFile: false, build: { write: false, outDir },
  });
  assert("output" in result);
  const chunks = result.output.filter(chunk => chunk.type === "chunk");
  const initial = new Set(chunks.filter(chunk => chunk.isEntry).map(chunk => chunk.fileName));
  assert(initial.size > 0);
  for (const name of initial) {
    const chunk = chunks.find(candidate => candidate.fileName === name);
    for (const dependency of chunk?.imports ?? []) initial.add(dependency);
  }
  for (const module of ["/src/CircleWalletDiagnostic.tsx", "/@circle-fin/modular-wallets-core/"]) {
    const owners = chunks.filter(chunk => chunk.moduleIds.some(id => id.includes(module)));
    assert(owners.length > 0, `Missing ${module}`);
    assert(owners.every(chunk => !initial.has(chunk.fileName)), `Eagerly loaded ${module}`);
  }
});

test("refuses a changed RP, wrong chain, or undeployed account before signing", () => {
  assert.throws(() => assertDiagnosticContext("www.shadowbuild.xyz", DIAGNOSTIC_CHAIN_ID, "0x01"), /passkey domain/);
  assert.throws(() => assertDiagnosticContext(undefined, DIAGNOSTIC_CHAIN_ID, "0x01"), /passkey domain/);
  assert.throws(() => assertDiagnosticContext(DIAGNOSTIC_RP_ID, 1, "0x01"), /not Arc testnet/);
  assert.throws(() => assertDiagnosticContext(DIAGNOSTIC_RP_ID, DIAGNOSTIC_CHAIN_ID, "0x"), /no deployed code/);
  assert.doesNotThrow(() => assertDiagnosticContext(DIAGNOSTIC_RP_ID, DIAGNOSTIC_CHAIN_ID, "0x01"));
});

test("requires ERC1271 magic instead of treating any RPC return as success", () => {
  assert.throws(() => assertDiagnosticSignature("0xffffffff"), /did not verify/);
  assert.throws(() => assertDiagnosticSignature("0x"), /did not verify/);
  assert.doesNotThrow(() => assertDiagnosticSignature("0x1626ba7e"));
});

test("displayed payload has the exact digest signed and a separate non-purchase schema", () => {
  const displayed = JSON.parse(diagnosticJson);
  assert.equal(displayed.domain.name, "Shadow Wallet Diagnostic");
  assert.equal(displayed.primaryType, "WalletDiagnostic");
  assert.equal(displayed.message.expiresAt, "1");
  assert.equal(hashTypedData(displayed), diagnosticDigest);
  assert.notEqual(hashTypedData({ ...WALLET_DIAGNOSTIC, message: { ...WALLET_DIAGNOSTIC.message, purpose: "tampered" } }), diagnosticDigest);
});
