import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { toModelImage } from "../src/photon.js";

test("converts iPhone HEIC photos to JPEG for the model", async () => {
  const heic = new Uint8Array(readFileSync(new URL("./fixtures/photo.heic", import.meta.url)));
  const image = await toModelImage(heic, "image/heic");

  assert.equal(image?.mediaType, "image/jpeg");
  assert.deepEqual([...image!.bytes.subarray(0, 3)], [0xff, 0xd8, 0xff]);
});

test("passes readable images through and refuses other attachments", async () => {
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);

  assert.deepEqual(await toModelImage(png, "image/png"), { bytes: png, mediaType: "image/png" });
  assert.equal((await toModelImage(png, "image/jpg; charset=binary"))?.mediaType, "image/jpeg");
  assert.equal(await toModelImage(png, "application/pdf"), undefined);
});
