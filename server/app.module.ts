import { Module } from "@nestjs/common";
import { APP_GUARD } from "@nestjs/core";
import { ThrottlerGuard, ThrottlerModule } from "@nestjs/throttler";
import { ShopController } from "./api/shop.controller";
import { ShopService } from "./api/shop.service";
import { StoreRepository } from "./database/store.repository";
import { ImportService } from "./features/imports/import.service";

@Module({
  imports: [ThrottlerModule.forRoot([{ ttl: 60_000, limit: 180 }])],
  controllers: [ShopController],
  providers: [
    StoreRepository,
    ImportService,
    ShopService,
    { provide: APP_GUARD, useClass: ThrottlerGuard },
  ],
})
export class AppModule {}
