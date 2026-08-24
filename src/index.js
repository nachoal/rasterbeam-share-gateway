const PROTOCOL_VERSION = 1;
const DEFAULT_MAX_SINGLE_PUT_BYTES = 64 * 1024 * 1024;
const DEFAULT_PART_SIZE_BYTES = 32 * 1024 * 1024;
const MINIMUM_PART_SIZE_BYTES = 5 * 1024 * 1024;
const MAXIMUM_PART_SIZE_BYTES = 64 * 1024 * 1024;

const mediaTypes = new Map([
  ["image/png", "png"],
  ["image/jpeg", "jpg"],
  ["image/heic", "heic"],
  ["image/webp", "webp"],
  ["image/gif", "gif"],
  ["video/mp4", "mp4"]
]);

export default {
  async fetch(request, env) {
    try {
      return await route(request, env);
    } catch {
      return jsonError(500, "internal_error");
    }
  }
};

export async function route(request, env) {
  const url = new URL(request.url);

  if ((request.method === "GET" || request.method === "HEAD")
      && url.pathname.startsWith("/f/")) {
    return serveObject(request, env, url.pathname.slice(3));
  }

  if (!url.pathname.startsWith("/v1/")) {
    return jsonError(404, "not_found");
  }
  if (!env.UPLOAD_TOKEN) {
    return jsonError(503, "token_not_configured");
  }
  if (!authorized(request, env.UPLOAD_TOKEN)) {
    return jsonError(401, "invalid_token");
  }

  if (request.method === "GET" && url.pathname === "/v1/health") {
    return json({
      ok: true,
      protocol: PROTOCOL_VERSION,
      maxSinglePutBytes: maxSinglePutBytes(env),
      partSizeBytes: partSizeBytes(env)
    });
  }

  if (request.method === "PUT" && url.pathname === "/v1/objects") {
    return uploadSingle(request, env);
  }
  if (request.method === "DELETE" && url.pathname.startsWith("/v1/objects/")) {
    return deleteObject(env, decodeURIComponent(url.pathname.slice(12)));
  }
  if (request.method === "POST" && url.pathname === "/v1/uploads") {
    return createMultipart(request, env);
  }
  if (request.method === "PUT" && url.pathname === "/v1/uploads/parts") {
    return uploadPart(request, env, url);
  }
  if (request.method === "POST" && url.pathname === "/v1/uploads/complete") {
    return completeMultipart(request, env);
  }
  if (request.method === "DELETE" && url.pathname === "/v1/uploads") {
    return abortMultipart(env, url);
  }

  return jsonError(404, "not_found");
}

async function uploadSingle(request, env) {
  const media = mediaForRequest(request);
  if (!media.ok) {
    return media.response;
  }
  const length = contentLength(request);
  if (length === null) {
    return jsonError(411, "content_length_required");
  }
  if (length > maxSinglePutBytes(env)) {
    return jsonError(413, "object_too_large");
  }
  if (!request.body) {
    return jsonError(400, "body_required");
  }

  const key = makeKey(media.extension);
  await env.BUCKET.put(key, request.body, {
    httpMetadata: objectMetadata(media.contentType, key)
  });
  return shareResponse(request, key);
}

async function createMultipart(request, env) {
  const body = await safeJSON(request);
  if (!body || !Number.isSafeInteger(body.size) || body.size <= 0) {
    return jsonError(400, "invalid_upload");
  }
  const extension = mediaTypes.get(body.contentType);
  if (!extension) {
    return jsonError(415, "unsupported_media_type");
  }

  const key = makeKey(extension);
  const upload = await env.BUCKET.createMultipartUpload(key, {
    httpMetadata: objectMetadata(body.contentType, key)
  });
  return json({
    uploadId: upload.uploadId,
    key,
    partSizeBytes: partSizeBytes(env)
  }, 201);
}

async function uploadPart(request, env, url) {
  const key = url.searchParams.get("key");
  const uploadId = url.searchParams.get("uploadId");
  const partNumber = Number(url.searchParams.get("partNumber"));
  const length = contentLength(request);
  if (!safeKey(key) || !uploadId || !Number.isInteger(partNumber)
      || partNumber < 1 || partNumber > 10000 || !request.body) {
    return jsonError(400, "invalid_part");
  }
  if (length === null) {
    return jsonError(411, "content_length_required");
  }
  if (length <= 0 || length > partSizeBytes(env)) {
    return jsonError(413, "part_too_large");
  }

  const upload = env.BUCKET.resumeMultipartUpload(key, uploadId);
  const part = await upload.uploadPart(partNumber, request.body);
  return json({ partNumber: part.partNumber, etag: part.etag });
}

async function completeMultipart(request, env) {
  const body = await safeJSON(request);
  if (!body || !safeKey(body.key) || !body.uploadId || !validParts(body.parts)) {
    return jsonError(400, "invalid_completion");
  }
  const upload = env.BUCKET.resumeMultipartUpload(body.key, body.uploadId);
  await upload.complete(body.parts);
  return shareResponse(request, body.key);
}

