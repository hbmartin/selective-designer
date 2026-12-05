# Upload Security: Design Images

## Summary

Selective Designer stores clients' architectural images, mood-board photos and
model outputs. All of them are **private**. Browsers upload straight to
S3-compatible storage (Cloudflare R2 in production) with a
[better-upload](https://github.com/Nic13Gamer/better-upload) presigned `PUT`.
Outside production, storage is a folder on disk served by the app itself
(`STORAGE_MODE=filesystem`), with the same signed, expiring upload and read
URLs; production refuses that mode.
The app and the model providers read images back through **short-lived signed
`GET` URLs**. No object is served from a public bucket URL.

Status: the book-cover demo flow this document used to describe has been removed.
The controls below are the target for the generalised upload flow, which lands
in phases P1 (kernel storage and upload intents) and P2 (design uploads) of
[the implementation plan](product/implementation-plan.md). Update this document
as each control is implemented.

## Controls

1. **Authenticated owner only.** A presigned upload URL is issued only to a
   signed-in user who has the `design` permission and owns the target design.
   Server-function and HTTP handlers enforce this themselves and do not rely on
   route guards.
2. **MIME allowlist, checked twice.** Each upload purpose (base image, working
   copy, item photo, cut-out, mask, source photo) has its own allowlist and size
   limit in a kernel upload policy. better-upload refuses to presign any other
   type, and the key builder rejects it again.
3. **Content-Type pinned to the validated MIME.** The signed `PUT` carries the
   allowlisted type, so the browser can't store an object as `text/html`.
4. **Server-generated object keys.** Keys are `<purpose>/<generatedId>.<ext>`.
   The client filename is never used in a key.
5. **Upload intents in the database.** When a presign is issued, the key is
   bound to the requesting user, the upload purpose and an expiry in an
   `upload_intent` table. Registering the upload consumes the intent exactly
   once. This replaces the old in-memory binding, which did not work across
   serverless instances.
6. **Private reads.** Images are read through signed `GET` URLs with a short
   lifetime. Expiry times are rounded so that URLs stay stable inside the Query
   cache. Downloads use `Content-Disposition: attachment`. Model providers get
   their own short-lived signed URLs for the inputs of a single request.
7. **Provider outputs copied immediately.** A workflow step copies each model
   output into owned storage as soon as it is ready. Provider URLs are never
   stored as the source of truth.
8. **CORS limited to the app origin**, so Konva canvases can read pixels
   without being tainted while other origins can't use the bucket.
9. **Region masks are inspected before they are saved.** A mask drawn in the
   editor is the one upload the server later decodes, to build the edit mask
   a model receives. When a region is saved the server reads the stored
   object's size and PNG header and refuses it unless it is a PNG with exactly
   the pixel size of its image; a refused upload is deleted. The compositor
   checks the header again, and a pixel limit, before decoding any mask, so a
   few kilobytes that claim billions of pixels are never inflated. Masks
   returned by a detection provider must be PNG as well.
10. **Filesystem storage outside production keeps the same rules.** With
    `STORAGE_MODE=filesystem` the app issues its own upload and read URLs.
    Each carries an HMAC made with a key derived from `AUTH_SECRET`. An upload
    URL is bound to one object key, one content type and one exact byte
    length, and expires after two minutes; a read URL expires like a signed
    S3 URL. Keys that resolve outside the storage folder are refused, files
    are served with `nosniff`, and the route answers 404 when storage is S3.
    Production refuses to start in this mode.

## Residual risk

Apart from region masks, the server does not inspect uploaded bytes. A
signed-in user could upload a non-image payload labelled with an allowlisted
image MIME. The impact is
limited because the bucket is private, the content type is pinned, and objects
are served from a different origin from the app with `nosniff`.

## Required bucket configuration

- Block all public access, and don't attach a public `r2.dev` URL in
  production.
- Serve objects with `X-Content-Type-Options: nosniff`, and never as an HTML
  content type.
- Allow CORS `GET` and `PUT` only from the app origin(s).
