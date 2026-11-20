/**
 * Local purchase receipt store for the MindVault MCP server.
 *
 * Successful buys can append receipts under ~/.mindvault/purchases.json.
 * The mindvault_purchase_history tool reads this store with optional filters
 * by resource id and network. Errors are deterministic and agent-safe.
 */

import { createHash, randomBytes } from "crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { dirname, join } from "path";
import { homedir } from "os";
import { explorerTxUrl, resolveExplorerNetwork } from "./stellarExplorer.js";
import type { ExplorerNetwork } from "@mindvault/registry-client";

export const PURCHASE_HISTORY_VERSION = 1 as const;

/**
 * Default epoch when no state-file reset or restore has rotated the purchase
 * history epoch yet. Keeping the default empty preserves compatibility with
 * legacy `purchases.json` files that predate epoch tracking (#211).
 */
export const PURCHASE_HISTORY_EPOCH = "";

/** One locally persisted purchase receipt. */
export interface PurchaseReceipt {
  /** Resource that was purchased. */
  resourceId: string;
  /** USDC amount paid (decimal string). */
  amount: string;
  /** x402 / Stellar network id (e.g. stellar:testnet). */
  network: string;
  /** On-chain payment tx hash when known. */
  txHash: string | null;
  /** ISO-8601 timestamp when the receipt was recorded. */
  timestamp: string;
  /** Server payment id / receipt reference when present. */
  receiptRef: string | null;
  /** Optional resource title for agent-friendly listing. */
  title?: string;
  /**
   * Wallet profile the purchase was made under (#584).
   *
   * Optional because receipts written before this field existed do not have
   * one. Those are reported as {@link UNSCOPED_PROFILE} rather than being
   * attributed to whichever profile happens to be active now — the wallet that
   * paid is not recoverable after the fact, and guessing would put a purchase
   * in the wrong account's history.
   */
  profile?: string;
}

/**
 * Stands in for the profile of a receipt written before profiles were
 * recorded. Also accepted as a filter value, so those receipts remain findable.
 */
export const UNSCOPED_PROFILE = "(unscoped)";

export interface PurchaseHistoryFilter {
  resourceId?: string;
  network?: string;
  /** Case-insensitive free-text match against resource id or title. */
  query?: string;
  /**
   * Wallet profile to scope to (#584). Pass {@link UNSCOPED_PROFILE} to find
   * receipts recorded before profiles were tracked.
   */
  profile?: string;
}

export interface PurchaseHistoryFile {
  version: typeof PURCHASE_HISTORY_VERSION;
  /**
   * State-file epoch the receipts were recorded under; a mismatch against the
   * active epoch drops stale receipts rather than merging across reset or
   * restored state files (#211).
   */
  epoch?: string;
  /**
   * Per-profile one-way SHA-256 fingerprints of the wallet keypair active when
   * receipts were recorded (never stores secret keys). Prevents merging
   * receipts when a stale state backup restores a different wallet's private
   * key context (#211).
   */
  walletContexts?: Record<string, string>;
  purchases: PurchaseReceipt[];
}

export class PurchaseHistoryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PurchaseHistoryError";
  }
}

const DEFAULT_FILE = join(homedir(), ".mindvault", "purchases.json");
const EPOCH_FILE_NAME = ".purchases-epoch";

/** Override path for tests; null restores the default. */
let purchasesFileOverride: string | null = null;
/** Optional epoch override for tests; null reads the persisted epoch file. */
let epochOverride: string | null = null;
/** Optional state-file override for tests; null resolves sibling state.json. */
let stateFileOverride: string | null = null;

/** Test helper: point the store at a temp file (or reset with null). */
export function _setPurchasesFilePath(path: string | null): void {
  purchasesFileOverride = path;
}

/** Test helper: override the active epoch (or pass null to read from disk). */
export function _setPurchaseHistoryEpoch(epoch: string | null): void {
  epochOverride = epoch;
}

/** Test helper: point state-context lookup at a specific state file (or null). */
export function _setPurchaseHistoryStateFilePath(path: string | null): void {
  stateFileOverride = path;
}

export function purchasesFilePath(): string {
  return purchasesFileOverride ?? process.env.MINDVAULT_PURCHASES_FILE ?? DEFAULT_FILE;
}

