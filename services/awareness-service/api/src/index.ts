import "reflect-metadata";
import type { Server } from "node:http";
import { apiReference } from "@scalar/express-api-reference";
import cors from "cors";
import express from "express";
import { config } from "./config";
import { adminRouter } from "./controllers/AdminController";
import { applicationRouter } from "./controllers/ApplicationController";
import { authRouter } from "./controllers/AuthController";
import { consumerRouter } from "./controllers/ConsumerController";
import { ingestRouter } from "./controllers/IngestController";
import { provisionRouter } from "./controllers/ProvisionController";
import { queryRouter } from "./controllers/QueryController";
import { subscriptionRouter } from "./controllers/SubscriptionController";
import { systemRouter } from "./controllers/SystemController";
import { AppDataSource } from "./database/data-source";
import { openApiDocument } from "./openapi";
import { DeliveryEngine } from "./services/DeliveryEngine";
import { SeedService } from "./services/SeedService";

async function start(): Promise<void> {
    await AppDataSource.initialize();
    console.log("[aaas] database connected");
    if (await AppDataSource.showMigrations()) {
        throw new Error(
            "Pending AaaS database migrations; run `pnpm --filter awareness-service-api migration:run` before starting",
        );
    }

    const app = express();
    app.use(cors());
    app.use(express.json({ limit: "5mb" }));
    // AaaS intentionally runs API and delivery in one deployable process.
    const deliveryEngine = new DeliveryEngine();
    app.use(systemRouter(deliveryEngine));

    // Raw OpenAPI document + interactive Scalar API reference at /docs.
    app.get("/openapi.json", (_req, res) => {
        res.json(openApiDocument);
    });
    app.use(
        "/docs",
        apiReference({
            content: openApiDocument,
            theme: "purple",
            metaData: { title: "Awareness as a Service API" },
        }),
    );

    app.use(ingestRouter());
    app.use(queryRouter());
    app.use(subscriptionRouter());
    app.use(consumerRouter());
    app.use(authRouter());
    app.use(applicationRouter());
    app.use(adminRouter());
    app.use(provisionRouter());

    // Backward compat: keep every currently-registered platform receiving
    // everything, the same way evault-core's old fanout did.
    const seedService = new SeedService();
    await seedService.syncCatchAll();
    seedService.start();

    const server: Server = app.listen(config.apiPort, () => {
        console.log(`[aaas] API listening on :${config.apiPort}`);
    });

    deliveryEngine.start();

    const shutdown = async (signal: string) => {
        console.log(`[aaas] ${signal} received, shutting down`);
        seedService.stop();
        await deliveryEngine.stop();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        await AppDataSource.destroy();
    };
    process.once("SIGTERM", () => void shutdown("SIGTERM"));
    process.once("SIGINT", () => void shutdown("SIGINT"));
}

start().catch((err) => {
    console.error("[aaas] failed to start:", err);
    process.exit(1);
});
