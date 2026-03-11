import type { PublicChainStore } from "@worker-chain/publisher";
import { createOnchainDbPublicChainStore } from "@worker-chain/publisher";

import { deserializeBlockRecord, type StoredBlockRecord } from "./snapshot.js";
import { loadSequencerConfig, type SequencerBindings } from "./config.js";
import { SequencerDurableObjectController } from "./controller.js";
import type { DurableObjectStateLike } from "./runtime-types.js";

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json" },
  });
}

async function parseJson(request: Request): Promise<unknown> {
  try {
    return await request.json();
  } catch {
    return null;
  }
}

export class ChainDurableObject {
  private readonly controller: SequencerDurableObjectController;

  private readonly adminToken: string;

  public constructor(state: DurableObjectStateLike, env: SequencerBindings, publicChainStore?: PublicChainStore) {
    const loaded = loadSequencerConfig(env as unknown as Record<string, unknown>);
    this.controller = new SequencerDurableObjectController(
      state.storage,
      loaded.chainConfig,
      loaded.sequencerPrivateKey,
      publicChainStore ?? createOnchainDbPublicChainStore(loaded.onchainDb),
      loaded.env.BLOCK_INTERVAL_MS,
      loaded.env.PUBLICATION_RETRY_MS,
    );
    this.adminToken = loaded.env.ADMIN_TOKEN;
  }

  public async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    if (request.method === "GET" && url.pathname === "/healthz") {
      return jsonResponse({ ok: true, ...(await this.controller.getStatus()) });
    }

    if (request.method === "POST" && (url.pathname === "/v1/tx" || url.pathname === "/v2/tx")) {
      const body = await parseJson(request);
      const rawTxHex =
        body && typeof body === "object" && "rawTxHex" in body && typeof body.rawTxHex === "string"
          ? body.rawTxHex
          : null;
      if (!rawTxHex || !/^[0-9a-f]+$/u.test(rawTxHex)) {
        return jsonResponse({ ok: false, error: { code: "ERR_MALFORMED_TX", message: "rawTxHex is required" } }, 400);
      }
      const result = await this.controller.submitRawTransaction(rawTxHex, { allowAdmin: false });
      if (!result.ok) {
        return jsonResponse({ ok: false, error: { code: result.code, message: result.message } }, 400);
      }
      return jsonResponse({ ok: true, txId: result.txIdHex }, 202);
    }

    if (request.method === "POST" && url.pathname === "/v2/admin/tx") {
      if (request.headers.get("x-admin-token") !== this.adminToken) {
        return jsonResponse({ ok: false, error: { code: "ERR_UNAUTHORIZED", message: "admin token is required" } }, 403);
      }
      const body = await parseJson(request);
      const rawTxHex =
        body && typeof body === "object" && "rawTxHex" in body && typeof body.rawTxHex === "string"
          ? body.rawTxHex
          : null;
      if (!rawTxHex || !/^[0-9a-f]+$/u.test(rawTxHex)) {
        return jsonResponse({ ok: false, error: { code: "ERR_MALFORMED_TX", message: "rawTxHex is required" } }, 400);
      }
      const result = await this.controller.submitRawTransaction(rawTxHex, { allowAdmin: true });
      if (!result.ok) {
        return jsonResponse({ ok: false, error: { code: result.code, message: result.message } }, 400);
      }
      return jsonResponse({ ok: true, txId: result.txIdHex }, 202);
    }

    if (request.method === "POST" && url.pathname === "/admin/bootstrap") {
      if (request.headers.get("x-admin-token") !== this.adminToken) {
        return jsonResponse({ ok: false, error: { code: "ERR_UNAUTHORIZED", message: "admin token is required" } }, 403);
      }
      const body = await parseJson(request);
      const storedBlock =
        body && typeof body === "object" && "block" in body ? (body.block as StoredBlockRecord) : null;
      if (!storedBlock) {
        return jsonResponse({ ok: false, error: { code: "ERR_BAD_GENESIS", message: "block payload is required" } }, 400);
      }
      try {
        const result = await this.controller.bootstrapGenesis(deserializeBlockRecord(storedBlock));
        return jsonResponse(result, result.alreadyBootstrapped ? 200 : 201);
      } catch (error) {
        return jsonResponse(
          {
            ok: false,
            error: {
              code: "ERR_BAD_GENESIS",
              message: error instanceof Error ? error.message : "bootstrap failed",
            },
          },
          400,
        );
      }
    }

    return jsonResponse({ ok: false, error: { code: "ERR_NOT_FOUND", message: "not found" } }, 404);
  }

  public async alarm(): Promise<void> {
    await this.controller.handleAlarm();
  }
}

export function createSequencerWorker() {
  return {
    async fetch(request: Request, env: SequencerBindings): Promise<Response> {
      const id = env.CHAIN_DO.idFromName("main");
      return env.CHAIN_DO.get(id).fetch(request);
    },
  };
}

const worker = createSequencerWorker();

export default worker;
