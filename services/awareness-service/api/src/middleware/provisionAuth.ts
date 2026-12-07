import crypto from "node:crypto";
import type { NextFunction, Request, Response } from "express";
import { config } from "../config";

function digest(value: string): Buffer {
    return crypto.createHash("sha256").update(value).digest();
}

/** True when `presented` is the configured provisioning secret. */
export function isProvisionSecret(presented: string, secret: string): boolean {
    if (!secret || !presented) return false;
    // Equal-length digests keep the comparison constant-time.
    return crypto.timingSafeEqual(digest(presented), digest(secret));
}

/**
 * Authenticates a trusted provisioner (GitW3) by the shared
 * `AAAS_PROVISION_SECRET`, sent as `Authorization: Bearer <secret>`. The
 * routes stay closed while the secret is unset.
 */
export function provisionAuth(
    req: Request,
    res: Response,
    next: NextFunction,
): void {
    if (!config.provisionSecret) {
        res.status(404).json({ error: "provisioning is not enabled" });
        return;
    }
    const header = req.header("authorization") ?? "";
    const presented = header.startsWith("Bearer ")
        ? header.slice(7).trim()
        : "";
    if (!isProvisionSecret(presented, config.provisionSecret)) {
        res.status(401).json({ error: "invalid provisioning secret" });
        return;
    }
    next();
}
