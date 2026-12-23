import { NestFactory } from "@nestjs/core";
import { load } from "cheerio";
import assert from "node:assert/strict";
import "reflect-metadata";
import { AppModule } from "../server/app.module.ts";
import { searchCompetitorProducts } from "../server/features/competitor/web-search.ts";
import { sourceUrl, trendPage } from "../server/features/imports/source.ts";
import { checkMedia } from "./media.mjs";
import { startMongo } from "./mongo.mjs";

const mongo = await startMongo();
const trendHtml = load(`
  <div class="wd-products">
    <article class="product">
      <h2 class="wd-entities-title"><a href="/product/trend-one/">Trend One</a></h2>
      <a class="product-image-link" href="/product/trend-one/"><img /></a>
    </article>
    <article class="product"><h2 class="wd-entities-title"><a href="/product/trend-two/?campaign=test">Trend Two</a></h2></article>
    <a class="wd-entities-title" href="https://example.com/product/ignored/">External</a>
  </div>
`);
assert.deepEqual(trendPage(trendHtml), [
  "https://resellkori.com/product/trend-one/",
  "https://resellkori.com/product/trend-two/",
]);
assert.equal(
  sourceUrl("https://resellkori.com/best-trendy-products-to-resell/", "trend"),
  "https://resellkori.com/best-trendy-products-to-resell/",
);
assert.throws(() => sourceUrl("https://resellkori.com/", "trend"));
Object.assign(process.env, {
  NODE_ENV: "test",
  MONGODB_URI: mongo.uri,
  ADMIN_PHONE: "01647004497",
  ADMIN_PASSWORD: "Riaz417#",
  COOKIE_SECURE: "false",
});

const originalFetch = globalThis.fetch;
const originalSerpApiKey = process.env.SERPAPI_KEY;
process.env.SERPAPI_KEY = "test-serpapi-key";
globalThis.fetch = async (input) => {
  const searchUrl = new URL(String(input));
  assert.equal(searchUrl.searchParams.get("engine"), "google");
  assert.equal(searchUrl.searchParams.get("gl"), "bd");
  assert.equal(searchUrl.searchParams.get("hl"), "bn");
  assert.match(searchUrl.searchParams.get("q"), /price Bangladesh/);
  return new Response(JSON.stringify({
    organic_results: [{
      title: "Headphones at local shop",
      source: "Local shop",
      link: "https://shop.example/products/headphones",
      snippet: "Price: ৳1,250",
    }],
  }), { status: 200, headers: { "content-type": "application/json" } });
};
try {
  const search = await searchCompetitorProducts({ searchTerms: "headphones" });
  assert.equal(search.provider, "Google Search · Bangladesh");
  assert.equal(search.results[0].price, 1250);
  assert.equal(search.results[0].currency, "BDT");
  assert.equal(search.results[0].link, "https://shop.example/products/headphones");
} finally {
  globalThis.fetch = originalFetch;
  if (originalSerpApiKey === undefined) delete process.env.SERPAPI_KEY;
  else process.env.SERPAPI_KEY = originalSerpApiKey;
}

let app, url;
async function start() {
  app = await NestFactory.create(AppModule, {
    logger: false,
    abortOnError: false,
  });
  await app.listen(0, "127.0.0.1");
  url = (await app.getUrl()) + "/api";
}

