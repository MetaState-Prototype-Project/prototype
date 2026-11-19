import axios from "axios";
import type { YogaInitialContext } from "graphql-yoga";
import {
    type ConditionEvaluator,
    evaluate,
    type GroupResolver,
    Permission,
    type PermissionBits,
    type Principal,
    resolveAclBlock,
} from "../acl";
import {
    type MandateProver,
    trustsUnprovenOnBehalfOf,
} from "../auth/auth-mandate";
import { verifyRegistryToken } from "../auth/registry-token";
import type { DbService } from "../db/db.service";
import type { MetaEnvelope } from "../db/types";
import { timed } from "../utils/timing";

export type VaultContext = YogaInitialContext & {
    currentUser: string | null;
    tokenPayload?: any;
    eName: string | null;
    /**
     * The user a platform declares it is acting for, from `X-ON-BEHALF-OF`.
     * Only acted on once proven — see {@link actingUser}.
     */
    onBehalfOf?: string | null;
    /** The platform's proof for `onBehalfOf`, from `X-AUTH-MANDATE`. */
    authMandate?: string | null;
    /**
     * Set by the guard once per request: whether `authMandate` showed that
     * `onBehalfOf` most recently logged in to the calling platform.
     */
    onBehalfOfProven?: boolean;
};

/**
 * The user a request acts for on a platform's word, once that word is
 * backed: the platform presented the user's latest login on it as a mandate.
 * An unproven assertion is ignored, exactly as if the header were absent,
 * unless the operator opted back into trusting it.
 */
export function actingUser(context: VaultContext): string | undefined {
    if (!isEName(context.onBehalfOf)) return undefined;
    if (context.onBehalfOfProven === true || trustsUnprovenOnBehalfOf()) {
        return context.onBehalfOf;
    }
    return undefined;
}

/**
 * Party references are `@<uuid>`. Anything else is not an identity we will
 * authorize against — notably a JWT `kid`, which for a Registry platform token
 * is a signing-key id rather than a party.
 */
export function isEName(value: unknown): value is string {
    return typeof value === "string" && value.startsWith("@") && value.length > 1;
}

const JWKS_FETCH_TIMEOUT_MS = 5000;
const PLATFORM_PROFILE_ONTOLOGY = "550e8400-e29b-41d4-a716-446655440000";

export class VaultAccessGuard {
    /**
     * @param conditionEvaluator - Resolves Resource Link Ontology conditions.
     *   Without one, any record whose policy carries conditions is decided
     *   fail-closed: a `require` group with conditions cannot pass, and a deny
     *   condition always applies.
     * @param mandateProver - Checks `X-AUTH-MANDATE` for `X-ON-BEHALF-OF`.
     *   Without one no assertion can be proven, so every request acts as the
     *   platform itself (unless `EVAULT_TRUST_ON_BEHALF_OF` is set).
     */
    constructor(
        private db: DbService,
        private conditionEvaluator?: ConditionEvaluator,
        private groupResolver?: GroupResolver,
        private mandateProver?: MandateProver,
    ) {}

    private provingRequests = new WeakMap<VaultContext, Promise<void>>();

    /**
     * Settles `context.onBehalfOfProven` once per request, however many
     * resolvers the request runs. Needs the verified token, so it runs after
     * authentication.
     */
    private proveOnBehalfOf(context: VaultContext): Promise<void> {
        if (
            !isEName(context.onBehalfOf) ||
            context.onBehalfOfProven !== undefined ||
            // The operator chose to take the header on trust: nothing to check.
            trustsUnprovenOnBehalfOf()
        ) {
            return Promise.resolve();
        }
        let pending = this.provingRequests.get(context);
        if (!pending) {
            pending = (async () => {
                const onBehalfOf = context.onBehalfOf as string;
                const result = this.mandateProver
                    ? await this.mandateProver.prove({
                          header: context.authMandate,
                          onBehalfOf,
                          platform: context.tokenPayload?.platform,
                          vaultEName: context.eName,
                      })
                    : ({ ok: false, code: "MISSING" } as const);
                context.onBehalfOfProven = result.ok;
                if (!result.ok && !trustsUnprovenOnBehalfOf()) {
                    console.warn(
                        `X-ON-BEHALF-OF ${onBehalfOf} not proven (${result.code}); acting as the platform`,
                    );
                }
            })().catch((error) => {
                context.onBehalfOfProven = false;
                console.error("Auth mandate check failed:", error);
            });
            this.provingRequests.set(context, pending);
        }
        return pending;
    }

    /** The collaborators policy evaluation may call out to. */
    private get aclDeps() {
        return {
            conditions: this.conditionEvaluator,
            groups: this.groupResolver,
        };
    }

