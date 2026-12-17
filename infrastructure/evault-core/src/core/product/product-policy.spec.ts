import * as jose from "jose";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
    type E2ETestServer,
    makeGraphQLRequest,
    setupE2ETestServer,
    teardownE2ETestServer,
} from "../../test-utils/e2e-setup";
import { getSharedTestKeyPair } from "../../test-utils/shared-test-keys";
import { GroupMembershipService } from "../acl/group-membership.service";
import {
    GROUP_ONTOLOGY,
    ManifestService,
    PRODUCT_ONTOLOGY,
} from "../manifest/manifest.service";
import {
    buildDelegatedSignPayload,
    parseDelegatedSignPayload,
} from "@metastate-foundation/delegation";
import { productDelegatedPayload, productSignedPayload } from "./product-policy";

// A signature is valid here iff it is `signed-by:<signer>`. Real verification
// is signature-validator's job and is tested there.
vi.mock("signature-validator", () => ({
    verifySignature: async ({ eName, signature }: Record<string, string>) => ({
        valid: signature === `signed-by:${eName}`,
    }),
}));

// The delegation chain is the delegation package's job and is tested there.
// Here a delegated signature is valid iff its signature is `delegated:<signer>`,
// unless the delegation relied on is called "revoked".
vi.mock("./delegation-verifier", async () => {
    const { parseDelegatedSignPayload: parse } = await import(
        "@metastate-foundation/delegation"
    );
    return {
        verifyCompanySignature: async ({
            payload,
            signature,
        }: Record<string, string>) => {
            const fields = parse(payload);
            if (!fields) return { valid: false, error: "invalid_payload" };
            if (fields.delegationId === "revoked") {
                return { valid: false, error: "chain_invalid", detail: "REVOKED" };
            }
            return signature === `delegated:${fields.signer}`
                ? { valid: true, companyEName: fields.onBehalfOf }
                : { valid: false, error: "bad_signature" };
        },
    };
});

const COMPANY = "@acme";
const OTHER_COMPANY = "@other-company";
const DELEGATE = "@delegate";
const OWNER = "@owner";
const EDITOR = "@editor";
const STRANGER = "@stranger";
const FINDER = "@finder";

