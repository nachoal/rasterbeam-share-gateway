# Rasterbeam Share Gateway

This Cloudflare Worker stores shared Rasterbeam captures in a private R2 bucket
and returns raw HTTPS links. Rasterbeam sends only the chosen media bytes,
content type, content length, and an upload-only bearer token.

## Deploy

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/nachoal/rasterbeam-share-gateway)

1. In Rasterbeam, open Settings, select Sharing, and select Generate Token.
2. Select the deploy button above, or open Deploy a private Cloudflare gateway
   in Rasterbeam.
3. Paste the copied value into the UPLOAD_TOKEN secret field.
4. Complete the Cloudflare deployment. The R2 bucket is created and bound in
   your Cloudflare account.
5. Copy the Worker URL into Rasterbeam and select Test and Connect.

For a command-line deployment:

    cp .dev.vars.example .dev.vars
    npm install
    npm test
    npm run deploy -- --secrets-file .dev.vars

Never commit the .dev.vars file or the upload token.

## Protocol

- GET /v1/health verifies the bearer token and reports protocol limits.
- PUT /v1/objects streams an image or short recording into R2.
- POST /v1/uploads, PUT /v1/uploads/parts, and
  POST /v1/uploads/complete support large recordings.
- DELETE /v1/uploads aborts an incomplete multipart upload.
- GET /f/<random-key> and HEAD /f/<random-key> return raw media without
  authentication so links work with browsers, curl, and wget.

The bucket is not public. Only objects with an unguessable 128-bit link key are
available through the Worker. HTML and SVG uploads are rejected.

Links do not expire in protocol v1. Delete an object in R2 to revoke its link.
Use an R2 lifecycle rule if you want automatic retention.

## License

MIT. See `LICENSE`.
