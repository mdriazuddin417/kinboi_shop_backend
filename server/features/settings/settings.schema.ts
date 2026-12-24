import { z } from "zod";
import { title, amount, phone, description } from "../../common/validation";

const promoImage = z
  .string()
  .regex(/^(\/(hero|watch|buds)\.webp|https:\/\/[^\s\x22]+)$/);

export const settingsSchema = z.object({
  tagline: title,
  heroImage: promoImage,
  heroProduct: title,
  watchImage: promoImage,
  watchTitle: title,
  watchCaption: title,
  watchProduct: title,
  budsImage: promoImage,
  budsTitle: title,
  budsCaption: title,
  budsProduct: title,
  brand: title,
  announcement: title,
  headline: title,
  subtitle: title,
  inside: amount,
  outside: amount,
  contact: phone,
  returns: description,
  privacy: description,
  minMarginPercent: z.number().finite().min(0).max(95).optional(),
  marginGuardMode: z.enum(["flag", "auto_reprice"]).optional(),
});

export type Settings = z.infer<typeof settingsSchema>;
