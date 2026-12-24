import {
  BadRequestException,
  Injectable,
  InternalServerErrorException,
  type OnModuleDestroy,
  type OnModuleInit,
} from "@nestjs/common";
import { MongoClient, type Collection, type Db } from "mongodb";
import { createAdmin, createStore } from "./create-store";
import type { Store } from "./store.types";

const STORE_ID = "kinboi";
const DEFAULT_CACHE_TTL_MS = 30_000;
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

type MockDoc = Record<string, unknown> & { _id: string };

function projectDoc<T extends MockDoc>(
  doc: T,
  projection?: Record<string, 0 | 1>,
): T {
  const copy = structuredClone(doc);
  if (!projection) return copy;
  for (const [key, val] of Object.entries(projection)) {
    if (val === 0) delete (copy as Record<string, unknown>)[key];
  }
  return copy;
}

function createInMemoryDb(): Db {
  const collections = new Map<string, Map<string, MockDoc>>();

  const getStore = (name: string) => {
    let map = collections.get(name);
    if (!map) {
      map = new Map<string, MockDoc>();
      collections.set(name, map);
    }
    return map;
  };

  return {
    collection<T extends MockDoc = MockDoc>(name: string) {
      const store = getStore(name);
      return {
        find(
          _filter: Record<string, unknown> = {},
          options?: { projection?: Record<string, 0 | 1> },
        ) {
          let rows = [...store.values()].map((doc) =>
            projectDoc(doc, options?.projection),
          );
          const cursor = {
            sort(spec: Record<string, 1 | -1>) {
              const [[field, dir]] = Object.entries(spec);
              if (field) {
                rows.sort((a, b) => {
                  const av = Number(a[field] ?? 0);
                  const bv = Number(b[field] ?? 0);
                  return dir === -1 ? bv - av : av - bv;
                });
              }
              return cursor;
            },
            limit(n: number) {
              rows = rows.slice(0, n);
              return cursor;
            },
            async toArray() {
              return rows as unknown as T[];
            },
          };
          return cursor;
        },
        async findOne(filter: Record<string, unknown>) {
          const id = filter._id;
          if (typeof id === "string") {
            const doc = store.get(id);
            return doc ? (structuredClone(doc) as unknown as T) : null;
          }
          return null;
        },
        async insertOne(doc: T) {
          store.set(String(doc._id), structuredClone(doc));
          return { acknowledged: true, insertedId: doc._id };
        },
        async replaceOne(filter: Record<string, unknown>, doc: T) {
          const id = String(filter._id ?? doc._id);
          if (!store.has(id)) return { matchedCount: 0, modifiedCount: 0 };
          store.set(id, structuredClone(doc));
          return { matchedCount: 1, modifiedCount: 1 };
        },
        async deleteOne(filter: Record<string, unknown>) {
          const deleted = store.delete(String(filter._id));
          return { acknowledged: true, deletedCount: deleted ? 1 : 0 };
        },
      };
    },
  } as unknown as Db;
}

@Injectable()
export class StoreRepository implements OnModuleInit, OnModuleDestroy {
  private client?: MongoClient;
  private collection?: Collection<StoreDocument>;
  private mockDb?: Db;
  private inMemory = false;
  private state!: StoreDocument;
  private pending = Promise.resolve();
  private readonly cacheTtlMs = readCacheTtlMs();
  private lastSyncedAt = 0;
  private syncing?: Promise<CachedSnapshot>;

  async onModuleInit() {
    const uri = process.env.MONGODB_URI?.trim();
    if (!uri) {
      await this.initInMemory("MONGODB_URI is not set");
      return;
    }

    this.client = new MongoClient(uri, {
      serverSelectionTimeoutMS: 3_000,
      connectTimeoutMS: 3_000,
    });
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
      await this.client.close().catch(() => undefined);
      this.client = undefined;
      if (process.env.NODE_ENV === "test") {
        throw error;
      }
      await this.initInMemory((error as Error).message || "connection failed");
    }
  }

  private async initInMemory(reason: string) {
    console.warn(
      `[AI Studio] MongoDB not connected (${reason}) — using in-memory store`,
    );
    this.inMemory = true;
    this.mockDb = createInMemoryDb();
    this.state = this.normalize({
      _id: STORE_ID,
      ...(await createStore(true)),
    });
    this.lastSyncedAt = Date.now();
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
    if (this.inMemory) {
      return { store: this.state, cache: "HIT" };
    }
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
    const collection = this.collection!;
    const meta = await collection.findOne<{ _id: string; version: number }>(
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
    const latest = await collection.findOne({ _id: STORE_ID });
    if (!latest) throw new Error("Shop document missing");
    if (!this.state || latest.version > this.state.version) {
      this.state = this.normalize(latest);
    }
    this.lastSyncedAt = Date.now();
    return { store: this.state, cache: "MISS" };
  }

  private async initializeStore() {
    // If two processes initialize together, only the first creates an admin.
    const store = await this.collection!.findOneAndUpdate(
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

  get db(): Db {
    if (this.inMemory) return this.mockDb!;
    return this.client!.db();
  }

  async getSnapshotWithCache(): Promise<CachedSnapshot> {
    if (
      this.inMemory ||
      (this.state &&
        this.cacheTtlMs > 0 &&
        Date.now() - this.lastSyncedAt < this.cacheTtlMs)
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
    if (this.inMemory) {
      if (version !== this.state.version) {
        throw new BadRequestException("Shop changed. Refresh and retry.");
      }
      return;
    }
    const collection = this.collection!;
    try {
      const result = await collection.replaceOne(
        { _id: STORE_ID, version },
        draft,
      );
      if (result.matchedCount) return;
      const latest = await collection.findOne({ _id: STORE_ID });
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
