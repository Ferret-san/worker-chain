import type { SequencerBindings } from "./config.js";
import type { PublicChainStore } from "@worker-chain/publisher";
import { ChainDurableObject, createSequencerWorker } from "./index.js";
import type {
  DurableObjectNamespaceLike,
  DurableObjectStateLike,
  DurableObjectStorageLike,
  DurableObjectStubLike,
} from "./runtime-types.js";

class InMemoryDurableObjectStorage implements DurableObjectStorageLike {
  private readonly data = new Map<string, unknown>();

  private alarm: number | null = null;

  public async get<T>(key: string): Promise<T | undefined> {
    return this.data.get(key) as T | undefined;
  }

  public async put<T>(key: string, value: T): Promise<void> {
    this.data.set(key, structuredClone(value));
  }

  public async getAlarm(): Promise<number | null> {
    return this.alarm;
  }

  public async setAlarm(scheduledTime: number | Date): Promise<void> {
    this.alarm = typeof scheduledTime === "number" ? scheduledTime : scheduledTime.getTime();
  }

  public async deleteAlarm(): Promise<void> {
    this.alarm = null;
  }
}

class InMemoryDurableObjectNamespace implements DurableObjectNamespaceLike {
  private readonly storages = new Map<string, InMemoryDurableObjectStorage>();

  private readonly objects = new Map<string, ChainDurableObject>();

  public constructor(
    private readonly env: Omit<SequencerBindings, "CHAIN_DO">,
    private readonly publicChainStore: PublicChainStore,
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

  public async fireAlarm(name = "main"): Promise<void> {
    await this.getObject(name).alarm();
  }

  private getObject(name: string): ChainDurableObject {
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
    object = new ChainDurableObject(state, { ...this.env, CHAIN_DO: this }, this.publicChainStore);
    this.objects.set(name, object);
    return object;
  }
}

export class SequencerWorkerHarness {
  private readonly namespace: InMemoryDurableObjectNamespace;

  private readonly worker = createSequencerWorker();

  public readonly env: SequencerBindings;

  public constructor(bindings: Omit<SequencerBindings, "CHAIN_DO">, publicChainStore: PublicChainStore) {
    this.namespace = new InMemoryDurableObjectNamespace(bindings, publicChainStore);
    this.env = { ...bindings, CHAIN_DO: this.namespace };
  }

  public async fetch(path: string, init?: RequestInit): Promise<Response> {
    return this.worker.fetch(new Request(`https://worker-chain.test${path}`, init), this.env);
  }

  public async fireAlarm(): Promise<void> {
    await this.namespace.fireAlarm();
  }
}