/** Path of the epoch anchor file paired with the active purchases store. */
export function purchasesEpochFilePath(): string {
  return join(dirname(purchasesFilePath()), EPOCH_FILE_NAME);
}

/** Path of the wallet state file paired with the active purchases store. */
export function purchaseHistoryStateFilePath(): string {
  return stateFileOverride ?? join(dirname(purchasesFilePath()), "state.json");
}

/**
 * Derive a one-way fingerprint for a wallet keypair.
 *
 * Binds recorded receipts to the wallet's private-key context without ever
 * persisting secret key material in `purchases.json`.
 */
export function walletContextFingerprint(wallet: { publicKey: string; secretKey: string }): string {
  return createHash("sha256")
    .update(wallet.publicKey)
    .update("\0")
    .update(wallet.secretKey)
    .digest("hex")
    .slice(0, 32);
}

/** Generate a fresh, unpredictable epoch identifier for reset/restore boundaries. */
export function createPurchaseHistoryEpoch(): string {
  return randomBytes(16).toString("hex");
}

/** Return the active purchase-history epoch (empty string if none has been set). */
export function currentPurchaseHistoryEpoch(): string {
  if (epochOverride !== null) return epochOverride;
  const epochFile = purchasesEpochFilePath();
  if (!existsSync(epochFile)) return PURCHASE_HISTORY_EPOCH;
  try {
    return readFileSync(epochFile, "utf-8").trim();
  } catch {
    return PURCHASE_HISTORY_EPOCH;
  }
}

function writeEpochFile(epoch: string): void {
  const epochFile = purchasesEpochFilePath();
  mkdirSync(dirname(epochFile), { recursive: true });
  writeFileSync(epochFile, `${epoch}\n`, { mode: 0o600 });
}

function isWalletPair(value: unknown): value is { publicKey: string; secretKey: string } {
  if (!value || typeof value !== "object") return false;
  const w = value as Record<string, unknown>;
  return (
    typeof w.publicKey === "string" &&
    w.publicKey.length > 0 &&
    typeof w.secretKey === "string" &&
    w.secretKey.length > 0
  );
}

/** Extract per-profile wallet fingerprints from a persisted or in-memory state object. */
export function extractWalletContexts(raw: unknown): Record<string, string> {
  const contexts: Record<string, string> = {};
  if (!raw || typeof raw !== "object") return contexts;
  const obj = raw as Record<string, unknown>;

  if (obj.profiles && typeof obj.profiles === "object" && !Array.isArray(obj.profiles)) {
    for (const [name, value] of Object.entries(obj.profiles as Record<string, unknown>)) {
      if (!value || typeof value !== "object") continue;
      const wallet = (value as Record<string, unknown>).wallet;
      if (isWalletPair(wallet)) {
        contexts[name] = walletContextFingerprint(wallet);
      }
    }
    return contexts;
  }

  // Legacy single-wallet state shape.
  if (isWalletPair(obj.wallet)) {
    contexts.default = walletContextFingerprint(obj.wallet);
  }
  return contexts;
}

function readActiveWalletContexts(): Record<string, string> | null {
  const stateFile = purchaseHistoryStateFilePath();
  if (!existsSync(stateFile)) return null;
  try {
    const parsed = JSON.parse(readFileSync(stateFile, "utf-8")) as unknown;
    return extractWalletContexts(parsed);
  } catch {
    return null;
  }
}

function parseWalletContexts(raw: unknown): Record<string, string> | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value === "string" && value.length > 0) {
      out[name] = value;
    }
  }
  return Object.keys(out).length > 0 ? out : null;
}

function emptyStore(
  epoch: string = currentPurchaseHistoryEpoch(),
  walletContexts?: Record<string, string> | null,
): PurchaseHistoryFile {
  return {
    version: PURCHASE_HISTORY_VERSION,
    ...(epoch ? { epoch } : {}),
    ...(walletContexts && Object.keys(walletContexts).length > 0 ? { walletContexts } : {}),
    purchases: [],
  };
}

function isReceipt(value: unknown): value is PurchaseReceipt {
  if (!value || typeof value !== "object") return false;
  const r = value as Record<string, unknown>;
  return (
    typeof r.resourceId === "string" &&
    typeof r.amount === "string" &&
    typeof r.network === "string" &&
    typeof r.timestamp === "string" &&
    (r.txHash === null || typeof r.txHash === "string") &&
    (r.receiptRef === null || typeof r.receiptRef === "string") &&
    (r.profile === undefined || typeof r.profile === "string")
  );
}

