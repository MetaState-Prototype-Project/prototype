import axios from "axios";
import { createHash } from "node:crypto";
import nacl from "tweetnacl";
import { verifySignature } from "signature-validator";
import type { AwarenessWriteContext, DbService } from "../core/db/db.service";
import type {
    FindMetaEnvelopesPaginatedOptions,
    MetaEnvelopeConnection,
} from "../core/db/types";
import {
    computeBindingDocumentHash,
    getCanonicalBindingDocumentBytes,
    getCanonicalBindingDocumentString,
} from "../core/utils/binding-document-hash";
import type {
    BindingDocument,
    BindingDocumentData,
    BindingDocumentDeploymentKeyData,
    BindingDocumentIdDocumentData,
    BindingDocumentPersonalParametersData,
    BindingDocumentPhotographData,
    BindingDocumentSecurityQuestionData,
    BindingDocumentSelfData,
    BindingDocumentSignature,
    BindingDocumentSocialConnectionData,
    BindingDocumentSoftwareVersionData,
    BindingDocumentConsentData,
    BindingDocumentType,
} from "../core/types/binding-document";

export const BINDING_DOCUMENT_ONTOLOGY = "b1d0a8c3-4e5f-6789-0abc-def012345678";

export class ValidationError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "ValidationError";
    }
}

