import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  label,
  message,
  phone,
  type ActionBody,
} from "../../common/validation";

const ticketSchema = z.object({ name: label, phone, text: message });
export type Ticket = z.infer<typeof ticketSchema> & {
  id: string;
  resolved: boolean;
};

export function submitTicket(tickets: Ticket[], body: ActionBody) {
  tickets.unshift({
    id: randomUUID(),
    ...ticketSchema.parse(body),
    resolved: false,
  });
}
