import { load, type CheerioAPI } from "cheerio";
import { CookieJar } from "tough-cookie";

const origin = "https://resellkori.com";
export function sourceUrl(
  value: string,
  kind: "product" | "category" | "trend" | "media" = "product",
) {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw new Error("Use a full ResellKori URL.");
  }
  if (
    url.origin !== origin ||
    url.username ||
    url.password ||
    /%2f|%5c|%00/i.test(url.pathname) ||
    url.pathname.includes("..")
  ) {
    throw new Error("Only HTTPS links on resellkori.com are supported.");
  }
  const path = url.pathname.replace(/\/{2,}/g, "/").replace(/\/+$/, "");
  const valid =
    kind === "product"
      ? /^\/product\/[^/]+$/.test(path)
      : kind === "category"
        ? /^\/product-category\/[^/]+(?:\/[^/]+)*$/.test(path)
        : kind === "trend"
          ? path === "/best-trendy-products-to-resell"
          : /^\/wp-content\/uploads\/.+\.(jpe?g|png|gif|webp|avif|mp4|webm|mov)$/i.test(
              path,
            );
  if (!valid || value.length > 2048) {
    throw new Error("Invalid ResellKori " + kind + " link.");
  }
  return origin + path + (kind === "media" ? "" : "/");
}

export function hasResellKoriConfig() {
  return Boolean(
    process.env.RESELLKORI_PHONE?.trim() &&
      process.env.RESELLKORI_PASSWORD?.trim(),
  );
}

export class LoginError extends Error {}

export class SourceSession {
  private cookies = new CookieJar();
  private until = 0;
  private login?: Promise<void>;

  private async request(
    url: string,
    form?: URLSearchParams,
    account = true,
    redirects = 0,
    kind: "product" | "category" | "trend" | "other" = "other",
    attempt = 0,
  ): Promise<string> {
    const headers = new Headers({
      "user-agent": "Mozilla/5.0 (compatible; KinboiImporter/1.0)",
      accept: "text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8",
      cookie: account ? await this.cookies.getCookieString(url) : "",
    });
    if (form) {
      headers.set("origin", origin);
      headers.set("referer", origin + "/login/");
      headers.set("x-requested-with", "XMLHttpRequest");
    }
    let res: globalThis.Response;
    try {
      res = await fetch(url, {
        redirect: "manual",
        signal: AbortSignal.timeout(8000),
        headers,
        method: form ? "POST" : "GET",
        body: form,
      });
    } catch (err) {
      if (!form && attempt < 1) {
        await new Promise((r) => setTimeout(r, 200));
        return this.request(url, form, account, redirects, kind, attempt + 1);
      }
      throw err;
    }
    if (account) {
      for (const cookie of res.headers.getSetCookie()) {
        await this.cookies.setCookie(cookie, url, { ignoreError: true });
      }
    }
    if (res.status >= 300 && res.status < 400 && !form && redirects < 2) {
      const location = res.headers.get("location");
      if (location) {
        const nextUrl = new URL(location, origin).href;
        const validated =
          kind === "other" ? nextUrl : sourceUrl(nextUrl, kind);
        if (new URL(validated).origin === origin) {
          return this.request(validated, undefined, account, redirects + 1, kind);
        }
      }
    }
    if (!form && attempt < 1 && (res.status === 429 || res.status >= 502)) {
      await new Promise((r) => setTimeout(r, 250));
      return this.request(url, form, account, redirects, kind, attempt + 1);
    }
    if (!res.ok) {
      throw new Error(
        "ResellKori returned HTTP " +
          res.status +
          ". Check the link or retry later.",
      );
    }
    if (!res.body) return "";
    let size = 0;
    const chunks: Buffer[] = [];
    for await (const chunk of res.body) {
      size += chunk.length;
      if (size > 6_000_000) throw new Error("Source page too large.");
      chunks.push(Buffer.from(chunk));
    }
    return Buffer.concat(chunks).toString("utf8");
  }

