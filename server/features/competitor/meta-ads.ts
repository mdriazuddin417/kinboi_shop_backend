import {
    BadGatewayException,
    BadRequestException,
    ConflictException,
} from "@nestjs/common";
import type { ActionBody } from "../../common/validation";

type MetaAd = {
  id: string;
  page_id?: string;
  page_name?: string;
  ad_creative_bodies?: string[];
  ad_creative_link_titles?: string[];
  ad_creative_link_descriptions?: string[];
  ad_creative_link_captions?: string[];
  ad_delivery_start_time?: string;
  ad_delivery_stop_time?: string;
  publisher_platforms?: string[];
  ad_snapshot_url?: string;
};

export async function searchMetaAds(body: ActionBody) {
  const terms = typeof body.searchTerms === "string" ? body.searchTerms.trim() : "";
  const after = typeof body.after === "string" ? body.after.trim() : "";
  if (!terms || terms.length > 120) {
    throw new BadRequestException("Search terms must be between 1 and 120 characters.");
  }
  if (after.length > 1000) {
    throw new BadRequestException("Invalid Meta pagination cursor.");
  }

  const token = process.env.META_LIBRARY_TOKEN?.trim();
  if (!token) {
    throw new ConflictException(
      "Meta Ads Library API is not configured. Set META_LIBRARY_TOKEN on the backend.",
    );
  }

  const version = process.env.META_VERSION?.trim() || "v27.0";
  const url = new URL(`https://graph.facebook.com/${version}/ads_archive`);
  url.searchParams.set("ad_type", "ALL");
  url.searchParams.set("ad_active_status", "ALL");
  url.searchParams.set("ad_reached_countries", JSON.stringify(["BD"]));
  url.searchParams.set("search_terms", terms);
  url.searchParams.set("limit", "25");
  url.searchParams.set(
    "fields",
    [
      "id",
      "page_id",
      "page_name",
      "ad_creative_bodies",
      "ad_creative_link_titles",
      "ad_creative_link_descriptions",
      "ad_creative_link_captions",
      "ad_delivery_start_time",
      "ad_delivery_stop_time",
      "publisher_platforms",
      "ad_snapshot_url",
    ].join(","),
  );
  if (after) url.searchParams.set("after", after);

  try {
    const response = await fetch(url, {
      headers: { Authorization: `Bearer ${token}` },
      cache: "no-store",
      signal: AbortSignal.timeout(15_000),
    });
    const result = (await response.json()) as {
      data?: MetaAd[];
      paging?: { cursors?: { after?: string }; next?: string };
    };
    if (!response.ok) {
      throw new BadGatewayException(
        "Meta could not return ads. Check that the server token has Ads Archive API access and that the market is supported.",
      );
    }

    const ads = (Array.isArray(result.data) ? result.data : [])
      .filter((ad) => ad.id && ad.ad_snapshot_url)
      .flatMap((ad) => {
        try {
          const snapshot = new URL(ad.ad_snapshot_url!);
          if (
            snapshot.protocol !== "https:" ||
            !(
              snapshot.hostname === "facebook.com" ||
              snapshot.hostname.endsWith(".facebook.com")
            )
          ) {
            return [];
          }
          snapshot.searchParams.delete("access_token");
          return [{
            id: ad.id,
            advertiser: ad.page_name || "Unknown advertiser",
            pageId: ad.page_id || "",
            title: ad.ad_creative_link_titles?.[0] || "Sponsored post",
            body: ad.ad_creative_bodies?.[0] || "",
            description: ad.ad_creative_link_descriptions?.[0] || "",
            caption: ad.ad_creative_link_captions?.[0] || "",
            startTime: ad.ad_delivery_start_time || "",
            stopTime: ad.ad_delivery_stop_time || "",
            platforms: ad.publisher_platforms || [],
            snapshotUrl: snapshot.toString(),
          }];
        } catch {
          return [];
        }
      });

    return {
      ads,
      nextCursor: result.paging?.cursors?.after || null,
      hasMore: Boolean(result.paging?.next && result.paging?.cursors?.after),
    };
  } catch (error) {
    if (error instanceof BadGatewayException) throw error;
    throw new BadGatewayException(
      "Could not reach Meta Ads Library. Try again in a moment.",
    );
  }
}