import { Logger } from "@nestjs/common";
import type { Order } from "./orders.service";

const logger = new Logger("WhatsAppNotifier");
const DEFAULT_META_VERSION = "v27.0";
const DEFAULT_TEMPLATE_LANG = "en_US";
const REQUEST_TIMEOUT_MS = 10_000;

export function normalizeWhatsAppNumber(raw: string): string {
  const digits = raw.replace(/\D/g, "");
  if (!digits) return "";
  // Normalize local 11-digit Bangladesh mobile numbers (01XXXXXXXXX -> 8801XXXXXXXXX).
  if (/^01[3-9]\d{8}$/.test(digits)) return `88${digits}`;
  return digits;
}

function sanitizeTemplateParam(text: string, maxLen = 900): string {
  return (
    text
      .replace(/[\r\n\t]+/g, " | ")
      .replace(/\s{2,}/g, " ")
      .trim()
      .slice(0, maxLen) || "N/A"
  );
}

function money(amount: number): string {
  return `৳${amount.toLocaleString("en-US")}`;
}

function fullAddress(order: Order): string {
  const zoneLabel = order.zone === "inside" ? "Inside Dhaka" : "Outside Dhaka";
  return [order.address, order.thana, order.district, zoneLabel]
    .filter(Boolean)
    .join(", ");
}

function itemsSummary(order: Order, multiline: boolean): string {
  const lines = order.items.map((item) => {
    const subtotal = item.price * item.qty;
    return multiline
      ? `• ${item.name} × ${item.qty} (${money(subtotal)})`
      : `${item.name} x${item.qty} (${money(subtotal)})`;
  });
  return lines.join(multiline ? "\n" : ", ");
}

export function formatOrderWhatsAppText(order: Order): string {
  const dateLabel = new Date(order.date).toLocaleString("en-GB", {
    timeZone: "Asia/Dhaka",
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
  const lines = [
    `🛒 New Order Received: ${order.id}`,
    `📅 Date: ${dateLabel}`,
    "",
    `👤 Customer: ${order.name}`,
    `📞 Phone: ${order.phone}`,
    `📍 Address: ${fullAddress(order)}`,
    "",
    "📦 Items:",
    itemsSummary(order, true),
    "",
    `Subtotal: ${money(order.subtotal)}`,
    `Delivery: ${money(order.shipping)}`,
  ];
  if (order.discount > 0) {
    lines.push(
      `Discount${order.code ? ` (${order.code})` : ""}: -${money(order.discount)}`,
    );
  }
  lines.push(`💰 Total: ${money(order.total)} (Cash on Delivery)`);
  if (order.note?.trim()) {
    lines.push(`📝 Note: ${order.note.trim()}`);
  }
  return lines.join("\n").slice(0, 4096);
}

export function buildOrderWhatsAppPayload(
  order: Order,
  options: {
    to: string;
    templateName?: string;
    templateLang?: string;
  },
) {
  const to = normalizeWhatsAppNumber(options.to);
  const templateName = options.templateName?.trim();

  if (templateName) {
    const totalParts = [
      `${money(order.total)}`,
      `(Subtotal ${money(order.subtotal)} + Delivery ${money(order.shipping)}${
        order.discount > 0 ? ` - Discount ${money(order.discount)}` : ""
      })`,
    ].join(" ");

    return {
      messaging_product: "whatsapp",
      recipient_type: "individual",
      to,
      type: "template",
      template: {
        name: templateName,
        language: { code: options.templateLang?.trim() || DEFAULT_TEMPLATE_LANG },
        components: [
          {
            type: "body",
            parameters: [
              { type: "text", text: sanitizeTemplateParam(order.id, 60) },
              { type: "text", text: sanitizeTemplateParam(order.name, 120) },
              { type: "text", text: sanitizeTemplateParam(order.phone, 30) },
              {
                type: "text",
                text: sanitizeTemplateParam(fullAddress(order), 300),
              },
              {
                type: "text",
                text: sanitizeTemplateParam(itemsSummary(order, false), 600),
              },
              { type: "text", text: sanitizeTemplateParam(totalParts, 160) },
              {
                type: "text",
                text: sanitizeTemplateParam(order.note?.trim() || "None", 200),
              },
            ],
          },
        ],
      },
    };
  }

  return {
    messaging_product: "whatsapp",
    recipient_type: "individual",
    to,
    type: "text",
    text: {
      preview_url: false,
      body: formatOrderWhatsAppText(order),
    },
  };
}

export async function notifyNewOrderWhatsApp(order: Order): Promise<boolean> {
  const phoneNumberId = process.env.WHATSAPP_PHONE_NUMBER_ID?.trim();
  const accessToken = process.env.WHATSAPP_ACCESS_TOKEN?.trim();
  const recipient = normalizeWhatsAppNumber(
    process.env.WHATSAPP_NOTIFY_TO?.trim() || "",
  );

  if (!phoneNumberId || !accessToken || !recipient) {
    return false;
  }

  const version = (process.env.META_VERSION?.trim() || DEFAULT_META_VERSION).replace(
    /^\/+|\/+$/g,
    "",
  );
  const endpoint = `https://graph.facebook.com/${version}/${encodeURIComponent(phoneNumberId)}/messages`;
  const payload = buildOrderWhatsAppPayload(order, {
    to: recipient,
    templateName: process.env.WHATSAPP_TEMPLATE_NAME,
    templateLang: process.env.WHATSAPP_TEMPLATE_LANG,
  });

  try {
    const response = await fetch(endpoint, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });

    if (!response.ok) {
      const errorText = await response.text().catch(() => "");
      logger.warn(
        `WhatsApp notification failed for ${order.id} (HTTP ${response.status}): ${errorText.slice(0, 300)}`,
      );
      return false;
    }

    logger.log(`WhatsApp notification sent for order ${order.id}`);
    return true;
  } catch (error) {
    logger.warn(
      `WhatsApp notification error for ${order.id}: ${(error as Error).message}`,
    );
    return false;
  }
}
