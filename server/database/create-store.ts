import { randomUUID } from "node:crypto";
import { phone } from "../common/validation";
import { hashPassword } from "../features/auth/password";
import { defaultSettings } from "../features/settings/defaults";
import type { User } from "../features/auth/auth.service";
import type { Store } from "./store.types";

export async function createAdmin(allowFallback = false): Promise<User> {
  const { ADMIN_PHONE, ADMIN_PASSWORD, NODE_ENV } = process.env;
  const minLength = NODE_ENV === "production" ? 12 : 8;

  if (!ADMIN_PHONE && !ADMIN_PASSWORD && (allowFallback || NODE_ENV !== "production")) {
    const fallbackPhone = "01700000000";
    const fallbackPassword = "DemoShop!42";
    console.warn(
      `[AI Studio] ADMIN_PHONE/ADMIN_PASSWORD not set — using default dev admin (${fallbackPhone})`,
    );
    return {
      id: randomUUID(),
      name: "Shop manager",
      phone: fallbackPhone,
      hash: await hashPassword(fallbackPassword),
      admin: true,
      blocked: false,
    };
  }

  if (!phone.safeParse(ADMIN_PHONE).success || !ADMIN_PHONE) {
    throw new Error(
      "Set ADMIN_PHONE to a valid Bangladesh mobile number to create the missing admin.",
    );
  }
  if (
    !ADMIN_PASSWORD ||
    ADMIN_PASSWORD.length < minLength ||
    ADMIN_PASSWORD.length > 100 ||
    (NODE_ENV === "production" && ADMIN_PASSWORD === "DemoShop!42")
  ) {
    throw new Error(
      `Set a unique ADMIN_PASSWORD of ${minLength} to 100 characters to create the missing admin.`,
    );
  }
  return {
    id: randomUUID(),
    name: "Shop manager",
    phone: ADMIN_PHONE,
    hash: await hashPassword(ADMIN_PASSWORD),
    admin: true,
    blocked: false,
  };
}

export async function createStore(allowFallback = false): Promise<Store> {
  return {
    version: 0,
    settings: defaultSettings(),
    users: [await createAdmin(allowFallback)],
    sessions: [],
    categories: [],
    products: [],
    coupons: [],
    orders: [],
    reviews: [],
    tickets: [],
  };
}