describe("product eVaults", () => {
    let server: E2ETestServer;
    let manifests: ManifestService;
    let token: string;
    let counter = 0;
    let vault: string;
    let manifestId: string;
    let clock = Date.parse("2026-01-01T00:00:00Z");

    const uuid = () =>
        `00000000-0000-4000-8000-${String(++counter).padStart(12, "0")}`;

    const as = (user: string, eName = vault) => ({
        "X-ENAME": eName,
        "X-ON-BEHALF-OF": user,
        Authorization: `Bearer ${token}`,
    });

    function signed(
        record: Record<string, unknown>,
        signer: string,
        recordId = manifestId,
        eName = vault,
    ) {
        clock += 60_000;
        const signedAt = new Date(clock).toISOString();
        return {
            ...record,
            authorization: {
                signerEName: signer,
                signedAt,
                signature: `signed-by:${signer}`,
                signedPayload: productSignedPayload(
                    eName,
                    recordId,
                    record,
                    signer,
                    signedAt,
                ),
            },
        };
    }

    const bulk = (
        inputs: Record<string, unknown>[],
        headers: Record<string, string>,
    ) =>
        makeGraphQLRequest(
            server,
            `mutation($i: [BulkMetaEnvelopeInput!]!) {
                bulkCreateMetaEnvelopes(inputs: $i) { successCount }
            }`,
            { i: inputs },
            headers,
        );

    const create = (user: string, payload: Record<string, unknown> = { a: 1 }) =>
        makeGraphQLRequest(
            server,
            `mutation($i: MetaEnvelopeInput!) {
                createMetaEnvelope(input: $i) {
                    metaEnvelope { id envelopes { id } }
                    errors { message }
                }
            }`,
            { i: { ontology: "note", payload, acl: ["*"] } },
            as(user),
        ).then((r) => r.createMetaEnvelope.metaEnvelope);

    const update = (
        user: string,
        id: string,
        payload: Record<string, unknown>,
        ontology = "note",
        extra: Record<string, unknown> = {},
    ) =>
        makeGraphQLRequest(
            server,
            `mutation($id: ID!, $i: MetaEnvelopeInput!) {
                updateMetaEnvelope(id: $id, input: $i) { errors { message } }
            }`,
            { id, i: { ontology, payload, acl: ["*"], ...extra } },
            as(user),
        );

    const updateManifest = (
        user: string,
        payload: Record<string, unknown>,
        extra: Record<string, unknown> = {},
    ) => update(user, manifestId, payload, PRODUCT_ONTOLOGY, extra);

    const remove = (user: string, id: string) =>
        makeGraphQLRequest(
            server,
            `mutation($id: ID!) { removeMetaEnvelope(id: $id) { success } }`,
            { id },
            as(user),
        );

    const rollback = (user: string, id: string) =>
        makeGraphQLRequest(
            server,
            `mutation($id: ID!) {
                rollbackMetaEnvelope(id: $id, version: 1) { errors { message } }
            }`,
            { id },
            as(user),
        );

    const setField = (user: string, envelopeId: string, value: unknown) =>
        makeGraphQLRequest(
            server,
            `mutation($e: String!, $v: JSON!) {
                updateEnvelopeValue(envelopeId: $e, newValue: $v)
            }`,
            { e: envelopeId, v: value },
            as(user),
        );

    const read = async (id: string) =>
        (await server.dbService.findMetaEnvelopeById(id, vault))?.parsed;

    const product = (over: Record<string, unknown> = {}) => ({
        eName: vault,
        name: "Plush bear",
        owner: OWNER,
        editors: [EDITOR],
        isOpen: false,
        ...over,
    });

    const birth = (payload: Record<string, unknown>, id = manifestId) =>
        bulk(
            [{ id, ontology: PRODUCT_ONTOLOGY, payload, acl: ["*"] }],
            as(String(payload.owner)),
        );

    beforeAll(async () => {
        server = await setupE2ETestServer();
        process.env.PUBLIC_REGISTRY_URL ||= "http://registry.invalid";
        manifests = new ManifestService(server.dbService);
        const { privateKey } = await getSharedTestKeyPair();
        token = await new jose.SignJWT({ platform: "@test-platform" })
            .setProtectedHeader({ alg: "ES256", kid: "entropy-key-1" })
            .setIssuedAt()
            .setExpirationTime("1h")
            .sign(privateKey);
    }, 120000);

    afterAll(async () => {
        await teardownE2ETestServer(server);
    });

    beforeEach(() => {
        vault = `@product-${uuid()}`;
        manifestId = uuid();
    });

    describe("becoming a product", () => {
        it("an empty keyless vault becomes one with a Product signed by its owner", async () => {
            await birth(signed(product(), OWNER));

            const resolved = await manifests.resolve(vault);
            expect(resolved.type).toBe("product");
            expect(resolved.manifest?.id).toBe(manifestId);
        });

        it("can be created with updateMetaEnvelope on an unused id", async () => {
            await updateManifest(OWNER, signed(product(), OWNER));
            expect((await manifests.resolve(vault)).type).toBe("product");
        });

        it("refuses an unsigned Product", async () => {
            await expect(birth(product())).rejects.toThrow(/signed `authorization`/);
        });

        it("refuses a Product signed by someone other than its owner", async () => {
            await expect(birth(signed(product(), STRANGER))).rejects.toThrow(
                /signed by the owner/,
            );
        });

        it("refuses a signature that does not verify", async () => {
            const record = signed(product(), OWNER);
            record.authorization.signature = "forged";
            await expect(birth(record)).rejects.toThrow(/could not be verified/);
        });

        it("refuses a signature made for another eVault", async () => {
            await expect(
                birth(signed(product(), OWNER, manifestId, "@elsewhere")),
            ).rejects.toThrow(/does not match the record/);
        });

        it("refuses a server-generated id, which no signature can cover", async () => {
            await expect(
                makeGraphQLRequest(
                    server,
                    `mutation($i: MetaEnvelopeInput!) {
                        createMetaEnvelope(input: $i) { errors { message } }
                    }`,
                    {
                        i: {
                            ontology: PRODUCT_ONTOLOGY,
                            payload: signed(product(), OWNER),
                            acl: ["*"],
                        },
                    },
                    as(OWNER),
                ),
            ).rejects.toThrow(/client-chosen id/);
        });

        it("refuses to convert a keyless vault that already holds records", async () => {
            await server.dbService.storeMetaEnvelope(
                { ontology: "note", payload: { a: 1 }, acl: ["*"] },
                ["*"],
                vault,
            );
            await expect(birth(signed(product(), OWNER))).rejects.toThrow(
                /Only an empty eVault/,
            );
        });

        it("refuses to convert by editing a harmless record into a Product", async () => {
            const id = uuid();
            await server.dbService.storeMetaEnvelopeWithId(
                { ontology: PRODUCT_ONTOLOGY, payload: { name: "x" }, acl: ["*"] },
                ["*"],
                vault,
                id,
            );
            await expect(
                update(STRANGER, id, { eName: vault }, PRODUCT_ONTOLOGY),
            ).rejects.toThrow(/Only an empty eVault/);
        });

        it("leaves a keyed vault a user vault", async () => {
            await server.dbService.addPublicKey(vault, "z-key");
            await birth(product());
            expect((await manifests.resolve(vault)).type).toBe("user");
        });

        it("leaves a group vault a group", async () => {
            await server.dbService.storeMetaEnvelope(
                {
                    ontology: GROUP_ONTOLOGY,
                    payload: { eName: vault, members: [OWNER], owner: OWNER },
                    acl: ["*"],
                },
                ["*"],
                vault,
            );
            await birth(product());
            expect((await manifests.resolve(vault)).type).toBe("group");
        });
    });

    describe("records in a closed product", () => {
        let id: string;
        let envelopeId: string;

        beforeEach(async () => {
            await birth(signed(product(), OWNER));
            const made = await create(OWNER);
            id = made.id;
            envelopeId = made.envelopes[0].id;
        });

        it.each([OWNER, EDITOR])("%s can add, change and delete", async (user) => {
            const own = await create(user);
            await update(user, own.id, { a: 2 });
            expect(await read(own.id)).toEqual({ a: 2 });
            const res = await remove(user, own.id);
            expect(res.removeMetaEnvelope.success).toBe(true);
        });

        it("a member of a group listed as editor can add", async () => {
            const group = `@volunteers-${uuid()}`;
            await server.dbService.storeMetaEnvelope(
                {
                    ontology: GROUP_ONTOLOGY,
                    payload: { members: ["@volunteer"], owner: "@volunteer" },
                    acl: ["*"],
                },
                ["*"],
                group,
            );
            await updateManifest(OWNER, signed(product({ editors: [group] }), OWNER));
            expect((await create("@volunteer")).id).toBeDefined();
        });

        it("a stranger cannot add", async () => {
            await expect(create(STRANGER)).rejects.toThrow(/may add records/);
        });

        it("a stranger cannot bulk-add", async () => {
            await expect(
                bulk([{ ontology: "note", payload: { a: 1 }, acl: ["*"] }], as(STRANGER)),
            ).rejects.toThrow(/may add records/);
        });

        it("nobody can add without a platform token", async () => {
            await expect(
                makeGraphQLRequest(
                    server,
                    `mutation($i: MetaEnvelopeInput!) {
                        createMetaEnvelope(input: $i) { errors { message } }
                    }`,
                    { i: { ontology: "note", payload: { a: 1 }, acl: ["*"] } },
                    { "X-ENAME": vault, "X-ON-BEHALF-OF": OWNER },
                ),
            ).rejects.toThrow(/requires a platform token/);
        });

        it("a stranger cannot update", async () => {
            await expect(update(STRANGER, id, { a: 9 })).rejects.toThrow(/may change records/);
            expect(await read(id)).toEqual({ a: 1 });
        });

        it("a stranger cannot delete", async () => {
            await expect(remove(STRANGER, id)).rejects.toThrow(/may change records/);
            expect(await read(id)).toEqual({ a: 1 });
        });

        it("a stranger cannot roll back", async () => {
            await expect(rollback(STRANGER, id)).rejects.toThrow(/may change records/);
        });

        it("a stranger cannot set a single field", async () => {
            await expect(setField(STRANGER, envelopeId, 9)).rejects.toThrow(/may change records/);
            expect(await read(id)).toEqual({ a: 1 });
        });

        it("a record's own _acl still binds an editor, on every mutation", async () => {
            const made = await server.dbService.storeMetaEnvelope(
                {
                    ontology: "note",
                    payload: { a: 1 },
                    acl: [],
                    _acl: { grants: [{ ename: OWNER, perms: 15 }] } as any,
                },
                [],
                vault,
            );
            const locked = made.metaEnvelope.id;

            await expect(update(EDITOR, locked, { a: 9 })).rejects.toThrow();
            await expect(remove(EDITOR, locked)).rejects.toThrow();
            await expect(setField(EDITOR, made.envelopes[0].id, 9)).rejects.toThrow();
            await expect(
                bulk([{ id: locked, ontology: "note", payload: { b: 9 }, acl: [] }], as(EDITOR)),
            ).rejects.toThrow();
            expect(await read(locked)).toEqual({ a: 1 });
        });

        it("another vault cannot use the id of a record here", async () => {
            await expect(
                bulk(
                    [{ id, ontology: "note", payload: { b: 9 }, acl: ["*"] }],
                    as(STRANGER, "@some-other-vault"),
                ),
            ).rejects.toThrow(/belongs to a product eVault/);
            expect(await read(id)).toEqual({ a: 1 });
        });
    });

    describe("the manifest", () => {
        beforeEach(async () => {
            await birth(signed(product(), OWNER));
        });

        it("an editor can rename the product without a signature", async () => {
            await updateManifest(EDITOR, { name: "Teddy" });
            expect((await read(manifestId))?.name).toBe("Teddy");
        });

        it("a stranger cannot rename a closed product", async () => {
            await expect(updateManifest(STRANGER, { name: "x" })).rejects.toThrow(
                /owner and editors may change the product/,
            );
        });

        it.each([
            ["owner", { owner: EDITOR }],
            ["editors", { editors: [EDITOR, STRANGER] }],
            ["isOpen", { isOpen: true }],
            ["editors, by removing the field", { editors: null }],
        ])("%s cannot change without a new signature", async (_, patch) => {
            await expect(updateManifest(EDITOR, patch)).rejects.toThrow(
                /does not match the record/,
            );
        });

        it("an editor cannot sign themselves in as owner", async () => {
            await expect(
                updateManifest(EDITOR, signed(product({ owner: EDITOR }), EDITOR)),
            ).rejects.toThrow(/current owner's signature/);
        });

        it("the owner can change editors with a signature", async () => {
            await updateManifest(OWNER, signed(product({ editors: [] }), OWNER));
            await expect(create(EDITOR)).rejects.toThrow(/may add records/);
        });

        it("an old owner signature cannot be replayed", async () => {
            const withStranger = signed(product({ editors: [STRANGER] }), OWNER);
            await updateManifest(OWNER, withStranger);
            await updateManifest(OWNER, signed(product({ editors: [] }), OWNER));
            await expect(updateManifest(STRANGER, withStranger)).rejects.toThrow(
                /not newer/,
            );
        });

        it("`authorization` cannot be swapped on its own", async () => {
            await expect(
                updateManifest(EDITOR, { authorization: { signature: "junk" } }),
            ).rejects.toThrow(/changes only together with/);
        });

        it("only the owner changes who can read it", async () => {
            const _acl = { grants: [{ ename: EDITOR, perms: 15 }] };
            await expect(updateManifest(EDITOR, {}, { _acl })).rejects.toThrow(
                /Only the owner may change who can access/,
            );
        });

        it("cannot change ontology", async () => {
            await expect(update(OWNER, manifestId, {}, "note")).rejects.toThrow(
                /must stay a Product record/,
            );
        });

        it("cannot be edited field by field", async () => {
            const res = await server.dbService.runQuery(
                `MATCH (:MetaEnvelope { id: $id })-[:LINKS_TO]->(e:Envelope { ontology: "owner" }) RETURN e.id AS id`,
                { id: manifestId },
            );
            await expect(setField(OWNER, res.records[0].get("id"), STRANGER)).rejects.toThrow(
                /only be changed with updateMetaEnvelope/,
            );
        });

        it("cannot be rolled back", async () => {
            await expect(rollback(OWNER, manifestId)).rejects.toThrow(
                /only be changed with updateMetaEnvelope/,
            );
        });

        it("has no twin", async () => {
            await expect(
                bulk(
                    [{ ontology: PRODUCT_ONTOLOGY, payload: product(), acl: ["*"] }],
                    as(EDITOR),
                ),
            ).rejects.toThrow(/exactly one Product manifest/);
        });

        it("cannot be deleted by an editor", async () => {
            await expect(remove(EDITOR, manifestId)).rejects.toThrow(
                /Only the owner may delete/,
            );
        });

        it("can be deleted by the owner", async () => {
            const res = await remove(OWNER, manifestId);
            expect(res.removeMetaEnvelope.success).toBe(true);
        });
    });

    describe("an open product", () => {
        let original: Record<string, unknown>;

        beforeEach(async () => {
            original = signed(product(), OWNER);
            await birth(original);
            await updateManifest(OWNER, signed(product({ isOpen: true }), OWNER));
        });

        it("anyone can add a record", async () => {
            expect((await create(STRANGER)).id).toBeDefined();
        });

        it("a stranger still cannot change someone else's record", async () => {
            const made = await create(OWNER);
            await expect(update(STRANGER, made.id, { a: 9 })).rejects.toThrow(
                /may change records/,
            );
        });

        it("anyone can claim it, which closes it and locks the old owner out", async () => {
            await updateManifest(
                FINDER,
                signed(product({ owner: FINDER, editors: [], isOpen: false }), FINDER),
            );
            expect(await read(manifestId)).toMatchObject({ owner: FINDER, isOpen: false });
            await expect(create(OWNER)).rejects.toThrow(/may add records/);
            await expect(create(STRANGER)).rejects.toThrow(/may add records/);
            expect((await create(FINDER)).id).toBeDefined();
        });

        it("a claim cannot name somebody other than the signer", async () => {
            await expect(
                updateManifest(FINDER, signed(product({ owner: STRANGER }), FINDER)),
            ).rejects.toThrow(/or by claiming an open product/);
        });

        it("the owner's signature from before it was opened cannot close it again", async () => {
            await expect(updateManifest(STRANGER, original)).rejects.toThrow(/not newer/);
        });
    });

    describe("owned by a company", () => {
        function delegated(
            record: Record<string, unknown>,
            over: {
                company?: string;
                delegationId?: string;
                signature?: string;
                recordId?: string;
            } = {},
        ) {
            clock += 60_000;
            const signedAt = new Date(clock).toISOString();
            return {
                ...record,
                authorization: {
                    signerEName: DELEGATE,
                    signedAt,
                    signature: over.signature ?? `delegated:${DELEGATE}`,
                    signedPayload: productDelegatedPayload({
                        eName: vault,
                        recordId: over.recordId ?? manifestId,
                        record,
                        company: over.company ?? COMPANY,
                        delegate: DELEGATE,
                        delegationId: over.delegationId ?? "del-1",
                        signedAt,
                    }),
                },
            };
        }

        const owned = (over: Record<string, unknown> = {}) =>
            product({ owner: COMPANY, editors: [EDITOR], ...over });

        const birthBy = (record: Record<string, unknown>) =>
            bulk(
                [{ id: manifestId, ontology: PRODUCT_ONTOLOGY, payload: record, acl: ["*"] }],
                as(DELEGATE),
            );

        it("a delegate of the company can create the product for it", async () => {
            await birthBy(delegated(owned()));
            const resolved = await manifests.resolve(vault);
            expect(resolved.type).toBe("product");
            expect(resolved.manifest?.parsed.owner).toBe(COMPANY);
        });

        it("a revoked delegation does not count", async () => {
            await expect(
                birthBy(delegated(owned(), { delegationId: "revoked" })),
            ).rejects.toThrow(/REVOKED/);
        });

        it("a delegate of another company cannot create it for this one", async () => {
            await expect(
                birthBy(delegated(owned(), { company: OTHER_COMPANY })),
            ).rejects.toThrow(/signed by the owner/);
        });

        it("the delegate signing for themselves does not make the company owner", async () => {
            await expect(
                birthBy(signed(owned(), DELEGATE)),
            ).rejects.toThrow(/signed by the owner/);
        });

        it("a delegated signature that does not verify is refused", async () => {
            await expect(
                birthBy(delegated(owned(), { signature: "forged" })),
            ).rejects.toThrow(/not valid \(bad_signature\)/);
        });

        describe("the signed payload must say exactly what the record says", () => {
            const tamper = (
                record: Record<string, unknown>,
                change: (f: ReturnType<typeof parseDelegatedSignPayload>) => Record<string, string>,
            ) => {
                const good = delegated(record);
                const fields = parseDelegatedSignPayload(
                    good.authorization.signedPayload,
                )!;
                return {
                    ...good,
                    authorization: {
                        ...good.authorization,
                        signedPayload: buildDelegatedSignPayload({
                            ...fields,
                            ...change(fields),
                        }),
                    },
                };
            };

            it.each([
                ["another scope", () => ({ scope: "@acme:invoices" })],
                ["another hash", () => ({ documentHash: "00".repeat(32) })],
                ["another session", () => ({ session: "something-else" })],
                ["another time", () => ({ issuedAt: "2020-01-01T00:00:00.000Z" })],
            ])("%s is refused", async (_, change) => {
                await expect(birthBy(tamper(owned(), change))).rejects.toThrow(
                    /does not match the record/,
                );
            });

            it("a signature for other control fields is refused", async () => {
                const record = delegated(owned({ editors: [] }));
                await expect(
                    birthBy({ ...record, editors: [EDITOR, STRANGER] }),
                ).rejects.toThrow(/does not match the record/);
            });

            it("a signature for another record id is refused", async () => {
                await expect(
                    birthBy(delegated(owned(), { recordId: uuid() })),
                ).rejects.toThrow(/does not match the record/);
            });
        });

        describe("once it exists", () => {
            beforeEach(async () => {
                await birthBy(delegated(owned()));
            });

            it("a delegate can change the editors", async () => {
                await updateManifest(
                    DELEGATE,
                    delegated(owned({ editors: [STRANGER] })),
                );
                expect((await create(STRANGER)).id).toBeDefined();
            });

            it("a delegate can hand it to a person", async () => {
                await updateManifest(
                    DELEGATE,
                    delegated(owned({ owner: OWNER, editors: [] })),
                );
                await updateManifest(
                    OWNER,
                    signed(product({ owner: OWNER, editors: [EDITOR] }), OWNER),
                );
                expect((await read(manifestId))?.owner).toBe(OWNER);
            });

            it("an editor still cannot change who owns it", async () => {
                await expect(
                    updateManifest(EDITOR, signed(owned({ owner: EDITOR }), EDITOR)),
                ).rejects.toThrow(/current owner's signature/);
            });

            it("a delegate of another company cannot change it", async () => {
                await expect(
                    updateManifest(
                        DELEGATE,
                        delegated(owned({ editors: [] }), { company: OTHER_COMPANY }),
                    ),
                ).rejects.toThrow(/current owner's signature/);
            });

            it("an old delegated signature cannot be replayed", async () => {
                const first = delegated(owned({ editors: [STRANGER] }));
                await updateManifest(DELEGATE, first);
                await updateManifest(DELEGATE, delegated(owned({ editors: [] })));
                await expect(updateManifest(DELEGATE, first)).rejects.toThrow(
                    /not newer/,
                );
            });

            it("a company can open its product, and a finder can then claim it", async () => {
                await updateManifest(DELEGATE, delegated(owned({ isOpen: true })));
                await updateManifest(
                    FINDER,
                    signed(product({ owner: FINDER, editors: [], isOpen: false }), FINDER),
                );
                expect((await read(manifestId))?.owner).toBe(FINDER);
            });
        });

        it("a company can claim an open person-owned product", async () => {
            await birth(signed(product(), OWNER));
            await updateManifest(OWNER, signed(product({ isOpen: true }), OWNER));
            await updateManifest(
                DELEGATE,
                delegated(owned({ editors: [], isOpen: false })),
            );
            expect((await read(manifestId))).toMatchObject({
                owner: COMPANY,
                isOpen: false,
            });
        });
    });

    describe("a product eName as an _acl party", () => {
        it("resolves to the current owner and editors, ignoring other records that name it", async () => {
            await birth(signed(product(), OWNER));
            await manifests.resolve(vault);
            await server.dbService.storeMetaEnvelope(
                {
                    ontology: GROUP_ONTOLOGY,
                    payload: { ename: vault, members: [STRANGER] },
                    acl: ["*"],
                },
                ["*"],
                "@planted",
            );

            const members = await new GroupMembershipService(
                server.dbService,
            ).membersOf(vault);
            expect(members.sort()).toEqual([EDITOR, OWNER]);
        });
    });
});
