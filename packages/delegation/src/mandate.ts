import { canonicalJson } from "./canonical";
import { MAX_CLOCK_SKEW_MS } from "./history";
import { MAX_PAYLOAD_LENGTH, type VerifySignature } from "./payloads";

/**
 * An auth mandate is a user's login on a platform, signed in a form that
 * names the user, the platform and the time. The platform keeps the latest
 * one and presents it whenever it acts for the user; the user's wallet also
 * appends it to a ledger in the user's own eVault, so a verifier can tell
 * whether the presented login is still the most recent one.
 *
 * Both prefixes sit in the reserved `w3ds-` space, so a legacy login verifier
 * refuses either as a session and a mandate can never pass as a plain login.
 */
export const MANDATE_PAYLOAD_PREFIX = "w3ds-mandate/v1\n";
export const MANDATE_REVOKE_PREFIX = "w3ds-mandate-revoke/v1\n";

/** How long even the latest mandate stays usable unless a caller says otherwise. */
export const DEFAULT_MANDATE_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

export type AuthMandatePayload = {
    /** The user who logged in. */
    ename: string;
    /** Origin of the platform the user logged in to, e.g. `https://app.example`. */
    audience: string;
    /** The platform's login session the mandate answers. */
    session: string;
    issuedAt: string;
};

export type MandateRevocationPayload = {
    ename: string;
    audience: string;
    /** Every mandate for this audience issued at or before this time is void. */
    revokedAt: string;
};

/** A signed string as a platform stores it and a ledger entry records it. */
export type SignedMandate = { payload: string; signature: string };

export class MandateError extends Error {}

const MANDATE_FIELDS: (keyof AuthMandatePayload)[] = [
    "audience",
    "ename",
    "issuedAt",
    "session",
];
const REVOKE_FIELDS: (keyof MandateRevocationPayload)[] = [
    "audience",
    "ename",
    "revokedAt",
];

/**
 * The origin a platform is known by, from any of its URLs (a redirect, a base
 * URL, a Registry token's `platform` claim). Null when it has no http(s) origin.
 */
export function mandateAudience(url: unknown): string | null {
    if (typeof url !== "string" || url.length === 0) return null;
    try {
        const parsed = new URL(url);
        if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
            return null;
        }
        return parsed.origin;
    } catch {
        return null;
    }
}

function isEName(value: unknown): value is string {
    return typeof value === "string" && /^@[^\s]+$/.test(value);
}

/** Only the canonical ISO form, so one instant has one encoding. */
function isIsoTime(value: unknown): value is string {
    if (typeof value !== "string") return false;
    const ms = Date.parse(value);
    return !Number.isNaN(ms) && new Date(ms).toISOString() === value;
}

function requireCommon(fields: { ename: unknown; audience: unknown }): void {
    if (!isEName(fields.ename)) throw new MandateError("ename is invalid");
    if (
        typeof fields.audience !== "string" ||
        mandateAudience(fields.audience) !== fields.audience
    ) {
        throw new MandateError("audience must be a bare http(s) origin");
    }
}

function finish(prefix: string, body: Record<string, string>): string {
    const payload = prefix + canonicalJson(body);
    if (payload.length > MAX_PAYLOAD_LENGTH) {
        throw new MandateError("payload exceeds the signable length");
    }
    return payload;
}

export function buildMandatePayload(fields: AuthMandatePayload): string {
    requireCommon(fields);
    if (typeof fields.session !== "string" || fields.session.length === 0) {
        throw new MandateError("session is required");
    }
    if (!isIsoTime(fields.issuedAt)) {
        throw new MandateError("issuedAt must be an ISO timestamp");
    }
    return finish(MANDATE_PAYLOAD_PREFIX, {
        audience: fields.audience,
        ename: fields.ename,
        issuedAt: fields.issuedAt,
        session: fields.session,
    });
}

export function buildRevocationPayload(
    fields: MandateRevocationPayload,
): string {
    requireCommon(fields);
    if (!isIsoTime(fields.revokedAt)) {
        throw new MandateError("revokedAt must be an ISO timestamp");
    }
    return finish(MANDATE_REVOKE_PREFIX, {
        audience: fields.audience,
        ename: fields.ename,
        revokedAt: fields.revokedAt,
    });
}

function parseBody(
    payload: unknown,
    prefix: string,
    fields: string[],
): Record<string, string> | null {
    if (typeof payload !== "string" || !payload.startsWith(prefix)) {
        return null;
    }
    let body: unknown;
    try {
        body = JSON.parse(payload.slice(prefix.length));
    } catch {
        return null;
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) return null;
    if (Object.keys(body).sort().join() !== fields.join()) return null;
    return body as Record<string, string>;
}

/**
 * Parses a signed mandate back into its fields. Only the exact canonical form
 * is accepted, so one set of fields has exactly one valid encoding.
 */
export function parseMandatePayload(
    payload: unknown,
): AuthMandatePayload | null {
    const body = parseBody(payload, MANDATE_PAYLOAD_PREFIX, MANDATE_FIELDS);
    if (!body) return null;
    try {
        const fields = body as unknown as AuthMandatePayload;
        return buildMandatePayload(fields) === payload ? fields : null;
    } catch {
        return null;
    }
}

export function parseRevocationPayload(
    payload: unknown,
): MandateRevocationPayload | null {
    const body = parseBody(payload, MANDATE_REVOKE_PREFIX, REVOKE_FIELDS);
    if (!body) return null;
    try {
        const fields = body as unknown as MandateRevocationPayload;
        return buildRevocationPayload(fields) === payload ? fields : null;
    } catch {
        return null;
    }
}

