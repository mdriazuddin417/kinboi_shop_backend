import { settingsSchema } from "./settings.schema";

export function defaultSettings() {
  return settingsSchema.parse({
    brand: "Kinboi",
    tagline: "পছন্দ হলে কিনবোই!",
    announcement: "Cash on delivery across Bangladesh",
    contact: "01647004497",
    inside: 80,
    outside: 130,
    headline: "Turn up your sound.",
    subtitle: "Discover headphones and audio accessories.",
    heroImage: "/hero.webp",
    heroProduct: "all",
    watchImage: "/watch.webp",
    watchTitle: "Own your time.",
    watchCaption: "Explore watches and accessories.",
    watchProduct: "all",
    budsImage: "/buds.webp",
    budsTitle: "Small buds. Big sound.",
    budsCaption: "Explore wireless audio.",
    budsProduct: "all",
    returns:
      "Request a return within 7 days of delivery from order tracking. Keep the original box and accessories.",
    privacy:
      "We store order and account details to fulfill orders and provide customer support.",
  });
}
