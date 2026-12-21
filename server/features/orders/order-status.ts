export const transitions: Record<string, string[]> = {
  Pending: ["Confirmed", "Cancelled"],
  Confirmed: ["Shipped", "Cancelled"],
  Shipped: ["Delivered", "Returned"],
  Delivered: ["Return requested", "Returned"],
  "Return requested": ["Returned", "Delivered"],
  Returned: [],
  Cancelled: [],
};