/** Load the purchase store. Corrupted / missing files yield an empty history. */
export function loadPurchaseHistory(): PurchaseHistoryFile {
  const file = purchasesFilePath();
  const activeEpoch = currentPurchaseHistoryEpoch();
  const activeContexts = readActiveWalletContexts();

  if (!existsSync(file)) return emptyStore(activeEpoch, activeContexts);
  try {
    const raw = JSON.parse(readFileSync(file, "utf-8"));
    if (!raw || typeof raw !== "object" || !Array.isArray(raw.purchases)) {
      return emptyStore(activeEpoch, activeContexts);
    }
    // 1. Epoch isolation: receipts from a previous state file (pre-reset or a
    // restored stale backup) must never merge into the active epoch (#211).
    const fileEpoch = typeof raw.epoch === "string" ? raw.epoch : "";
    if (fileEpoch !== activeEpoch) {
      return emptyStore(activeEpoch, activeContexts);
    }

    const fileContexts = parseWalletContexts(raw.walletContexts);

    // 2. Wallet-context isolation: if a stale state backup replaced state.json
    // with a different wallet's private key context, drop receipts bound to the
    // superseded wallet context rather than merging them (#211).
    const purchases = raw.purchases.filter((item: unknown): item is PurchaseReceipt => {
      if (!isReceipt(item)) return false;
      if (!activeContexts || !fileContexts) return true;

      if (item.profile) {
        const recordedCtx = fileContexts[item.profile];
        const currentCtx = activeContexts[item.profile];
        if (recordedCtx && recordedCtx !== currentCtx) return false;
        return true;
      }

      // Unscoped receipts (no profile) are dropped if any recorded wallet
      // context in the file no longer matches the active state file.
      for (const [name, recordedCtx] of Object.entries(fileContexts)) {
        if (activeContexts[name] !== recordedCtx) return false;
      }
      return true;
    });

    const mergedContexts: Record<string, string> = {};
    if (fileContexts) {
      for (const receipt of purchases) {
        if (receipt.profile && fileContexts[receipt.profile]) {
          mergedContexts[receipt.profile] = fileContexts[receipt.profile];
        }
      }
    }
    if (activeContexts) {
      Object.assign(mergedContexts, activeContexts);
    }

    return {
      version: PURCHASE_HISTORY_VERSION,
      ...(activeEpoch ? { epoch: activeEpoch } : {}),
      ...(Object.keys(mergedContexts).length > 0 ? { walletContexts: mergedContexts } : {}),
      purchases,
    };
  } catch {
    return emptyStore(activeEpoch, activeContexts);
  }
}

function persist(store: PurchaseHistoryFile): void {
  const file = purchasesFilePath();
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(store, null, 2), { mode: 0o600 });
}

/**
 * Advance the purchase-history epoch on `mindvault_reset` so pre-reset receipts
 * (and any stale backup restored over the post-reset file) cannot merge into a
 * new wallet's history (#211).
 */
export function resetPurchaseHistory(
  options: { all?: boolean; profile?: string } = { all: true },
): string {
  const clearAll = options.all !== false || !options.profile;
  const previous = clearAll ? null : loadPurchaseHistory();
  const nextEpoch = createPurchaseHistoryEpoch();

  writeEpochFile(nextEpoch);
  if (epochOverride !== null) {
    epochOverride = nextEpoch;
  }

  if (clearAll || !previous) {
    persist(emptyStore(nextEpoch));
    return nextEpoch;
  }

  const clearedProfile = options.profile!;
  const retained = previous.purchases.filter((receipt) => {
    if (receipt.profile === clearedProfile) return false;
    if (!receipt.profile && clearedProfile === "default") return false;
    return true;
  });

  const nextContexts: Record<string, string> = {};
  if (previous.walletContexts) {
    for (const [name, ctx] of Object.entries(previous.walletContexts)) {
      if (name !== clearedProfile) nextContexts[name] = ctx;
    }
  }
  const activeContexts = readActiveWalletContexts();
  if (activeContexts) {
    for (const [name, ctx] of Object.entries(activeContexts)) {
      if (name !== clearedProfile) nextContexts[name] = ctx;
    }
  }

  persist({
    version: PURCHASE_HISTORY_VERSION,
    epoch: nextEpoch,
    ...(Object.keys(nextContexts).length > 0 ? { walletContexts: nextContexts } : {}),
    purchases: retained,
  });
  return nextEpoch;
}

