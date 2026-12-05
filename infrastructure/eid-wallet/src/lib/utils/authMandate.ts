/**
 * Auth mandates on the wallet side: what a login signs, what is posted back,
 * and the ledger entry kept in the user's own eVault.
 *
 * A platform opts in by adding `mandate=v1` to its `w3ds://auth` offer. Only
 * then does the wallet sign a structured `w3ds-mandate/v1` payload naming the
 * user, the platform's origin (taken from the redirect URL here, never from
 * the platform's say-so), the session and the time. Without the flag every
 * byte signed and sent is exactly what it has always been.
 *
 * The TypeScript source is imported because the package's build is CommonJS,
 * which Vite does not pre-bundle for linked workspace packages.
 */
import {
    type SignedMandate,
    buildMandatePayload,
    buildRevocationPayload,
    mandateAudience,
    parseMandatePayload,
    parseRevocationPayload,
} from "@metastate-foundation/delegation/src/mandate";

export { AUTH_MANDATE_ONTOLOGY } from "@metastate-foundation/delegation/src/ontologies";

/** The only `mandate` offer value this wallet understands. */
export const MANDATE_OFFER_VERSION = "v1";

/** Whether an offer's `mandate` parameter asks for a mandate this wallet can sign. */
export function isMandateRequested(value: unknown): boolean {
    return value === MANDATE_OFFER_VERSION;
}

export type AuthSigningPlan =
    | { bytes: string; mandate?: undefined; audience?: undefined }
    | { bytes: string; mandate: string; audience: string };

/**
 * What the wallet signs for a login. Legacy offers sign the session itself;
 * mandate offers sign the mandate built for this user and platform.
 */
export function planAuthSigning(input: {
    session: string;
    redirect: string;
    mandateRequested: boolean;
    ename?: string | null;
    now?: Date;
}): AuthSigningPlan {
    if (!input.mandateRequested) return { bytes: input.session };
    if (!input.ename) throw new Error("Failed to get W3ID");
    const audience = mandateAudience(input.redirect);
    if (!audience) {
        throw new Error("Invalid redirect URL for the login mandate");
    }
    const mandate = buildMandatePayload({
        ename: input.ename,
        audience,
        session: input.session,
        issuedAt: (input.now ?? new Date()).toISOString(),
    });
    return { bytes: mandate, mandate, audience };
}

export interface AuthCallbackFields {
    ename: string;
    session: string;
    signature: string;
    appVersion: string;
    mandate?: string;
}

/** The JSON a scanned login posts to the platform's redirect. */
export function authCallbackBody(
    fields: AuthCallbackFields,
): Record<string, string> {
    const body: Record<string, string> = {
        ename: fields.ename,
        session: fields.session,
        signature: fields.signature,
        appVersion: fields.appVersion,
    };
    if (fields.mandate) body.mandate = fields.mandate;
    return body;
}

/** The browser URL a deep-link login opens on the platform. */
export function deeplinkLoginUrl(
    redirect: string,
    fields: AuthCallbackFields,
): URL {
    const url = new URL("/deeplink-login", redirect);
    url.searchParams.set("ename", fields.ename);
    url.searchParams.set("session", fields.session);
    url.searchParams.set("signature", fields.signature);
    url.searchParams.set("appVersion", fields.appVersion);
    if (fields.mandate) url.searchParams.set("mandate", fields.mandate);
    return url;
}

/** One entry of the AuthMandate ledger, as stored in the user's eVault. */
export interface AuthMandateRecord {
    kind: "login" | "revocation";
    ename: string;
    audience: string;
    payload: string;
    signature: string;
    issuedAt: string;
}

/** The ledger entry for a signed login or revocation. */
export function ledgerRecord(signed: SignedMandate): AuthMandateRecord {
    const login = parseMandatePayload(signed.payload);
    if (login) {
        return {
            kind: "login",
            ename: login.ename,
            audience: login.audience,
            payload: signed.payload,
            signature: signed.signature,
            issuedAt: login.issuedAt,
        };
    }
    const revocation = parseRevocationPayload(signed.payload);
    if (revocation) {
        return {
            kind: "revocation",
            ename: revocation.ename,
            audience: revocation.audience,
            payload: signed.payload,
            signature: signed.signature,
            issuedAt: revocation.revokedAt,
        };
    }
    throw new Error("Not a mandate or revocation payload");
}

/**
 * The policy each ledger entry carries. Records without one are open to any
 * platform token for update and delete, which would let a platform erase a
 * newer login or a revocation. With it the owner may read, nobody may change
 * or remove an entry, and other platforms cannot read the login history.
 */
export function ledgerAcl(ename: string) {
    return {
        v: 1,
        grants: [{ ename, perms: 0x01 }],
        denials: { enames: [], conditions: [] },
        default_perms: 0x00,
        require: [],
    };
}

/** The payload that logs the user out of a platform everywhere it acts. */
export function revocationPayload(
    ename: string,
    platformUrl: string,
    now: Date = new Date(),
): string {
    const audience = mandateAudience(platformUrl);
    if (!audience) throw new Error("Invalid platform URL for revocation");
    return buildRevocationPayload({
        ename,
        audience,
        revokedAt: now.toISOString(),
    });
}
