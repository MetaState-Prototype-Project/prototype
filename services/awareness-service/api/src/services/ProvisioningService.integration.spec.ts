import { PostgreSqlContainer } from "@testcontainers/postgresql";
import type { StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import type { DataSource } from "typeorm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Consumer as ConsumerType } from "../database/entities/Consumer";
import type { ApiKeyService as ApiKeyServiceType } from "./ApiKeyService";
import type {
    ProvisioningError as ProvisioningErrorType,
    ProvisioningService as ProvisioningServiceType,
} from "./ProvisioningService";

describe("provisioned API keys", () => {
    let container: StartedPostgreSqlContainer;
    let dataSource: DataSource;
    let ProvisioningService: typeof ProvisioningServiceType;
    let ProvisioningError: typeof ProvisioningErrorType;
    let ApiKeyService: typeof ApiKeyServiceType;
    let Consumer: typeof ConsumerType;

    beforeAll(async () => {
        container = await new PostgreSqlContainer("postgres:16-alpine").start();
        process.env.AWARENESS_DATABASE_URL = container.getConnectionUri();
        process.env.PUBLIC_REGISTRY_URL = "";
        ({ AppDataSource: dataSource } = await import(
            "../database/data-source"
        ));
        ({ ProvisioningService, ProvisioningError } = await import(
            "./ProvisioningService"
        ));
        ({ ApiKeyService } = await import("./ApiKeyService"));
        ({ Consumer } = await import("../database/entities/Consumer"));
        await dataSource.initialize();
        await dataSource.runMigrations();
    }, 120_000);

    afterAll(async () => {
        if (dataSource?.isInitialized) await dataSource.destroy();
        if (container) await container.stop();
    });

    it("approves the platform and issues a working key", async () => {
        const service = new ProvisioningService();
        const key = await service.provisionKey({
            ename: "@platform-a",
            label: "gitw3:target:1",
            name: "Platform A",
            webhookBaseUrl: "https://a.example",
        });
        expect(key.apiKey).toMatch(/^aaas_[0-9a-f]{48}$/);
        const consumer = await dataSource
            .getRepository(Consumer)
            .findOneByOrFail({ ename: "@platform-a" });
        expect(consumer.status).toBe("approved");
        expect(consumer.webhookBaseUrl).toBe("https://a.example");
        const verified = await new ApiKeyService().verify(key.apiKey);
        expect(verified?.consumerId).toBe(consumer.id);
    });

    it("keeps one key per label and leaves other labels alone", async () => {
        const service = new ProvisioningService();
        const keys = new ApiKeyService();
        const first = await service.provisionKey({
            ename: "@platform-b",
            label: "gitw3:target:2",
        });
        const sibling = await service.provisionKey({
            ename: "@platform-b",
            label: "gitw3:target:3",
        });
        const second = await service.provisionKey({
            ename: "@platform-b",
            label: "gitw3:target:2",
        });
        expect(await keys.verify(first.apiKey)).toBeNull();
        expect(await keys.verify(second.apiKey)).not.toBeNull();
        expect(await keys.verify(sibling.apiKey)).not.toBeNull();

        expect(await service.revokeKeys("@platform-b", "gitw3:target:2")).toBe(
            1,
        );
        expect(await keys.verify(second.apiKey)).toBeNull();
        expect(await keys.verify(sibling.apiKey)).not.toBeNull();
    });

    it("never overrides an admin's rejection", async () => {
        await dataSource.getRepository(Consumer).save({
            ename: "@platform-c",
            name: "C",
            status: "rejected",
        });
        const service = new ProvisioningService();
        const attempt = service.provisionKey({
            ename: "@platform-c",
            label: "gitw3:target:4",
        });
        await expect(attempt).rejects.toBeInstanceOf(ProvisioningError);
        await expect(attempt).rejects.toMatchObject({ status: 409 });
    });

    it("approves a platform that applied through the portal", async () => {
        await dataSource.getRepository(Consumer).save({
            ename: "@platform-d",
            name: "D",
            status: "pending",
        });
        await new ProvisioningService().provisionKey({
            ename: "@platform-d",
            label: "gitw3:target:5",
        });
        const consumer = await dataSource
            .getRepository(Consumer)
            .findOneByOrFail({ ename: "@platform-d" });
        expect(consumer.status).toBe("approved");
        expect(consumer.name).toBe("D");
    });
});
