import { z } from "zod";

export type ActionBody = Record<string, unknown>;

export const label = z.string().trim().min(1).max(120);
export const message = z.string().trim().min(1).max(1500);
export const title = z.string().trim().min(1).max(180);
export const amount = z.number().int().min(0).max(10000000);
export const description = z.string().trim().min(1).max(2000);
export const phone = z
  .string()
  .regex(/^01[3-9]\d{8}$/, "Use an 11-digit Bangladesh mobile number");
