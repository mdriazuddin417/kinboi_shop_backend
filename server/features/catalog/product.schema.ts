import { z } from "zod";
import { title, amount, description } from "../../common/validation";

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

export const productSchema = z.object({
  name: title,
  category: title,
  brand: title.optional(),
  source_item: z.string().trim().max(2048).optional(),
  image: z
    .string()
    .max(800)
    .regex(
      /^(\/products\/\d+\.webp$|https:\/\/[^\s]+$)/,
      "Use an HTTPS image or local catalog path",
    ),
  price: amount.min(1),
  original: amount,
  stock: amount,
  description,
  details: z.string().trim().max(6000).optional(),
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
  featured: z.boolean(),
  active: z.boolean(),
});

export type Product = z.infer<typeof productSchema> & { id: string };
