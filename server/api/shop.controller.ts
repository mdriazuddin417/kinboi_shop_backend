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
import { extractMetaContext } from "../features/analytics/meta-capi";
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
  async get(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    const result = await this.shop.view(requestToken(req));
    res.setHeader("X-Cache", result.cache);
    return result.data;
  }

  @Get("home")
  @Header("Cache-Control", "public, max-age=0, must-revalidate")
  async home(
    @Res({ passthrough: true }) res: Response,
    @Query("limit") limit?: string,
    @Query("section") section?: string,
  ) {
    const result = await this.shop.home({
      limit: limit ? Number(limit) : undefined,
      section: section || undefined,
    });
    res.setHeader("X-Cache", result.cache);
    return result.data;
  }

  @Get("products")
  @Header("Cache-Control", "public, max-age=0, must-revalidate")
  async products(@Res({ passthrough: true }) res: Response) {
    const result = await this.shop.products();
    res.setHeader("X-Cache", result.cache);
    return result.data;
  }

  @Get("admin/profit")
  @Header("Cache-Control", "private, no-store")
  async profit(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Query("days") days?: string,
  ) {
    const parsedDays = days ? Number(days) : undefined;
    const result = await this.shop.profitDashboard(
      requestToken(req),
      parsedDays,
    );
    res.setHeader("X-Cache", result.cache);
    return result.data;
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
        extractMetaContext(req, body),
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
