import type { PaymentRuntimeConfig } from "./config.js";
import type { DurableObjectStorageLike } from "./runtime-types.js";
import type { CreateQuoteInput, QuoteLookupResult, QuoteRecord, QuoteRedemptionResult } from "./types.js";

const QUOTE_SEQUENCE_KEY = "quote-sequence";

function quoteStorageKey(quoteId: string): string {
  return `quote:${quoteId}`;
}

function redemptionStorageKey(txId: string): string {
  return `redemption:${txId}`;
}

export class QuoteStoreController {
  public constructor(
    private readonly storage: DurableObjectStorageLike,
    private readonly payment: PaymentRuntimeConfig,
    private readonly nowMs: () => number = () => Date.now(),
  ) {}

  public async createQuote(input: CreateQuoteInput): Promise<QuoteRecord> {
    const nextSequence = (await this.readSequence()) + 1n;
    await this.storage.put(QUOTE_SEQUENCE_KEY, nextSequence.toString());

    const createdAtMs = this.nowMs();
    const quote: QuoteRecord = {
      quoteId: crypto.randomUUID(),
      method: "GET",
      resourcePath: input.resourcePath,
      resourceQuery: input.resourceQuery,
      resourceKey: input.resourceKey,
      amount: (this.payment.priceUnits + nextSequence).toString(),
      asset: this.payment.asset,
      treasuryOwnerPubkeyHash: this.payment.treasuryOwnerPubkeyHash,
      createdAtMs,
      expiresAtMs: createdAtMs + this.payment.quoteTtlMs,
    };

    await this.storage.put(quoteStorageKey(quote.quoteId), quote);
    return quote;
  }

  public async getQuote(quoteId: string): Promise<QuoteLookupResult> {
    const quote = await this.storage.get<QuoteRecord>(quoteStorageKey(quoteId));
    if (!quote) {
      return { ok: false, code: "QUOTE_NOT_FOUND", message: "quote not found" };
    }
    return { ok: true, quote };
  }

  public async redeemQuote(quoteId: string, txId: string): Promise<QuoteRedemptionResult> {
    const loaded = await this.getQuote(quoteId);
    if (!loaded.ok) {
      return loaded;
    }

    const quote = loaded.quote;
    if (this.nowMs() > quote.expiresAtMs) {
      return { ok: false, code: "QUOTE_EXPIRED", message: "quote has expired" };
    }
    if (quote.redeemedAtMs !== undefined) {
      return { ok: false, code: "QUOTE_ALREADY_REDEEMED", message: "quote has already been redeemed" };
    }

    const existingRedemption = await this.storage.get<string>(redemptionStorageKey(txId));
    if (existingRedemption) {
      return { ok: false, code: "PAYMENT_TX_ALREADY_USED", message: "payment proof has already been used" };
    }

    const updatedQuote: QuoteRecord = {
      ...quote,
      redeemedAtMs: this.nowMs(),
      redeemedTxId: txId,
    };
    await this.storage.put(quoteStorageKey(quoteId), updatedQuote);
    await this.storage.put(redemptionStorageKey(txId), quoteId);
    return { ok: true, quote: updatedQuote };
  }

  private async readSequence(): Promise<bigint> {
    const stored = await this.storage.get<string>(QUOTE_SEQUENCE_KEY);
    return stored ? BigInt(stored) : 0n;
  }
}
