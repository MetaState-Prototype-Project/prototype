# Post Platforms Association (PPA)

Admin app where a whitelisted group of reviewers vets platforms applying to
join the network and issues **L1–L5 access decisions as signed statements**.

- **Submissions** are read from Awareness-as-a-Service: platform profiles
  (User ontology, tagged `platformName`) that also carry `inSubmission: true`.
- **Authors** are resolved from their own eVault profiles, with a "Message"
  button that deep-links into whichever messenger platform is currently
  published on AaaS — nothing is hardcoded.
- **Decisions certify one platform version.** A grant carries an access level
  (L1–L5) and the **areas of access** it covers — domains published by the
  ontology service, which every schema is tagged with. Shipping a new version
  means a new review; the old certificate does not carry over.
- **Decisions** are ES256 JWS statements written into the eVault of the platform
  they are about, with a public ACL, so the record travels with that platform.
  The association owns no vault and no database: its identity is a signing key,
  and every decision verifies against `/.well-known/jwks.json` without trusting
  the app or the eVault holding it. They are read back by their own ontology id
  — one small query, not a scan.

Runs on **port 4210** (`--strictPort`, so it never takes a port from anything
else). SvelteKit + Tailwind 4 + `adapter-node`.

## Setup

All configuration lives in the repo-root `.env`; see the `PPA_*` block in
`.env.example`.

**1. Signing key** — the identity behind every statement:

```sh
pnpm --filter ppa generate-jwk    # -> PPA_SIGNING_JWK
```

Left unset, an ephemeral key is generated per process: fine for a first look,
but every statement stops verifying on restart.

**2. The admin whitelist** — `config/admin-enames.json`:

```json
{ "admins": ["@your-ename"] }
```

Re-read on change, so an eName can be added or removed without a restart, and
removal revokes any live session on the next request. `PPA_ADMIN_ENAMES` (csv)
is merged in for deployments where mounting a file is awkward.

**3. An AaaS consumer key** — approve a consumer in the AaaS portal, issue a
key, and set `PPA_AWARENESS_API_KEY` (it falls back to `AWARENESS_API_KEY`).

**4. Run:**

```sh
pnpm --filter ppa dev      # http://localhost:4210
```

## Trying it locally

Nothing in the repo writes `inSubmission` yet, so there is a dev-only fixture
that provisions throwaway eVaults holding an author profile and a platform
asking for access:

```sh
pnpm --filter ppa seed:submission
```

## Verifying a statement

A decision is self-contained — a verifier needs the JWS and the issuer's key
set, nothing else:

```sh
curl -s localhost:4210/.well-known/jwks.json
```

```js
import { jwtVerify, createLocalJWKSet } from "jose";

const jwks = await (await fetch(`${issuer}/.well-known/jwks.json`)).json();
const { payload } = await jwtVerify(jws, createLocalJWKSet(jwks));
// { decision, level, statement, reviewedBy, sub: <platform eName>, iss, jti, iat }
```

`issuerJwksUri` on the stored record points at the right key set. Editing any
claim — the level above all — invalidates the signature.

## Automated review

With `PPA_AUTO_REVIEW=on`, PPA reviews each new application itself, so an
applicant who follows the W3DS rules is accredited in minutes:

1. Every minute it queues applications with no decision in force, including
   reapplications after a denial. Each signed application is reviewed once.
2. It checks out exactly the commit the applicant signed and has Codex
   (`codex exec`, read-only sandbox) read it against the W3DS skill in
   `skills/w3ds`. Codex returns a verdict and findings in a fixed shape.
3. It judges the framework's baseline rows (`baseline` in
   `config/certification-framework.json`): W3DS compatibility, identity,
   source and the code review. The app is not expected to be live, since PPA
   approval is what lets a release be deployed, and the Awareness Protocol
   (webhooks) is optional. The identity floor still
   applies, and the result is capped at `maxLevel` (L2).
4. A pass is granted at the computed level for every requested area; any
   blocking finding is a denial whose statement lists each fix. The applicant
   sees the statement in GitW3 and replies by reapplying, which is reviewed
   automatically again.

Codex only reports. The level math, the cap and the signature are PPA's own
code, and a decision a human makes is never overwritten. If Codex or git keeps
failing, the application is left for a human rather than denied. Automated
decisions are recorded under `PPA_AUTO_REVIEWER_ENAME`, and a human can
supersede any of them with a new decision.

The same baseline applies to human reviewers: every level up to L2 is decided
on those rows alone, so an interview, named roles, a development-method
declaration, reputation, external certification and key assurance are only
needed from L3 up.

### Ontology pull requests

Platforms request access by domain and do not list their ontologies, so the
reviewer reads the schema ids from the code: every UUID in the release is
matched against the registry on main and the open ontology pull requests. Each
ontology the code uses must be registered, and its domain must be one the
platform requests. With `PPA_ONTOLOGY_PRS=on` and `gh` logged in with merge
rights, a pull request that adds one the code uses is reviewed first:

1. Exact rules are checked in code: only plain schema files under
   `services/ontology/schemas`, draft-07, a fresh UUIDv4, a published domain,
   a PascalCase title the file is named after, a closed schema with every field
   described, and for changed schemas no new required fields, removals,
   renames or changes of meaning. A pull request that breaks one never reaches
   Codex.
2. Codex reviews the schemas against `skills/w3ds/reference/ontology-design.md`
   in a checkout of the registry as it would be after the merge, so it can
   spot duplicates and naming that differs from the registry's.
3. A pass that is mergeable with no failing checks is squash-merged, pinned to
   the reviewed commit. Otherwise the fixes are posted on the pull request.

Pull requests it asked changes of are checked again every five minutes. A new
push is reviewed again, and once one merges (by the reviewer or anyone else)
the applications denied for want of it are reviewed again automatically. A
recheck may replace the reviewer's own denial, never a human's decision.

Applicants follow progress at `/status/<platform eName>`, which is public and
shows only what the published decision records already contain.

## Notes

- Decisions are **append-only**. A re-decision writes a new record into the
  platform's eVault and the newest one is in force; nothing is rewritten.
- The PPA is deliberately **not** in the Registry's platform list. That list
  drives AaaS catch-all webhook fanout, and the PPA polls rather than receives,
  so registering it would only produce dead-letters. It still mints a platform
  token from `POST /platforms/certification`, which is issued for any name.
