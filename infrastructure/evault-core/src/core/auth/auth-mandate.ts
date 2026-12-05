import { createHash } from "node:crypto";
import {
    AUTH_MANDATE_ONTOLOGY,
    DEFAULT_MANDATE_MAX_AGE_MS,
    type MandateProblemCode,
    type SignedMandate,
    type VerifySignature,
    decodeMandateHeader,
    evaluateMandate,
    mandateAudience,
} from "@metastate-foundation/delegation";
import axios from "axios";
import { verifySignature } from "signature-validator";
import type { DbService } from "../db/db.service";

/**
 * Whether a platform proved it may act for the user it names in
 * `X-ON-BEHALF-OF`. Beyond the mandate's own problems: `MISSING` (no
 * `X-AUTH-MANDATE`), `NO_PLATFORM` (the token names no http(s) platform the
 * mandate could be bound to) and `UNREACHABLE` (the user's eVault could not
 * be asked about its ledger).
 */
export type MandateCheck =
    | { ok: true }
    | {
          ok: false;
          code: MandateProblemCode | "MISSING" | "NO_PLATFORM" | "UNREACHABLE";
      };

export interface ProveInput {
    /** The raw `X-AUTH-MANDATE` header value. */
    header: string | null | undefined;
    /** The user the platform says it acts for. */
    onBehalfOf: string;
    /** The verified Registry token's `platform` claim. */
    platform: unknown;
    /** The vault the request addresses (`X-ENAME`). */
    vaultEName: string | null | undefined;
}

/** What the access guard needs: a yes or no on one request's assertion. */
export interface MandateProver {
    prove(input: ProveInput): Promise<MandateCheck>;
}

export type RemoteCheck = (
    ename: string,
    request: SignedMandate & { audience: string },
) => Promise<MandateCheck>;

/** The one query the verifier makes. */
export type LedgerDb = Pick<DbService, "findMetaEnvelopesByOntology">;

const VERIFY_CACHE_TTL_MS = 5 * 60 * 1000;
const REMOTE_CACHE_TTL_MS = 60 * 1000;
const CACHE_MAX = 2000;
const REMOTE_TIMEOUT_MS = 5000;

/** The configured maximum mandate age, from `EVAULT_AUTH_MANDATE_MAX_AGE_DAYS`. */
export function configuredMaxAgeMs(): number {
    const days = Number(process.env.EVAULT_AUTH_MANDATE_MAX_AGE_DAYS);
    return Number.isFinite(days) && days > 0
        ? days * 24 * 60 * 60 * 1000
        : DEFAULT_MANDATE_MAX_AGE_MS;
}

/**
 * `EVAULT_TRUST_ON_BEHALF_OF=true` restores the old behaviour of taking
 * `X-ON-BEHALF-OF` on the platform's word. It exists for external platforms
 * that have not migrated yet; read per request so it can be flipped live.
 */
export function trustsUnprovenOnBehalfOf(): boolean {
    return process.env.EVAULT_TRUST_ON_BEHALF_OF === "true";
}

class TtlCache<V> {
    private entries = new Map<string, { value: V; expiresAt: number }>();
    constructor(private ttlMs: number) {}

    get(key: string, now: number): V | undefined {
        const hit = this.entries.get(key);
        if (!hit) return undefined;
        if (hit.expiresAt <= now) {
            this.entries.delete(key);
            return undefined;
        }
        return hit.value;
    }

    set(key: string, value: V, now: number): void {
        if (this.entries.size >= CACHE_MAX) {
            const oldest = this.entries.keys().next().value;
            if (oldest !== undefined) this.entries.delete(oldest);
        }
        this.entries.set(key, { value, expiresAt: now + this.ttlMs });
    }
}

const keyOf = (...parts: string[]) =>
    createHash("sha256").update(parts.join("\u0000")).digest("hex");

function registryUrl(): string | undefined {
    return process.env.PUBLIC_REGISTRY_URL || process.env.REGISTRY_URL;
}

/** Checks a signature against the signer's Registry-certified keys. */
const registryVerify: VerifySignature = async (eName, payload, signature) => {
    const registryBaseUrl = registryUrl();
    if (!registryBaseUrl) return false;
    try {
        const result = await verifySignature({
            eName,
            payload,
            signature,
            registryBaseUrl,
        });
        return result.valid;
    } catch {
        return false;
    }
};

