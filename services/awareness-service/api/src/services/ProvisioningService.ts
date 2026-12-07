import { AppDataSource } from "../database/data-source";
import { ApiKey } from "../database/entities/ApiKey";
import { Consumer } from "../database/entities/Consumer";
import { ApiKeyService } from "./ApiKeyService";

/** Thrown for a request the caller must fix; carries the HTTP status. */
export class ProvisioningError extends Error {
    constructor(
        readonly status: number,
        message: string,
    ) {
        super(message);
    }
}

export interface ProvisionKeyRequest {
    /** The platform's eName; the consumer the key belongs to. */
    ename: string;
    /** Which of the provisioner's apps holds the key, e.g. `gitw3:target:42`. */
    label: string;
    name?: string | null;
    webhookBaseUrl?: string | null;
}

export interface ProvisionedKey {
    consumerId: string;
    ename: string;
    keyId: string;
    keyPrefix: string;
    apiKey: string;
}

const LABEL = /^[A-Za-z0-9][A-Za-z0-9:._/-]{0,127}$/;

function text(value: unknown, field: string, max: number): string {
    if (typeof value !== "string" || !value.trim()) {
        throw new ProvisioningError(400, `${field} is required`);
    }
    const trimmed = value.trim();
    if (trimmed.length > max || /\s/.test(trimmed)) {
        throw new ProvisioningError(400, `${field} is invalid`);
    }
    return trimmed;
}

function optionalUrl(value: unknown): string | null {
    if (value === undefined || value === null || value === "") return null;
    try {
        const url = new URL(String(value));
        if (url.protocol === "https:" || url.protocol === "http:") {
            return url.origin;
        }
    } catch {
        // fall through
    }
    throw new ProvisioningError(400, "webhookBaseUrl must be an http(s) URL");
}

/** Validates a provisioning request body. */
export function parseProvisionRequest(body: unknown): ProvisionKeyRequest {
    const input = (body ?? {}) as Record<string, unknown>;
    const ename = text(input.ename, "ename", 255);
    // `catchall:` consumers belong to the registry compatibility sync.
    if (ename.startsWith("catchall:")) {
        throw new ProvisioningError(400, "ename is invalid");
    }
    const label = text(input.label, "label", 128);
    if (!LABEL.test(label))
        throw new ProvisioningError(400, "label is invalid");
    const name =
        typeof input.name === "string" && input.name.trim()
            ? input.name.trim().slice(0, 255)
            : null;
    return {
        ename,
        label,
        name,
        webhookBaseUrl: optionalUrl(input.webhookBaseUrl),
    };
}

/**
 * Issues API keys for platforms a trusted provisioner hosts, so their apps get
 * AaaS access without the portal's apply-and-approve round trip.
 */
export class ProvisioningService {
    private readonly keys = new ApiKeyService();

    /**
     * Approves the platform's consumer (creating it if needed) and issues a
     * key under `label`, revoking the older keys with that label. A consumer
     * an AaaS admin rejected or revoked stays that way.
     */
    async provisionKey(request: ProvisionKeyRequest): Promise<ProvisionedKey> {
        return AppDataSource.transaction(async (manager) => {
            const consumers = manager.getRepository(Consumer);
            let consumer = await consumers.findOne({
                where: { ename: request.ename },
                lock: { mode: "pessimistic_write" },
            });
            if (
                consumer &&
                (consumer.status === "rejected" ||
                    consumer.status === "revoked")
            ) {
                throw new ProvisioningError(
                    409,
                    `AaaS access for ${request.ename} was ${consumer.status} by an AaaS admin`,
                );
            }
            if (!consumer) {
                consumer = consumers.create({
                    ename: request.ename,
                    name: request.name ?? null,
                    contactEmail: null,
                    webhookBaseUrl: request.webhookBaseUrl ?? null,
                    status: "approved",
                    approvedAt: new Date(),
                });
            } else {
                consumer.status = "approved";
                consumer.approvedAt ??= new Date();
                consumer.name ??= request.name ?? null;
                if (request.webhookBaseUrl) {
                    consumer.webhookBaseUrl = request.webhookBaseUrl;
                }
            }
            consumer = await consumers.save(consumer);

            await manager.getRepository(ApiKey).update(
                {
                    consumerId: consumer.id,
                    label: request.label,
                    revoked: false,
                },
                { revoked: true },
            );
            const { apiKey, plaintext } = await this.keys.issue(
                consumer.id,
                request.label,
                manager,
            );
            return {
                consumerId: consumer.id,
                ename: consumer.ename,
                keyId: apiKey.id,
                keyPrefix: apiKey.keyPrefix,
                apiKey: plaintext,
            };
        });
    }

    /** Revokes the keys issued under `label`; returns how many. */
    async revokeKeys(ename: string, label: string): Promise<number> {
        const consumer = await AppDataSource.getRepository(Consumer).findOne({
            where: { ename },
        });
        if (!consumer) return 0;
        const result = await AppDataSource.getRepository(ApiKey).update(
            { consumerId: consumer.id, label, revoked: false },
            { revoked: true },
        );
        return result.affected ?? 0;
    }
}
