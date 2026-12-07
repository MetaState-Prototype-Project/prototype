# W3DS protocols

Four wire-level protocols to know: `w3ds://auth`, `w3ds://sign`, the Awareness Protocol (webhooks), and `w3ds://file` URIs. Plus signature verification, which is shared by auth and sign. Source: the [W3DS Protocol](https://docs.w3ds.metastate.foundation/docs/W3DS%20Protocol/Authentication) section of the docs.

## w3ds://auth (authentication)

Signature-based, passwordless login. The user's eID Wallet signs a session ID the platform generated. The platform verifies the signature via the Registry + eVault.

### URI format

```text
w3ds://auth?redirect={callback}&session={sessionId}&platform={platformName}
```

- `redirect` — URL-encoded callback endpoint where the wallet POSTs the signed result.
- `session` — cryptographically random session ID (128-bit; UUIDv4 in practice).
- `platform` — display name.

### Platform endpoints

**`GET /api/auth/offer`** — issue the URI:

```typescript
getOffer = async (req: Request, res: Response) => {
  const url = new URL("/api/auth", process.env.PUBLIC_BASE_URL).toString();
  const session = uuidv4();
  const offer = `w3ds://auth?redirect=${url}&session=${session}&platform=YOUR_PLATFORM`;
  res.json({ uri: offer });
};
```

Store `session` for 5 minutes to validate one-time-use. Response shape used by different platforms varies: eCurrency-api returns `{ offer, sessionId }`; Blabsy returns `{ uri: offer }`. Match your platform's client.

**`POST /api/auth`** — receive the signed session and verify:

Request body:

```json
{
  "w3id": "@user-a.w3id",
  "session": "<the sessionId from the offer>",
  "signature": "xK3vJZQ2...==",
  "appVersion": "0.4.0"
}
```

Verification uses the `signature-validator` package (workspace):

```typescript
import { verifySignature } from "signature-validator";

const verificationResult = await verifySignature({
  eName:            w3id,
  signature:        signature,
  payload:          session,
  registryBaseUrl:  process.env.PUBLIC_REGISTRY_URL,
});

