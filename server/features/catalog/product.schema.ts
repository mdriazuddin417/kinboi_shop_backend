import { z } from "zod";
import { amount, description, title } from "../../common/validation";

export type OptionRow = z.infer<typeof matrix>[number];
const value = z
  .string()
  .trim()
  .max(40)
  .regex(/^[^|/\n]*$/, "Use short option names without / or |");
const matrix = z
  .array(
    z.object({
      attributes: z
        .array(
          z.object({
            name: value.min(1),
            value: value.min(1).regex(/^[^,，]+$/),
          }),
        )
        .min(1)
        .max(8)
        .optional(),
      kind: value.default(""),
      color: value.default(""),
      size: value.default(""),
      stock: amount.max(99999),
      image: z
        .string()
        .trim()
        .max(800)
        .regex(
          /^(?:\/products\/\d+\.webp|https:\/\/[^\s]+)?$/,
          "Use a catalog path or HTTPS photo",
        ),
    }),
  )
  .max(100)
  .refine((rows) => {
    const names = rows.map(optionName);
    return (
      names.every((n) => n.length > 0 && n.length <= 180) &&
      rows.every((r) => {
        const keys = r.attributes?.map((a) => a.name);
        return (
          JSON.stringify(keys) ===
            JSON.stringify(rows[0].attributes?.map((a) => a.name)) &&
          (!keys ||
            (!r.kind &&
              !r.color &&
              !r.size &&
              new Set(keys.map((k) => k.toLowerCase())).size === keys.length))
        );
      }) &&
      new Set(names.map((n) => n.toLowerCase())).size === names.length &&
      rows.every((row) =>
        ["kind", "color", "size"].every(
          (k) =>
            Boolean(row[k as keyof typeof row]) ===
            Boolean(rows[0][k as keyof typeof row]),
        ),
      )
    );
  }, "Each combination must be complete and unique");
export function optionName(row: {
  kind: string;
  color: string;
  size: string;
  attributes?: { value: string }[];
}) {
  if (row.attributes) return row.attributes.map((a) => a.value).join(" / ");
  return [row.kind, row.color, row.size].filter(Boolean).join(" / ");
}

const httpsUrl = z
  .string()
  .trim()
  .max(800)
  .regex(/^https:\/\/[^\s]+$/, "Use an HTTPS URL")
  .pipe(z.url({ protocol: /^https$/ }));
const photo = z.union(
  [
    httpsUrl,
    z
      .string()
      .trim()
      .regex(/^\/products\/\d+\.webp$/),
  ],
  {
    error: "Use an HTTPS image or local catalog path",
  },
);

export const marginAlertSchema = z.object({
  flagged: z.boolean(),
  currentMarginPercent: z.number().finite(),
  minMarginPercent: z.number().finite(),
  cost: amount,
  price: amount,
  recommendedPrice: amount,
  reason: z.string().trim().max(300),
  updatedAt: z.number().int().positive(),
});

export type MarginAlert = z.infer<typeof marginAlertSchema>;

export const productSchema = z.object({
  name: title,
  category: title,
  brand: title.optional(),
  source_item: z.string().trim().max(2048).optional(),
  source_sku: z.string().trim().max(120).optional(),
  source_cost: amount.nullable().optional(),
  source_suggested: amount.nullable().optional(),
  source_available: z.boolean().nullable().optional(),
  source_synced_at: z.number().optional(),
  marginAlert: marginAlertSchema.nullable().optional(),
  image: photo,
  media: z
    .array(
      z.discriminatedUnion("type", [
        z.object({ type: z.literal("image"), url: photo }),
        z.object({ type: z.literal("video"), url: httpsUrl }),
      ]),
    )
    .max(19)
    .optional(),
  price: amount.min(1),
  original: amount,
  stock: amount,
  description,
  details: z.string().trim().max(6000).optional(),
  seoTitle: z.string().trim().max(70).optional(),
  seoDescription: z.string().trim().max(170).optional(),
  faqs: z
    .array(
      z.object({
        question: z.string().trim().min(1).max(180),
        answer: z.string().trim().min(1).max(600),
      }),
    )
    .max(8)
    .optional(),
  competitorPrices: z
    .array(
      z.object({
        competitor: z.string().trim().min(1).max(120),
        price: amount.min(1),
        url: z
          .string()
          .trim()
          .max(800)
          .url()
          .refine((value) => value.startsWith("https://"), "Use an HTTPS URL")
          .optional(),
        notes: z.string().trim().max(300).optional(),
        checkedAt: z.number().int().positive(),
      }),
    )
    .max(30)
    .optional(),
  options: matrix.optional(),
  variants: z
    .string()
    .trim()
    .max(3000)
    .refine(
      (v) =>
        !v ||
        v
          .split("\n")
          .every((row) =>
            /^[^|\n]{1,60}\|(?:https:\/\/[^\s]+|\/products\/\d+\.webp)$/.test(
              row.trim(),
            ),
          ),
      "Use one Option|image URL per line",
    )
    .optional(),
  createdAt: z.number().int().positive().optional(),
  hotDeal: z.boolean().optional(),
  newArrival: z.boolean().optional(),
  bestSeller: z.boolean().optional(),
  featured: z.boolean(),
  active: z.boolean(),
});

export type Product = z.infer<typeof productSchema> & { id: string };
