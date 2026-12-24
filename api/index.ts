import "reflect-metadata";
import "dotenv/config";
import express, { type Express, type Request, type Response } from "express";
import { NestFactory } from "@nestjs/core";
import {
  ExpressAdapter,
  type NestExpressApplication,
} from "@nestjs/platform-express";
import { AppModule } from "../server/app.module";

let cachedServerPromise: Promise<Express> | null = null;

async function bootstrapServer(): Promise<Express> {
  const expressApp = express();
  expressApp.set("trust proxy", 1);
  const app = await NestFactory.create<NestExpressApplication>(
    AppModule,
    new ExpressAdapter(expressApp),
  );
  app.useBodyParser("json", { limit: "10mb" });
  await app.init();
  return expressApp;
}

function getServer(): Promise<Express> {
  if (!cachedServerPromise) {
    cachedServerPromise = bootstrapServer().catch((error) => {
      cachedServerPromise = null;
      throw error;
    });
  }
  return cachedServerPromise;
}

export default async function handler(req: Request, res: Response) {
  const server = await getServer();
  return server(req, res);
}