if (!verificationResult.valid) {
  return res.status(401).json({ error: "Invalid signature", message: verificationResult.error });
}
```

On success: mint your platform's session (JWT or cookie). On failure: 401.

### appVersion

Temporary field (will be sunset). Present because some early wallets signed differently. If you enforce it, use semver-compare against a minimum (e.g. `"0.4.0"`) and return 400 if too old. Delete this check once rollout completes.

### Security

- Session IDs must be cryptographically random (128 bits).
- One-time use; reject duplicates.
- Expire in ≤ 5 minutes.
- Return generic errors; never leak "user not found" vs "signature invalid".

Detail: [Authentication](https://docs.w3ds.metastate.foundation/docs/W3DS%20Protocol/Authentication).

## w3ds://sign (arbitrary signatures)

Same session-signing shape as auth, but for signing documents, votes, references, approvals, etc.

### URI format

```text
w3ds://sign?session={sessionId}&data={base64Data}&redirect_uri={encodedCallback}
```

- `data` — base64-encoded JSON `{ message, sessionId, ...context }`. Displayed to the user by the wallet.
- The wallet still signs only the **session ID**, never the full data. The platform uses the sessionId to look up the stored context.

### Platform flow

1. Platform receives sign request from client, generates sessionId, builds `data`, base64-encodes it, stores session with 15-minute TTL.
2. Returns `{ sessionId, qrData, expiresAt }` to the client for QR rendering.
3. User scans; wallet decodes `data`, shows message, requests confirmation.
4. Wallet POSTs to `redirect_uri`:

```json
{
  "sessionId": "550e8400-...",
  "signature": "xK3vJZQ2...==",
  "w3id":      "@user-a.w3id",
  "message":   "550e8400-..."     // same as sessionId — for verification
}
```

5. Platform validates, verifies signature with `verifySignature(...)` using `message` as the `payload`, then processes the action and marks the session `completed` (or `security_violation`).

Detail: [Signing](https://docs.w3ds.metastate.foundation/docs/W3DS%20Protocol/Signing).

## Awareness Protocol (webhooks)

Durable at-least-once change delivery from eVault through AaaS to matching platform subscriptions. Source: [Awareness Protocol](https://docs.w3ds.metastate.foundation/docs/W3DS%20Protocol/Awareness-Protocol).

### When it fires

- Create, update, delete, file upload, and binding-document mutations atomically create outbox events.
- The requesting platform comes from the Bearer token's `platform` claim and is excluded by normalized origin to prevent webhook ping-pong.

### Delivery mechanics

1. eVault commits user data and `AwarenessOutbox` event in one Neo4j transaction.
2. An expiring-lease dispatcher retries AaaS `/ingest` until acknowledged, including across restarts.
3. AaaS commits the immutable event and matching Postgres delivery rows in one transaction.
4. Expiring-lease workers deliver independent streams concurrently with a 5-second request timeout.
5. Non-2xx/timeouts retry with jittered backoff for 24 hours, then dead-letter for admin replay.
6. Events are ordered per subscription and MetaEnvelope. There is no global cross-stream order.

### Packet format

```json
{
  "eventId":  "7fd6c06c-80ae-4137-9d62-c15af53f92cf",
  "id":        "a1b2c3d4-...",
  "w3id":      "@e4d909c2-...",
  "schemaId":  "<the SocialMediaPost schemaId, resolved from the Ontology service>",
  "data": {
    "content":   "Hello, world!",
    "mediaUrls": [],
    "authorId":  "@e4d909c2-...",
    "createdAt": "2025-01-24T10:00:00Z"
  },
  "operation": "update",
  "streamVersion": 4,
  "occurredAt": "2026-09-15T03:00:00.000Z"
}
```

Registry-managed compatibility subscriptions receive every packet. Other consumers can filter subscriptions by ontology and eVault. Receivers must inspect `schemaId` and return 200 for packets they do not consume.

### Platform contract

Every platform participating in W3DS MUST implement `POST /api/webhook` and:

1. Find the mapping whose `schemaId` matches the packet's `schemaId`.
2. `adapter.fromGlobal({ data: body.data, mapping })` → local-shaped data.
3. Deduplicate the event by `body.eventId`.
4. Look up existing local ID for `body.id`; if found, apply the update/delete, otherwise create and persist the `(globalId, localId)` mapping.
5. Return 200, including for duplicate events and unknown ontologies.

**Idempotency required**: the same `body.eventId` may arrive more than once. Never apply one event twice. Do not suppress all repeats of `body.id`: legitimate create/update/delete events for one MetaEnvelope share that id.

Full webhook controller code in [platform.md § Webhook controller](platform.md#webhook-controller).

### Semantics to know

- At-least-once delivery can duplicate events; dedupe with `eventId`.
- Ordering is local to a subscription/MetaEnvelope stream, not global.
- Automatic subscriber retries stop after 24 hours and require dead-letter replay.

### Awareness-as-a-Service (AaaS)

The production delivery layer for the Awareness Protocol. Source: [Awareness as a Service (AaaS)](https://docs.w3ds.metastate.foundation/docs/Services/Awareness-as-a-Service). Key capabilities:

- `POST /ingest` accepts packets from eVault-core.
- `GET /api/packets` — poll query with filters (ontology, eVault, time).
- Dynamic webhook subscriptions filtered by ontology or eVault.
- Retry engine with exponential backoff (30s → 24h).
- Dead-letter queue for permanently-failed deliveries.
- W3DS-authenticated public portal.

Undifferentiated fanout → targeted delivery; no history → queryable; ungoverned access → access-controlled.

**Credentials.** The query and subscription APIs take `Authorization: Bearer <aaas_ API key>`. Read the key from the `AAAS_TOKEN` environment variable and the base URL from `AAAS_URL`; never hardcode a key or ask for one in code. On GitW3 managed hosting both are set automatically for the platform (see [gitw3.md § Managed hosting](gitw3.md#managed-hosting-what-gitw3-provides)); elsewhere, issue a key in the AaaS portal and set them yourself. The key is a server-side secret.

## Signature formats

Source: [Signature Formats](https://docs.w3ds.metastate.foundation/docs/W3DS%20Protocol/Signature-Formats).

### The algorithm

Always **ECDSA P-256 (secp256r1) with SHA-256**. Payload is UTF-8 encoded, SHA-256'd (32 bytes), signed → 64 bytes raw `(r || s)`, each half 32 bytes.

### Encodings on the wire

| Origin | Encoding | Prefix |
|---|---|---|
| **Software keys** | Base64 of raw 64 bytes | none |
| **Hardware keys** (Passkey / Secure Enclave / HSM) | Multibase base58btc of DER-encoded ECDSA-Sig | `z` |

Auto-detection at verify time:

- Starts with `z` → multibase base58btc → decode → may be DER (starts with `0x30`, SEQUENCE) → normalize to raw 64 bytes.
- Starts with `m` → multibase base64 (no padding).
- Starts with `f` → hex, lowercase.
- Else → standard base64 / base64url.

The `signature-validator` package handles all of this — you don't need to detect manually. Detection matters when you're implementing verification yourself.

### Public key formats

Multibase-encoded. Same prefix system:

- `z` — base58btc
- `m` — base64, no padding
- `f` — hex, lowercase

Content after decoding is one of:

- **SPKI DER** — DER-encoded SubjectPublicKeyInfo (most common — what `crypto.subtle.exportKey('spki', ...)` emits).
- **Raw uncompressed** — 65 bytes: `0x04` + 32-byte X + 32-byte Y.

Both are accepted by the verifier.

## Signature verification recipe

Full verification is a 5-step process. Use the `signature-validator` package unless you have a strong reason to reimplement.

1. **Resolve eVault URL**: `GET {registryBaseUrl}/resolve?w3id=@user.w3id` → `{ uri }`.
2. **Fetch key binding certificates**: `GET {evaultUri}/whois` with header `X-ENAME: @user.w3id` → `{ keyBindingCertificates: [<JWT>, ...] }`.
3. **Fetch Registry JWKS**: `GET {registryBaseUrl}/.well-known/jwks.json`.
4. **For each certificate**:
   - Parse the JWT header/payload/signature.
   - Verify JWT with the JWKS key matching `kid`.
   - Check `exp` is in the future.
   - Extract `publicKey` from the JWT payload (multibase-encoded).
   - Decode the multibase public key.
5. **Verify the ECDSA signature**: import the decoded key, hash the payload with SHA-256, verify with ECDSA P-256. Return success on the first cert that verifies.

The multi-cert loop handles multi-device users (each device has its own key). Any cert succeeding is enough.

Using the SDK:

```typescript
import { verifySignature } from "signature-validator";

