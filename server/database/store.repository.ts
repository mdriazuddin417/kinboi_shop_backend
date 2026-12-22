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
type StoreDocument = Store & { _id: string };

@Injectable()
export class StoreRepository implements OnModuleInit, OnModuleDestroy {
  private client?: MongoClient;
  private collection!: Collection<StoreDocument>;
  private state!: StoreDocument;
  private pending = Promise.resolve();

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

  private async syncLatest(): Promise<StoreDocument> {
    const meta = await this.collection.findOne<{ _id: string; version: number }>(
      { _id: STORE_ID },
      { projection: { version: 1 } },
    );
    if (!meta) {
      this.state = this.normalize(await this.initializeStore());
      return this.state;
    }
    if (this.state && meta.version === this.state.version) {
      return this.state;
    }
    const latest = await this.collection.findOne({ _id: STORE_ID });
    if (!latest) throw new Error("Shop document missing");
    this.state = this.normalize(latest);
    return this.state;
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

  async getSnapshot(): Promise<Readonly<Store>> {
    await this.syncLatest();
    return this.state;
  }

  update<T>(mutate: (draft: Store) => T | Promise<T>): Promise<T> {
    // Each writer starts from the last committed state. A rejected action
    // discards its draft and leaves the queue available to the next writer.
    const work = this.pending.then(async () => {
      const draft = structuredClone(this.state);
      const result = await mutate(draft);
      await this.commit(draft);
      this.state = draft;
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
