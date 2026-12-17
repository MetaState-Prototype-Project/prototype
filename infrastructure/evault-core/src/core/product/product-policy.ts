import { createHash } from "node:crypto";
import { createGraphQLError } from "graphql-yoga";
import {
    buildDelegatedSignPayload,
    parseDelegatedSignPayload,
    SIGN_PAYLOAD_PREFIX,
} from "@metastate-foundation/delegation";
import { verifySignature } from "signature-validator";
import {
    type GroupResolver,
    Permission,
    type PermissionBits,
    type Principal,
} from "../acl";
import type { DbService } from "../db/db.service";
import { verifyCompanySignature } from "./delegation-verifier";
import {
    ManifestService,
    PRODUCT_ONTOLOGY,
    type Manifest,
} from "../manifest/manifest.service";

/** How far ahead of this server's clock a signature's `signedAt` may be. */
const MAX_CLOCK_SKEW_MS = 5 * 60_000;

type Payload = Record<string, unknown>;

type Input = {
    id?: string;
    ontology?: string;
    payload?: Payload;
    acl?: string[];
    _acl?: unknown;
};

/** One record a mutation is about to touch. */
type Target = {
    op: "write" | "delete" | "rollback" | "field" | "sign";
    id?: string;
    input?: Input;
    envelopeId?: string;
    newValue?: unknown;
};

export type ProductDecision = {
    /**
     * The write is to the manifest and was decided here in full. The record's
     * own `_acl` must not be consulted: a claimant is on nobody's grant list.
     */
    decided: boolean;
    /** Existing records whose `_acl` must still allow the given action. */
    aclChecks: { id: string; action: PermissionBits }[];
};

const NOT_APPLICABLE: ProductDecision = { decided: false, aclChecks: [] };

function deny(reason: string): never {
    throw createGraphQLError(reason, { extensions: { code: "FORBIDDEN" } });
}

function canonicalJson(value: unknown): string {
    return JSON.stringify(sortKeys(value));
}

function sortKeys(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(sortKeys);
    if (value && typeof value === "object") {
        const out: Record<string, unknown> = {};
        for (const key of Object.keys(value).sort()) {
            out[key] = sortKeys((value as Record<string, unknown>)[key]);
        }
        return out;
    }
    return value;
}

/** The fields that say who controls a product, with the schema's defaults. */
function controlOf(record: Payload) {
    return {
        editors: record.editors ?? [],
        isOpen: record.isOpen ?? false,
        owner: record.owner,
    };
}

/** The exact string a wallet signs for a Product record, as its schema defines it. */
export function productSignedPayload(
    eName: string,
    recordId: string,
    record: Payload,
    signer: string,
    signedAt: string,
): string {
    const sha256 = createHash("sha256")
        .update(canonicalJson(controlOf(record)), "utf8")
        .digest("hex");
    return `w3ds-product/v1\n${canonicalJson({
        ontology: PRODUCT_ONTOLOGY,
        productEName: eName,
        recordId,
        sha256,
        signedAt,
        signer,
    })}`;
}

/**
 * What a delegate signs to act for a company that owns a product: a standard
 * `w3ds-sign/v1` payload whose scope is the Product ontology and whose
 * `documentHash` is the hash of the direct form (`productSignedPayload` with
 * the delegate as signer), so one signature covers exactly one control state.
 */
export function productDelegatedPayload(input: {
    eName: string;
    recordId: string;
    record: Payload;
    company: string;
    delegate: string;
    delegationId: string;
    signedAt: string;
}): string {
    const direct = productSignedPayload(
        input.eName,
        input.recordId,
        input.record,
        input.delegate,
        input.signedAt,
    );
    return buildDelegatedSignPayload({
        onBehalfOf: input.company,
        signer: input.delegate,
        scope: `ontology:${PRODUCT_ONTOLOGY}`,
        delegationId: input.delegationId,
        documentHash: createHash("sha256").update(direct, "utf8").digest("hex"),
        session: input.recordId,
        issuedAt: input.signedAt,
    });
}

/** Who a verified `authorization` speaks for, and who actually signed. */
type Signature = { party: string; actor: string };

function namesItself(record: Payload, eName: string): boolean {
    return record.eName === eName || record.ename === eName;
}

/** Updates are patches: omitted fields survive, `null` removes a field. */
function applyPatch(current: Payload, patch: Payload): Payload {
    const next: Payload = { ...current };
    for (const [key, value] of Object.entries(patch)) {
        if (value === null) delete next[key];
        else next[key] = value;
    }
    return next;
}

