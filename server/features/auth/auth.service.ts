import { BadRequestException } from "@nestjs/common";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { label, phone, type ActionBody } from "../../common/validation";
import { hashPassword, verifyPassword } from "./password";

export interface User {
  id: string;
  name: string;
  phone: string;
  hash: string;
  admin: boolean;
  blocked: boolean;
}

export interface Accounts {
  users: User[];
  sessions: { user: string; token: string; until: number }[];
}

export const SESSION_DURATION_MS = 7 * 24 * 60 * 60 * 1000;
const credentials = z.object({
  phone,
  password: z.string().min(8).max(100),
});

export function publicUser({ hash, ...user }: User) {
  return user;
}

export function tokenDigest(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

export function currentUser(store: Accounts, token: string) {
  const session = store.sessions.find(
    (s) => s.token === token && s.until > Date.now(),
  );
  return (
    session && store.users.find((u) => u.id === session.user && !u.blocked)
  );
}

export async function authenticate(
  store: Accounts,
  token: string,
  action: "register" | "login",
  body: ActionBody,
) {
  const { phone, password } = credentials.parse(body);
  let user = store.users.find((u) => u.phone === phone);
  if (action === "register") {
    if (user) throw new BadRequestException("Mobile number already registered");
    user = {
      id: randomUUID(),
      name: label.parse(body.name),
      phone,
      hash: await hashPassword(password),
      admin: false,
      blocked: false,
    };
    store.users.push(user);
  } else if (
    !user ||
    user.blocked ||
    !(await verifyPassword(password, user.hash))
  ) {
    throw new BadRequestException("Invalid credentials or disabled account");
  }

  const raw = randomUUID() + randomUUID();
  const now = Date.now();
  store.sessions = store.sessions.filter(
    (s) => s.until > now && s.token !== token,
  );
  store.sessions.push({
    user: user.id,
    token: tokenDigest(raw),
    until: now + SESSION_DURATION_MS,
  });
  return raw;
}

export function logout(store: Accounts, token: string) {
  store.sessions = store.sessions.filter((s) => s.token !== token);
}