/**
 * Reconcile purchase history when a state backup is restored via
 * `mindvault_restore_state` (#211).
 *
 * Advances the epoch and drops any receipt whose recorded wallet key context
 * does not match the restored state's wallet context, preventing a stale backup
 * restored after reset from merging receipts across different wallets.
 */
export function reconcilePurchaseHistoryForState(state: {
  profiles: Record<string, { wallet?: { publicKey: string; secretKey: string } }>;
}): string {
  const previous = loadPurchaseHistory();
  const restoredContexts = extractWalletContexts(state);
  const nextEpoch = createPurchaseHistoryEpoch();

  writeEpochFile(nextEpoch);
  if (epochOverride !== null) {
    epochOverride = nextEpoch;
  }

  const prevContexts = previous.walletContexts ?? {};
  const retained = previous.purchases.filter((receipt) => {
    if (!receipt.profile) return false;
    const prevCtx = prevContexts[receipt.profile];
    const nextCtx = restoredContexts[receipt.profile];
    return Boolean(prevCtx && nextCtx && prevCtx === nextCtx);
  });

  persist({
    version: PURCHASE_HISTORY_VERSION,
    epoch: nextEpoch,
    ...(Object.keys(restoredContexts).length > 0 ? { walletContexts: restoredContexts } : {}),
    purchases: retained,
  });
  return nextEpoch;
}

/**
 * Append a purchase receipt. Does not throw on I/O failure — callers that need
 * hard failures should wrap persist themselves; buy paths must stay resilient.
 */
export function recordPurchase(
  input: Omit<PurchaseReceipt, "timestamp"> & { timestamp?: string },
): PurchaseReceipt {
  if (!input.resourceId || typeof input.resourceId !== "string") {
    throw new PurchaseHistoryError("resourceId is required to record a purchase receipt.");
  }
  if (typeof input.amount !== "string") {
    throw new PurchaseHistoryError("amount must be a string (USDC decimal).");
  }
  if (!input.network || typeof input.network !== "string") {
    throw new PurchaseHistoryError("network is required to record a purchase receipt.");
  }

  const receipt: PurchaseReceipt = {
    resourceId: input.resourceId,
    amount: input.amount,
    network: input.network,
    txHash: input.txHash ?? null,
    timestamp: input.timestamp ?? new Date().toISOString(),
    receiptRef: input.receiptRef ?? null,
    ...(input.title ? { title: input.title } : {}),
    ...(input.profile ? { profile: input.profile } : {}),
  };

  const store = loadPurchaseHistory();
  const activeEpoch = currentPurchaseHistoryEpoch();
  const activeContexts = readActiveWalletContexts();

  if (activeEpoch) {
    store.epoch = activeEpoch;
  }
  if (activeContexts && Object.keys(activeContexts).length > 0) {
    store.walletContexts = { ...(store.walletContexts ?? {}), ...activeContexts };
  }
  store.purchases.push(receipt);
  persist(store);
  return receipt;
}