function targetsOf(action: PermissionBits, args: Record<string, any>): Target[] {
    if (Array.isArray(args.inputs)) {
        return args.inputs.map((input: Input) => ({
            op: "write",
            id: input.id,
            input,
        }));
    }
    if (args.envelopeId) {
        return [
            { op: "field", envelopeId: args.envelopeId, newValue: args.newValue },
        ];
    }
    if (args.input?.bindingDocumentId) {
        return [{ op: "sign", id: args.input.bindingDocumentId }];
    }
    if (args.input) return [{ op: "write", id: args.id, input: args.input }];
    if (args.id && args.version !== undefined) {
        return [{ op: "rollback", id: args.id }];
    }
    if (args.id && action === Permission.DELETE) {
        return [{ op: "delete", id: args.id }];
    }
    return [];
}

/**
 * Write rules of `product` eVaults.
 *
 * A product vault's manifest (its Product record) names an `owner`, `editors`
 * and an `isOpen` flag. Those three decide who may write in the vault, and
 * they themselves change only with a wallet signature.
 */
export class ProductPolicy {
    private manifests: ManifestService;

    constructor(
        private db: DbService,
        private groups?: GroupResolver,
        private verifyDelegate = verifyCompanySignature,
    ) {
        this.manifests = new ManifestService(db);
    }

    async authorize(
        action: PermissionBits,
        args: Record<string, any>,
        eName: string | null,
        principal: Principal | null,
        authenticated: boolean,
    ): Promise<ProductDecision> {
        if (action === Permission.READ || !eName) return NOT_APPLICABLE;
        const targets = targetsOf(action, args);
        if (targets.length === 0) return NOT_APPLICABLE;

        // Ids of records in a product vault are not available to other vaults.
        if (Array.isArray(args.inputs)) {
            await this.refuseForeignProductRecords(eName, targets);
        }

        const manifest = await this.productManifest(eName);
        if (!manifest) {
            await this.checkBirth(eName, targets);
            return NOT_APPLICABLE;
        }

        if (!authenticated || !principal) {
            deny("Writing to a product eVault requires a platform token");
        }

        const record = manifest.parsed;
        const decision: ProductDecision = { decided: false, aclChecks: [] };

        for (const target of targets) {
            const id = target.envelopeId
                ? (await this.db.getMetaEnvelopeIdByEnvelopeId(
                      target.envelopeId,
                      eName,
                  ))?.metaEnvelopeId
                : target.id;

            if (id === manifest.id) {
                if (targets.length !== 1) {
                    deny("A Product manifest must be written on its own");
                }
                await this.checkManifestWrite(eName, manifest, target, principal);
                return { decided: true, aclChecks: [] };
            }

            if (
                target.input?.ontology === PRODUCT_ONTOLOGY &&
                namesItself(target.input.payload ?? {}, eName)
            ) {
                deny("A product eVault has exactly one Product manifest");
            }

            const existing = id
                ? await this.db.findMetaEnvelopeById(id, eName)
                : null;
            const isMember = await this.isOneOf(principal, [
                record.owner,
                ...(Array.isArray(record.editors) ? record.editors : []),
            ]);

            if (existing || (id && target.op === "rollback")) {
                if (!isMember) {
                    deny(
                        "Only the product's owner and editors may change records in this eVault",
                    );
                }
                decision.aclChecks.push({
                    id: id as string,
                    action:
                        target.op === "delete"
                            ? Permission.DELETE
                            : Permission.UPDATE,
                });
            } else if (!isMember && record.isOpen !== true) {
                deny(
                    "Only the product's owner and editors may add records to this eVault",
                );
            }
        }

        return decision;
    }

    /** The vault's Product manifest, or null if it is not a product vault. */
    private async productManifest(eName: string): Promise<Manifest | null> {
        const config = await this.db.getVaultConfig(eName);
        if (config.manifestId && config.vaultType !== "product") return null;
        if (
            !config.manifestId &&
            (await this.manifests.inferType(eName)) !== "product"
        ) {
            return null;
        }
        const resolved = await this.manifests.resolve(eName);
        return resolved.type === "product" ? resolved.manifest : null;
    }

    private async refuseForeignProductRecords(
        eName: string,
        targets: Target[],
    ): Promise<void> {
        const ids = targets.flatMap((t) => (t.id ? [t.id] : []));
        if (ids.length === 0) return;
        const result = await this.db.runQuery(
            `MATCH (m:MetaEnvelope)
             WHERE m.id IN $ids AND m.eName <> $eName
             RETURN DISTINCT m.eName AS eName`,
            { ids, eName },
        );
        for (const row of result.records) {
            if (await this.productManifest(row.get("eName"))) {
                deny("A record id in this request belongs to a product eVault");
            }
        }
    }

