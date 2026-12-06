# Designing shared ontologies

A shared schema in `services/ontology/schemas/` is a public contract. Many independent apps read and write the same records, so your field names become everyone's field names. A vague field gets filled three ways by three apps, and every reader has to cope with all of them. A rename or a new required field breaks every app and every record already written.

These ten principles are what an ontology pull request is reviewed against. The automated reviewer in PPA merges a pull request only when it breaks none of them.

## 1. Generic over app-specific

Model the concept, not one app's data. No vendor or app names anywhere: not in the title, not in field names, not in descriptions that only make sense to one app.

- Bad: `ChirpyPost` with `chirpyUserId`, `chirpText`, `igCrossPost`, `chirpyTheme`. Only Chirpy understands it.
- Good: `SocialMediaPost` with `authorId`, `content`, `mediaUrls`. Any posting app can write it, and any reader can show it.

A second app should write the record the same way. Anything only one app needs stays in that app, or goes in the one `metadata` bag.

## 2. Reuse before adding

Search the registry first. Extend a near match by pull request, or reference it. Never add a parallel type.

- Bad: `MeetupEvent` with `name`, `startTime`, `endTime` and `rsvps`, when `CalendarEvent` already exists. Readers now have to handle two event types.
- Good: `EventTicket` with an `event` envelope URI that points at the `CalendarEvent`, plus only what is new (`seat`). RSVPs are already `Relation` records.

## 3. Consistent naming

Plain camelCase. One field name per concept, in every schema. No units or qualifiers in names.

- Bad: `created_on`, `user_ID`, `durationMins`, `titleText`, `activeFlag`.
- Good: `createdAt`, `userId`, `duration` (a quantity), `title`, `isActive`.

`createdAt` is never also `createdOn`, `created` or `timestamp`. Use the names the registry already uses. The unit lives in the value.

## 4. Standards over invention

Quantities as `{ value, unit }`. Codes, not free text. Established specs for addresses, geometry and time.

| Instead of | Use |
|---|---|
| `"weightKg": 72.5` | `"weight": { "value": 72.5, "unit": "kg" }` (UCUM units) |
| `"language": "English"` | `"language": "nl-NL"` (BCP-47) |
| `"country": "Netherlands"` | `"country": "NL"` (ISO 3166) |
| `"timezone": "CET"` | `"timeZone": "Europe/Amsterdam"` (IANA) |
| `"startTime": "19/11/2026 4pm"` | `"startsAt": "2026-11-19T16:00:00+01:00"` (RFC 3339, `format: date-time`) |
| `"address": "Damrak 1, Amsterdam"` | `"address": { "streetAddress": "Damrak 1", "addressLocality": "Amsterdam" }` |

Geometry is GeoJSON. Every reader should be able to parse a value without guessing its format.

## 5. Structure

Group related fields. Varying detail goes in typed arrays or sub-schemas. Closed schemas, with one metadata bag at most.

- Bad: flat `street`, `city`, `zip`, `country`, numbered `phone1`, `phone2`, two catch-all bags (`extra`, `custom`) and `"additionalProperties": true`. A third phone number means a schema change.
- Good: `address` as one object, `contactPoints` as a typed array of `{ kind, value }`, a single `metadata` object, and `"additionalProperties": false`.

## 6. References

Link records by envelope URI, never by internal ids. Validate identity fields with a pattern.

- Bad: `"venueId": { "type": "integer", "description": "Row id in our venues table" }`, and `"ownerId": { "type": "string" }` where any string passes.
- Good:
  - `"venue": { "type": "string", "pattern": "^w3ds://@[^/\\s]+/[^/\\s]+$", "description": "Envelope URI of the Venue record" }`
  - `"owner": { "type": "string", "pattern": "^@[^\\s]+$", "description": "eName of the owning eVault" }`

## 7. Data only

No sync bookkeeping, UI state or app settings. One representation per fact. No derived fields.

- Bad: `lastSyncedAt`, `isExpanded`, `themeColor`, `contentHtml` beside `content`, `likeCount`.
- Good: `content` and `createdAt`. Likes are their own records, and the count is computed from them so it cannot drift.

## 8. Lifecycle

Say who may change what, and how. Machine-made claims carry provenance and confidence.

- Bad: an `ImageLabel` with `label` and `status` and nothing about change. Can it be edited? By whom? Who or what produced it, and how sure is it?
- Good: the description says "Immutable. Corrections supersede it." The schema has a `supersedes` envelope URI and a `provenance` object with `generator` and a `confidence` between 0 and 1.

A `status` field is an enum of named states, not free text.

## 9. Compatibility

A pull request that changes an existing schema adds no new required fields, renames nothing and changes the meaning of nothing.

- Bad: adding `location` to `required`, renaming `content` to `body`, or changing `createdAt` from a `date-time` string to integer epoch seconds. Every old record fails.
- Good: one new optional field. Every existing record still validates.

## 10. Hygiene

Fresh ids, valid metadata, useful descriptions, and privacy no looser than the source.

