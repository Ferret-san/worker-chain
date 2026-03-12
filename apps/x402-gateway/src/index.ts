import type { PublicChainReader } from "@worker-chain/publisher";
import { createOnchainDbPublicChainStore } from "@worker-chain/publisher";

import { loadX402GatewayConfig, type X402GatewayBindings } from "./config.js";
import { handleGatewayRequest } from "./gateway.js";
import { QuoteStoreController } from "./quote-store.js";
import type { DurableObjectStateLike } from "./runtime-types.js";

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      "cache-control": "no-store",
      "content-type": "application/json",
    },
  });
}

async function parseJson(request: Request): Promise<unknown> {
  try {
    return await request.json();
  } catch {
    return null;
  }
}

export class QuoteStoreDurableObject {
  private readonly controller: QuoteStoreController;

  public constructor(
    state: DurableObjectStateLike,
    env: X402GatewayBindings,
    nowMs: () => number = () => Date.now(),
  ) {
    const config = loadX402GatewayConfig(env as unknown as Record<string, unknown>);
    this.controller = new QuoteStoreController(state.storage, config.payment, nowMs);
  }

  public async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    if (request.method === "POST" && url.pathname === "/quotes") {
      const body = await parseJson(request);
      const resourcePath =
        body && typeof body === "object" && "resourcePath" in body && typeof body.resourcePath === "string"
          ? body.resourcePath
          : null;
      const resourceQuery =
        body && typeof body === "object" && "resourceQuery" in body && typeof body.resourceQuery === "string"
          ? body.resourceQuery
          : null;
      const resourceKey =
        body && typeof body === "object" && "resourceKey" in body && typeof body.resourceKey === "string"
          ? body.resourceKey
          : null;
      if (!resourcePath || resourceQuery === null || !resourceKey) {
        return jsonResponse(
          { ok: false, error: { code: "ERR_BAD_QUOTE_REQUEST", message: "resourcePath, resourceQuery, and resourceKey are required" } },
          400,
        );
      }
      return jsonResponse({ ok: true, quote: await this.controller.createQuote({ resourcePath, resourceQuery, resourceKey }) }, 201);
    }

    const quoteIdMatch = /^\/quotes\/([^/]+)$/u.exec(url.pathname);
    if (request.method === "GET" && quoteIdMatch) {
      const loaded = await this.controller.getQuote(quoteIdMatch[1]!);
      if (!loaded.ok) {
        return jsonResponse({ ok: false, error: loaded }, 404);
      }
      return jsonResponse({ ok: true, quote: loaded.quote });
    }

    const redeemMatch = /^\/quotes\/([^/]+)\/redeem$/u.exec(url.pathname);
    if (request.method === "POST" && redeemMatch) {
      const body = await parseJson(request);
      const txId = body && typeof body === "object" && "txId" in body && typeof body.txId === "string" ? body.txId : null;
      if (!txId) {
        return jsonResponse({ ok: false, error: { code: "ERR_BAD_REDEMPTION_REQUEST", message: "txId is required" } }, 400);
      }
      const result = await this.controller.redeemQuote(redeemMatch[1]!, txId);
      if (!result.ok) {
        const status = result.code === "QUOTE_NOT_FOUND" ? 404 : result.code === "QUOTE_EXPIRED" ? 410 : 409;
        return jsonResponse({ ok: false, error: result }, status);
      }
      return jsonResponse({ ok: true, quote: result.quote });
    }

    return jsonResponse({ ok: false, error: { code: "ERR_NOT_FOUND", message: "not found" } }, 404);
  }
}

export interface X402GatewayWorkerDependencies {
  publicChain?: PublicChainReader;
  fetchImpl?: typeof fetch;
  nowMs?: () => number;
}

export function createX402GatewayWorker(dependencies: X402GatewayWorkerDependencies = {}) {
  let cachedConfig: ReturnType<typeof loadX402GatewayConfig> | undefined;
  let cachedPublicChain: PublicChainReader | undefined;

  return {
    async fetch(request: Request, env: X402GatewayBindings): Promise<Response> {
      const config = cachedConfig ?? loadX402GatewayConfig(env as unknown as Record<string, unknown>);
      cachedConfig = config;

      const publicChain =
        dependencies.publicChain ??
        cachedPublicChain ??
        createOnchainDbPublicChainStore(config.onchainDb);
      cachedPublicChain = publicChain;

      return handleGatewayRequest(request, env, config, {
        publicChain,
        fetchImpl: dependencies.fetchImpl ?? fetch,
        nowMs: dependencies.nowMs ?? (() => Date.now()),
      });
    },
  };
}

const worker = createX402GatewayWorker();

export default worker;
