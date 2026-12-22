import {
    BadGatewayException,
    BadRequestException,
    ConflictException,
} from "@nestjs/common";
import type { ActionBody } from "../../common/validation";

type SearchResult = {
  title: string;
  source: string;
  link: string;
  snippet: string;
  image: string;
  price: number | null;
  currency: string;
};

function absoluteHttpsUrl(value: unknown) {
  if (typeof value !== "string" || !value.trim()) return "";
  try {
    const url = new URL(value);
    return url.protocol === "https:" ? url.toString() : "";
  } catch {
    return "";
  }
}

function extractPrice(...values: unknown[]) {
  const text = values
    .filter((value): value is string => typeof value === "string")
    .join(" ");

  const match = text.match(
    /(?:৳\s*|BDT\s*|Tk\.?\s*|Taka\s*)([0-9][0-9,]*(?:\.\d{1,2})?)|([0-9][0-9,]*(?:\.\d{1,2})?)\s*(?:৳|BDT|Tk\.?|Taka)/i,
  );
  if (!match) return null;

  const raw = match[1] || match[2];
  const amount = Number(raw.replaceAll(",", ""));
  return Number.isFinite(amount) && amount > 0 ? Math.round(amount) : null;
}

function currencyCode(value: unknown, price: unknown) {
  if (typeof value === "string" && /^[A-Z]{3}$/i.test(value.trim())) {
    return value.trim().toUpperCase();
  }
  const priceText = typeof price === "string" ? price : "";
  if (/[৳]|\bBDT\b|\bTk\.?\b/i.test(priceText)) return "BDT";
  if (/[₹]|\bINR\b/i.test(priceText)) return "INR";
  if (/[€]|\bEUR\b/i.test(priceText)) return "EUR";
  if (/[£]|\bGBP\b/i.test(priceText)) return "GBP";
  if (/\$|\bUSD\b/i.test(priceText)) return "USD";
  return "BDT";
}

async function searchSerpApi(query: string): Promise<SearchResult[] | null> {
  const key = process.env.SERPAPI_KEY?.trim();
  if (!key) return null;

  const url = new URL("https://serpapi.com/search.json");
  url.searchParams.set("engine", "google");
  url.searchParams.set("q", `${query} price Bangladesh`);
  // Google Search supports Bangladesh; the Shopping engine does not.
  url.searchParams.set("gl", "bd");
  url.searchParams.set("hl", "bn");
  url.searchParams.set("num", "20");
  url.searchParams.set("api_key", key);

  const response = await fetch(url, {
    cache: "no-store",
    signal: AbortSignal.timeout(15_000),
  });
  const data = (await response.json()) as any;
  if (!response.ok) {
    throw new BadGatewayException(
      data?.error || "Google Shopping search could not complete.",
    );
  }

  const rows = Array.isArray(data.organic_results)
    ? data.organic_results
    : [];
  return rows.slice(0, 20).map((row: any): SearchResult => {
    const price =
      extractPrice(row.price, row.title, row.snippet);
    return {
      title: String(row.title || "Competitor product").slice(0, 180),
      source: String(row.source || row.merchant || "Google Search").slice(0, 120),
      link: absoluteHttpsUrl(row.link || row.product_link),
      snippet: String(row.snippet || row.delivery || "").slice(0, 500),
      image: absoluteHttpsUrl(row.thumbnail),
      price,
      currency: currencyCode(row.currency, [row.price, row.title, row.snippet].join(" ")),
    };
  });
}

export async function searchCompetitorProducts(body: ActionBody) {
  const terms =
    typeof body.searchTerms === "string" ? body.searchTerms.trim() : "";
  if (!terms || terms.length > 120) {
    throw new BadRequestException(
      "Search terms must be between 1 and 120 characters.",
    );
  }

  const serp: SearchResult[] | null = await searchSerpApi(terms);
  if (!serp) {
    throw new ConflictException(
      "Competitor search is not configured. Set SERPAPI_KEY in the backend environment and restart the API.",
    );
  }

  return {
    provider: "Google Search · Bangladesh",
    results: serp.filter((row: SearchResult) => row.link),
  };
}