function validateBindingDocumentData(
    type: BindingDocumentType,
    data: unknown,
): BindingDocumentData {
    if (typeof data !== "object" || data === null) {
        throw new ValidationError("Binding document data must be an object");
    }
    const d = data as Record<string, unknown>;
    switch (type) {
        case "id_document": {
            if (
                typeof d.vendor !== "string" ||
                typeof d.reference !== "string" ||
                typeof d.name !== "string"
            ) {
                throw new ValidationError(
                    "id_document data must have string fields: vendor, reference, name",
                );
            }
            return {
                vendor: d.vendor,
                reference: d.reference,
                name: d.name,
            } as BindingDocumentIdDocumentData;
        }
        case "photograph": {
            if (typeof d.photoBlob !== "string") {
                throw new ValidationError(
                    "photograph data must have string field: photoBlob",
                );
            }
            // description is optional and back-compat: older photos may not
            // have it. Validate the type only when present.
            if (
                d.description !== undefined &&
                typeof d.description !== "string"
            ) {
                throw new ValidationError(
                    "photograph data field 'description' must be a string when provided",
                );
            }
            const out: BindingDocumentPhotographData = {
                photoBlob: d.photoBlob,
            };
            if (typeof d.description === "string")
                out.description = d.description;
            return out;
        }
        case "social_connection": {
            if (typeof d.name !== "string") {
                throw new ValidationError(
                    "social_connection data must have string field: name",
                );
            }
            const denseParties = Array.isArray(d.parties)
                ? Array.from(d.parties)
                : null;
            if (
                !denseParties ||
                denseParties.length !== 2 ||
                !denseParties.every(
                    (p: unknown) =>
                        typeof p === "string" && (p as string).startsWith("@"),
                ) ||
                denseParties[0] === denseParties[1]
            ) {
                throw new ValidationError(
                    "social_connection data must have parties: array of 2 distinct eNames prefixed with @",
                );
            }
            if (typeof d.relation_description !== "string") {
                throw new ValidationError(
                    "social_connection data must have string field: relation_description",
                );
            }
            return {
                kind: "social_connection",
                name: d.name,
                parties: denseParties as [string, string],
                relation_description: d.relation_description as string,
            } as BindingDocumentSocialConnectionData;
        }
        case "self": {
            if (typeof d.name !== "string") {
                throw new ValidationError(
                    "self data must have string field: name",
                );
            }
            return { kind: "self", name: d.name } as BindingDocumentSelfData;
        }
        case "personal_parameters": {
            if (typeof d.text !== "string" || d.text.trim().length === 0) {
                throw new ValidationError(
                    "personal_parameters data must have non-empty string field: text",
                );
            }
            return {
                kind: "personal_parameters",
                text: d.text,
            } as BindingDocumentPersonalParametersData;
        }
        case "security_question": {
            if (
                typeof d.question !== "string" ||
                d.question.trim().length === 0
            ) {
                throw new ValidationError(
                    "security_question data must have non-empty string field: question",
                );
            }
            // The hash itself is opaque to this service — we don't try to
            // detect or enforce the Argon2id format here. Callers run the
            // hash through the shared util (see core/utils/security-answer).
            // Reject whitespace-only values so they don't sneak past the
            // length check after trimming.
            if (typeof d.answerHash !== "string") {
                throw new ValidationError(
                    "security_question data must have string field: answerHash",
                );
            }
            const trimmedAnswerHash = d.answerHash.trim();
            if (trimmedAnswerHash.length === 0) {
                throw new ValidationError(
                    "security_question data must have non-empty string field: answerHash",
                );
            }
            return {
                kind: "security_question",
                question: d.question,
                answerHash: trimmedAnswerHash,
            } as BindingDocumentSecurityQuestionData;
        }
        case "deployment_key": {
            if (
                d.kind !== "deployment_key" ||
                typeof d.deploymentName !== "string" ||
                !d.deploymentName.trim() ||
                typeof d.environment !== "string" ||
                !d.environment.trim() ||
                typeof d.deployerEname !== "string" ||
                !d.deployerEname.startsWith("@") ||
                typeof d.platformEname !== "string" ||
                !d.platformEname.startsWith("@") ||
                typeof d.publicKey !== "string" ||
                !d.publicKey.startsWith("z") ||
                d.algorithm !== "ECDSA_P256"
            ) {
                throw new ValidationError("deployment_key data is invalid");
            }
            return {
                kind: "deployment_key",
                deploymentName: d.deploymentName.trim(),
                environment: d.environment.trim(),
                deployerEname: d.deployerEname,
                platformEname: d.platformEname,
                publicKey: d.publicKey,
                algorithm: "ECDSA_P256",
            } as BindingDocumentDeploymentKeyData;
        }
        case "software_version": {
            if (
                d.kind !== "software_version" ||
                typeof d.platformEname !== "string" ||
                !d.platformEname.startsWith("@") ||
                typeof d.versionEname !== "string" ||
                !d.versionEname.startsWith("@") ||
                typeof d.version !== "string" ||
                !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(d.version) ||
                typeof d.releaseTag !== "string" ||
                !d.releaseTag.trim() ||
                typeof d.commitSha !== "string" ||
                !/^[0-9a-f]{40,64}$/i.test(d.commitSha)
            ) {
                throw new ValidationError("software_version data is invalid");
            }
            return {
                kind: "software_version",
                platformEname: d.platformEname,
                versionEname: d.versionEname,
                version: d.version,
                releaseTag: d.releaseTag.trim(),
                commitSha: d.commitSha.toLowerCase(),
            } as BindingDocumentSoftwareVersionData;
        }
        case "consent": {
            const p = d.proposal as Record<string, unknown> | undefined;
            const isEName = (v: unknown) =>
                typeof v === "string" && v.startsWith("@") && v.length > 1;
            if (
                d.kind !== "consent" ||
                typeof d.statement !== "string" ||
                !d.statement.trim() ||
                !isEName(d.requestOwnerEName) ||
                typeof d.requestId !== "string" ||
                !d.requestId ||
                typeof d.slotId !== "string" ||
                !d.slotId ||
                !isEName(d.requesterEName) ||
                !p ||
                typeof p !== "object" ||
                typeof p.ontology !== "string" ||
                typeof p.recordId !== "string" ||
                !p.recordId ||
                typeof p.recordSha256 !== "string" ||
                !/^[0-9a-f]{64}$/.test(p.recordSha256)
            ) {
                throw new ValidationError("consent data is invalid");
            }
            return {
                kind: "consent",
                statement: d.statement,
                requestOwnerEName: d.requestOwnerEName as string,
                requestId: d.requestId,
                slotId: d.slotId,
                requesterEName: d.requesterEName as string,
                proposal: {
                    ontology: p.ontology,
                    recordId: p.recordId,
                    recordSha256: p.recordSha256,
                },
            } as BindingDocumentConsentData;
        }
        default: {
            const _exhaustive: never = type;
            throw new ValidationError(
                `Unknown binding document type: ${_exhaustive}`,
            );
        }
    }
}

export interface CreateBindingDocumentInput {
    subject: string;
    type: BindingDocumentType;
    data: BindingDocumentData;
    ownerSignature: BindingDocumentSignature;
}

export interface AddCounterpartySignatureInput {
    metaEnvelopeId: string;
    signature: BindingDocumentSignature;
}

export class BindingDocumentService {
    private registryUrl: string;

    constructor(
        private db: DbService,
        registryUrl?: string,
    ) {
        this.registryUrl = registryUrl || process.env.PUBLIC_REGISTRY_URL || "";
    }

    private async verifyUserPayload(
        signer: string,
        signature: string,
        payload: string,
    ): Promise<boolean> {
        if (!this.registryUrl) return false;
        try {
            const result = await verifySignature({
                eName: signer,
                signature,
                payload,
                registryBaseUrl: this.registryUrl,
            });
            return result.valid;
        } catch {
            return false;
        }
    }

    private async verifyUserSignature(
        signer: string,
        signature: string,
        doc: {
            subject: string;
            type: BindingDocumentType;
            data: BindingDocumentData;
        },
    ): Promise<boolean> {
        return this.verifyUserPayload(
            signer,
            signature,
            getCanonicalBindingDocumentString(doc),
        );
    }

