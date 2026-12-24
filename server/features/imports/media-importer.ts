import { v2 as cloudinary } from "cloudinary";
import { randomUUID } from "node:crypto";
import type { Upload } from "../catalog/media";
import { sourceUrl } from "./source";

const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_VIDEO_BYTES = 30 * 1024 * 1024;

function cloudinaryConfig() {
  const {
    CLOUDINARY_CLOUD_NAME: cloud_name,
    CLOUDINARY_API_KEY: api_key,
    CLOUDINARY_API_SECRET: api_secret,
  } = process.env;
  if (!cloud_name || !api_key || !api_secret) {
    throw new Error(
      "Cloudinary credentials are not configured on the backend.",
    );
  }
  return { cloud_name, api_key, api_secret };
}

export function hasCloudinaryConfig() {
  return Boolean(
    process.env.CLOUDINARY_CLOUD_NAME &&
      process.env.CLOUDINARY_API_KEY &&
      process.env.CLOUDINARY_API_SECRET,
  );
}

async function downloadMedia(url: string, type: "image" | "video") {
  const safeUrl = sourceUrl(url, "media");
  const res = await fetch(safeUrl, {
    redirect: "manual",
    signal: AbortSignal.timeout(type === "video" ? 25000 : 12000),
    headers: { "user-agent": "Mozilla/5.0 KinboiImporter/1.0" },
  });
  if (!res.ok) {
    throw new Error(`Failed to download supplier media (HTTP ${res.status}).`);
  }
  if (!res.body) {
    throw new Error("Empty supplier media response.");
  }
  const limit = type === "video" ? MAX_VIDEO_BYTES : MAX_IMAGE_BYTES;
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of res.body) {
    size += chunk.length;
    if (size > limit) {
      throw new Error(`Supplier ${type} exceeds size limit.`);
    }
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

function uploadBufferToCloudinary(
  buffer: Buffer,
  type: "image" | "video",
  config: { cloud_name: string; api_key: string; api_secret: string },
): Promise<{ url: string; upload: Upload }> {
  const public_id = "kinboi/products/" + randomUUID();
  return new Promise((resolve, reject) => {
    const stream = cloudinary.uploader.upload_stream(
      {
        ...config,
        public_id,
        resource_type: type,
        overwrite: false,
        timeout: type === "video" ? 45000 : 25000,
      },
      (error, result) => {
        if (error || !result?.secure_url) {
          reject(error || new Error("Cloudinary upload failed."));
          return;
        }
        resolve({
          url: result.secure_url,
          upload: {
            cloud: config.cloud_name,
            publicId: public_id,
            type,
            // Mark eligible for cleanup after 24h if saving the product fails.
            deleteAfter: Date.now() + 24 * 60 * 60 * 1000,
          },
        });
      },
    );
    stream.end(buffer);
  });
}

export async function copySupplierMedia(
  media: { type: "image" | "video"; url: string }[],
  optionImages: string[],
  options: {
    uploadMedia: boolean;
    multipleImages: boolean;
    importVideos: boolean;
  },
): Promise<{
  image: string;
  media: { type: "image" | "video"; url: string }[];
  optionImageMap: Map<string, string>;
  uploads: Upload[];
}> {
  const filtered = media.filter((item, index) => {
    if (item.type === "video") return options.importVideos;
    return index === 0 || options.multipleImages;
  });
  const firstImage =
    filtered.find((m) => m.type === "image") ||
    media.find((m) => m.type === "image");
  if (!firstImage) {
    throw new Error("Product has no usable image.");
  }

  const ordered = [
    firstImage,
    ...filtered.filter((m) => m.url !== firstImage.url),
  ].slice(0, 20);

  const optionImageMap = new Map<string, string>();
  const uploads: Upload[] = [];

  if (!options.uploadMedia) {
    const safeOrdered = ordered.map((m) => ({
      type: m.type,
      url: sourceUrl(m.url, "media"),
    }));
    for (const url of optionImages) {
      if (!url) continue;
      try {
        optionImageMap.set(url, sourceUrl(url, "media"));
      } catch {
        optionImageMap.set(url, "");
      }
    }
    return {
      image: safeOrdered[0].url,
      media: safeOrdered.slice(1),
      optionImageMap,
      uploads,
    };
  }

  const config = cloudinaryConfig();
  const urlCache = new Map<string, string>();

  async function transfer(url: string, type: "image" | "video") {
    const safeUrl = sourceUrl(url, "media");
    const cached = urlCache.get(safeUrl);
    if (cached) return cached;
    const buffer = await downloadMedia(safeUrl, type);
    const uploaded = await uploadBufferToCloudinary(buffer, type, config);
    uploads.push(uploaded.upload);
    urlCache.set(safeUrl, uploaded.url);
    return uploaded.url;
  }

  const copied: { type: "image" | "video"; url: string }[] = [];
  for (let i = 0; i < ordered.length; i += 3) {
    const batch = ordered.slice(i, i + 3);
    const urls = await Promise.all(
      batch.map((item) => transfer(item.url, item.type)),
    );
    batch.forEach((item, idx) => copied.push({ type: item.type, url: urls[idx] }));
  }
  const uniqueOptionImages = [...new Set(optionImages.filter(Boolean))];
  for (let i = 0; i < uniqueOptionImages.length; i += 3) {
    const batch = uniqueOptionImages.slice(i, i + 3);
    await Promise.all(
      batch.map(async (imgUrl) => {
        try {
          const transferred = await transfer(imgUrl, "image");
          optionImageMap.set(imgUrl, transferred);
        } catch {
          optionImageMap.set(imgUrl, "");
        }
      }),
    );
  }

  return {
    image: copied[0].url,
    media: copied.slice(1),
    optionImageMap,
    uploads,
  };
}
