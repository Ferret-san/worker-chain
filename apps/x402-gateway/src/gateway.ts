import type { PublicChainReader } from "@worker-chain/publisher";

import type { LoadedX402GatewayConfig, X402GatewayBindings } from "./config.js";
import type { QuoteRecord } from "./types.js";
import { NATIVE_PAYMENT_ASSET } from "./types.js";
import { verifyPaymentProof } from "./payment.js";

const PAID_PREFIX = "/paid";
const PAYMENT_QUOTE_HEADER = "x-payment-quote-id";
const PAYMENT_TX_HEADER = "x-payment-tx-id";
const PAYMENT_QUERY_PARAMS = new Set([
  PAYMENT_QUOTE_HEADER,
  PAYMENT_TX_HEADER,
  "payment_quote_id",
  "payment_tx_id",
  "paymentQuoteId",
  "paymentTxId",
]);

interface GatewayDependencies {
  publicChain: PublicChainReader;
  fetchImpl: typeof fetch;
  nowMs: () => number;
}

interface PaymentProofInput {
  quoteId?: string;
  txId?: string;
}

interface ProtectedResource {
  path: string;
  query: string;
  resourceKey: string;
}

function jsonResponse(payload: unknown, status = 200, headers?: HeadersInit): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      "cache-control": "no-store",
      "content-type": "application/json",
      ...headers,
    },
  });
}

function canonicalizeProtectedResource(url: URL): ProtectedResource | null {
  if (!url.pathname.startsWith(PAID_PREFIX)) {
    return null;
  }

  const trimmedPath = url.pathname.slice(PAID_PREFIX.length);
  const path = trimmedPath.length === 0 ? "/" : trimmedPath;
  const searchParams = new URLSearchParams(url.search);
  for (const key of PAYMENT_QUERY_PARAMS) {
    searchParams.delete(key);
  }
  searchParams.sort();
  const query = searchParams.toString();
  return {
    path,
    query,
    resourceKey: query ? `${path}?${query}` : path,
  };
}

function extractPaymentProof(request: Request, url: URL): PaymentProofInput {
  const searchParams = url.searchParams;
  const quoteId =
    request.headers.get(PAYMENT_QUOTE_HEADER) ??
    searchParams.get(PAYMENT_QUOTE_HEADER) ??
    searchParams.get("payment_quote_id") ??
    searchParams.get("paymentQuoteId") ??
    undefined;
  const txId =
    request.headers.get(PAYMENT_TX_HEADER) ??
    searchParams.get(PAYMENT_TX_HEADER) ??
    searchParams.get("payment_tx_id") ??
    searchParams.get("paymentTxId") ??
    undefined;
  return {
    ...(quoteId ? { quoteId } : {}),
    ...(txId ? { txId } : {}),
  };
}

function quoteDoStub(env: X402GatewayBindings) {
  const id = env.QUOTE_STORE_DO.idFromName("main");
  return env.QUOTE_STORE_DO.get(id);
}

async function parseJson<T>(response: Response): Promise<T> {
  return (await response.json()) as T;
}

async function createQuote(env: X402GatewayBindings, resource: ProtectedResource): Promise<QuoteRecord> {
  const response = await quoteDoStub(env).fetch(
    new Request("https://quote-store/quotes", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        resourcePath: resource.path,
        resourceQuery: resource.query,
        resourceKey: resource.resourceKey,
      }),
    }),
  );
  if (!response.ok) {
    throw new Error(`quote creation failed with ${response.status}`);
  }
  const body = await parseJson<{ quote: QuoteRecord }>(response);
  return body.quote;
}

async function getQuote(env: X402GatewayBindings, quoteId: string): Promise<QuoteRecord | null> {
  const response = await quoteDoStub(env).fetch(new Request(`https://quote-store/quotes/${quoteId}`));
  if (response.status === 404) {
    return null;
  }
  if (!response.ok) {
    throw new Error(`quote lookup failed with ${response.status}`);
  }
  const body = await parseJson<{ quote: QuoteRecord }>(response);
  return body.quote;
}

async function redeemQuote(
  env: X402GatewayBindings,
  quoteId: string,
  txId: string,
): Promise<{ ok: true; quote: QuoteRecord } | { ok: false; code: string; message: string }> {
  const response = await quoteDoStub(env).fetch(
    new Request(`https://quote-store/quotes/${quoteId}/redeem`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ txId }),
    }),
  );
  const body = await parseJson<{ quote?: QuoteRecord; error?: { code: string; message: string } }>(response);
  if (response.ok && body.quote) {
    return { ok: true, quote: body.quote };
  }
  return {
    ok: false,
    code: body.error?.code ?? "QUOTE_REDEMPTION_FAILED",
    message: body.error?.message ?? `quote redemption failed with ${response.status}`,
  };
}

function paymentDescription(resource: ProtectedResource): string {
  return `Demo x402 payment for verified Query API resource ${resource.resourceKey}`;
}

