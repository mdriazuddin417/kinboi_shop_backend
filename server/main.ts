import "reflect-metadata";
import "dotenv/config";
import { NestFactory } from "@nestjs/core";
import { AppModule } from "./app.module";

async function bootstrap() {
  const app = await NestFactory.create(AppModule);
  app.enableShutdownHooks();
  await app.listen(
    Number(process.env.API_PORT || process.env.PORT || 4100),
    process.env.HOST || "0.0.0.0",
  );
}

bootstrap().catch((error) => {
  console.error("Kinboi API startup failed", error);
  process.exit(1);
});