    private async verifyBundleSignature(
        signature: BindingDocumentSignature,
        doc: {
            subject: string;
            type: BindingDocumentType;
            data: BindingDocumentData;
        },
    ): Promise<boolean> {
        if (signature.scope !== "bundle" || !signature.signedPayload)
            return false;
        try {
            const bundle = JSON.parse(signature.signedPayload) as {
                type?: unknown;
                version?: unknown;
                documents?: unknown;
            };
            if (
                bundle.type !== "deployment_attestation_bundle" ||
                bundle.version !== 1 ||
                !Array.isArray(bundle.documents) ||
                bundle.documents.length !== 2
            )
                return false;
            const expectedHash = computeBindingDocumentHash(doc);
            const member = bundle.documents.some((item) => {
                if (!item || typeof item !== "object") return false;
                const entry = item as Record<string, unknown>;
                return (
                    entry.hash === expectedHash &&
                    entry.subject === doc.subject &&
                    entry.type === doc.type
                );
            });
            if (!member) return false;
            const digest = createHash("sha256")
                .update(signature.signedPayload, "utf8")
                .digest("base64url");
            return this.verifyUserPayload(
                signature.signer,
                signature.signature,
                `gitw3:deployment:v1:${digest}`,
            );
        } catch {
            return false;
        }
    }

    private normalizeSubject(subject: string): string {
        return subject.startsWith("@") ? subject : `@${subject}`;
    }

    private base64urlToUint8Array(base64url: string): Uint8Array {
        const padded = base64url
            .replace(/-/g, "+")
            .replace(/_/g, "/")
            .padEnd(Math.ceil(base64url.length / 4) * 4, "=");
        return Uint8Array.from(Buffer.from(padded, "base64"));
    }

    private parseProvisionerSigner(
        signer: string,
    ): { jwksUrl: string; kid: string } | null {
        try {
            const url = new URL(signer);
            if (!url.pathname.endsWith("/.well-known/jwks.json")) return null;
            const kid = url.hash.replace(/^#/, "");
            if (!kid) return null;
            return {
                jwksUrl: `${url.origin}${url.pathname}`,
                kid,
            };
        } catch {
            return null;
        }
    }

    private async verifyProvisionerSignature(
        signer: string,
        signature: string,
        doc: {
            subject: string;
            type: BindingDocumentType;
            data: BindingDocumentData;
        },
    ): Promise<boolean> {
        const signerInfo = this.parseProvisionerSigner(signer);
        if (!signerInfo) return false;
        try {
            const { data: jwks } = await axios.get(signerInfo.jwksUrl, {
                timeout: 5000,
            });
            const key = (jwks?.keys ?? []).find(
                (k: { kid?: string; kty?: string; crv?: string; x?: string }) =>
                    k.kid === signerInfo.kid,
            );
            if (!key || key.kty !== "OKP" || key.crv !== "Ed25519" || !key.x) {
                return false;
            }
            const publicKey = this.base64urlToUint8Array(key.x);
            const signatureBytes = this.base64urlToUint8Array(signature);
            const canonicalBytes = getCanonicalBindingDocumentBytes(doc);
            return nacl.sign.detached.verify(
                canonicalBytes,
                signatureBytes,
                publicKey,
            );
        } catch {
            return false;
        }
    }

    async createBindingDocument(
        input: CreateBindingDocumentInput,
        eName: string,
        awareness?: AwarenessWriteContext,
    ): Promise<{ id: string; bindingDocument: BindingDocument }> {
        const normalizedSubject = this.normalizeSubject(input.subject);

        const validatedData = validateBindingDocumentData(
            input.type,
            input.data,
        );

        const docToVerify = {
            subject: normalizedSubject,
            type: input.type,
            data: validatedData,
        };
        const expectedHash = computeBindingDocumentHash(docToVerify);
        const hasLegacyHashSignature =
            input.ownerSignature.signature === expectedHash;
        const isProvisionerSigner = /^https?:\/\//.test(
            input.ownerSignature.signer,
        );
        const isDeploymentDocument =
            input.type === "deployment_key" ||
            input.type === "software_version";

        const hasValidUserSignature =
            !hasLegacyHashSignature &&
            !isProvisionerSigner &&
            (await this.verifyUserSignature(
                input.ownerSignature.signer,
                input.ownerSignature.signature,
                docToVerify,
            ));
        const hasValidBundleSignature =
            isDeploymentDocument &&
            (await this.verifyBundleSignature(
                input.ownerSignature,
                docToVerify,
            ));

        if (
            (isDeploymentDocument && !hasValidBundleSignature) ||
            (!isDeploymentDocument &&
                !hasLegacyHashSignature &&
                !isProvisionerSigner &&
                !hasValidUserSignature)
        ) {
            throw new ValidationError("Invalid owner signature");
        }
        if (
            input.type === "deployment_key" &&
            input.ownerSignature.signer !==
                (validatedData as BindingDocumentDeploymentKeyData)
                    .deployerEname
        ) {
            throw new ValidationError(
                "deployment_key must be signed by its deployer",
            );
        }

        const bindingDocument: BindingDocument = {
            subject: normalizedSubject,
            type: input.type,
            data: validatedData,
            signatures: [input.ownerSignature],
        };

        const isPublicDeploymentDocument =
            input.type === "deployment_key" ||
            input.type === "software_version";
        const acl = isPublicDeploymentDocument ? ["*"] : [normalizedSubject];
        const result = await this.db.storeMetaEnvelope(
            {
                ontology: BINDING_DOCUMENT_ONTOLOGY,
                payload: bindingDocument,
                acl,
            },
            [normalizedSubject],
            eName,
            awareness,
        );

        return {
            id: result.metaEnvelope.id,
            bindingDocument,
        };
    }

