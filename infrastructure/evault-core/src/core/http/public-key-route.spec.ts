import fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DbService } from "../db/db.service";
import type { ProtectedZoneService } from "../db/protected-zone.service";
import {
    KEY_SYNC_SECRET_ENV,
    checkKeySyncSecret,
    describeBearer,
} from "./key-sync-secret";
import { registerHttpRoutes } from "./server";

const SECRET = "test-key-sync-secret";
const ENAME = "@e4d1c2b0-5a6f-4c1e-9b1d-3f2a7c8e9d10";

describe("checkKeySyncSecret", () => {
    it("is disabled without a configured secret", () => {
        expect(checkKeySyncSecret(`Bearer ${SECRET}`, undefined)).toBe(
            "disabled",
        );
        expect(checkKeySyncSecret(`Bearer ${SECRET}`, "")).toBe("disabled");
    });

    it("accepts only the exact bearer secret", () => {
        expect(checkKeySyncSecret(`Bearer ${SECRET}`, SECRET)).toBe("ok");
        expect(checkKeySyncSecret(`Bearer ${SECRET}x`, SECRET)).toBe("denied");
        expect(checkKeySyncSecret(SECRET, SECRET)).toBe("denied");
        expect(checkKeySyncSecret(undefined, SECRET)).toBe("denied");
    });
});

describe("PATCH /public-key", () => {
    const previous = process.env[KEY_SYNC_SECRET_ENV];
    let server: FastifyInstance;
    let addPublicKey: ReturnType<typeof vi.fn<[string, string], Promise<void>>>;

    beforeEach(async () => {
        process.env[KEY_SYNC_SECRET_ENV] = SECRET;
        addPublicKey = vi.fn<[string, string], Promise<void>>(async () => {});
        server = fastify();
        await registerHttpRoutes(server, {}, undefined, {
            addPublicKey,
        } as unknown as DbService);
        await server.ready();
    });

    afterEach(async () => {
        await server.close();
        if (previous === undefined) delete process.env[KEY_SYNC_SECRET_ENV];
        else process.env[KEY_SYNC_SECRET_ENV] = previous;
    });

    const patch = (authorization?: string) =>
        server.inject({
            method: "PATCH",
            url: "/public-key",
            headers: {
                "x-ename": ENAME,
                ...(authorization ? { authorization } : {}),
            },
            payload: { publicKey: "z-key" },
        });

    it("stores the key when the shared secret matches", async () => {
        const res = await patch(`Bearer ${SECRET}`);
        expect(res.statusCode).toBe(200);
        expect(addPublicKey).toHaveBeenCalledWith(ENAME, "z-key");
    });

    it("rejects any other bearer token", async () => {
        const res = await patch("Bearer some-registry-issued-jwt");
        expect(res.statusCode).toBe(401);
        expect(addPublicKey).not.toHaveBeenCalled();
    });

    it("rejects a request without credentials", async () => {
        const res = await patch();
        expect(res.statusCode).toBe(400);
        expect(addPublicKey).not.toHaveBeenCalled();
    });

    it("refuses updates without crashing when no secret is configured", async () => {
        delete process.env[KEY_SYNC_SECRET_ENV];
        const res = await patch(`Bearer ${SECRET}`);
        expect(res.statusCode).toBe(503);
        expect(addPublicKey).not.toHaveBeenCalled();
    });
});

describe("describeBearer", () => {
    it("identifies a token by fingerprint and claims without revealing it", () => {
        const header = { alg: "none" };
        const payload = { platform: "eid-wallet", exp: 1_700_000_000 };
        const enc = (v: object) =>
            Buffer.from(JSON.stringify(v)).toString("base64url");
        const token = `${enc(header)}.${enc(payload)}.c2ln`;

        const described = describeBearer(`Bearer ${token}`);

        expect(described).toMatch(/^sha256:[0-9a-f]{16} /);
        expect(described).toContain("platform=eid-wallet");
        expect(described).toContain("exp=2023-11-14T22:13:20.000Z");
        expect(described).not.toContain(token);
        expect(describeBearer(undefined)).toBe("none");
        expect(describeBearer("Bearer opaque")).toMatch(/\(not a JWT\)$/);
    });
});

describe("POST /passphrase/set", () => {
    const previous = process.env[KEY_SYNC_SECRET_ENV];
    const PASSPHRASE = "Correct-Horse-42";
    let server: FastifyInstance;
    let setPassphraseHash: ReturnType<
        typeof vi.fn<[string, string], Promise<void>>
    >;

    beforeEach(async () => {
        process.env[KEY_SYNC_SECRET_ENV] = SECRET;
        setPassphraseHash = vi.fn<[string, string], Promise<void>>(
            async () => {},
        );
        server = fastify();
        await registerHttpRoutes(
            server,
            {},
            undefined,
            {} as unknown as DbService,
            { setPassphraseHash } as unknown as ProtectedZoneService,
        );
        await server.ready();
    });

    afterEach(async () => {
        await server.close();
        if (previous === undefined) delete process.env[KEY_SYNC_SECRET_ENV];
        else process.env[KEY_SYNC_SECRET_ENV] = previous;
    });

    const post = (authorization: string) =>
        server.inject({
            method: "POST",
            url: "/passphrase/set",
            headers: { "x-ename": ENAME, authorization },
            payload: { passphrase: PASSPHRASE },
        });

    it("stores the passphrase when the shared secret matches", async () => {
        const res = await post(`Bearer ${SECRET}`);
        expect(res.statusCode).toBe(200);
        expect(setPassphraseHash).toHaveBeenCalledWith(ENAME, PASSPHRASE);
    });

    it("rejects any other bearer token", async () => {
        const res = await post("Bearer some-registry-issued-jwt");
        expect(res.statusCode).toBe(401);
        expect(setPassphraseHash).not.toHaveBeenCalled();
    });

    it("refuses updates without crashing when no secret is configured", async () => {
        delete process.env[KEY_SYNC_SECRET_ENV];
        const res = await post(`Bearer ${SECRET}`);
        expect(res.statusCode).toBe(503);
        expect(setPassphraseHash).not.toHaveBeenCalled();
    });
});
