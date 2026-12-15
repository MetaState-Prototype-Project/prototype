import { afterEach, describe, expect, it, vi } from "vitest";

// evault.ts imports these at runtime; mock them so the module loads in a plain
// Node test env without pulling Tauri / wallet-sdk internals.
vi.mock("wallet-sdk", () => ({ syncPublicKeyToEvault: vi.fn() }));
vi.mock("../../services/NotificationService", () => ({
    default: {
        getInstance: () => ({ registerDevice: vi.fn(async () => true) }),
    },
}));

import { VaultController } from "./evault";

const VAULT = { ename: "user@w3id.example", uri: "https://evault.example" };

/** Build a VaultController whose only exercised dependency is `store.get`. */
function makeController(get: (key: string) => Promise<unknown>) {
    const store = { get } as unknown as ConstructorParameters<
        typeof VaultController
    >[0];
    const userController = {
        user: Promise.resolve(undefined),
    } as unknown as ConstructorParameters<typeof VaultController>[1];
    return new VaultController(store, userController);
}

afterEach(() => {
    vi.useRealTimers();
});

describe("VaultController.vault — #readVaultResilient retry behavior", () => {
    it("returns immediately for a resolved undefined (genuine logout), no retry", async () => {
        const get = vi.fn(async () => undefined);
        const vc = makeController(get);

        await expect(vc.vault).resolves.toBeUndefined();
        expect(get).toHaveBeenCalledTimes(1); // no retry when the key is simply absent
    });

    it("retries thrown store errors up to maxAttempts, then returns undefined without throwing", async () => {
        vi.useFakeTimers();
        const get = vi.fn(async () => {
            throw new Error(
                "Fetch API cannot load ipc://localhost/plugin:store|get",
            );
        });
        const vc = makeController(get);

        const result = vc.vault;
        await vi.runAllTimersAsync(); // skip the 200ms backoffs

        await expect(result).resolves.toBeUndefined();
        expect(get).toHaveBeenCalledTimes(10); // maxAttempts
    });

    it("recovers the vault when the store IPC comes back mid-retry", async () => {
        vi.useFakeTimers();
        let calls = 0;
        const get = vi.fn(async () => {
            if (calls++ < 6) throw new Error("IPC custom protocol failed");
            return VAULT;
        });
        const vc = makeController(get);

        const result = vc.vault;
        await vi.runAllTimersAsync();

        await expect(result).resolves.toEqual(VAULT);
        expect(get).toHaveBeenCalledTimes(7);
    });

    it("coalesces concurrent reads into a single in-flight store read", async () => {
        const get = vi.fn(async () => VAULT);
        const vc = makeController(get);

        const [a, b] = await Promise.all([vc.vault, vc.vault]);

        expect(a).toEqual(VAULT);
        expect(b).toEqual(VAULT);
        expect(get).toHaveBeenCalledTimes(1); // both callers shared one read

        // ...and a later, independent access performs a fresh read.
        await vc.vault;
        expect(get).toHaveBeenCalledTimes(2);
    });
});

describe("VaultController auth mandate ledger", () => {
    const ENAME = "@e4d1c2b0-5a6f-4c1e-9b1d-3f2a7c8e9d10";
    const NOW = new Date("2026-11-30T12:00:00.000Z");

    type CreateResult = {
        createMetaEnvelope: {
            metaEnvelope: { id: string } | null;
            errors: { message: string }[] | null;
        };
    };
    type SentVariables = {
        input: { payload: Record<string, unknown> } & Record<string, unknown>;
    };
    /** The private client factory the tests replace. */
    type ClientFactory = {
        ensureClient: (w3id: string, ename: string) => Promise<unknown>;
    };

    async function controllerWithClient(keyService?: {
        sign: (p: string) => Promise<string>;
    }) {
        const { planAuthSigning } = await import("../../utils/authMandate");
        const store = {
            get: vi.fn(async () => ({
                ename: ENAME,
                uri: "https://evault.example",
            })),
        } as unknown as ConstructorParameters<typeof VaultController>[0];
        const userController = {
            user: Promise.resolve(undefined),
        } as unknown as ConstructorParameters<typeof VaultController>[1];
        const vc = new VaultController(
            store,
            userController,
            keyService as unknown as ConstructorParameters<
                typeof VaultController
            >[2],
        );
        const request = vi.fn(
            async (
                _document: string,
                _variables: SentVariables,
            ): Promise<CreateResult> => ({
                createMetaEnvelope: {
                    metaEnvelope: { id: "entry-1" },
                    errors: null,
                },
            }),
        );
        const ensureClient = vi
            .spyOn(vc as unknown as ClientFactory, "ensureClient")
            .mockResolvedValue({ request });
        const login = planAuthSigning({
            session: "s1",
            redirect: "https://pictique.example/api/auth",
            mandateRequested: true,
            ename: ENAME,
            now: NOW,
        });
        return { vc, request, ensureClient, login };
    }

    it("appends a signed login to the user's own vault as an append-only entry", async () => {
        const { vc, request, ensureClient, login } =
            await controllerWithClient();
        await vc.appendAuthMandate({ payload: login.bytes, signature: "sig" });

        expect(ensureClient).toHaveBeenCalledWith(ENAME, ENAME);
        const [, variables] = request.mock.calls[0];
        expect(variables.input).toEqual({
            ontology: "7c1e9a52-3f4b-4d8e-9a61-2b5c8d0e4f17",
            payload: {
                kind: "login",
                ename: ENAME,
                audience: "https://pictique.example",
                payload: login.bytes,
                signature: "sig",
                issuedAt: NOW.toISOString(),
            },
            acl: [ENAME],
            _acl: {
                v: 1,
                grants: [{ ename: ENAME, perms: 1 }],
                denials: { enames: [], conditions: [] },
                default_perms: 0,
                require: [],
            },
        });
    });

    it("refuses to record a mandate naming someone else", async () => {
        const { vc, request } = await controllerWithClient();
        const { planAuthSigning } = await import("../../utils/authMandate");
        const other = planAuthSigning({
            session: "s1",
            redirect: "https://pictique.example/api/auth",
            mandateRequested: true,
            ename: "@someone-else",
            now: NOW,
        });
        await expect(
            vc.appendAuthMandate({ payload: other.bytes, signature: "sig" }),
        ).rejects.toThrow("another user");
        expect(request).not.toHaveBeenCalled();
    });

    it("surfaces an eVault error instead of pretending the login was recorded", async () => {
        const { vc, request, login } = await controllerWithClient();
        request.mockResolvedValueOnce({
            createMetaEnvelope: {
                metaEnvelope: null,
                errors: [{ message: "denied" }],
            },
        });
        await expect(
            vc.appendAuthMandate({ payload: login.bytes, signature: "sig" }),
        ).rejects.toThrow("denied");
    });

    it("signs and appends a revocation for a platform", async () => {
        const sign = vi.fn(
            async (payload: string) => `signed:${payload.length}`,
        );
        const { vc, request } = await controllerWithClient({ sign });
        await vc.revokeAuthMandate("https://pictique.example/anything", NOW);

        const signed = sign.mock.calls[0][0];
        expect(signed.startsWith("w3ds-mandate-revoke/v1\n")).toBe(true);
        const [, variables] = request.mock.calls[0];
        expect(variables.input.payload).toMatchObject({
            kind: "revocation",
            audience: "https://pictique.example",
            payload: signed,
            signature: `signed:${signed.length}`,
            issuedAt: NOW.toISOString(),
        });
    });
});
