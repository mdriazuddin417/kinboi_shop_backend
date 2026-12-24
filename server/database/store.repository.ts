import {
  BadRequestException,
  Injectable,
  InternalServerErrorException,
  type OnModuleDestroy,
  type OnModuleInit,
} from "@nestjs/common";
import { MongoClient, type Collection } from "mongodb";
import { createAdmin, createStore } from "./create-store";
import type { Store } from "./store.types";

const STORE_ID = "kinboi";
const DEFAULT_CACHE_TTL_MS = 5_000;
type StoreDocument = Store & { _id: string };
export type SnapshotCacheStatus = "HIT" | "MISS" | "REVALIDATED";
export type CachedSnapshot = {
  store: Readonly<Store>;
  cache: SnapshotCacheStatus;
};

function readCacheTtlMs() {
  const raw = process.env.STORE_CACHE_TTL_MS;
  if (raw === undefined || raw === "") return DEFAULT_CACHE_TTL_MS;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : DEFAULT_CACHE_TTL_MS;
}

@Injectable()
export class StoreRepository implements OnModuleInit, OnModuleDestroy {
  private client?: MongoClient;
  private collection!: Collection<StoreDocument>;
  private state!: StoreDocument;
  private pending = Promise.resolve();
  private readonly cacheTtlMs = readCacheTtlMs();
  private lastSyncedAt = 0;
  private syncing?: Promise<CachedSnapshot>;

  async onModuleInit() {
    const uri = process.env.MONGODB_URI;
    if (!uri) throw new Error("Set MONGODB_URI with the shop database name.");
    this.client = new MongoClient(uri);
    try {
      await this.client.connect();
      this.collection = this.client.db().collection<StoreDocument>("stores");
      const store = await this.collection.findOne({ _id: STORE_ID });
      this.state = this.normalize(store ?? (await this.initializeStore()));
      if (!this.state.users.some((user) => user.admin)) {
        const admin = await createAdmin();
        // A second process may have created the admin since our initial read.
        await this.collection.updateOne(
          {
            _id: STORE_ID,
            "users.admin": { $ne: true },
            "users.phone": { $ne: admin.phone },
          },
          { $push: { users: admin }, $inc: { version: 1 } },
        );
        const latest = await this.collection.findOne({ _id: STORE_ID });
        if (!latest?.users.some((user) => user.admin)) {
          throw new Error(
            "ADMIN_PHONE belongs to an existing customer. Choose an unused admin number.",
          );
        }
        this.state = this.normalize(latest);
      }
      this.lastSyncedAt = Date.now();
    } catch (error) {
      await this.client.close();
      throw error;
    }
  }

  private normalize(store: StoreDocument): StoreDocument {
    store.users ??= [];
    for (const product of store.products) {
      product.details ??= "";
      product.variants ??= "";
    }
    return store;
  }

  private async syncLatest(): Promise<CachedSnapshot> {
    if (this.syncing) return this.syncing;
    const work = this.fetchLatest();
    this.syncing = work;
    try {
      return await work;
    } finally {
      if (this.syncing === work) this.syncing = undefined;
    }
  }

  private async fetchLatest(): Promise<CachedSnapshot> {
    const meta = await this.collection.findOne<{ _id: string; version: number }>(
      { _id: STORE_ID },
      { projection: { version: 1 } },
    );
    if (!meta) {
      this.state = this.normalize(await this.initializeStore());
      this.lastSyncedAt = Date.now();
      return { store: this.state, cache: "MISS" };
    }
    if (this.state && meta.version <= this.state.version) {
      this.lastSyncedAt = Date.now();
      return { store: this.state, cache: "REVALIDATED" };
    }
    const latest = await this.collection.findOne({ _id: STORE_ID });
    if (!latest) throw new Error("Shop document missing");
    if (!this.state || latest.version > this.state.version) {
      this.state = this.normalize(latest);
    }
    this.lastSyncedAt = Date.now();
    return { store: this.state, cache: "MISS" };
  }

  private async initializeStore() {
    // If two processes initialize together, only the first creates an admin.
    const store = await this.collection.findOneAndUpdate(
      { _id: STORE_ID },
      { $setOnInsert: await createStore() },
      { upsert: true, returnDocument: "after" },
    );
    if (!store) throw new Error("Could not initialize the shop.");
    return store;
  }

  get snapshot(): Readonly<Store> {
    return this.state;
  }

  get db() {
    return this.client!.db();
  }

  async getSnapshotWithCache(): Promise<CachedSnapshot> {
    if (
      this.state &&
      this.cacheTtlMs > 0 &&
      Date.now() - this.lastSyncedAt < this.cacheTtlMs
    ) {
      return { store: this.state, cache: "HIT" };
    }
    return this.syncLatest();
  }

  async getSnapshot(): Promise<Readonly<Store>> {
    return (await this.getSnapshotWithCache()).store;
  }

  update<T>(mutate: (draft: Store) => T | Promise<T>): Promise<T> {
    // Each writer starts from the last committed state. A rejected action
    // discards its draft and leaves the queue available to the next writer.
    const work = this.pending.then(async () => {
      const draft = structuredClone(this.state);
      const result = await mutate(draft);
      await this.commit(draft);
      this.state = draft;
      this.lastSyncedAt = Date.now();
      return result;
    });
    this.pending = work.then(
      () => undefined,
      () => undefined,
    );
    return work;
  }

  private async commit(draft: StoreDocument) {
    const version = draft.version;
    draft.version++;
    try {
      const result = await this.collection.replaceOne(
        { _id: STORE_ID, version },
        draft,
      );
      if (result.matchedCount) return;
      const latest = await this.collection.findOne({ _id: STORE_ID });
      if (!latest) throw new Error("Shop document missing");
      this.state = this.normalize(latest);
      this.lastSyncedAt = Date.now();
    } catch (cause) {
      throw new InternalServerErrorException("Storage error", { cause });
    }
    throw new BadRequestException("Shop changed. Refresh and retry.");
  }

  async onModuleDestroy() {
    await this.pending;
    await this.client?.close();
  }
}