    async addCounterpartySignature(
        input: AddCounterpartySignatureInput,
        eName: string,
        awareness?: AwarenessWriteContext,
    ): Promise<BindingDocument> {
        const metaEnvelope = await this.db.findMetaEnvelopeById(
            input.metaEnvelopeId,
            eName,
        );

        if (!metaEnvelope) {
            throw new Error("Binding document not found");
        }

        if (metaEnvelope.ontology !== BINDING_DOCUMENT_ONTOLOGY) {
            throw new Error("Not a binding document");
        }

        const bindingDocument = metaEnvelope.parsed as BindingDocument;

        const docForHash = {
            subject: bindingDocument.subject,
            type: bindingDocument.type,
            data: bindingDocument.data,
        };
        const expectedHash = computeBindingDocumentHash(docForHash);
        const hasLegacyHashSig = input.signature.signature === expectedHash;
        const hasValidUserSig =
            !hasLegacyHashSig &&
            (await this.verifyUserSignature(
                input.signature.signer,
                input.signature.signature,
                docForHash,
            ));
        if (!hasLegacyHashSig && !hasValidUserSig) {
            throw new ValidationError(
                "Invalid counterparty signature: expected SHA-256 hash or valid ECDSA signature",
            );
        }

        // For social_connection and consent documents the counterparty must be the subject
        if (
            bindingDocument.type === "social_connection" ||
            bindingDocument.type === "consent"
        ) {
            if (input.signature.signer !== bindingDocument.subject) {
                throw new Error(
                    `Signer "${input.signature.signer}" is not the expected counterparty "${bindingDocument.subject}"`,
                );
            }
        }

        // Prevent duplicate signatures from the same signer
        const alreadySigned = bindingDocument.signatures.some(
            (sig) => sig.signer === input.signature.signer,
        );
        if (alreadySigned) {
            throw new Error(
                `Signer "${input.signature.signer}" has already signed this binding document`,
            );
        }

        const updatedBindingDocument: BindingDocument = {
            ...bindingDocument,
            signatures: [...bindingDocument.signatures, input.signature],
        };

        await this.db.updateMetaEnvelopeById(
            input.metaEnvelopeId,
            {
                ontology: BINDING_DOCUMENT_ONTOLOGY,
                payload: updatedBindingDocument,
                acl: [bindingDocument.subject],
            },
            [bindingDocument.subject],
            eName,
            awareness,
        );

        return updatedBindingDocument;
    }

    async getBindingDocument(
        metaEnvelopeId: string,
        eName: string,
    ): Promise<BindingDocument | null> {
        const metaEnvelope = await this.db.findMetaEnvelopeById(
            metaEnvelopeId,
            eName,
        );

        if (!metaEnvelope) {
            return null;
        }

        if (metaEnvelope.ontology !== BINDING_DOCUMENT_ONTOLOGY) {
            return null;
        }

        return metaEnvelope.parsed as BindingDocument;
    }

    async findBindingDocuments(
        eName: string,
        options: {
            type?: BindingDocumentType;
            first?: number;
            after?: string;
            last?: number;
            before?: string;
            isVisible?: FindMetaEnvelopesPaginatedOptions["isVisible"];
        } = {},
    ): Promise<MetaEnvelopeConnection<BindingDocument>> {
        const { type, first, after, last, before, isVisible } = options;

        const result =
            await this.db.findMetaEnvelopesPaginated<BindingDocument>(eName, {
                filter: {
                    ontologyId: BINDING_DOCUMENT_ONTOLOGY,
                    ...(type
                        ? {
                              search: {
                                  term: type,
                                  fields: ["type"],
                                  mode: "EXACT",
                                  caseSensitive: true,
                              },
                          }
                        : {}),
                },
                first,
                after,
                last,
                before,
                isVisible,
            });

        return result as MetaEnvelopeConnection<BindingDocument>;
    }
}