    /**
     * A vault becomes a product by receiving a self-naming Product record. That
     * is only allowed as the very first record of a keyless vault, signed by
     * the owner it names, so no existing vault can be turned into a product.
     */
    private async checkBirth(eName: string, targets: Target[]): Promise<void> {
        const resulting = await Promise.all(
            targets.map((t) => this.resultOf(eName, t)),
        );
        const becomesProduct = resulting.some(
            (r) =>
                r?.ontology === PRODUCT_ONTOLOGY && namesItself(r.payload, eName),
        );
        if (!becomesProduct) return;

        // A vault that already has a type keeps it; the record is just data.
        const config = await this.db.getVaultConfig(eName);
        if (config.manifestId) return;
        const type = await this.manifests.inferType(eName);
        if (type !== "user") return;
        if ((await this.db.getPublicKeys(eName)).length > 0) return;

        const [target] = targets;
        if (targets.length !== 1 || target.op !== "write" || !target.id) {
            deny(
                "A Product manifest must be created on its own, under a client-chosen id (its signature covers the id)",
            );
        }
        const count = await this.db.runQuery(
            "MATCH (m:MetaEnvelope { eName: $eName }) RETURN count(m) > 0 AS any",
            { eName },
        );
        if (count.records[0]?.get("any")) {
            deny("Only an empty eVault can become a product eVault");
        }
        const taken = await this.db.runQuery(
            "MATCH (m:MetaEnvelope { id: $id }) RETURN count(m) > 0 AS any",
            { id: target.id },
        );
        if (taken.records[0]?.get("any")) {
            deny("The record id is already in use");
        }

        const payload = target.input?.payload ?? {};
        const { party } = await this.verifiedSigner(eName, target.id, payload);
        if (party !== payload.owner) {
            deny("A Product manifest must be signed by the owner it names");
        }
    }

    /** The ontology and payload a target record would have after the write. */
    private async resultOf(
        eName: string,
        target: Target,
    ): Promise<{ ontology: string; payload: Payload } | null> {
        if (target.op === "write" && target.input) {
            if (target.input.ontology !== PRODUCT_ONTOLOGY) return null;
            const existing = target.id
                ? await this.db.findMetaEnvelopeById(target.id, eName)
                : null;
            return {
                ontology: PRODUCT_ONTOLOGY,
                payload: applyPatch(
                    existing?.parsed ?? {},
                    target.input.payload ?? {},
                ),
            };
        }
        if (target.op === "field" && target.envelopeId) {
            const result = await this.db.runQuery(
                `MATCH (m:MetaEnvelope { eName: $eName, ontology: $ontology })-[:LINKS_TO]->(e:Envelope { id: $envelopeId })
                 RETURN m.id AS id, e.ontology AS field`,
                { eName, ontology: PRODUCT_ONTOLOGY, envelopeId: target.envelopeId },
            );
            const row = result.records[0];
            if (!row) return null;
            const existing = await this.db.findMetaEnvelopeById(
                row.get("id"),
                eName,
            );
            return {
                ontology: PRODUCT_ONTOLOGY,
                payload: {
                    ...existing?.parsed,
                    [row.get("field")]: target.newValue,
                },
            };
        }
        return null;
    }

