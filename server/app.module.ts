import { Controller, Get, Module } from "@nestjs/common";
import { APP_GUARD } from "@nestjs/core";
import { ThrottlerGuard, ThrottlerModule } from "@nestjs/throttler";
import { ShopController } from "./api/shop.controller";
import { ShopService } from "./api/shop.service";
import { StoreRepository } from "./database/store.repository";
import { ImportService } from "./features/imports/import.service";

@Controller()
class RootController {
  @Get()
  status() {
    return {
      ok: true,
      service: "kinboi-api",
      endpoints: ["/api", "/api/home", "/api/products"],
    };
  }
}

@Module({
  imports: [ThrottlerModule.forRoot([{ ttl: 60_000, limit: 180 }])],
  controllers: [RootController, ShopController],
  providers: [
    StoreRepository,
    ImportService,
    ShopService,
    { provide: APP_GUARD, useClass: ThrottlerGuard },
  ],
})
export class AppModule {}
