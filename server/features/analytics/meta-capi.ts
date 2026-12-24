import { Logger } from "@nestjs/common";
import { createHash } from "node:crypto";
import type { Request } from "express";
import type { Order } from "../orders/orders.service";

const logger = new Logger("MetaConversionsAPI");
const DEFAULT_META_VERSION = "v27.0";
const REQUEST_TIMEOUT_MS = 8_000;

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function normalizePhoneForMeta(raw?: string): string {
  if (!raw) return "";
  const digits = raw.replace(/\D/g, "");
  if (!digits) return "";
  if (/^01[3-9]\d{8}$/.test(digits)) return `88${digits}`;
  return digits;
}

function hashText(raw?: string): string | undefined {
  const clean = raw?.trim().toLowerCase();
  return clean ? sha256(clean) : undefined;
}

function parseCookies(cookieHeader?: string) {
  const map: Record<string, string> = {};
  if (!cookieHeader) return map;
  for (const part of cookieHeader.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k && v) map[k] = decodeURIComponent(v);
  }
  return map;
}

export interface MetaCapiContext {
  clientIp?: string;
  userAgent?: string;
  eventSourceUrl?: string;
  fbp?: string;
  fbc?: string;
}

export function extractMetaContext(
  req: Request,
  body?: Record<string, unknown>,
): MetaCapiContext {
  const cookies = parseCookies(req.headers.cookie);
  const forwarded = req.headers["x-forwarded-for"];
  const ip = Array.isArray(forwarded)
    ? forwarded[0]
    : typeof forwarded === "string"
      ? forwarded.split(",")[0].trim()
      : req.ip;
  return {
    clientIp: ip || undefined,
    userAgent:
      typeof req.headers["user-agent"] === "string"
        ? req.headers["user-agent"]
        : undefined,
    eventSourceUrl:
      typeof body?.eventSourceUrl === "string"
        ? body.eventSourceUrl.slice(0, 500)
        : typeof req.headers.referer === "string"
          ? req.headers.referer.slice(0, 500)
          : undefined,
    fbp:
      (typeof body?.fbp === "string" ? body.fbp : undefined) || cookies._fbp,
    fbc:
      (typeof body?.fbc === "string" ? body.fbc : undefined) || cookies._fbc,
  };
}

export function hasMetaCapiConfig(): boolean {
  const pixelId = process.env.META_PIXEL_ID?.trim();
  const token =
    process.env.META_CAPI_ACCESS_TOKEN?.trim() ||
    process.env.META_ACCESS_TOKEN?.trim();
  return Boolean(pixelId && token);
}

interface MetaEventPayload {
  event_name: "Purchase" | "InitiateCheckout";
  event_time: number;
  event_id: string;
  action_source: "website";
  event_source_url?: string;
  user_data: Record<string, unknown>;
  custom_data: Record<string, unknown>;
}

async function sendMetaEvents(events: MetaEventPayload[]) {
  const pixelId = process.env.META_PIXEL_ID?.trim();
  const accessToken =
    process.env.META_CAPI_ACCESS_TOKEN?.trim() ||
    process.env.META_ACCESS_TOKEN?.trim();

  if (!pixelId || !accessToken) {
    return { sent: false, reason: "not_configured" as const };
  }

  const version = (
    process.env.META_VERSION?.trim() || DEFAULT_META_VERSION
  ).replace(/^\/+|\/+$/g, "");
  const endpoint = `https://graph.facebook.com/${version}/${encodeURIComponent(pixelId)}/events?access_token=${encodeURIComponent(accessToken)}`;
  const testCode = process.env.META_TEST_EVENT_CODE?.trim();

  const body: Record<string, unknown> = { data: events };
  if (testCode) body.test_event_code = testCode;

  try {
    const res = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });

    const text = await res.text().catch(() => "");
    if (!res.ok) {
      logger.warn(
        `Meta CAPI ${events[0]?.event_name} failed (HTTP ${res.status}): ${text.slice(0, 300)}`,
      );
      return {
        sent: false,
        reason: `http_${res.status}` as const,
        detail: text.slice(0, 200),
      };
    }

    logger.log(
      `Meta CAPI ${events.map((e) => e.event_name).join(",")} sent (${events[0]?.event_id})`,
    );
    return { sent: true, response: text ? JSON.parse(text) : {} };
  } catch (error) {
    logger.warn(
      `Meta CAPI error (${events[0]?.event_name}): ${(error as Error).message}`,
    );
    return {
      sent: false,
      reason: "network_error" as const,
      detail: (error as Error).message,
    };
  }
}