    private async checkManifestWrite(
        eName: string,
        manifest: Manifest,
        target: Target,
        principal: Principal,
    ): Promise<void> {
        const current = manifest.parsed;
        const isOwner = await this.isOneOf(principal, [current.owner]);

        if (target.op === "delete") {
            if (!isOwner) deny("Only the owner may delete the Product manifest");
            return;
        }
        if (target.op !== "write" || !target.input) {
            deny("The Product manifest can only be changed with updateMetaEnvelope");
        }

        const input = target.input;
        const next = applyPatch(current, input.payload ?? {});
        if (input.ontology !== PRODUCT_ONTOLOGY || !namesItself(next, eName)) {
            deny("The Product manifest must stay a Product record naming its eVault");
        }

        const stored = await this.db.findMetaEnvelopeById(manifest.id, eName);
        const accessChanges =
            input._acl != null ||
            canonicalJson(input.acl ?? []) !== canonicalJson(stored?.acl ?? []);

        const controlChanges =
            canonicalJson(controlOf(next)) !== canonicalJson(controlOf(current));
        if (!controlChanges) {
            if (
                canonicalJson(next.authorization) !==
                canonicalJson(current.authorization)
            ) {
                deny("`authorization` changes only together with owner, editors or isOpen");
            }
            if (accessChanges && !isOwner) {
                deny("Only the owner may change who can access the Product manifest");
            }
            const editors = Array.isArray(current.editors) ? current.editors : [];
            if (
                !isOwner &&
                current.isOpen !== true &&
                !(await this.isOneOf(principal, editors))
            ) {
                deny("Only the product's owner and editors may change the product");
            }
            return;
        }

        const { party, actor } = await this.verifiedSigner(
            eName,
            manifest.id,
            next,
        );
        const previous = (current.authorization ?? {}) as { signedAt?: string };
        const signedAt = (next.authorization as { signedAt: string }).signedAt;
        if (
            previous.signedAt &&
            !(Date.parse(signedAt) > Date.parse(previous.signedAt))
        ) {
            deny("The signature is not newer than the one on the current version");
        }

        const byOwner = party === current.owner;
        const isClaim =
            current.isOpen === true &&
            party === next.owner &&
            (next.isOpen ?? false) === false;
        if (!byOwner && !isClaim) {
            deny(
                "owner, editors and isOpen change only with the current owner's signature, or by claiming an open product",
            );
        }
        if (accessChanges && !isOwner && principal.ename !== actor) {
            deny("Only the owner may change who can access the Product manifest");
        }
    }

    /**
     * Checks a record's `authorization` against its own content. A direct
     * signature speaks for its signer; a delegated one speaks for the company
     * the signer was delegated by.
     */
    private async verifiedSigner(
        eName: string,
        recordId: string,
        record: Payload,
    ): Promise<Signature> {
        const auth = record.authorization as Record<string, unknown> | undefined;
        const { signerEName, signedPayload, signature, signedAt } = auth ?? {};
        if (
            typeof signerEName !== "string" ||
            typeof signedPayload !== "string" ||
            typeof signature !== "string" ||
            typeof signedAt !== "string"
        ) {
            deny("A signed `authorization` is required");
        }
        const at = Date.parse(signedAt);
        if (Number.isNaN(at) || at > Date.now() + MAX_CLOCK_SKEW_MS) {
            deny("`authorization.signedAt` is not a valid past time");
        }
        if (signedPayload.startsWith(SIGN_PAYLOAD_PREFIX)) {
            return this.verifiedDelegate(
                eName,
                recordId,
                record,
                { signerEName, signedPayload, signature, signedAt },
            );
        }
        if (
            signedPayload !==
            productSignedPayload(eName, recordId, record, signerEName, signedAt)
        ) {
            deny("`authorization.signedPayload` does not match the record");
        }

        const registryBaseUrl =
            process.env.PUBLIC_REGISTRY_URL || process.env.REGISTRY_URL;
        if (!registryBaseUrl) deny("Signature verification is unavailable");
        const result = await verifySignature({
            eName: signerEName,
            signature,
            payload: signedPayload,
            registryBaseUrl,
        });
        if (!result.valid) deny("The signature could not be verified");
        return { party: signerEName, actor: signerEName };
    }

    private async verifiedDelegate(
        eName: string,
        recordId: string,
        record: Payload,
        auth: {
            signerEName: string;
            signedPayload: string;
            signature: string;
            signedAt: string;
        },
    ): Promise<Signature> {
        const fields = parseDelegatedSignPayload(auth.signedPayload);
        if (!fields) deny("`authorization.signedPayload` is not a valid delegated payload");
        const expected = productDelegatedPayload({
            eName,
            recordId,
            record,
            company: fields.onBehalfOf,
            delegate: auth.signerEName,
            delegationId: fields.delegationId,
            signedAt: auth.signedAt,
        });
        if (auth.signedPayload !== expected) {
            deny("`authorization.signedPayload` does not match the record");
        }
        const result = await this.verifyDelegate({
            payload: auth.signedPayload,
            signature: auth.signature,
        });
        if (!result.valid || !result.companyEName) {
            deny(
                `The delegated signature is not valid (${result.error ?? "unknown"}${result.detail ? `: ${result.detail}` : ""})`,
            );
        }
        return { party: result.companyEName, actor: auth.signerEName };
    }

    /** Whether the principal is one of the parties, directly or as a group member. */
    private async isOneOf(
        principal: Principal,
        parties: unknown[],
    ): Promise<boolean> {
        if (parties.includes(principal.ename)) return true;
        if (!this.groups) return false;
        for (const party of parties) {
            if (typeof party !== "string") continue;
            if ((await this.groups.membersOf(party)).includes(principal.ename)) {
                return true;
            }
        }
        return false;
    }
}