    /**
     * The party a request acts as.
     *
     * A user identity is the party when there is one, with the calling
     * platform recorded alongside it so that a platform-level grant or denial
     * still applies at its own specificity. Otherwise the platform itself is
     * the party.
     *
     * Group membership is not resolved yet, so a grant or denial naming a
     * group matches nothing. For grants that is fail-closed; for denials it is
     * fail-open, so group denials are not usable until a membership lookup is
     * wired in here.
     */
    private principalFor(context: VaultContext): Principal | null {
        const platform = isEName(context.tokenPayload?.platform)
            ? context.tokenPayload.platform
            : undefined;

        // A platform may declare the user it acts for. The token proves only
        // the platform, so the declaration counts once the platform has shown
        // the user's latest login on it; otherwise the request acts as the
        // platform. Even a proven user cannot escape a denial: denials match
        // the carrying platform too.
        const asserted = actingUser(context);

        // currentUser comes from the JWT `kid`. For a wallet-signed token that
        // is the user's W3ID; for a Registry platform token it is a key id, so
        // it is only accepted when it actually looks like a party.
        const user =
            asserted ?? (isEName(context.currentUser) ? context.currentUser : undefined);

        if (user) {
            return { ename: user, kind: "user", platform };
        }
        if (platform) {
            return { ename: platform, kind: "platform" };
        }
        return null;
    }

    private bearerToken(context: VaultContext): string | undefined {
        const authHeader =
            context.request?.headers?.get("authorization") ??
            context.request?.headers?.get("Authorization");
        return authHeader?.startsWith("Bearer ") ? authHeader.slice(7) : undefined;
    }

    /**
     * Migrated PlatformProfiles have one Registry-recorded manager. This check
     * is intentionally scoped to that ontology so PPA decisions and every
     * unrelated eVault document keep their existing authorization behavior.
     */
    private async validateManagedProfileWrite(
        context: VaultContext,
        input: { ontology?: unknown } | undefined,
        envelopeId?: string,
    ): Promise<void> {
        if (input?.ontology !== PLATFORM_PROFILE_ONTOLOGY) return;
        if (!context.eName) throw new Error("X-ENAME header is required for a platform profile write");
        const registryUrl = process.env.PUBLIC_REGISTRY_URL || process.env.REGISTRY_URL;
        const sharedSecret = process.env.REGISTRY_SHARED_SECRET;
        if (!registryUrl || !sharedSecret) {
            throw new Error("Managed platform profile authorization is unavailable");
        }
        try {
            const response = await axios.post(
                new URL("/platforms/management/authorize-profile-write", registryUrl).toString(),
                {
                    ename: context.eName,
                    ontology: input.ontology,
                    ...(envelopeId && { envelopeId }),
                    ...(this.bearerToken(context) && { token: this.bearerToken(context) }),
                },
                {
                    timeout: JWKS_FETCH_TIMEOUT_MS,
                    headers: { Authorization: `Bearer ${sharedSecret}` },
                },
            );
            if (response.data?.managed && !response.data?.allowed) {
                throw new Error(response.data?.reason || "The platform profile is managed by another publisher");
            }
        } catch (error) {
            if (error instanceof Error && (
                error.message === "The platform profile is managed by another publisher" ||
                error.message === "The legacy platform token was revoked during migration" ||
                error.message === "The token is not the active platform manager" ||
                error.message === "A platform manager token is required" ||
                error.message === "The managed platform profile has a different envelope ID"
            )) {
                throw error;
            }
            const reason = axios.isAxiosError(error) && typeof error.response?.data?.error === "string"
                ? error.response.data.error
                : "Registry management verification failed";
            throw new Error(reason);
        }
    }

    /**
     * Validates JWT token from Authorization header
     * @param authHeader - The Authorization header value
     * @returns Promise<any> - The validated token payload
     */
    private async validateToken(
        authHeader: string | null,
    ): Promise<any | null> {
        if (!authHeader || !authHeader.startsWith("Bearer ")) {
            return null;
        }

        const token = authHeader.substring(7); // Remove 'Bearer ' prefix

        try {
            return await verifyRegistryToken(token);
        } catch (error) {
            console.error("Token validation failed:", error);
            return null;
        }
    }

