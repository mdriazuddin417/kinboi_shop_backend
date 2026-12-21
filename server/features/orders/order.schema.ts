import { z } from "zod";
import { title, amount, phone, description } from "../../common/validation";

export const address = z.object({
  pin: z
    .tuple([z.number().min(-90).max(90), z.number().min(-180).max(180)])
    .optional(),
  district: z.string().max(2000).optional(),
  thana: z.string().max(2000).optional(),
  name: title,
  phone,
  address: description,
  zone: z.enum(["inside", "outside"]),
  note: z.string().max(300).default(""),
});
export const basket = z.object({
  items: z
    .array(
      z.object({
        id: title,
        variant: title.optional(),
        qty: amount.min(1).max(99),
      }),
    )
    .min(1)
    .max(100),
  zone: address.shape.zone,
  code: z.string().trim().toUpperCase().max(180),
});