  private async authenticate() {
    const username = process.env.RESELLKORI_PHONE?.trim();
    const password = process.env.RESELLKORI_PASSWORD?.trim();
    if (!username || !password) {
      throw new LoginError(
        "Set RESELLKORI_PHONE and RESELLKORI_PASSWORD in the backend environment.",
      );
    }
    const html = await this.request(origin + "/login/");
    const config = html.match(/\bvar RKA\s*=\s*(\{[^;]+\});/)?.[1];
    let nonce: string | undefined;
    if (config) {
      try {
        nonce = JSON.parse(config).nonce;
      } catch {
        nonce = undefined;
      }
    }
    if (!nonce) {
      throw new LoginError(
        "ResellKori login form unavailable. Check for a verification challenge.",
      );
    }
    const response = await this.request(
      origin + "/wp-admin/admin-ajax.php",
      new URLSearchParams({ action: "rka_login", nonce, username, password }),
    );
    let loginOk = false;
    if (response.trim().startsWith("{")) {
      try {
        loginOk = Boolean(JSON.parse(response).success);
      } catch {
        loginOk = false;
      }
    }
    if (!loginOk) {
      throw new LoginError(
        "ResellKori login failed. Check your credentials or sign in to verify your account.",
      );
    }
    this.until = Date.now() + 30 * 60_000;
  }

  async ensureLogin() {
    if (Date.now() >= this.until) {
      this.login ??= this.authenticate().finally(() => {
        this.login = undefined;
      });
      await this.login;
    }
  }

  async read(
    url: string,
    kind: "product" | "category" | "trend" = "product",
    account = false,
  ) {
    const link = sourceUrl(url, kind);
    if (account) await this.ensureLogin();
    const html = await this.request(link, undefined, account, 0, kind);
    const $ = load(html);
    if (
      account &&
      $("#rka-login-btn, .summary .price a[href*='/login']").length
    ) {
      this.until = 0;
      throw new LoginError(
        "ResellKori session expired or access is restricted. Verify your account before retrying.",
      );
    }
    return $;
  }
}

function normalize(text:string){
  return text.replace(/[০-৯]/g,c=>String("০১২৩৪৫৬৭৮৯".indexOf(c))).replace(/,/g,"").trim();
}
function singleAmount(text:string) {
  const matches=normalize(text).match(/\d+(?:\.\d+)?/g);
  if(matches?.length!==1) return null;
  const amount=Number(matches[0]);
  return amount>0 && amount<=10000000 ? amount : null;
}
function safeLink(value:string|undefined,kind:Parameters<typeof sourceUrl>[1]) {
  if(!value) return;
  try {return sourceUrl(new URL(value, origin).href,kind);}catch {return;}
}
export function categoryPage($:CheerioAPI){
  const urls=new Set<string>();
  $(".products .wd-entities-title a, .products a.woocommerce-LoopProduct-link, .products .product-image-link, .products .product a[href*='/product/']").each((_,e)=>{
    const href=$(e).attr("href");
    if(href?.includes("add-to-cart"))return;
    const link=safeLink(href,"product");
    if(link)urls.add(link);
  });
  if(!urls.size) throw new Error("No product links found in this category.");
  const next=safeLink($("link[rel=next], a.next.page-numbers, a.wd-products-load-more").first().attr("href"),"category");
  return {urls:[...urls],next};
}

export function trendPage($: CheerioAPI) {
  const urls = new Set<string>();
  $(".wd-products .wd-entities-title a, .wd-products a.woocommerce-LoopProduct-link, .wd-products .product-image-link").each((_, element) => {
    const link = safeLink($(element).attr("href"), "product");
    if (link) urls.add(link);
  });
  if (!urls.size) {
    $(".products .wd-entities-title a, .products a.woocommerce-LoopProduct-link, .products .product-image-link, .products .product a[href*='/product/']").each((_, element) => {
      const href = $(element).attr("href");
      if (href?.includes("add-to-cart")) return;
      const link = safeLink(href, "product");
      if (link) urls.add(link);
    });
  }
  if (!urls.size) throw new Error("No trend product links found on this ResellKori page.");
  return [...urls];
}

