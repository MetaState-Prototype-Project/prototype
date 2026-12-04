import { createHash, timingSafeEqual } from "node:crypto";

export const KEY_SYNC_SECRET_ENV = "KEY_SYNC_SHARED_SECRET";

export type KeySyncAuth = "ok" | "disabled" | "denied";

function digest(value: string): Buffer {
    return createHash("sha256").update(value).digest();
}

/**
 * Checks the bearer credential of a key sync request against the configured
 * shared secret. With no secret configured every request is refused, but the
 * server still starts.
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
