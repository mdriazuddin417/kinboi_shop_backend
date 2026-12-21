import { randomUUID, scrypt, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";

const deriveKey = promisify(scrypt);

export async function hashPassword(
  password: string,
  salt: string = randomUUID(),
) {
  const key = (await deriveKey(password, salt, 64)) as Buffer;
  return salt + ":" + key.toString("hex");
}

export async function verifyPassword(password: string, hash: string) {
  const [salt] = hash.split(":");
  const computed = Buffer.from(await hashPassword(password, salt));
  const expected = Buffer.from(hash);
  return (
    computed.length === expected.length && timingSafeEqual(computed, expected)
  );
}
