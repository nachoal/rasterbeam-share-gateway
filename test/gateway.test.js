import assert from "node:assert/strict";
import test from "node:test";
import { route } from "../src/index.js";

const token = "rsb_test_token";

test("health requires the upload token", async () => {
  const env = environment();
  const response = await route(
    new Request("https://share.example.test/v1/health"),
    env
  );

  assert.equal(response.status, 401);
  assert.deepEqual(await response.json(), { error: "invalid_token" });
});

test("single upload returns a same-origin raw link", async () => {
  const env = environment();
  const bytes = new TextEncoder().encode("rasterbeam");
  const upload = await route(
    authorizedRequest("https://share.example.test/v1/objects", {
      method: "PUT",
      headers: {
        "Content-Type": "image/png",
        "Content-Length": String(bytes.length)
      },
      body: bytes
    }),
    env
  );

  assert.equal(upload.status, 201);
  const result = await upload.json();
  assert.match(result.key, /^[a-f0-9]{32}\.png$/);
  assert.equal(result.url, "https://share.example.test/f/" + result.key);

  const download = await route(new Request(result.url), env);
  assert.equal(download.status, 200);
  assert.equal(download.headers.get("Content-Type"), "image/png");
  assert.equal(download.headers.get("X-Content-Type-Options"), "nosniff");
  assert.deepEqual(
    new Uint8Array(await download.arrayBuffer()),
    bytes
  );
});

test("single upload rejects active content and oversized bodies", async () => {
  const env = environment({ MAX_SINGLE_PUT_BYTES: "4" });
  const active = await route(
    authorizedRequest("https://share.example.test/v1/objects", {
      method: "PUT",
      headers: {
        "Content-Type": "text/html",
        "Content-Length": "1"
      },
      body: "x"
    }),
    env
  );
  assert.equal(active.status, 415);

  const large = await route(
    authorizedRequest("https://share.example.test/v1/objects", {
      method: "PUT",
      headers: {
        "Content-Type": "image/png",
        "Content-Length": "5"
      },
      body: "12345"
    }),
    env
  );
  assert.equal(large.status, 413);
});

test("multipart upload completes into the private bucket", async () => {
  const env = environment();
  const create = await route(
    authorizedRequest("https://share.example.test/v1/uploads", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ contentType: "video/mp4", size: 6 })
    }),
    env
  );
  assert.equal(create.status, 201);
  const upload = await create.json();

  const part = await route(
    authorizedRequest(
      "https://share.example.test/v1/uploads/parts?key="
        + encodeURIComponent(upload.key)
        + "&uploadId="
        + encodeURIComponent(upload.uploadId)
        + "&partNumber=1",
      {
        method: "PUT",
        headers: {
          "Content-Type": "application/octet-stream",
          "Content-Length": "6"
        },
        body: "video!"
      }
    ),
    env
  );
  assert.equal(part.status, 200);
  const uploadedPart = await part.json();

  const complete = await route(
    authorizedRequest("https://share.example.test/v1/uploads/complete", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        key: upload.key,
        uploadId: upload.uploadId,
        parts: [uploadedPart]
      })
    }),
    env
  );
  assert.equal(complete.status, 201);
  const result = await complete.json();

  const download = await route(new Request(result.url), env);
  assert.equal(await download.text(), "video!");
  assert.equal(download.headers.get("Content-Type"), "video/mp4");
});

function authorizedRequest(url, init = {}) {
  const headers = new Headers(init.headers);
  headers.set("Authorization", "Bearer " + token);
  return new Request(url, { ...init, headers });
}

function environment(overrides = {}) {
  return {
    BUCKET: new FakeBucket(),
    UPLOAD_TOKEN: token,
    MAX_SINGLE_PUT_BYTES: "67108864",
    PART_SIZE_BYTES: "33554432",
    ...overrides
  };
}

class FakeBucket {
  constructor() {
    this.objects = new Map();
    this.uploads = new Map();
    this.nextUploadID = 1;
  }

  async put(key, body, options) {
    const bytes = await bodyBytes(body);
    this.objects.set(key, storedObject(key, bytes, options.httpMetadata));
  }

  async get(key) {
    return this.objects.get(key) || null;
  }

  async head(key) {
    return this.objects.get(key) || null;
  }

  async delete(key) {
    this.objects.delete(key);
  }

  async createMultipartUpload(key, options) {
    const uploadId = "upload-" + this.nextUploadID;
    this.nextUploadID += 1;
    const state = {
      key,
      uploadId,
      metadata: options.httpMetadata,
      parts: new Map()
    };
    this.uploads.set(uploadId, state);
    return this.multipartHandle(state);
  }

  resumeMultipartUpload(key, uploadId) {
    const state = this.uploads.get(uploadId);
    if (!state || state.key !== key) {
      throw new Error("missing upload");
    }
    return this.multipartHandle(state);
  }

  multipartHandle(state) {
    return {
      key: state.key,
      uploadId: state.uploadId,
      uploadPart: async (partNumber, body) => {
        const bytes = await bodyBytes(body);
        state.parts.set(partNumber, bytes);
        return { partNumber, etag: "etag-" + partNumber };
      },
      complete: async (parts) => {
        const chunks = parts.map((part) => state.parts.get(part.partNumber));
        const length = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
        const bytes = new Uint8Array(length);
        let offset = 0;
        for (const chunk of chunks) {
          bytes.set(chunk, offset);
          offset += chunk.length;
        }
        const object = storedObject(state.key, bytes, state.metadata);
        this.objects.set(state.key, object);
        this.uploads.delete(state.uploadId);
        return object;
      },
      abort: async () => {
        this.uploads.delete(state.uploadId);
      }
    };
  }
}

function storedObject(key, bytes, metadata) {
  return {
    key,
    size: bytes.length,
    httpEtag: '"test-etag"',
    httpMetadata: metadata,
    body: new Response(bytes).body,
    writeHttpMetadata(headers) {
      headers.set("Content-Type", metadata.contentType);
      headers.set("Content-Disposition", metadata.contentDisposition);
      headers.set("Cache-Control", metadata.cacheControl);
    }
  };
}

async function bodyBytes(body) {
  return new Uint8Array(await new Response(body).arrayBuffer());
}