export async function sendMetaPurchaseEvent(
  order: Order,
  ctx: MetaCapiContext = {},
) {
  const normalizedPhone = normalizePhoneForMeta(order.phone);
  const nameParts = order.name.trim().split(/\s+/);
  const fn = hashText(nameParts[0]);
  const ln =
    nameParts.length > 1 ? hashText(nameParts.slice(1).join(" ")) : undefined;

  const userData: Record<string, unknown> = {
    country: [sha256("bd")],
    ...(normalizedPhone ? { ph: [sha256(normalizedPhone)] } : {}),
    ...(fn ? { fn: [fn] } : {}),
    ...(ln ? { ln: [ln] } : {}),
    ...(hashText(order.district) ? { ct: [hashText(order.district)!] } : {}),
    ...(order.user ? { external_id: [sha256(order.user)] } : {}),
    ...(ctx.clientIp ? { client_ip_address: ctx.clientIp } : {}),
    ...(ctx.userAgent ? { client_user_agent: ctx.userAgent } : {}),
    ...(ctx.fbp ? { fbp: ctx.fbp } : {}),
    ...(ctx.fbc ? { fbc: ctx.fbc } : {}),
  };

  const numItems = order.items.reduce((sum, item) => sum + item.qty, 0);
  const event: MetaEventPayload = {
    event_name: "Purchase",
    event_time: Math.floor(Date.parse(order.date) / 1000) || Math.floor(Date.now() / 1000),
    event_id: `purchase_${order.id}`,
    action_source: "website",
    ...(ctx.eventSourceUrl ? { event_source_url: ctx.eventSourceUrl } : {}),
    user_data: userData,
    custom_data: {
      currency: "BDT",
      value: order.total,
      order_id: order.id,
      content_type: "product",
      num_items: numItems,
      content_ids: order.items.map((item) => item.id),
      contents: order.items.map((item) => ({
        id: item.id,
        quantity: item.qty,
        item_price: item.price,
      })),
    },
  };

  return sendMetaEvents([event]);
}

export async function sendMetaInitiateCheckoutEvent(
  quoteData: {
    items: { id: string; qty: number; price: number }[];
    total: number;
    subtotal: number;
  },
  options: {
    eventId?: string;
    phone?: string;
    userId?: string;
    ctx?: MetaCapiContext;
  } = {},
) {
  const ctx = options.ctx ?? {};
  const normalizedPhone = normalizePhoneForMeta(options.phone);

  const userData: Record<string, unknown> = {
    country: [sha256("bd")],
    ...(normalizedPhone ? { ph: [sha256(normalizedPhone)] } : {}),
    ...(options.userId ? { external_id: [sha256(options.userId)] } : {}),
    ...(ctx.clientIp ? { client_ip_address: ctx.clientIp } : {}),
    ...(ctx.userAgent ? { client_user_agent: ctx.userAgent } : {}),
    ...(ctx.fbp ? { fbp: ctx.fbp } : {}),
    ...(ctx.fbc ? { fbc: ctx.fbc } : {}),
  };

  const numItems = quoteData.items.reduce((sum, item) => sum + item.qty, 0);
  const event: MetaEventPayload = {
    event_name: "InitiateCheckout",
    event_time: Math.floor(Date.now() / 1000),
    event_id:
      options.eventId?.trim() ||
      `ic_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    action_source: "website",
    ...(ctx.eventSourceUrl ? { event_source_url: ctx.eventSourceUrl } : {}),
    user_data: userData,
    custom_data: {
      currency: "BDT",
      value: quoteData.total,
      content_type: "product",
      num_items: numItems,
      content_ids: quoteData.items.map((item) => item.id),
      contents: quoteData.items.map((item) => ({
        id: item.id,
        quantity: item.qty,
        item_price: item.price,
      })),
    },
  };

  return sendMetaEvents([event]);
}