function paymentRequiredResponse(
  config: LoadedX402GatewayConfig,
  quote: QuoteRecord,
  resource: ProtectedResource,
  nowMs: number,
  error?: { code: string; message: string },
): Response {
  const expiresAtSeconds = Math.floor(quote.expiresAtMs / 1000);
  const timeoutSeconds = Math.max(1, Math.ceil((quote.expiresAtMs - nowMs) / 1000));
  return jsonResponse(
    {
      ok: false,
      error: error ?? { code: "PAYMENT_REQUIRED", message: "payment proof is required for this resource" },
      payment: {
        quoteId: quote.quoteId,
        resource: resource.resourceKey,
        description: paymentDescription(resource),
        expiresAt: expiresAtSeconds,
        expiresAtMs: quote.expiresAtMs,
        network: config.payment.network,
        asset: quote.asset,
        amountRaw: quote.amount,
        treasuryOwnerPubkeyHash: quote.treasuryOwnerPubkeyHash,
        paymentMethod: "worker-chain-transfer",
        proofHeaders: {
          quoteId: PAYMENT_QUOTE_HEADER,
          txId: PAYMENT_TX_HEADER,
        },
        allOptions: [
          {
            scheme: "exact",
            network: config.payment.network,
            maxAmountRequired: quote.amount,
            payTo: quote.treasuryOwnerPubkeyHash,
            asset: quote.asset,
            resource: quote.resourceKey,
            description: paymentDescription(resource),
            mimeType: "application/json",
            maxTimeoutSeconds: timeoutSeconds,
            extra: {
              demo: true,
              proofSource: "onchaindb-finalized-ledger",
              paymentRail: quote.asset === NATIVE_PAYMENT_ASSET ? "worker-chain-v1-native" : "worker-chain-v2-asset",
              proofHeaders: {
                quoteId: PAYMENT_QUOTE_HEADER,
                txId: PAYMENT_TX_HEADER,
              },
            },
          },
        ],
      },
    },
    402,
    { [PAYMENT_QUOTE_HEADER]: quote.quoteId },
  );
}

function joinPath(basePath: string, path: string): string {
  const normalizedBase = basePath.endsWith("/") ? basePath.slice(0, -1) : basePath;
  const normalizedPath = path.startsWith("/") ? path : `/${path}`;
  const combined = `${normalizedBase}${normalizedPath}`;
  return combined.length === 0 ? "/" : combined;
}

function buildProxyUrl(baseUrl: string, resource: ProtectedResource): URL {
  const target = new URL(baseUrl);
  target.pathname = joinPath(target.pathname, resource.path);
  target.search = resource.query;
  return target;
}

async function proxyVerifiedQuery(
  request: Request,
  config: LoadedX402GatewayConfig,
  resource: ProtectedResource,
  fetchImpl: typeof fetch,
): Promise<Response> {
  const headers = new Headers(request.headers);
  headers.delete(PAYMENT_QUOTE_HEADER);
  headers.delete(PAYMENT_TX_HEADER);

  const proxyRequest = new Request(buildProxyUrl(config.queryApiBaseUrl, resource).toString(), {
    method: "GET",
    headers,
  });
  return fetchImpl(proxyRequest);
}

export async function handleGatewayRequest(
  request: Request,
  env: X402GatewayBindings,
  config: LoadedX402GatewayConfig,
  dependencies: GatewayDependencies,
): Promise<Response> {
  const url = new URL(request.url);

  if (request.method === "GET" && url.pathname === "/healthz") {
    return jsonResponse({
      ok: true,
      network: config.payment.network,
      paymentAsset: config.payment.asset,
      queryApiBaseUrl: config.queryApiBaseUrl,
    });
  }

  const resource = canonicalizeProtectedResource(url);
  if (!resource) {
    return jsonResponse({ ok: false, error: { code: "ERR_NOT_FOUND", message: "not found" } }, 404);
  }
  if (request.method !== "GET") {
    return jsonResponse(
      { ok: false, error: { code: "ERR_METHOD_NOT_ALLOWED", message: "only GET /paid/* routes are supported" } },
      405,
      { allow: "GET" },
    );
  }

  const proof = extractPaymentProof(request, url);
  const nowMs = dependencies.nowMs();
  if (!proof.quoteId || !proof.txId) {
    const quote = await createQuote(env, resource);
    return paymentRequiredResponse(config, quote, resource, nowMs);
  }

  const quote = await getQuote(env, proof.quoteId);
  if (!quote) {
    const freshQuote = await createQuote(env, resource);
    return paymentRequiredResponse(config, freshQuote, resource, nowMs, {
      code: "QUOTE_NOT_FOUND",
      message: "payment quote was not found; request a fresh quote",
    });
  }
  if (quote.resourceKey !== resource.resourceKey) {
    const freshQuote = await createQuote(env, resource);
    return paymentRequiredResponse(config, freshQuote, resource, nowMs, {
      code: "QUOTE_RESOURCE_MISMATCH",
      message: "payment quote does not match this protected resource",
    });
  }
  if (nowMs > quote.expiresAtMs) {
    const freshQuote = await createQuote(env, resource);
    return paymentRequiredResponse(config, freshQuote, resource, nowMs, {
      code: "QUOTE_EXPIRED",
      message: "payment quote has expired; request a new quote",
    });
  }

  const verification = await verifyPaymentProof(dependencies.publicChain, quote, proof.txId);
  if (!verification.ok) {
    return paymentRequiredResponse(config, quote, resource, nowMs, verification);
  }

  const redemption = await redeemQuote(env, quote.quoteId, proof.txId);
  if (!redemption.ok) {
    if (redemption.code === "QUOTE_EXPIRED") {
      const freshQuote = await createQuote(env, resource);
      return paymentRequiredResponse(config, freshQuote, resource, nowMs, redemption);
    }
    if (redemption.code === "QUOTE_ALREADY_REDEEMED" || redemption.code === "PAYMENT_TX_ALREADY_USED") {
      return jsonResponse({ ok: false, error: redemption }, 409);
    }
    return paymentRequiredResponse(config, quote, resource, nowMs, redemption);
  }

  return proxyVerifiedQuery(request, config, resource, dependencies.fetchImpl);
}