/** Asks the user's own eVault whether it holds the mandate as the latest login. */
const registryRemoteCheck: RemoteCheck = async (ename, request) => {
    const registryBaseUrl = registryUrl();
    if (!registryBaseUrl) return { ok: false, code: "UNREACHABLE" };
    try {
        const resolved = await axios.get(
            new URL(
                `/resolve?w3id=${encodeURIComponent(ename)}`,
                registryBaseUrl,
            ).toString(),
            { timeout: REMOTE_TIMEOUT_MS },
        );
        const vaultUrl = resolved.data?.uri;
        if (typeof vaultUrl !== "string")
            return { ok: false, code: "UNREACHABLE" };
        const response = await axios.post(
            new URL("/auth-mandates/check", vaultUrl).toString(),
            request,
            { timeout: REMOTE_TIMEOUT_MS, headers: { "X-ENAME": ename } },
        );
        if (response.data?.ok === true) return { ok: true };
        if (typeof response.data?.code === "string") {
            return { ok: false, code: response.data.code };
        }
        return { ok: false, code: "UNREACHABLE" };
    } catch {
        return { ok: false, code: "UNREACHABLE" };
    }
};

/**
 * Decides whether a platform's `X-ON-BEHALF-OF` is backed by the user's
 * latest login on that platform. The user's ledger lives in their own eVault:
 * read directly when this vault is theirs, asked over HTTP otherwise.
 */
export class AuthMandateVerifier implements MandateProver {
    private verifyCache = new TtlCache<boolean>(VERIFY_CACHE_TTL_MS);
    private remoteCache = new TtlCache<MandateCheck>(REMOTE_CACHE_TTL_MS);
    private verifySignature: VerifySignature;
    private remoteCheck: RemoteCheck;
    private now: () => Date;
    private maxAgeMs: () => number;

    constructor(
        private db: LedgerDb,
        options: {
            verify?: VerifySignature;
            remoteCheck?: RemoteCheck;
            now?: () => Date;
            maxAgeMs?: number;
        } = {},
    ) {
        this.verifySignature = options.verify ?? registryVerify;
        this.remoteCheck = options.remoteCheck ?? registryRemoteCheck;
        this.now = options.now ?? (() => new Date());
        this.maxAgeMs = () => options.maxAgeMs ?? configuredMaxAgeMs();
    }

    /** Signature checks are cached: the ledger is re-read on every request. */
    private verify: VerifySignature = async (eName, payload, signature) => {
        const now = this.now().getTime();
        const key = keyOf(eName, payload, signature);
        const cached = this.verifyCache.get(key, now);
        if (cached !== undefined) return cached;
        const valid = await this.verifySignature(eName, payload, signature);
        this.verifyCache.set(key, valid, now);
        return valid;
    };

    private async ledger(ename: string): Promise<SignedMandate[]> {
        const records = await this.db.findMetaEnvelopesByOntology(
            AUTH_MANDATE_ONTOLOGY,
            ename,
        );
        const entries: SignedMandate[] = [];
        for (const record of records) {
            const { payload, signature } = record.parsed ?? {};
            if (typeof payload === "string" && typeof signature === "string") {
                entries.push({ payload, signature });
            }
        }
        return entries;
    }

    /** Evaluates a mandate against the ledger in this eVault for `ename`. */
    async checkLocal(
        ename: string,
        mandate: SignedMandate,
        audience: string,
    ): Promise<MandateCheck> {
        const result = await evaluateMandate({
            mandate,
            expect: { ename, audience },
            ledger: await this.ledger(ename),
            verify: this.verify,
            now: this.now(),
            maxAgeMs: this.maxAgeMs(),
        });
        return result.ok ? { ok: true } : { ok: false, code: result.code };
    }

    async prove(input: ProveInput): Promise<MandateCheck> {
        if (!input.header) return { ok: false, code: "MISSING" };
        const mandate = decodeMandateHeader(input.header);
        if (!mandate) return { ok: false, code: "MALFORMED" };
        const audience = mandateAudience(input.platform);
        if (!audience) return { ok: false, code: "NO_PLATFORM" };

        if (input.vaultEName === input.onBehalfOf) {
            return this.checkLocal(input.onBehalfOf, mandate, audience);
        }

        // Another vault holds the ledger. Its answer is cached briefly, so a
        // revocation takes at most REMOTE_CACHE_TTL_MS to reach other vaults.
        const now = this.now().getTime();
        const key = keyOf(
            input.onBehalfOf,
            audience,
            mandate.payload,
            mandate.signature,
        );
        const cached = this.remoteCache.get(key, now);
        if (cached) return cached;
        const result = await this.remoteCheck(input.onBehalfOf, {
            ...mandate,
            audience,
        });
        // An outage is not remembered, so the next request asks again.
        if (result.ok || result.code !== "UNREACHABLE") {
            this.remoteCache.set(key, result, now);
        }
        return result;
    }
}