    /**
     * Validates authentication before allowing access to any operation
     * REQUIRES a valid Bearer token - X-ENAME alone is NOT sufficient for authentication
     * Exception: storeMetaEnvelope only requires X-ENAME (no Bearer token needed)
     * @param context - The GraphQL context containing headers and user info
     * @param isStoreOperation - If true, only requires X-ENAME (for storeMetaEnvelope)
     * @throws Error if authentication fails
     */
    private async validateAuthentication(
        context: VaultContext,
        isStoreOperation = false,
    ): Promise<void> {
        // Special case: storeMetaEnvelope only requires X-ENAME, no Bearer token
        if (isStoreOperation) {
            if (!context.eName) {
                throw new Error(
                    "X-ENAME header is required for storeMetaEnvelope",
                );
            }
            if (
                typeof context.eName !== "string" ||
                context.eName.trim().length === 0
            ) {
                throw new Error(
                    "Invalid X-ENAME header: eName must be a non-empty string",
                );
            }
            // Try to validate token if present (optional for store operations)
            const authHeader =
                context.request?.headers?.get("authorization") ??
                context.request?.headers?.get("Authorization");
            const tokenPayload = await this.validateToken(authHeader);
            if (tokenPayload) {
                context.tokenPayload = tokenPayload;
            }
            return;
        }

        // For all other operations: Bearer token is REQUIRED
        const authHeader =
            context.request?.headers?.get("authorization") ??
            context.request?.headers?.get("Authorization");

        // Validate JWT token - this is REQUIRED
        const tokenPayload = await this.validateToken(authHeader);

        if (!tokenPayload) {
            throw new Error(
                "Authentication required: A valid Bearer token in Authorization header is required",
            );
        }

        // Valid token found - set token payload
        context.tokenPayload = tokenPayload;
    }

    /**
     * Checks if the current user has access to a meta envelope based on its ACL
     * @param metaEnvelopeId - The ID of the meta envelope to check access for
     * @param context - The GraphQL context containing the current user
     * @returns Promise<{hasAccess: boolean, exists: boolean}> - Whether the user has access and if envelope exists
     */
    private async checkAccess(
        metaEnvelopeId: string,
        context: VaultContext,
        action: PermissionBits = Permission.READ,
        includePruned = false,
    ): Promise<{ hasAccess: boolean; exists: boolean }> {
        // Reuse token payload already validated by validateAuthentication() earlier
        // in the middleware; only re-validate as a fallback (e.g. store operations
        // where an upstream pass may not have populated it).
        let tokenPayload = context.tokenPayload ?? null;
        if (!tokenPayload) {
            const authHeader =
                context.request?.headers?.get("authorization") ??
                context.request?.headers?.get("Authorization");
            tokenPayload = await this.validateToken(authHeader);
        }

        if (tokenPayload) {
            context.tokenPayload = tokenPayload;
        }

        if (!context.eName) {
            // With no vault addressed there is no record to load, so a valid
            // token is all there is to go on.
            if (tokenPayload) {
                return { hasAccess: true, exists: false };
            }
            throw new Error("X-ENAME header is required for access control");
        }

        // A pruned record is gone from live reads, but its history is still
        // guarded by the policy it last carried rather than left open.
        const metaEnvelope =
            (await this.db.findMetaEnvelopeById(
                metaEnvelopeId,
                context.eName,
            )) ??
            (includePruned
                ? await this.db.getLatestMetaEnvelopeVersionAcl(
                      metaEnvelopeId,
                      context.eName,
                  )
                : null);
        if (!metaEnvelope) {
            return { hasAccess: tokenPayload !== null, exists: false };
        }

        // A record carrying an explicit policy is decided by that policy, for
        // every caller. A platform token does not bypass the owner's rules --
        // that bypass is exactly what the granular model exists to close.
        if (metaEnvelope._acl) {
            const principal = this.principalFor(context);
            if (!principal) {
                return { hasAccess: false, exists: true };
            }
            const decision = await evaluate(
                metaEnvelope._acl,
                principal,
                action,
                this.aclDeps,
            );
            return { hasAccess: decision.allowed, exists: true };
        }

        // Records written before the _acl block keep their original behaviour
        // unchanged: a valid platform token suffices, otherwise the legacy
        // array decides. Nothing is narrowed until an owner sets a policy.
        if (tokenPayload) {
            return { hasAccess: true, exists: true };
        }

        if (metaEnvelope.acl.includes("*")) {
            return { hasAccess: true, exists: true };
        }
        if (!context.currentUser) {
            return { hasAccess: false, exists: true };
        }
        return {
            hasAccess: metaEnvelope.acl.includes(context.currentUser),
            exists: true,
        };
    }

    /**
     * Filters out ACL from meta envelope responses
     * @param metaEnvelope - The meta envelope to filter
     * @returns The filtered meta envelope without ACL
     */
    private filterACL(metaEnvelope: any) {
        if (!metaEnvelope) return null;
        // Return primitives (boolean, string, number) as-is - don't try to destructure
        if (typeof metaEnvelope !== "object") {
            return metaEnvelope;
        }
        const { acl, _acl, ...filtered } = metaEnvelope;
        if (acl === undefined && _acl === undefined) return filtered;
        // The policy is readable by anyone who may read the record. The legacy
        // array is not surfaced as such — a record carrying only an array is
        // shown as the policy it is actually enforced as.
        return { ...filtered, _acl: resolveAclBlock({ _acl, acl }) };
    }