export type MandateProblemCode =
    | "MALFORMED"
    | "WRONG_ENAME"
    | "WRONG_AUDIENCE"
    | "FUTURE"
    | "EXPIRED"
    | "BAD_SIGNATURE"
    | "REVOKED"
    | "NOT_LATEST"
    | "NOT_IN_LEDGER";

export type MandateResult =
    | { ok: true; mandate: AuthMandatePayload }
    | { ok: false; code: MandateProblemCode };

/**
 * Decides whether a presented mandate lets its holder act as the user.
 *
 * The ledger is every entry stored in the user's eVault under the AuthMandate
 * ontology. Anyone holding a platform token can write there, so an entry only
 * counts when the user's key signed it; entries are compared by the times
 * inside their signed payloads, never by storage order, so writing an old
 * entry again changes nothing.
 *
 * The mandate passes when it is signed by the user, names the expected user
 * and platform, is within its age, appears in the ledger, no valid newer login
 * for the same platform exists, and no valid revocation at or after it does.
 */
export async function evaluateMandate(input: {
    mandate: SignedMandate;
    expect: { ename: string; audience: string };
    ledger: SignedMandate[];
    verify: VerifySignature;
    now: Date;
    maxAgeMs?: number;
}): Promise<MandateResult> {
    const { mandate, expect, verify } = input;
    const fields = parseMandatePayload(mandate?.payload);
    if (!fields || typeof mandate.signature !== "string") {
        return { ok: false, code: "MALFORMED" };
    }
    if (fields.ename !== expect.ename)
        return { ok: false, code: "WRONG_ENAME" };
    if (fields.audience !== mandateAudience(expect.audience)) {
        return { ok: false, code: "WRONG_AUDIENCE" };
    }

    const now = input.now.getTime();
    const issuedAt = Date.parse(fields.issuedAt);
    if (issuedAt > now + MAX_CLOCK_SKEW_MS)
        return { ok: false, code: "FUTURE" };
    const maxAgeMs = input.maxAgeMs ?? DEFAULT_MANDATE_MAX_AGE_MS;
    if (now - issuedAt > maxAgeMs) return { ok: false, code: "EXPIRED" };

    if (!(await verify(fields.ename, mandate.payload, mandate.signature))) {
        return { ok: false, code: "BAD_SIGNATURE" };
    }

    const signedByUser = (entry: SignedMandate) =>
        typeof entry.signature === "string" &&
        verify(fields.ename, entry.payload, entry.signature);
    const samePlatform = (e: { ename: string; audience: string }) =>
        e.ename === fields.ename && e.audience === fields.audience;

    const revocations: SignedMandate[] = [];
    const newer: SignedMandate[] = [];
    const same: SignedMandate[] = [];
    for (const entry of input.ledger ?? []) {
        const revoke = parseRevocationPayload(entry?.payload);
        if (revoke) {
            if (
                samePlatform(revoke) &&
                Date.parse(revoke.revokedAt) >= issuedAt
            ) {
                revocations.push(entry);
            }
            continue;
        }
        const login = parseMandatePayload(entry?.payload);
        if (!login || !samePlatform(login)) continue;
        const at = Date.parse(login.issuedAt);
        // A login dated past the clock cannot be the user's latest one yet.
        if (at > now + MAX_CLOCK_SKEW_MS) continue;
        if (at > issuedAt) newer.push(entry);
        else if (entry.payload === mandate.payload) same.push(entry);
    }

    for (const entry of revocations) {
        if (await signedByUser(entry)) return { ok: false, code: "REVOKED" };
    }
    for (const entry of newer) {
        if (await signedByUser(entry)) return { ok: false, code: "NOT_LATEST" };
    }
    for (const entry of same) {
        if (await signedByUser(entry)) return { ok: true, mandate: fields };
    }
    return { ok: false, code: "NOT_IN_LEDGER" };
}

/** The header a platform sends its mandate in, beside `X-ON-BEHALF-OF`. */
export const AUTH_MANDATE_HEADER = "X-AUTH-MANDATE";

function toBase64Url(text: string): string {
    const bytes = new TextEncoder().encode(text);
    let binary = "";
    for (const b of bytes) binary += String.fromCharCode(b);
    return btoa(binary)
        .replace(/\+/g, "-")
        .replace(/\//g, "_")
        .replace(/=+$/, "");
}

function fromBase64Url(value: string): string | null {
    if (!/^[A-Za-z0-9_-]*$/.test(value)) return null;
    try {
        const padded = value.replace(/-/g, "+").replace(/_/g, "/");
        const binary = atob(padded + "=".repeat((4 - (padded.length % 4)) % 4));
        const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
        return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
        return null;
    }
}

/** Header-safe form of a signed mandate: base64url of `{payload, signature}`. */
export function encodeMandateHeader(mandate: SignedMandate): string {
    return toBase64Url(
        JSON.stringify({
            payload: mandate.payload,
            signature: mandate.signature,
        }),
    );
}

/** The signed mandate in a header value, or null when it is not one. */
export function decodeMandateHeader(value: unknown): SignedMandate | null {
    if (
        typeof value !== "string" ||
        value.length === 0 ||
        value.length > 8192
    ) {
        return null;
    }
    const text = fromBase64Url(value);
    if (text === null) return null;
    try {
        const body = JSON.parse(text);
        if (
            body &&
            typeof body.payload === "string" &&
            typeof body.signature === "string" &&
            body.signature.length > 0
        ) {
            return { payload: body.payload, signature: body.signature };
        }
    } catch {
        // fall through
    }
    return null;
}