- `"$schema": "http://json-schema.org/draft-07/schema#"`, not draft-04 or 2020-12.
- `schemaId` is a fresh random UUIDv4. It is not sequential, not copied from the docs and not reused from another schema.
- `domain` is one of the ids published at `GET /domains`. Do not invent one.
- `title` is a singular PascalCase noun (`Shipment`, not `freightly_shipments`). The file is named after it in camelCase (`shipment.json`).
- Every field has a `description` that explains what it means, not its history ("Body text of the note, as written", not "Renamed from memo in v2").
- A derived record is never more public than the record it came from.

## Pre-submit checklist

- [ ] **Generic:** no app or vendor names; a second app would write it the same way.
- [ ] **Reuse:** you searched the registry; the schema extends or references what exists and adds no parallel type.
- [ ] **Naming:** camelCase, the registry's existing names, no units or qualifiers.
- [ ] **Standards:** `{ value, unit }`; ISO, BCP-47 and IANA codes; RFC 3339 times.
- [ ] **Structure:** grouped fields, typed arrays, `additionalProperties: false`, one metadata bag at most.
- [ ] **References:** envelope URIs, never internal ids; identity fields have a pattern.
- [ ] **Data only:** no sync, UI or settings fields; one copy of each fact; nothing derived.
- [ ] **Lifecycle:** mutability, corrections and write rights are stated; machine claims carry provenance and confidence.
- [ ] **Compatibility:** existing schemas only gain optional fields.
- [ ] **Hygiene:** fresh UUIDv4, valid domain, draft-07, singular PascalCase title.
- [ ] **Descriptions:** every field explains its meaning, not its history.
- [ ] **Privacy and PR:** nothing is looser than its source; the pull request says what the schema is for and which platform writes it.

## Worked example

A first draft from one freight app:

```json
{
  "$schema": "http://json-schema.org/draft-04/schema#",
  "schemaId": "550e8400-e29b-41d4-a716-446655440002",
  "title": "freightly_shipments",
  "domain": "logistics",
  "type": "object",
  "properties": {
    "freightly_ref": { "type": "string" },
    "weightKg": { "type": "number" },
    "pickup_addr": { "type": "string" },
    "pickupTime": { "type": "string" },
    "carrier_id": { "type": "integer" },
    "shipper": { "type": "string" },
    "status": { "type": "string" },
    "daysInTransit": { "type": "integer" },
    "isPinned": { "type": "boolean" },
    "lastSyncedAt": { "type": "string" }
  },
  "required": ["freightly_ref", "shipper"]
}
```

What review flags, and the fix:

| Field or property | Problem | Fix | Principle |
|---|---|---|---|
| `title` | App name, snake_case, plural | `Shipment` | Generic, hygiene |
| `$schema` | Draft-04 | Draft-07 | Hygiene |
| `schemaId` | Copied from the docs example | A fresh UUIDv4 | Hygiene |
| `domain` | `logistics` is not a domain | `mobility` | Hygiene |
| `freightly_ref` | Only one app needs it | Move it into `metadata` | Generic |
| `weightKg` | Unit in the name | `weight` as `{ value, unit: "kg" }` | Standards |
| `pickup_addr`, `pickupTime` | Address and time as free text | `pickup` as `{ address, window }`, with RFC 3339 times | Structure, standards |
| `carrier_id` | Internal integer id | `carrier` as an envelope URI | References |
| `shipper` | Unvalidated string | An eName with a pattern | References |
| `status` | Free text | An enum of four states | Lifecycle |
| `daysInTransit` | Derived | Drop it | Data only |
| `isPinned` | UI state | Drop it | Data only |
| `lastSyncedAt` | Sync bookkeeping | Drop it | Data only |
| (schema) | Open | `"additionalProperties": false` | Structure |

The result, which any freight app can use:

```json
{
  "$schema": "http://json-schema.org/draft-07/schema#",
  "schemaId": "3f8b2c1e-9d4a-4e7b-8c2f-6a1d5e9b7c40",
  "title": "Shipment",
  "domain": "mobility",
  "type": "object",
  "properties": {
    "weight": { "$ref": "#/definitions/quantity" },
    "pickup": { "$ref": "#/definitions/stop" },
    "carrier": { "$ref": "#/definitions/envelopeUri" },
    "shipper": { "$ref": "#/definitions/eName" },
    "status": { "enum": ["booked", "inTransit", "delivered", "cancelled"] },
    "metadata": { "type": "object" }
  },
  "required": ["shipper", "status"],
  "additionalProperties": false,
  "definitions": {
    "envelopeUri": { "type": "string", "pattern": "^w3ds://@[^/\\s]+/[^/\\s]+$" },
    "eName": { "type": "string", "pattern": "^@[^\\s]+$" },
    "quantity": {
      "type": "object",
      "properties": { "value": { "type": "number" }, "unit": { "type": "string" } },
      "required": ["value", "unit"]
    },
    "stop": { "$comment": "address + window" }
  }
}
```

This is trimmed for space. A submitted file spells out `stop` and has a `description` on every field.
