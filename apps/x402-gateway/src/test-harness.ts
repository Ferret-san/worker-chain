import type { PublicChainReader } from "@worker-chain/publisher";

import type { X402GatewayBindings } from "./config.js";
import { QuoteStoreDurableObject, createX402GatewayWorker } from "./index.js";
import type {
  DurableObjectNamespaceLike,
  DurableObjectStateLike,
  DurableObjectStorageLike,
  DurableObjectStubLike,
} from "./runtime-types.js";

class InMemoryDurableObjectStorage implements DurableObjectStorageLike {
  private readonly data = new Map<string, unknown>();

  public async get<T>(key: string): Promise<T | undefined> {
    return this.data.get(key) as T | undefined;
  }

  public async put<T>(key: string, value: T): Promise<void> {
    this.data.set(key, structuredClone(value));
  }
}

class InMemoryDurableObjectNamespace implements DurableObjectNamespaceLike {
  private readonly storages = new Map<string, InMemoryDurableObjectStorage>();

  private readonly objects = new Map<string, QuoteStoreDurableObject>();

  public constructor(
    private readonly env: Omit<X402GatewayBindings, "QUOTE_STORE_DO">,
    private readonly nowMs: () => number,
  ) {}

  public idFromName(name: string): string {
    return name;
  }

  public get(id: unknown): DurableObjectStubLike {
    const name = String(id);
    return {
      fetch: (request) => this.getObject(name).fetch(request),
    };
  }

  private getObject(name: string): QuoteStoreDurableObject {
    let object = this.objects.get(name);
    if (object) {
      return object;
    }
    let storage = this.storages.get(name);
    if (!storage) {
      storage = new InMemoryDurableObjectStorage();
      this.storages.set(name, storage);
    }
    const state: DurableObjectStateLike = { storage };
    object = new QuoteStoreDurableObject(state, { ...this.env, QUOTE_STORE_DO: this }, this.nowMs);
    this.objects.set(name, object);
    return object;
  }
}

export class X402GatewayHarness {
  private readonly namespace: InMemoryDurableObjectNamespace;

  private readonly worker;

  public readonly env: X402GatewayBindings;

  public constructor(
    bindings: Omit<X402GatewayBindings, "QUOTE_STORE_DO">,
    publicChain: PublicChainReader,
    fetchImpl: typeof fetch,
    nowMs: () => number = () => Date.now(),
  ) {
    this.namespace = new InMemoryDurableObjectNamespace(bindings, nowMs);
    this.worker = createX402GatewayWorker({ publicChain, fetchImpl, nowMs });
    this.env = { ...bindings, QUOTE_STORE_DO: this.namespace };
  }

  public async fetch(path: string, init?: RequestInit): Promise<Response> {
    return this.worker.fetch(new Request(`https://x402-gateway.test${path}`, init), this.env);
  }
}