type Media={type:"image"|"video";url:string};
type Choice={attributes:{name:string;value:string}[]; stock:number|null; image:string};
function choices($:CheerioAPI):Choice[]{
  const form=$("form.variations_form").first();
  const raw=form.attr("data-product_variations");
  if(!raw || raw==="false")return [];
  const result:Choice[]=[];
  const variants=JSON.parse(raw);
  if(!Array.isArray(variants)||variants.length>100)throw new Error("Review options manually. Unsupported variation list.");
  for(const row of variants){
    const attributes=Object.entries(row.attributes||{}).map(([key,value])=>{
      const select=form.find("select").filter((_,el)=>$(el).attr("name")===key).first();
      const label=select.closest("tr").find("label").text().trim()||key.replace(/^attribute_(pa_)?/,"");
      const text=select.find("option").filter((_,o)=>$(o).attr("value")===value).text().trim();
      return {name:label,value:text||String(value||"")};
    });
    if(!attributes.length || attributes.some(a=>!a.value)) throw new Error("Source has open-ended options. Review this product manually.");
    result.push({attributes,stock:row.is_in_stock===false?0:Number.isInteger(row.max_qty)?row.max_qty:null,image:safeLink(row.image?.full_src,"media")||""});
  }
  return result;
}
export function productPage($:CheerioAPI,account:boolean) {
  const name=$("h1.product_title").first().text().trim();
  if(!name)throw new Error("No product title found. Check supplier access.");
  let structured:Record<string,unknown>={};
  $("script[type='application/ld+json']").each((_,el)=>{
    try{
      const json=JSON.parse($(el).text());
      const product=(json["@graph"]||[json]).find((x:Record<string,unknown>)=>x["@type"]==="Product");
      if(product) structured=product;
    }catch { /* Optional metadata. */ }
  });
  function plain(selector:string) {
    const node=$(selector).first().clone();
    node.find("script,style,iframe,form").remove();
    node.find("br").replaceWith("\n");
    node.find("p, li, h2, h3, tr").append("\n");
    return node.text().replace(/[ \t]+/g," ").replace(/\s*\n\s*/g,"\n").trim();
  }
  const summary=plain(".woocommerce-product-details__short-description");
  const details=plain("#tab-description, .woocommerce-Tabs-panel--description, .wd-single-content") ||
    (typeof structured.description==="string"?load(structured.description).text().trim():"");
  const description=summary||details||$('meta[name=description]').attr("content")||"";
  const category=$('.summary .posted_in a, .woocommerce-breadcrumb a[href*="/product-category/"]').last().text().trim()||String(structured.category||"");
  const sku=$(".summary .sku, .product_meta .sku").first().text().trim();
  const brandNode = $(
    ".summary .posted_in a[rel='brand'], .wd-product-brands img, .product-brand a, .product_meta a[href*='/brand/'], [itemprop='brand'], .woocommerce-product-attributes-item--attribute_pa_brand td, .woocommerce-product-attributes-item--attribute_brand td",
  ).first();
  let attrBrand = "";
  $(".woocommerce-product-attributes tr, table.shop_attributes tr").each((_, tr) => {
    if (attrBrand) return;
    const th = normalize($(tr).find("th").text());
    if (/^(brand|ব্র্যান্ড)$/i.test(th)) {
      attrBrand = normalize($(tr).find("td").text());
    }
  });
  const structuredBrand =
    typeof structured.brand === "string"
      ? structured.brand
      : structured.brand &&
          typeof structured.brand === "object" &&
          typeof (structured.brand as { name?: unknown }).name === "string"
        ? (structured.brand as { name: string }).name
        : "";
  const extractedBrand = normalize(
    brandNode.attr("alt") ||
      brandNode.attr("content") ||
      brandNode.text() ||
      attrBrand ||
      structuredBrand ||
      $('meta[property="product:brand"]').attr("content") ||
      "",
  );
  const summaryRawText = normalize($(".summary").first().text());
  const banglaStock = summaryRawText.match(/স্টক[:\s]*([^\n]+)/)?.[1]?.trim() || "";
  const stockText = normalize($(".summary .stock").first().text()) || banglaStock;
  const status = $('meta[property="product:availability"]').attr("content") || "";
  const sold =
    $(".summary .out-of-stock, .single-product-page.outofstock").length > 0 ||
    /out[ _-]?of[ _-]?stock|স্টক\s*নেই/i.test(stockText + " " + status);
  const count = stockText.match(/(\d+)\s*(?:in stock|available|টি|পিস)/i);
  const stock = sold ? 0 : count ? Number(count[1]) : null;
  const available = sold
    ? false
    : stock !== null
      ? stock > 0
      : /in\s*stock|স্টক\s*আছে/i.test(status + " " + stockText)
        ? true
        : null;
  const price = $(".summary .price").first().clone();
  price.find("del,.screen-reader-text").remove();
  const priceText = price.text();
  const resellerText = $(".summary .reselling-price-btn").first().text();
  const marketText = $(".summary .market-price-btn").first().text();
  const wholesale = $(".summary .wholesale-price, .summary .wholesale_price")
    .first()
    .text();
  // Never confuse ResellKori's "Est. Profit XXX Tk+" banner with the real cost.
  const fallbackPrice = /est\.?\s*profit|profit/i.test(priceText)
    ? ""
    : priceText;
  const cost = account
    ? singleAmount(resellerText || wholesale || fallbackPrice)
    : null;
  const suggested = singleAmount(
    marketText ||
      $(
        ".summary .suggested-price, .summary .retail-price, .summary .price del .amount",
      )
        .first()
        .text(),
  );
  const reference = singleAmount(
    $('meta[property="product:price:amount"]').attr("content") || "",
  );
  const media: Media[] = [];
  function add(value?: string) {
    const url = safeLink(value, "media");
    if (!url || media.some((m) => m.url === url)) return;
    media.push({
      type: /\.(mp4|mov|webm)$/i.test(url) ? "video" : "image",
      url,
    });
  }
  const downloadImages = $(".download-images-btn").attr("data-images");
  if (downloadImages) {
    try {
      const parsed = JSON.parse(downloadImages);
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (typeof item === "string") add(item);
        }
      }
    } catch {
      /* Ignore malformed gallery JSON. */
    }
  }
  $(
    ".woocommerce-product-gallery .woocommerce-product-gallery__image img, .woocommerce-product-gallery img[data-large_image]",
  ).each((_, el) => {
    const img = $(el);
    add(
      img.attr("data-large_image") ||
        img.closest("a").attr("href") ||
        img.attr("data-src") ||
        img.attr("src"),
    );
  });
  if (!media.length) add($('meta[property="og:image"]').attr("content"));
  $(
    ".woocommerce-product-gallery video, .woocommerce-product-gallery source, #tab-description video, #tab-description source, .summary video, .summary source",
  ).each((_, el) => {
    add($(el).attr("src"));
  });
  const options = choices($);
  const warnings: string[] = [];
  if (!account) warnings.push("Public preview. Verify supplier cost and details.");
  if (account && cost === null) {
    warnings.push("Wholesale cost not found. Enter sell price manually.");
  }
  if ($("form.variations_form").length && !options.length) {
    warnings.push("Options unavailable. Configure them before publishing.");
  }
  if (description.length > 2000 || details.length > 6000 || media.length > 20) {
    warnings.push("Some content exceeds the shop limits. Check the source.");
  }
  return {
    name,
    sku: /^n\/a$/i.test(sku) ? "" : sku,
    brand: extractedBrand,
    category,
    description: description.slice(0, 2000),
    details:
      details === description && description.length <= 2000
        ? ""
        : details.slice(0, 6000),
    cost,
    reference,
    suggested,
    stock,
    available,
    options,
    media: media.slice(0, 20),
    warnings,
  };
}
export type Preview=ReturnType<typeof productPage>;