    /**
     * Filters a list of meta envelopes to only include those the user has access to
     * @param envelopes - List of meta envelopes to filter
     * @param context - The GraphQL context containing the current user
     * @returns Promise<Array> - Filtered list of meta envelopes
     */
    private async filterEnvelopesByAccess(
        envelopes: MetaEnvelope[],
        context: VaultContext,
    ): Promise<any[]> {
        const principal = this.principalFor(context);
        const filteredEnvelopes = [];
        for (const envelope of envelopes) {
            let hasAccess: boolean;
            if (envelope._acl) {
                hasAccess = principal
                    ? (
                          await evaluate(
                              envelope._acl,
                              principal,
                              Permission.READ,
                              this.aclDeps,
                          )
                      ).allowed
                    : false;
            } else {
                hasAccess =
                    envelope.acl.includes("*") ||
                    envelope.acl.includes(context.currentUser ?? "");
            }
            if (hasAccess) {
                filteredEnvelopes.push(this.filterACL(envelope));
            }
        }
        return filteredEnvelopes;
    }

    /**
     * Middleware function to check access before executing a resolver
     * @param resolver - The resolver function to wrap
     * @param options.includePruned - Decide access for a pruned record by the
     *   policy recorded in its history (used by history reads)
     * @returns A wrapped resolver that checks access before executing
     */
    public middleware<T, Args extends { [key: string]: any }>(
        resolver: (
            parent: T,
            args: Args,
            context: VaultContext,
        ) => Promise<any>,
        action: PermissionBits = Permission.READ,
        options: { includePruned?: boolean } = {},
    ) {
        return async (parent: T, args: Args, context: VaultContext) => {
            // Check if this is storeMetaEnvelope operation (has input with ontology, payload, acl)
            const isStoreOperation =
                args.input &&
                typeof args.input === "object" &&
                "ontology" in args.input &&
                "payload" in args.input &&
                "acl" in args.input &&
                !args.id; // storeMetaEnvelope doesn't have id, updateMetaEnvelopeById does

            await timed("guard.validateManagedProfileWrite", () =>
                this.validateManagedProfileWrite(context, args.input, args.id),
            );

            // CRITICAL: Validate authentication BEFORE executing any resolver
            await timed("guard.validateAuthentication", () =>
                this.validateAuthentication(context, isStoreOperation),
            );

            await timed("guard.proveOnBehalfOf", () =>
                this.proveOnBehalfOf(context),
            );

            // For operations that don't require a specific meta envelope ID (bulk queries)
            if (!args.id && !args.envelopeId) {
                // Authentication validated, now execute resolver
                const result = await resolver(parent, args, context);

                // If the result is an array
                if (Array.isArray(result)) {
                    // Check if it's an array of Envelopes (no ACL) or MetaEnvelopes (has ACL)
                    if (
                        result.length > 0 &&
                        result[0] &&
                        !("acl" in result[0])
                    ) {
                        // It's an array of Envelopes - already filtered by eName, just return as-is
                        return result;
                    }
                    // It's an array of MetaEnvelopes - filter based on access
                    return this.filterEnvelopesByAccess(result, context);
                }

                // If the result is a single meta envelope, filter ACL
                return this.filterACL(result);
            }

            // For operations that target a specific meta envelope
            const metaEnvelopeId = args.id || args.envelopeId;
            if (!metaEnvelopeId) {
                // Authentication validated, now execute resolver
                const result = await resolver(parent, args, context);
                return this.filterACL(result);
            }

            // Check if envelope exists and user has access
            const { hasAccess, exists } = await timed("guard.checkAccess", () =>
                this.checkAccess(
                    metaEnvelopeId,
                    context,
                    action,
                    options.includePruned ?? false,
                ),
            );

            // For update operations with input, allow in-place creation if envelope doesn't exist
            if (!exists && args.input) {
                // Envelope doesn't exist for this eName - allow in-place creation
                const result = await resolver(parent, args, context);
                return this.filterACL(result);
            }

            if (!hasAccess) {
                // If envelope doesn't exist, return null (not found)
                if (!exists) {
                    return null;
                }
                // Envelope exists but access denied
                throw new Error("Access denied");
            }

            // Execute resolver and filter ACL
            const result = await resolver(parent, args, context);

            // If result is null (envelope not found), return null
            if (result === null) {
                return null;
            }

            return this.filterACL(result);
        };
    }
}
