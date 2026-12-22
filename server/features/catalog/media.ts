import { Logger, ServiceUnavailableException } from "@nestjs/common";
import { v2 as cloudinary } from "cloudinary";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { Store } from "../../database/store.types";

const mediaType = z.enum(["image", "video"]);
export interface Upload {
  cloud: string;
  publicId: string;
  type: z.infer<typeof mediaType>;
  // Drafts expire after a day. Saved assets stay until the last link is removed.
  deleteAfter: number | null;
}

function credentials() {
  const {
    CLOUDINARY_CLOUD_NAME: cloud_name,
    CLOUDINARY_API_KEY: api_key,
    CLOUDINARY_API_SECRET: api_secret,
  } = process.env;
  if (!cloud_name || !api_key || !api_secret) {
    throw new ServiceUnavailableException(
      "Configure Cloudinary on the server to upload product media.",
    );
  }
  return { cloud_name, api_key, api_secret };
}

export function signUpload(store: Store, requestedType: unknown) {
  const type = mediaType.parse(requestedType);
  const { cloud_name, api_key, api_secret } = credentials();
  const params = {
    public_id: "kinboi/products/" + randomUUID(),
    timestamp: Math.floor(Date.now() / 1000),
    allowed_formats:
      type === "image" ? "jpg,jpeg,png,webp,gif,avif" : "mp4,webm,mov",
    overwrite: "false",
  };
  const signature = cloudinary.utils.api_sign_request(params, api_secret);
  (store.uploads ??= []).push({
    cloud: cloud_name,
    publicId: params.public_id,
    type,
    deleteAfter: Date.now() + 24 * 60 * 60 * 1000,
  });
  return {
    endpoint: `https://api.cloudinary.com/v1_1/${cloud_name}/${type}/upload`,
    fields: { ...params, api_key, signature },
  };
}

export function reconcileUploads(store: Store) {
  if (!store.uploads?.length) return;
  const references = new Set<string>();
  function add(link?: string) {
    if (!link?.startsWith("https://res.cloudinary.com/")) return;
    // Transformations, versions, file extensions and query strings can change.
    const match = link.match(
      /^https:\/\/res\.cloudinary\.com\/([^/]+)\/(image|video)\/upload\/(?:[^?#]+\/)?(kinboi\/products\/[\da-f-]{36})(?:\.\w+)?(?:[?#]|$)/,
    );
    if (match) references.add(match.slice(1).join("/"));
  }
  const { heroImage, watchImage, budsImage } = store.settings;
  [heroImage, watchImage, budsImage].forEach(add);
  for (const product of store.products) {
    add(product.image);
    product.media?.forEach((item) => add(item.url));
    product.options?.forEach((option) => add(option.image));
    product.variants
      ?.split("\n")
      .forEach((row) => add(row.trim().split("|")[1]));
  }
  // Never accept a deletion target from the client or infer ownership from a URL.
  for (const upload of store.uploads) {
    if (
      references.has([upload.cloud, upload.type, upload.publicId].join("/"))
    ) {
      upload.deleteAfter = null;
    } else if (upload.deleteAfter === null) {
      upload.deleteAfter = 0;
    }
  }
}

export function due(upload: Upload) {
  return upload.deleteAfter !== null && upload.deleteAfter <= Date.now();
}

export async function cleanUploads(store: Store) {
  const config = credentials();
  const removed = new Set<Upload>();
  const pending = (store.uploads ?? [])
    .filter((asset) => due(asset) && asset.cloud === config.cloud_name)
    .sort((a, b) => Number(a.deleteAfter) - Number(b.deleteAfter))
    .slice(0, 20);
  await Promise.all(
    pending.map(async (asset) => {
      try {
        const options = {
          ...config,
          resource_type: asset.type,
          invalidate: true,
          timeout: 10000,
        };
        const result = await cloudinary.uploader.destroy(
          asset.publicId,
          options,
        );
        if (result.result === "ok" || result.result === "not found")
          removed.add(asset);
      } catch {
        Logger.warn(
          "Cloudinary cleanup failed. Will retry on the next catalog change.",
          "ProductMedia",
        );
      }
    }),
  );
  store.uploads = store.uploads?.filter((asset) => !removed.has(asset));
  return store.uploads?.some(due);
}