try {
  await start();
  function client() {
    let cookie = "";
    return async (action, data = {}, status = 201) => {
      const r = await fetch(url, {
        headers: { cookie, "content-type": "application/json" },
        ...(action
          ? { method: "POST", body: JSON.stringify({ ...data, action }) }
          : {}),
      });
      if (r.headers.get("set-cookie"))
        cookie = r.headers.get("set-cookie").split(";")[0];
      const v = await r.json();
      assert.equal(r.status, action ? status : 200, JSON.stringify(v));
      return v;
    };
  }
  const buyer = client(),
    staff = client(),
    other = client(),
    phone = "01811111111";
  const empty = await buyer();
  assert.equal(empty.users, undefined);
  assert.deepEqual(empty.products, []);
  assert.deepEqual(empty.categories, []);
  assert.deepEqual(empty.sales, {});
  assert.equal(empty.version, 0);
  await other("unknown", {}, 400);
  await other(
    "login",
    { phone: "01647004497", password: "invalidPassword" },
    400,
  );
  assert.equal((await buyer()).version, 0);
  await other("save", { group: "settings" }, 403);
  await buyer("register", { phone, password: "abcdef1234", name: "Demo" });
  await staff("login", { phone: "01647004497", password: "Riaz417#" });
  const manager = await staff();
  assert.equal(manager.users.length, 2);
  assert.ok(manager.users.every((u) => !("hash" in u)));
  assert.deepEqual(manager.coupons, []);
  await staff("save", {
    group: "settings",
    data: { ...manager.settings, brand: "Test shop" },
  });
  assert.equal((await buyer()).settings.brand, "Test shop");

  // Create the catalog through the admin API, just like a new shop.
  const product = {
    name: "Headphones",
    category: "Audio",
    image: "/products/0.webp",
    price: 2490,
    stock: 25,
    original: 3490,
    description: "Headphones",
    details: "Product details",
    active: true,
    featured: false,
    variants: "",
  };
  await staff("save", { group: "categories", data: { name: "Audio" } });
  await staff("save", {
    group: "products",
    data: {
      ...product,
      name: "Earbuds",
      price: 300,
      stock: 16,
      variants: "Black|/products/6.webp\nWhite|/products/1.webp",
    },
  });
  await staff("save", { group: "products", data: product });
  await staff("save", {
    group: "coupons",
    data: { code: "kinboi10", percent: 10, minimum: 500, active: true },
  });
  const first = await buyer();
  const [productId, variantId] = first.products.map((p) => p.id);
  const category = first.categories[0];
  await staff("delete", { group: "categories", id: category.id }, 400);
  await staff("save", {
    group: "categories",
    id: category.id,
    data: { name: "Sound" },
  });
  assert.ok((await buyer()).products.every((p) => p.category === "Sound"));
  await staff("save", {
    group: "categories",
    id: category.id,
    data: { name: "Audio" },
  });
  await staff("save", {
    group: "products",
    data: { ...product, name: "Disposable test item" },
  });
  const disposableId = (await staff()).products.find(
    (entry) => entry.name === "Disposable test item",
  ).id;
  await staff("delete", { group: "products", id: disposableId });
  assert.ok(
    !(await staff()).products.some((entry) => entry.id === disposableId),
  );
  await staff("save", {
    group: "products",
    data: {
      ...product,
      name: "Hidden inactive item",
      active: false,
      source_cost: 999,
    },
  });
  const hiddenId = (await staff()).products.find(
    (entry) => entry.name === "Hidden inactive item",
  ).id;
  const publicProductsRes = await fetch(url + "/products");
  assert.equal(publicProductsRes.status, 200);
  const publicProductsData = await publicProductsRes.json();
  assert.ok(Array.isArray(publicProductsData.products));
  assert.ok(publicProductsData.products.length > 0);
  assert.ok(publicProductsData.products.every((entry) => entry.active));
  assert.ok(
    !publicProductsData.products.some((entry) => entry.id === hiddenId),
  );
  assert.ok(
    publicProductsData.products.every(
      (entry) => !("source_cost" in entry) && !("competitorPrices" in entry),
    ),
  );
  await staff("delete", { group: "products", id: hiddenId });
  const cart = {
    items: [{ id: productId, qty: 2 }],
    zone: "inside",
    code: "KINBOI10",
    name: "Buyer",
    address: "Demo",
    phone,
  };
  await buyer("quote", { ...cart, code: "invalid" }, 400);
  await buyer("quote", { ...cart, items: [...cart.items, ...cart.items] }, 400);
  const beforeQuote = (await buyer()).version;
  const quote = await buyer("quote", cart);
  assert.equal((await buyer()).version, beforeQuote);
  assert.equal(quote.total, 4532);
  await buyer("checkout", { ...cart, total: 1 }, 400);
  await buyer("quote", { ...cart, items: [{ id: productId, qty: 99 }] }, 400);
  const { id } = await buyer("checkout", { ...cart, total: quote.total });
  assert.equal((await buyer()).products[0].stock, 23);
  const removableOrder = await other("checkout", {
    ...cart,
    total: quote.total,
  });
  assert.equal((await buyer()).products[0].stock, 21);
  await other(
    "delete",
    { group: "orders", id: removableOrder.id },
    403,
  );
  await staff("delete", { group: "orders", id: removableOrder.id });
  assert.equal((await buyer()).products[0].stock, 23);
  await other("track", { id: removableOrder.id, phone }, 400);
  await staff(
    "save",
    {
      group: "products",
      id: productId,
      previous: first.products[0],
      data: product,
    },
    400,
  );
  await staff("delete", { group: "products", id: productId }, 400);
  await staff("toggle", { group: "orders", id });
  assert.equal((await buyer()).orders[0].paid, true);
  await buyer("review", { id: productId, rating: 5, text: "Early" }, 400);
  assert.equal((await other()).orders.length, 0);
  await other("track", { id, phone: "01711111111" }, 400);
  await other("track", { id, phone });
  await buyer("status", { id, status: "Delivered" }, 403);
  for (const status of ["Confirmed", "Shipped", "Delivered"])
    await staff("status", { id, status });
  await buyer("review", { id: productId, rating: 5, text: "Super" });
  assert.equal((await buyer()).sales[productId], 2);
  await buyer("review", { id: productId, rating: 5, text: "Again" }, 400);
  assert.equal((await other()).reviews.length, 0);
  await staff("toggle", {
    group: "reviews",
    id: (await staff()).reviews[0].id,
  });
  assert.equal((await other()).reviews.length, 1);
  await buyer("status", { id, status: "Return requested" });
  await staff("status", { id, status: "Returned" });
  assert.equal((await buyer()).products[0].stock, 25);
  await staff("status", { id, status: "Returned" }, 400);
  await staff("save", {
    group: "products",
    id: productId,
    data: { ...first.products[0], stock: 2 },
  });
  const res = await Promise.allSettled([
    buyer("checkout", { ...cart, total: quote.total }),
    other("checkout", { ...cart, total: quote.total }),
  ]);
  assert.equal(res.filter((r) => r.status === "fulfilled").length, 1);
  assert.equal((await buyer()).products[0].stock, 0);
  const latest = (await staff()).orders[0];
  await staff("status", { id: latest.id, status: "Cancelled" });
  assert.equal((await buyer()).products[0].stock, 2);
  await staff("save", { group: "categories", data: { name: "Test category" } });
  await staff("delete", {
    group: "categories",
    id: (await staff()).categories[0].id,
  });
  await other("support", { phone, name: "Test", text: "Test request" });
  assert.equal((await staff()).tickets.length, 1);
  const ticket = (await staff()).tickets[0];
  await staff("toggle", { group: "tickets", id: ticket.id });
  assert.equal((await staff()).tickets[0].resolved, true);
  assert.equal((await other()).tickets, undefined);
  const options = {
    ...cart,
    code: "",
    zone: "outside",
    items: [
      { id: variantId, qty: 1, variant: "White" },
      { id: variantId, qty: 1, variant: "Black" },
    ],
  };
  await other(
    "quote",
    { ...options, items: [options.items[0]], code: "KINBOI10" },
    400,
  );
  const q = await other("quote", options);
  assert.equal(q.total, 700);
  await other(
    "quote",
    { ...options, items: [{ id: variantId, qty: 1, variant: "Fake" }] },
    400,
  );
  await other(
    "quote",
    { ...options, items: options.items.map((i) => ({ ...i, qty: 10 })) },
    400,
  );
  await other("checkout", { ...options, total: q.total, pin: [95, 92] }, 400);
  const pin = [23.8103, 90.4125];
  const receipt = await other("checkout", {
    pin,
    ...options,
    district: "Cumilla",
    note: "Test note",
    total: q.total,
  });
  assert.equal(receipt.items[0].variant, "White");
  assert.equal(receipt.district, "Cumilla");
  assert.deepEqual(receipt.pin, pin);
  assert.deepEqual((await staff()).orders[0].pin, pin);
  assert.deepEqual((await other("track", { id: receipt.id, phone })).pin, pin);
  assert.equal(receipt.note, "Test note");
  assert.equal((await staff()).orders[0].items[1].variant, "Black");
  assert.ok(first.products.every((p) => p.details));
  const combos = ["White", "Black", "Yellow"].flatMap((color) =>
    ["XL", "XXL"].map((size) => ({
      kind: "T-shirt",
      color,
      size,
      stock: color === "Yellow" ? 0 : 3,
      image: color === "White" ? "/products/1.webp" : "",
    })),
  );
  const tee = {
    ...first.products[0],
    name: "Option test",
    options: combos,
    price: 450,
    stock: 777,
  };
  await staff("save", { group: "products", data: tee });
  const shirt = (await buyer()).products.find((p) => p.name === tee.name);
  assert.equal(shirt.stock, 12);
  const shirtCart = {
    ...cart,
    code: "",
    items: [
      { id: shirt.id, variant: "T-shirt / White / XL", qty: 2 },
      { id: shirt.id, variant: "T-shirt / Black / XXL", qty: 1 },
    ],
  };
  for (const [variant, qty] of [
    ["T-shirt / Black / XL", 4],
    ["T-shirt / Yellow / XL", 1],
    ["T-shirt / Red / XXL", 1],
    [undefined, 1],
  ]) {
    await other(
      "quote",
      { ...shirtCart, items: [{ id: shirt.id, variant, qty }] },
      400,
    );
  }
  const sale = await other("checkout", { ...shirtCart, total: 1400 });
  assert.equal(sale.items[0].image, "/products/1.webp");
  assert.equal(sale.items[1].variant, "T-shirt / Black / XXL");
  const getTee = async () =>
    (await buyer()).products.find((p) => p.id === shirt.id);
  assert.deepEqual(
    (await getTee()).options.map((r) => r.stock),
    [1, 3, 3, 2, 0, 0],
  );
  await staff("status", { id: sale.id, status: "Cancelled" });
  assert.deepEqual((await getTee()).options, combos);
  assert.equal((await getTee()).stock, 12);
  const coffee = {
    ...tee,
    name: "Coffee sample",
    source_item: "SUP-457",
    category: "Coffee beans",
    options: ["Light", "Dark"].flatMap((roast) =>
      ["250 g", "1 kg"].map((weight) => ({
        attributes: [
          { name: "Roast", value: roast },
          { name: "Weight", value: weight },
        ],
        stock: 6,
        image: "",
      })),
    ),
  };
  await staff("save", {
    group: "products",
    createCategory: true,
    data: coffee,
  });
  const beans = async () =>
    (await buyer()).products.find((p) => p.name === coffee.name);
  const sample = await beans();
  assert.equal(sample.source_item, undefined);
  const managed = async () =>
    (await staff()).products.find((p) => p.id === sample.id);
  const originalCoffee = await managed();
  assert.equal(originalCoffee.source_item, "SUP-457");
  await staff("save", {
    group: "products",
    id: sample.id,
    previous: originalCoffee,
    data: { ...originalCoffee, source_item: "SUP-458" },
  });
  assert.equal((await managed()).source_item, "SUP-458");
  assert.equal((await beans()).source_item, undefined);
  assert.equal(sample.stock, 24);
  assert.equal(sample.category, coffee.category);
  const coffeeReceipt = await other("checkout", {
    ...cart,
    code: "",
    items: [{ id: sample.id, variant: "Dark / 1 kg", qty: 1 }],
    total: 500,
  });
  assert.equal(coffeeReceipt.items[0].variant, "Dark / 1 kg");
  assert.deepEqual(
    (await beans()).options.map((r) => r.stock),
    [6, 6, 6, 5],
  );
  await staff("status", { id: coffeeReceipt.id, status: "Cancelled" });
  assert.equal((await beans()).stock, 24);
  const customerId = (await buyer()).user.id;
  await staff("toggle", { group: "users", id: manager.user.id }, 400);
  await staff("toggle", { group: "users", id: customerId });
  assert.equal((await buyer()).user, undefined);
  await buyer("login", { phone, password: "abcdef1234" }, 400);
  await staff("toggle", { group: "users", id: customerId });
  await buyer("login", { phone, password: "abcdef1234" });
  assert.equal((await buyer()).user.id, customerId);

  // A stale writer must reload the store without publishing its draft or cookie.
  await mongo.stores.updateOne(
    { _id: "kinboi" },
    { $inc: { version: 1 }, $set: { "settings.brand": "Updated shop" } },
  );
  await buyer("logout", {}, 400);
  assert.equal((await buyer()).user.id, customerId);
  assert.equal((await buyer()).settings.brand, "Updated shop");

  await checkMedia(staff, buyer, product, mongo.stores);
  await staff("save", {
    group: "products",
    createCategory: true,
    data: {
      ...product,
      name: "Imported SEO test item",
      source_item: "https://resellkori.com/product/seo-test-item/",
      description: "Wireless audio product",
      details: "Bluetooth audio with rechargeable battery.",
      competitorPrices: [
        {
          competitor: "Demo shop",
          price: 1290,
          url: "https://example.com/product/",
          checkedAt: Date.now(),
        },
      ],
      active: true,
    },
  });
  await buyer("importSeoAeo", {}, 403);
  const prepared = await staff("importSeoAeo");
  assert.equal(prepared.updated, 1);
  assert.equal(prepared.active, 1);
  const publicSeoProduct = (await buyer()).products.find(
    (p) => p.name === "Imported SEO test item",
  );
  assert.match(publicSeoProduct.seoTitle, /Imported SEO test item/);
  assert.ok(publicSeoProduct.seoDescription.length <= 170);
  assert.equal(publicSeoProduct.faqs.length, 2);
  assert.equal(publicSeoProduct.competitorPrices, undefined);
  assert.equal(
    (await staff()).products.find((p) => p.name === "Imported SEO test item")
      .competitorPrices[0].price,
    1290,
  );
  const beforeRestart = await staff();
  await app.close();
  process.env.ADMIN_PASSWORD = "a-different-password";
  await start();
  assert.deepEqual(await staff(), beforeRestart);
  assert.equal((await buyer()).user.id, customerId);
  await buyer("logout");
  assert.equal((await buyer()).user, undefined);
  // Removing only the manager must leave the rest of the shop intact.
  await app.close();
  await mongo.stores.updateOne(
    { _id: "kinboi" },
    { $pull: { users: { admin: true } } },
  );
  process.env.ADMIN_PASSWORD = "DemoShop!42";
  await start();
  await staff("login", {
    phone: process.env.ADMIN_PHONE,
    password: process.env.ADMIN_PASSWORD,
  });
  const recovered = await staff();
  assert.equal(recovered.users.filter((u) => u.admin).length, 1);
  assert.notEqual(recovered.user.id, beforeRestart.user.id);
  assert.deepEqual(recovered.products, beforeRestart.products);
  assert.deepEqual(recovered.orders, beforeRestart.orders);
  assert.ok(recovered.users.some((u) => u.id === customerId));
  await app.close();
  delete process.env.ADMIN_PASSWORD;
  delete process.env.ADMIN_PHONE;
  await start();
  assert.deepEqual(await staff(), recovered);
  console.log("All Kinboi API checks passed.");
} finally {
  try {
    await app?.close();
  } finally {
    await mongo.stop();
  }
}
