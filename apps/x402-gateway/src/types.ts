export const NATIVE_PAYMENT_ASSET = "native" as const;

export interface QuoteRecord {
  quoteId: string;
  method: "GET";
  resourcePath: string;
  resourceQuery: string;
  resourceKey: string;
  amount: string;
  asset: string;
  treasuryOwnerPubkeyHash: string;
  createdAtMs: number;
  expiresAtMs: number;
  redeemedAtMs?: number;
  redeemedTxId?: string;
}

export interface CreateQuoteInput {
  resourcePath: string;
  resourceQuery: string;
  resourceKey: string;
}

export type QuoteLookupResult =
  | { ok: true; quote: QuoteRecord }
  | { ok: false; code: "QUOTE_NOT_FOUND"; message: string };

export type QuoteRedemptionResult =
  | { ok: true; quote: QuoteRecord }
  | { ok: false; code: "QUOTE_NOT_FOUND" | "QUOTE_EXPIRED" | "QUOTE_ALREADY_REDEEMED" | "PAYMENT_TX_ALREADY_USED"; message: string };

export type PaymentVerificationResult =
  | { ok: true }
  | {
      ok: false;
      code:
        | "PAYMENT_TX_NOT_FOUND"
        | "PAYMENT_TX_NOT_IN_BLOCK"
        | "PAYMENT_TX_DECODE_FAILED"
        | "PAYMENT_TX_ID_MISMATCH"
        | "PAYMENT_TX_TYPE_INVALID"
        | "PAYMENT_PAYEE_MISMATCH"
        | "PAYMENT_ASSET_MISMATCH"
        | "PAYMENT_AMOUNT_MISMATCH";
      message: string;
    };
