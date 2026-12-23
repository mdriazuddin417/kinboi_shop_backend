import {
  BadRequestException,
  Body,
  Controller,
  ForbiddenException,
  Get,
  Header,
  Inject,
  Post,
  Query,
  Req,
  Res,
} from "@nestjs/common";
import type { Request, Response } from "express";
import { ZodError } from "zod";
import type { ActionBody } from "../common/validation";
import {
  SESSION_DURATION_MS,
  tokenDigest,
} from "../features/auth/auth.service";
import { ShopService } from "./shop.service";

function requestToken(req: Request) {
  const cookie = req.headers.cookie?.match(/(?:^|;\s*)kinboi=([^;]+)/)?.[1];
  return tokenDigest(cookie ?? "");
}

@Controller("api")
export class ShopController {
  constructor(@Inject(ShopService) private readonly shop: ShopService) {}

  @Get()
  @Header("Cache-Control", "private, no-store")
  get(@Req() req: Request) {
    return this.shop.view(requestToken(req));
  }

  @Get("home")
  @Header("Cache-Control", "public, max-age=0, must-revalidate")
  home(@Query("limit") limit?: string, @Query("section") section?: string) {
    return this.shop.home({
      limit: limit ? Number(limit) : undefined,
      section: section || undefined,
    });
  }

  @Get("products")
  @Header("Cache-Control", "public, max-age=0, must-revalidate")
  products() {
    return this.shop.products();
  }

  @Post()
  async post(
    @Req() req: Request,
    @Body() body: ActionBody,
    @Res({ passthrough: true }) res: Response,
  ) {
    if (
      !req.is("application/json") ||
      req.headers["sec-fetch-site"] === "cross-site"
    ) {
      throw new ForbiddenException();
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      throw new BadRequestException("Expected JSON");
    }
    try {
      const { data, sessionCookie } = await this.shop.execute(
        body,
        requestToken(req),
      );
      // Send cookies only after the corresponding session write has committed.
      if (sessionCookie === null) {
        res.clearCookie("kinboi", { path: "/" });
      } else if (sessionCookie) {
        res.cookie("kinboi", sessionCookie, {
          httpOnly: true,
          sameSite: "lax",
          secure:
            process.env.NODE_ENV === "production" ||
            process.env.COOKIE_SECURE === "true",
          maxAge: SESSION_DURATION_MS,
          path: "/",
        });
      }
      return data;
    } catch (error) {
      if (!(error instanceof ZodError)) throw error;
      const issue = error.issues[0];
      throw new BadRequestException(
        [issue.path.join("."), issue.message].filter(Boolean).join(" "),
      );
    }
  }
}
