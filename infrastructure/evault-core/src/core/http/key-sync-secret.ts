import { createHash, timingSafeEqual } from "node:crypto";
import * as jose from "jose";

export const KEY_SYNC_SECRET_ENV = "KEY_SYNC_SHARED_SECRET";

export type KeySyncAuth = "ok" | "disabled" | "denied";

function digest(value: string): Buffer {
    return createHash("sha256").update(value).digest();
}

/**
 * Checks the bearer credential of a request against the configured shared
 * secret. With no secret configured every request is refused, but the server
 * still starts.
 */
export function checkKeySyncSecret(
    authHeader: unknown,
    secret: string | undefined = process.env[KEY_SYNC_SECRET_ENV],
): KeySyncAuth {
    if (!secret) return "disabled";
    if (typeof authHeader !== "string" || !authHeader.startsWith("Bearer ")) {
        return "denied";
    }
    return timingSafeEqual(digest(authHeader.slice(7)), digest(secret))
        ? "ok"
        : "denied";
}

/**
 * Identifies a bearer credential for logs without revealing it: a SHA-256
 * fingerprint plus, when it is a JWT, its unverified platform and expiry.
 */
export function describeBearer(authHeader: unknown): string {
    if (typeof authHeader !== "string" || !authHeader.startsWith("Bearer ")) {
        return "none";
    }
    const token = authHeader.slice(7);
    const fingerprint = digest(token).toString("hex").slice(0, 16);
    try {
        const claims = jose.decodeJwt(token);
        const exp =
            typeof claims.exp === "number"
                ? new Date(claims.exp * 1000).toISOString()
                : "none";
        return `sha256:${fingerprint} platform=${String(claims.platform ?? "none")} exp=${exp}`;
    } catch {
        return `sha256:${fingerprint} (not a JWT)`;
    }
}

export function logSecretAuth(
    route: string,
    eName: string,
    authHeader: unknown,
    result: KeySyncAuth,
): void {
    console.log(
        `[secret-auth] ${route} ename=${eName} token=${describeBearer(authHeader)} result=${result}`,
    );
}
