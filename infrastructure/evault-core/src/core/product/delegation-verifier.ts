import { pathToFileURL } from "node:url";
import axios from "axios";

/** What Core needs to know about a delegated signature. */
export type DelegatedSignatureCheck = {
    valid: boolean;
    /** The company the signature speaks for. */
    companyEName?: string;
    error?: string;
    detail?: string;
};

const TOKEN_MARGIN_MS = 60_000;
const TOKEN_TIMEOUT_MS = 5000;

let cached: { token: string; expiresAt: number } | null = null;

function registryUrl(): string | null {
    return process.env.PUBLIC_REGISTRY_URL || process.env.REGISTRY_URL || null;
}

/**
 * A token of Core's own, to read a company's eVault with. The Registry signs a
 * token for any platform name it is asked for, so this proves nothing about
 * Core and carries no secret. The caller's token is never forwarded: the
 * company's eVault is chosen by the Registry from an eName the caller named.
 */
async function ownToken(registry: string): Promise<string> {
    const now = Date.now();
    if (cached && cached.expiresAt - TOKEN_MARGIN_MS > now) return cached.token;
    const response = await axios.post(
        new URL("/platforms/certification", registry).toString(),
        { platform: process.env.W3ID || "evault-core" },
        { timeout: TOKEN_TIMEOUT_MS },
    );
    const { token, expiresAt } = response.data ?? {};
    if (typeof token !== "string") throw new Error("no token from the Registry");
    cached = {
        token,
        expiresAt: typeof expiresAt === "number" ? expiresAt : now + 3_600_000,
    };
    return token;
}

/**
 * `@metastate-foundation/auth` is ES-module only and this package compiles to
 * CommonJS. Node 20.19+ and 22 can `require()` it; older Node needs a dynamic
 * `import()`, which TypeScript would rewrite to `require`, hence the Function.
 * Resolved from this module, not from whichever script started Node.
 */
const importEsm = new Function("specifier", "return import(specifier)") as (
    specifier: string,
) => Promise<any>;

async function loadAuth(): Promise<{ verifyDelegatedSignature: Function }> {
    const path = require.resolve("@metastate-foundation/auth");
    try {
        return require(path);
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ERR_REQUIRE_ESM") {
            throw error;
        }
        return importEsm(pathToFileURL(path).href);
    }
}

/**
 * Checks, with the company's own board and delegation records, that a
 * delegate signed a `w3ds-sign/v1` payload for the company it names.
 */
export async function verifyCompanySignature(input: {
    payload: string;
    signature: string;
}): Promise<DelegatedSignatureCheck> {
    const registry = registryUrl();
    if (!registry) return { valid: false, error: "registry_unavailable" };
    try {
        const { verifyDelegatedSignature } = await loadAuth();
        const result = await verifyDelegatedSignature({
            ...input,
            registryBaseUrl: registry,
            platformToken: await ownToken(registry),
        });
        return {
            valid: result.valid === true,
            companyEName: result.companyEName,
            error: result.error,
            detail: result.detail,
        };
    } catch {
        return { valid: false, error: "verification_failed" };
    }
}
