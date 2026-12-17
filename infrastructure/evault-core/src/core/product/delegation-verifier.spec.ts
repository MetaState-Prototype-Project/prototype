import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { verifyCompanySignature } from "./delegation-verifier";

// No mocks: the real ES-module verifier is loaded from this CommonJS package
// and talks to a stand-in Registry.
describe("verifyCompanySignature", () => {
    let registry: Server;
    const requests: string[] = [];

    beforeAll(async () => {
        registry = createServer((req, res) => {
            requests.push(`${req.method} ${req.url}`);
            res.setHeader("content-type", "application/json");
            res.end(JSON.stringify({ token: "t", expiresAt: Date.now() + 3_600_000 }));
        });
        await new Promise<void>((r) => registry.listen(0, "127.0.0.1", r));
        process.env.PUBLIC_REGISTRY_URL = `http://127.0.0.1:${(registry.address() as AddressInfo).port}`;
    });

    afterAll(() => {
        registry.close();
    });

    it("asks the Registry for a token of its own and rejects a payload that is not a delegated one", async () => {
        const result = await verifyCompanySignature({
            payload: "not a payload",
            signature: "x",
        });
        expect(result).toMatchObject({ valid: false, error: "invalid_payload" });
        expect(requests).toEqual(["POST /platforms/certification"]);
    });

    it("refuses when no Registry is configured", async () => {
        const url = process.env.PUBLIC_REGISTRY_URL;
        delete process.env.PUBLIC_REGISTRY_URL;
        delete process.env.REGISTRY_URL;
        try {
            expect(
                await verifyCompanySignature({ payload: "p", signature: "s" }),
            ).toMatchObject({ valid: false, error: "registry_unavailable" });
        } finally {
            process.env.PUBLIC_REGISTRY_URL = url;
        }
    });
});
