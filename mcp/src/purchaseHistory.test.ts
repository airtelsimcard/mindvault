/**
 * Tests for local purchase receipt store and mindvault_purchase_history filters.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import {
  _clearPurchases,
  _setPurchaseHistoryEpoch,
  _setPurchaseHistoryStateFilePath,
  _setPurchasesFilePath,
  currentPurchaseHistoryEpoch,
  formatPurchaseHistory,
  listPurchases,
  loadPurchaseHistory,
  normalizePurchaseHistoryFilter,
  purchaseHistoryTool,
  PurchaseHistoryError,
  reconcilePurchaseHistoryForState,
  recordPurchase,
  resetPurchaseHistory,
  walletContextFingerprint,
} from "./purchaseHistory.js";

// explorerTxUrl reads HORIZON_URL to build the base explorer URL.
// Set it to the canonical Stellar Expert base so URL assertions are deterministic.
const ORIGINAL_HORIZON_URL = process.env.HORIZON_URL;
beforeEach(() => {
  process.env.HORIZON_URL = "https://stellar.expert";
});
afterEach(() => {
  if (ORIGINAL_HORIZON_URL === undefined) delete process.env.HORIZON_URL;
  else process.env.HORIZON_URL = ORIGINAL_HORIZON_URL;
});
describe("purchaseHistory", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "mv-purchases-"));
    _setPurchasesFilePath(join(dir, "purchases.json"));
    _clearPurchases();
  });

  afterEach(() => {
    _setPurchasesFilePath(null);
    _setPurchaseHistoryEpoch(null);
    _setPurchaseHistoryStateFilePath(null);
    rmSync(dir, { recursive: true, force: true });
  });

  it("returns empty history when no receipts are stored", () => {
    const listed = listPurchases();
    expect(listed).toEqual([]);
    const formatted = formatPurchaseHistory(listed);
    const parsed = JSON.parse(formatted);
    expect(parsed.count).toBe(0);
    expect(parsed.purchases).toEqual([]);
    expect(parsed.message).toMatch(/No purchase receipts/i);
  });

  it("lists populated history newest-first", () => {
    recordPurchase({
      resourceId: "res-a",
      amount: "1.00",
      network: "stellar:testnet",
      txHash: "tx-a",
      receiptRef: "pay-a",
      timestamp: "2026-01-01T00:00:00.000Z",
    });
    recordPurchase({
      resourceId: "res-b",
      amount: "2.50",
      network: "stellar:testnet",
      txHash: "tx-b",
      receiptRef: "pay-b",
      timestamp: "2026-02-01T00:00:00.000Z",
      title: "Dataset B",
    });

    const listed = listPurchases();
    expect(listed).toHaveLength(2);
    expect(listed[0].resourceId).toBe("res-b");
    expect(listed[1].resourceId).toBe("res-a");

    const toolOut = JSON.parse(formatPurchaseHistory(listPurchases(), {}, "testnet"));
    expect(toolOut.count).toBe(2);
    expect(toolOut.purchases[0].receiptRef).toBe("pay-b");
    expect(toolOut.purchases[0].title).toBe("Dataset B");
  });

  it("filters by resourceId", () => {
    recordPurchase({
      resourceId: "res-a",
      amount: "1.00",
      network: "stellar:testnet",
      txHash: null,
      receiptRef: "pay-1",
      timestamp: "2026-01-01T00:00:00.000Z",
    });
    recordPurchase({
      resourceId: "res-b",
      amount: "2.00",
      network: "stellar:testnet",
      txHash: null,
      receiptRef: "pay-2",
      timestamp: "2026-01-02T00:00:00.000Z",
    });

    const filtered = listPurchases({ resourceId: "res-a" });
    expect(filtered).toHaveLength(1);
    expect(filtered[0].receiptRef).toBe("pay-1");

    const empty = JSON.parse(purchaseHistoryTool({ resourceId: "missing" }));
    expect(empty.count).toBe(0);
  });

  it("filters by network", () => {
    recordPurchase({
      resourceId: "res-a",
      amount: "1.00",
      network: "stellar:testnet",
      txHash: "t1",
      receiptRef: "p1",
      timestamp: "2026-01-01T00:00:00.000Z",
    });
    recordPurchase({
      resourceId: "res-a",
      amount: "1.00",
      network: "stellar:pubnet",
      txHash: "t2",
      receiptRef: "p2",
      timestamp: "2026-01-02T00:00:00.000Z",
    });

    const testnet = listPurchases({ network: "stellar:testnet" });
    expect(testnet).toHaveLength(1);
    expect(testnet[0].txHash).toBe("t1");

    const both = listPurchases({ resourceId: "res-a", network: "stellar:pubnet" });
    expect(both).toHaveLength(1);
    expect(both[0].receiptRef).toBe("p2");
  });

  it("searches resource ids and titles case-insensitively and composes with network", () => {
    recordPurchase({
      resourceId: "stellar-guide-v2",
      title: "Soroban Security Handbook",
      amount: "1.00",
      network: "stellar:testnet",
      txHash: null,
      receiptRef: null,
    });
    recordPurchase({
      resourceId: "other",
      title: "Soroban Security Handbook",
      amount: "2.00",
      network: "stellar:pubnet",
      txHash: null,
      receiptRef: null,
    });

    expect(listPurchases({ query: "STELLAR-GUIDE" })).toHaveLength(1);
    const result = JSON.parse(
      purchaseHistoryTool({ query: "security handbook", network: "stellar:testnet" }),
    );
    expect(result.count).toBe(1);
    expect(result.purchases[0].resourceId).toBe("stellar-guide-v2");
  });

  it("rejects non-string filters deterministically", () => {
    expect(() => normalizePurchaseHistoryFilter({ resourceId: 123 as unknown as string })).toThrow(
      PurchaseHistoryError,
    );
    expect(() => normalizePurchaseHistoryFilter({ network: true as unknown as string })).toThrow(
      /Invalid network filter/,
    );
    expect(() => normalizePurchaseHistoryFilter({ query: 7 as unknown as string })).toThrow(
      /Invalid query filter/,
    );
  });

  it("includes a pre-resolved explorerUrl for each receipt with a txHash", () => {
    recordPurchase({
      resourceId: "res-a",
      amount: "1.00",
      network: "stellar:testnet",
      txHash: "abc123",
      receiptRef: "pay-a",
      timestamp: "2026-01-01T00:00:00.000Z",
    });

    const out = JSON.parse(formatPurchaseHistory(listPurchases(), {}, "testnet"));
    expect(out.purchases[0].explorerUrl).toMatch(/abc123/);
    expect(out.purchases[0].explorerUrl).toMatch(/^https?:\/\//);
  });

  it("sets explorerUrl to null when txHash is null", () => {
    recordPurchase({
      resourceId: "res-b",
      amount: "2.00",
      network: "stellar:testnet",
      txHash: null,
      receiptRef: null,
      timestamp: "2026-01-02T00:00:00.000Z",
    });

    const out = JSON.parse(formatPurchaseHistory(listPurchases(), {}, "testnet"));
    expect(out.purchases[0].explorerUrl).toBeNull();
  });

  it("includes explorerUrl on all receipts when listing multiple", () => {
    recordPurchase({
      resourceId: "res-c",
      amount: "3.00",
      network: "stellar:testnet",
      txHash: "hash-c",
      receiptRef: "pay-c",
      timestamp: "2026-01-03T00:00:00.000Z",
    });
    recordPurchase({
      resourceId: "res-d",
      amount: "4.00",
      network: "stellar:testnet",
      txHash: null,
      receiptRef: null,
      timestamp: "2026-01-04T00:00:00.000Z",
    });

    const out = JSON.parse(formatPurchaseHistory(listPurchases(), {}, "testnet"));
    expect(out.count).toBe(2);
    // newest first: res-d has no hash
    expect(out.purchases[0].explorerUrl).toBeNull();
    // res-c has a hash
    expect(out.purchases[1].explorerUrl).toMatch(/hash-c/);
  });

  it("formatPurchaseHistory on empty list does not emit explorerUrl rows", () => {
    const out = JSON.parse(formatPurchaseHistory([]));
    expect(out.purchases).toEqual([]);
    expect(out.message).toBeDefined();
  });

  it("explorerUrl contains the network segment for the injected network", () => {
    recordPurchase({
      resourceId: "res-e",
      amount: "1.00",
      network: "stellar:pubnet",
      txHash: "mainhash",
      receiptRef: null,
      timestamp: "2026-01-05T00:00:00.000Z",
    });

    const testnetOut = JSON.parse(formatPurchaseHistory(listPurchases(), {}, "testnet"));
    expect(testnetOut.purchases[0].explorerUrl).toContain("testnet");

    const mainnetOut = JSON.parse(formatPurchaseHistory(listPurchases(), {}, "public"));
    expect(mainnetOut.purchases[0].explorerUrl).toContain("public");
    expect(mainnetOut.purchases[0].explorerUrl).toContain("mainhash");
  });

  describe("reset and backup epoch isolation (#211)", () => {
    const walletA = { publicKey: "GWALLET_A", secretKey: "SSECRET_A" };
    const walletB = { publicKey: "GWALLET_B", secretKey: "SSECRET_B" };

    function writeStateFile(
      profiles: Record<string, { wallet?: { publicKey: string; secretKey: string } }>,
      activeProfile = "default",
    ): void {
      writeFileSync(
        join(dir, "state.json"),
        JSON.stringify({ version: 1, activeProfile, profiles }, null, 2),
        { mode: 0o600 },
      );
    }

    it("preserves the active epoch across consecutive recordPurchase calls", () => {
      const epoch = resetPurchaseHistory({ all: true });
      expect(epoch).toBeTruthy();
      expect(currentPurchaseHistoryEpoch()).toBe(epoch);

      recordPurchase({
        resourceId: "res-1",
        amount: "1.00",
        network: "stellar:testnet",
        txHash: "tx-1",
        receiptRef: null,
        timestamp: "2026-01-01T00:00:00.000Z",
      });
      recordPurchase({
        resourceId: "res-2",
        amount: "2.00",
        network: "stellar:testnet",
        txHash: "tx-2",
        receiptRef: null,
        timestamp: "2026-01-02T00:00:00.000Z",
      });

      const store = loadPurchaseHistory();
      expect(store.epoch).toBe(epoch);
      expect(store.purchases).toHaveLength(2);
    });

    it("drops a stale pre-reset purchases backup instead of merging with post-reset receipts", () => {
      const purchasesPath = join(dir, "purchases.json");
      writeStateFile({ default: { wallet: walletA } });
      recordPurchase({
        resourceId: "pre-reset-res",
        amount: "1.00",
        network: "stellar:testnet",
        txHash: "tx-old",
        receiptRef: null,
        profile: "default",
      });
      const staleBackupBytes = readFileSync(purchasesPath, "utf-8");

      // Simulate mindvault_reset (all=true) followed by a new wallet.
      const newEpoch = resetPurchaseHistory({ all: true });
      writeStateFile({ default: { wallet: walletB } });

      // Stale backup from before reset is copied back over purchases.json.
      writeFileSync(purchasesPath, staleBackupBytes, { mode: 0o600 });

      expect(listPurchases()).toEqual([]);

      // Recording a new purchase starts fresh under the post-reset epoch.
      recordPurchase({
        resourceId: "post-reset-res",
        amount: "2.00",
        network: "stellar:testnet",
        txHash: "tx-new",
        receiptRef: null,
        profile: "default",
      });
      const loaded = loadPurchaseHistory();
      expect(loaded.epoch).toBe(newEpoch);
      expect(loaded.purchases.map((p) => p.resourceId)).toEqual(["post-reset-res"]);
    });

    it("clears only the reset profile on single-profile reset while rotating the epoch", () => {
      const purchasesPath = join(dir, "purchases.json");
      writeStateFile({ buyer: { wallet: walletA }, publisher: { wallet: walletB } }, "buyer");
      recordPurchase({
        resourceId: "buyer-res",
        amount: "1.00",
        network: "stellar:testnet",
        txHash: null,
        receiptRef: null,
        profile: "buyer",
      });
      recordPurchase({
        resourceId: "publisher-res",
        amount: "3.00",
        network: "stellar:testnet",
        txHash: null,
        receiptRef: null,
        profile: "publisher",
      });
      const staleBackupBytes = readFileSync(purchasesPath, "utf-8");

      // Clear only the buyer profile in state and purchase history.
      writeStateFile({ publisher: { wallet: walletB } }, "buyer");
      resetPurchaseHistory({ all: false, profile: "buyer" });

      expect(listPurchases().map((p) => p.resourceId)).toEqual(["publisher-res"]);

      // A stale pre-reset backup cannot resurrect buyer's cleared receipts.
      writeFileSync(purchasesPath, staleBackupBytes, { mode: 0o600 });
      expect(listPurchases()).toEqual([]);
    });

    it("prevents merging receipts when a stale state backup restores a different wallet context", () => {
      // Wallet B buys after a reset.
      writeStateFile({ default: { wallet: walletB } });
      recordPurchase({
        resourceId: "wallet-b-res",
        amount: "4.00",
        network: "stellar:testnet",
        txHash: "tx-b",
        receiptRef: null,
        profile: "default",
      });
      expect(listPurchases().map((p) => p.resourceId)).toEqual(["wallet-b-res"]);

      // A stale state.json backup containing Wallet A is restored directly on disk.
      writeStateFile({ default: { wallet: walletA } });
      expect(listPurchases()).toEqual([]);

      // Wallet A's subsequent purchase does not merge Wallet B's receipt.
      recordPurchase({
        resourceId: "wallet-a-res",
        amount: "1.50",
        network: "stellar:testnet",
        txHash: "tx-a",
        receiptRef: null,
        profile: "default",
      });
      expect(listPurchases().map((p) => p.resourceId)).toEqual(["wallet-a-res"]);
    });

    it("reconcilePurchaseHistoryForState drops foreign wallet receipts and advances epoch", () => {
      writeStateFile({ default: { wallet: walletB } });
      recordPurchase({
        resourceId: "wallet-b-res",
        amount: "2.00",
        network: "stellar:testnet",
        txHash: "tx-b",
        receiptRef: null,
        profile: "default",
      });
      const beforeEpoch = currentPurchaseHistoryEpoch();

      // Restoring Wallet A via mindvault_restore_state reconciles purchase history.
      writeStateFile({ default: { wallet: walletA } });
      const afterEpoch = reconcilePurchaseHistoryForState({
        profiles: { default: { wallet: walletA } },
      });

      expect(afterEpoch).not.toBe(beforeEpoch);
      expect(listPurchases()).toEqual([]);
    });

    it("walletContextFingerprint never embeds secret keys and distinguishes keypairs", () => {
      const fpA = walletContextFingerprint(walletA);
      const fpB = walletContextFingerprint(walletB);
      expect(fpA).not.toBe(fpB);
      expect(fpA).not.toContain(walletA.secretKey);
      expect(fpB).not.toContain(walletB.secretKey);
    });
  });
});