const result = await verifySignature({
  eName:           "@user.w3id",
  signature:       "z3K7vJZQ2F3k5L8mN9pQrS7tUvW1xY3zA5bC7dE9fG1hIjKlMnOpQrStUvWxYz",
  payload:         "<the sessionId that was signed>",
  registryBaseUrl: "https://registry.w3ds.metastate.foundation",
});

// result: { valid: boolean, error?: string, publicKey?: string }
```

## File URIs (`w3ds://file`)

Standard URI scheme for referencing blobs. Source: [File URIs](https://docs.w3ds.metastate.foundation/docs/W3DS%20Protocol/File-URIs).

### Format

```text
w3ds://file?id=@<user-ename>/<meta-envelope-id>
```

Example: `w3ds://file?id=@alice/envelope-abc123`.

### Storage layer

Files uploaded via the eVault `uploadFile` mutation:

1. Blob streamed to S3-compatible object storage (DigitalOcean Spaces) as `public-read`.
2. A **File Meta Envelope** is recorded with ontology `w3ds-file-v1`. Payload:

```json
{ "filename", "contentType", "size", "blobKey", "publicUrl", "uploadedAt" }
```

3. The `w3ds://file` URI is built from the owner ename and the File Meta Envelope ID.
4. An awareness packet is dispatched with `schemaId: "w3ds-file-v1"` and
   `operation: "create"`, carrying the stored payload as `data`. Subscribe to
   that ontology to observe uploads; do not mirror the blob as a `File` record
   just to make it visible in AaaS.

Max size 250 MB decoded. `uploadFile` API signature in [evault.md § File upload](evault.md#file-upload).

### Dereferencing

**HTTP (eVault-core):**

```http
GET {evaultUrl}/files/:metaEnvelopeId
X-ENAME: @<owner-ename>
```

Returns HTTP 302 redirect to the file's public object-storage URL. Only `http(s)` scheme allowed in the target. 400 on missing X-ENAME, malformed ID, or unsafe scheme. 404 on missing envelope or missing `publicUrl`.

**Programmatic (Web3 Adapter):**

```ts
import { dereferenceFileUri } from "@web3-adapter/w3ds/resolver";

const file = await dereferenceFileUri(
  "w3ds://file?id=@alice/abc123",
  evaultClient,
);
// { uri, ename, metaEnvelopeId, publicUrl, filename, contentType, size }
```

`parseFileUri` / `dereferenceFileUri` throw `InvalidW3dsUriError` on malformed URIs, wrong scheme, missing `id`, missing `@`, or non-existent ename / non-file envelope.

### `w3ds-file-v1` vs `File` ontology — do not confuse

Two distinct schemas. Conflating them is a common source of bugs.

| | `w3ds-file-v1` | `File` ontology |
|---|---|---|
| Identifier | `w3ds-file-v1` — a **protocol string literal**, never looked up | A UUID `schemaId`, resolved from `GET /schemas` by title `File` |
| Created by | `uploadFile` mutation | Platform apps (file-manager, esigner) via Web3 Adapter mapping |
| Layer | Storage / transport — describes a blob | Application domain — a file record in a platform DB |
| Payload keys | `filename`, `contentType`, `size`, `blobKey`, `publicUrl`, `uploadedAt` | `id`, `name`, `displayName`, `description`, `mimeType`, `size`, `md5Hash`, `data`, `url`, `ownerId`, `folderId`, `createdAt`, `updatedAt` |
| Addressed by | `w3ds://file?id=@ename/<meta-envelope-id>` | Normal MetaEnvelope, synced through mapping |
| Schema location | `evault-core/src/core/utils/w3ds-uri.ts` (`FILE_SCHEMA_ID`) | `services/ontology/schemas/file.json` |

A user-facing file may involve both: a `File` ontology record whose `url` points at a blob uploaded via `uploadFile`.

### Mapper integration

The Web3 Adapter's `__file(...)` mapping directive automatically calls `uploadFile` on `toGlobal` (replaces a `data:` URI or file value with a `w3ds://file` URI) and `dereferenceFileUri` on `fromGlobal` (replaces the URI with the public URL). Detail in [platform.md § Mapping directives](platform.md#mapping-directives).

## References in the docs

- Authentication: [Authentication](https://docs.w3ds.metastate.foundation/docs/W3DS%20Protocol/Authentication)
- Signing: [Signing](https://docs.w3ds.metastate.foundation/docs/W3DS%20Protocol/Signing)
- Signature formats: [Signature Formats](https://docs.w3ds.metastate.foundation/docs/W3DS%20Protocol/Signature-Formats)
- Awareness Protocol: [Awareness Protocol](https://docs.w3ds.metastate.foundation/docs/W3DS%20Protocol/Awareness-Protocol)
- File URIs: [File URIs](https://docs.w3ds.metastate.foundation/docs/W3DS%20Protocol/File-URIs)
- Awareness-as-a-Service: [Awareness as a Service (AaaS)](https://docs.w3ds.metastate.foundation/docs/Services/Awareness-as-a-Service)
