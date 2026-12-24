import "reflect-metadata";
import "dotenv/config";
import { NestFactory } from "@nestjs/core";
import type { NestExpressApplication } from "@nestjs/platform-express";
import { AppModule } from "./app.module";

async function bootstrap() {
  const app = await NestFactory.create<NestExpressApplication>(AppModule);
  app.set("trust proxy", 1);
  app.useBodyParser("json", { limit: "10mb" });
  app.enableShutdownHooks();
  await app.listen(
    Number(process.env.PORT || process.env.API_PORT || 3000),
    process.env.HOST || "0.0.0.0",
  );
}

bootstrap().catch((error) => {
  console.error("Kinboi API startup failed", error);
  process.exit(1);
});
