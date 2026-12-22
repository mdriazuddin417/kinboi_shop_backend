import assert from "node:assert/strict";
import { v2 as cloudinary } from "cloudinary";

export async function checkMedia(staff, buyer, product, stores) {
  Object.assign(process.env, {
    CLOUDINARY_CLOUD_NAME: "test-shop",
    CLOUDINARY_API_KEY: "test-key",
    CLOUDINARY_API_SECRET: "test-secret",
  });
  const destroy = cloudinary.uploader.destroy;
  const deleted = [];
  let fail = false;
  cloudinary.uploader.destroy = async (id, options) => {
    if (fail) throw new Error("Temporary failure");
    deleted.push([id, options.resource_type, options.invalidate]);
    return { result: "ok" };
  };
  try {
    await buyer("signUpload", { type: "image" }, 403);
    await staff("signUpload", { type: "raw" }, 400);
    async function sign(type) {
      const response = await staff("signUpload", {
        type,
        public_id: "unrelated",
      });
      const { fields, endpoint } = response;
      const { api_key, signature, ...params } = fields;
      assert.equal(
        endpoint,
        "https://api.cloudinary.com/v1_1/test-shop/" + type + "/upload",
      );
      assert.ok(!JSON.stringify(response).includes("test-secret"));
      assert.equal(api_key, "test-key");
      assert.match(params.public_id, /^kinboi\/products\/[a-f0-9-]{36}$/);
      assert.equal(
        signature,
        cloudinary.utils.api_sign_request(params, "test-secret"),
      );
      const ext = type === "image" ? ".jpg" : ".mp4";
      return {
        id: params.public_id,
        url: `https://res.cloudinary.com/test-shop/${type}/upload/v123/${params.public_id}${ext}`,
      };
    }
    const cover = await sign("image");
    const photo = await sign("image");
    const video = await sign("video");
    const group = "products";
    const data = {
      ...product,
      name: "Gallery",
      image: cover.url,
      media: [
        { type: "image", url: photo.url },
        { type: "video", url: video.url },
        {
          type: "image",
          url: "https://res.cloudinary.com/test-shop/image/upload/other.jpg",
        },
      ],
    };
    await staff(
      "save",
      {
        group,
        data: {
          ...data,
          media: [{ type: "video", url: "http://insecure.invalid" }],
        },
      },
      400,
    );
    await staff("save", { group, data });
    const view = await buyer();
    assert.equal(view.uploads, undefined);
    assert.deepEqual(view.products[0].media, data.media);
    const { id } = view.products[0];
    const shared = {
      ...product,
      name: "Shared",
      image: photo.url.replace("/v123/", "/q_auto/v123/"),
    };
    await staff("save", { group, data: shared });
    const sharedId = (await buyer()).products[0].id;
    const replacement = { ...data, image: product.image, media: [] };
    await stores.updateOne({ _id: "kinboi" }, { $inc: { version: 1 } });
    await staff("save", { group, id, data: replacement }, 400);
    assert.deepEqual(deleted, []);
    assert.equal((await buyer()).products[1].image, cover.url);
    await staff("save", { group, id, data: replacement });
    assert.deepEqual(deleted, [
      [cover.id, "image", true],
      [video.id, "video", true],
    ]);
    fail = true;
    const result = await staff("delete", { group, id: sharedId });
    assert.match(result.warning, /retry/);
    fail = false;
    await staff("delete", { group, id });
    assert.deepEqual(deleted[2], [photo.id, "image", true]);
    assert.equal(deleted.length, 3);
    assert.deepEqual((await stores.findOne({ _id: "kinboi" })).uploads, []);
  } finally {
    cloudinary.uploader.destroy = destroy;
  }
}