async function abortMultipart(env, url) {
  const key = url.searchParams.get("key");
  const uploadId = url.searchParams.get("uploadId");
  if (!safeKey(key) || !uploadId) {
    return jsonError(400, "invalid_upload");
  }
  const upload = env.BUCKET.resumeMultipartUpload(key, uploadId);
  await upload.abort();
  return new Response(null, { status: 204 });
}

async function deleteObject(env, key) {
  if (!safeKey(key)) {
    return jsonError(400, "invalid_key");
  }
  await env.BUCKET.delete(key);
  return new Response(null, { status: 204 });
}

async function serveObject(request, env, key) {
  if (!safeKey(key)) {
    return jsonError(404, "not_found");
  }

  if (request.method === "HEAD") {
    const object = await env.BUCKET.head(key);
    if (!object) {
      return jsonError(404, "not_found");
    }
    return objectResponse(object, null, 200);
  }

  const object = await env.BUCKET.get(key, {
    onlyIf: request.headers,
    range: request.headers
  });
  if (!object) {
    return jsonError(404, "not_found");
  }
  if (!("body" in object)) {
    return objectResponse(object, null, 412);
  }
  return objectResponse(
    object,
    object.body,
    request.headers.has("Range") ? 206 : 200
  );
}

function objectResponse(object, body, status) {
  const headers = new Headers();
  object.writeHttpMetadata(headers);
  headers.set("ETag", object.httpEtag);
  headers.set("Accept-Ranges", "bytes");
  headers.set("X-Content-Type-Options", "nosniff");
  if (status === 206 && object.range) {
    const end = object.range.offset + object.range.length - 1;
    headers.set("Content-Range", "bytes " + object.range.offset + "-" + end + "/" + object.size);
    headers.set("Content-Length", String(object.range.length));
  } else {
    headers.set("Content-Length", String(object.size));
  }
  return new Response(body, { status, headers });
}

function shareResponse(request, key) {
  const url = new URL(request.url);
  url.pathname = "/f/" + key;
  url.search = "";
  url.hash = "";
  return json({ url: url.toString(), key }, 201);
}

function objectMetadata(contentType, key) {
  return {
    contentType,
    contentDisposition: 'inline; filename="' + key + '"',
    cacheControl: "public, max-age=3600"
  };
}

function mediaForRequest(request) {
  const contentType = request.headers.get("Content-Type")?.split(";", 1)[0].trim().toLowerCase();
  const extension = mediaTypes.get(contentType);
  if (!extension) {
    return { ok: false, response: jsonError(415, "unsupported_media_type") };
  }
  return { ok: true, contentType, extension };
}

function contentLength(request) {
  const raw = request.headers.get("Content-Length");
  if (!raw || !/^[0-9]+$/.test(raw)) {
    return null;
  }
  const value = Number(raw);
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function maxSinglePutBytes(env) {
  return boundedInteger(
    env.MAX_SINGLE_PUT_BYTES,
    DEFAULT_MAX_SINGLE_PUT_BYTES,
    1,
    DEFAULT_MAX_SINGLE_PUT_BYTES
  );
}

function partSizeBytes(env) {
  return boundedInteger(
    env.PART_SIZE_BYTES,
    DEFAULT_PART_SIZE_BYTES,
    MINIMUM_PART_SIZE_BYTES,
    MAXIMUM_PART_SIZE_BYTES
  );
}

function boundedInteger(value, fallback, minimum, maximum) {
  const number = Number(value);
  return Number.isSafeInteger(number) && number >= minimum && number <= maximum
    ? number
    : fallback;
}

function authorized(request, expectedToken) {
  const authorization = request.headers.get("Authorization") || "";
  const supplied = authorization.startsWith("Bearer ")
    ? authorization.slice(7)
    : "";
  return constantTimeEqual(supplied, expectedToken);
}

function constantTimeEqual(left, right) {
  const encoder = new TextEncoder();
  const a = encoder.encode(left);
  const b = encoder.encode(right);
  const length = Math.max(a.length, b.length);
  let difference = a.length ^ b.length;
  for (let index = 0; index < length; index += 1) {
    difference |= (a[index] || 0) ^ (b[index] || 0);
  }
  return difference === 0;
}

function makeKey(extension) {
  return crypto.randomUUID().replaceAll("-", "") + "." + extension;
}

function safeKey(key) {
  return typeof key === "string"
    && /^[a-f0-9]{32}\.(png|jpg|heic|webp|gif|mp4)$/.test(key);
}

function validParts(parts) {
  return Array.isArray(parts)
    && parts.length > 0
    && parts.length <= 10000
    && parts.every((part, index) => Number.isInteger(part.partNumber)
      && part.partNumber === index + 1
      && typeof part.etag === "string"
      && part.etag.length > 0);
}

async function safeJSON(request) {
  try {
    return await request.json();
  } catch {
    return null;
  }
}

function json(value, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store"
    }
  });
}

function jsonError(status, error) {
  return json({ error }, status);
}