/** Normalize optional filter args; reject non-string values deterministically. */
export function normalizePurchaseHistoryFilter(
  args: Record<string, unknown> | undefined,
): PurchaseHistoryFilter {
  if (!args) return {};
  const filter: PurchaseHistoryFilter = {};

  if (args.resourceId !== undefined && args.resourceId !== null && args.resourceId !== "") {
    if (typeof args.resourceId !== "string") {
      throw new PurchaseHistoryError("Invalid resourceId filter: expected a string resource id.");
    }
    filter.resourceId = args.resourceId.trim();
    if (!filter.resourceId) {
      throw new PurchaseHistoryError("Invalid resourceId filter: expected a non-empty string.");
    }
  }

  if (args.profile !== undefined && args.profile !== null && args.profile !== "") {
    if (typeof args.profile !== "string") {
      throw new PurchaseHistoryError(
        "Invalid profile filter: expected a string profile name (e.g. buyer.alice).",
      );
    }
    filter.profile = args.profile.trim();
    if (!filter.profile) {
      throw new PurchaseHistoryError("Invalid profile filter: expected a non-empty string.");
    }
  }

  if (args.network !== undefined && args.network !== null && args.network !== "") {
    if (typeof args.network !== "string") {
      throw new PurchaseHistoryError(
        "Invalid network filter: expected a string (e.g. stellar:testnet).",
      );
    }
    filter.network = args.network.trim();
    if (!filter.network) {
      throw new PurchaseHistoryError(
        "Invalid network filter: expected a non-empty string (e.g. stellar:testnet).",
      );
    }
  }

  if (args.query !== undefined && args.query !== null && args.query !== "") {
    if (typeof args.query !== "string") {
      throw new PurchaseHistoryError("Invalid query filter: expected a string.");
    }
    filter.query = args.query.trim();
    if (!filter.query) {
      throw new PurchaseHistoryError("Invalid query filter: expected a non-empty string.");
    }
  }

  return filter;
}

/**
 * List receipts newest-first, optionally filtered by resourceId and/or network
 * (exact, case-sensitive match).
 */
export function listPurchases(filter: PurchaseHistoryFilter = {}): PurchaseReceipt[] {
  const { purchases } = loadPurchaseHistory();
  const filtered = purchases.filter((p) => {
    if (filter.resourceId && p.resourceId !== filter.resourceId) return false;
    if (filter.network && p.network !== filter.network) return false;
    if (filter.profile && profileOf(p) !== filter.profile) return false;
    if (filter.query) {
      const query = filter.query.toLocaleLowerCase();
      if (
        !p.resourceId.toLocaleLowerCase().includes(query) &&
        !(p.title ?? "").toLocaleLowerCase().includes(query)
      ) {
        return false;
      }
    }
    return true;
  });
  return filtered.sort((a, b) =>
    a.timestamp < b.timestamp ? 1 : a.timestamp > b.timestamp ? -1 : 0,
  );
}

/**
 * The profile a receipt belongs to, or {@link UNSCOPED_PROFILE} for one
 * written before the field existed.
 */
export function profileOf(receipt: PurchaseReceipt): string {
  return receipt.profile ?? UNSCOPED_PROFILE;
}

/** Every profile present in the store, sorted — for agent-facing summaries. */
export function purchaseProfiles(): string[] {
  const { purchases } = loadPurchaseHistory();
  return [...new Set(purchases.map(profileOf))].sort();
}

/** Agent-facing formatting for the purchase history tool. */
export function formatPurchaseHistory(
  receipts: PurchaseReceipt[],
  filter: PurchaseHistoryFilter = {},
  explorerNetwork: ExplorerNetwork = resolveExplorerNetwork(),
): string {
  if (receipts.length === 0) {
    // Naming the profile that was searched turns "no results" into something
    // actionable: the usual cause is looking in the wrong profile.
    const scope = filter.profile ? ` in profile "${filter.profile}"` : "";
    return JSON.stringify(
      {
        count: 0,
        purchases: [],
        ...(filter.profile ? { profile: filter.profile } : {}),
        message: `No purchase receipts match the given filters${scope} (or none have been recorded yet).`,
      },
      null,
      2,
    );
  }
  return JSON.stringify(
    {
      count: receipts.length,
      ...(filter.profile ? { profile: filter.profile } : {}),
      purchases: receipts.map((r) => ({
        ...r,
        // Convenience field: the Stellar Expert explorer URL for the settlement
        // transaction. Consumers no longer need to join txHash with
        // mindvault_tx_status externally — the link is pre-resolved and always
        // null when no hash was recorded (e.g. buy completed before hash was
        // available). Use mindvault_tx_status to check live settlement status.
        explorerUrl: explorerTxUrl(r.txHash, explorerNetwork),
      })),
    },
    null,
    2,
  );
}

/** Read-only tool entrypoint used by the MCP server. */
export function purchaseHistoryTool(args?: Record<string, unknown>): string {
  const filter = normalizePurchaseHistoryFilter(args);
  return formatPurchaseHistory(listPurchases(filter), filter);
}
/** Test helper: wipe the configured purchases file content. */
export function _clearPurchases(): void {
  persist(emptyStore());
}
