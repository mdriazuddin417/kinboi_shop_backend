import { BadRequestException } from "@nestjs/common";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { message, title, type ActionBody } from "../../common/validation";
import type { User } from "../auth/auth.service";
import type { Order } from "../orders/orders.service";

export interface Review {
  id: string;
  product: string;
  user: string;
  name: string;
  rating: number;
  text: string;
  approved: boolean;
}

export function submitReview(
  store: { orders: Order[]; reviews: Review[] },
  body: ActionBody,
  user?: User,
) {
  const product = title.parse(body.id);
  if (
    !user ||
    !store.orders.some(
      (o) =>
        o.user === user.id &&
        o.status === "Delivered" &&
        o.items.some((i) => i.id === product),
    )
  ) {
    throw new BadRequestException(
      "Only signed-in customers with a delivered order can review",
    );
  }
  if (store.reviews.some((r) => r.product === product && r.user === user.id)) {
    throw new BadRequestException("Already reviewed");
  }
  store.reviews.unshift({
    id: randomUUID(),
    user: user.id,
    product,
    name: user.name,
    text: message.parse(body.text),
    rating: z.number().int().min(1).max(5).parse(body.rating),
    approved: false,
  });
}
