import { createHash } from "node:crypto";
import {
    AUTH_MANDATE_ONTOLOGY,
    type SignedMandate,
    buildMandatePayload,
    buildRevocationPayload,
    encodeMandateHeader,
} from "@metastate-foundation/delegation";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
    AuthMandateVerifier,
    type LedgerDb,
    type RemoteCheck,
    configuredMaxAgeMs,
    trustsUnprovenOnBehalfOf,
} from "./auth-mandate";

const ALICE = "@alice";
const APP = "https://pictique.example";
const NOW = new Date("2026-11-30T12:00:00.000Z");

const at = (minutesAgo: number) =>
    new Date(NOW.getTime() - minutesAgo * 60_000).toISOString();

const fakeSig = (eName: string, payload: string) =>
    `sig:${eName}:${createHash("sha256").update(payload).digest("hex")}`;
const verify = vi.fn(
    async (eName: string, payload: string, signature: string) =>
        signature === fakeSig(eName, payload),
);

function login(minutesAgo: number, audience = APP): SignedMandate {
    const payload = buildMandatePayload({
        ename: ALICE,
        audience,
        session: `s-${minutesAgo}`,
        issuedAt: at(minutesAgo),
    });
    return { payload, signature: fakeSig(ALICE, payload) };
}

function revocation(minutesAgo: number): SignedMandate {
    const payload = buildRevocationPayload({
        ename: ALICE,
        audience: APP,
        revokedAt: at(minutesAgo),
    });
    return { payload, signature: fakeSig(ALICE, payload) };
}

/** A ledger as the DB returns it: one record per entry, keyed by vault. */
function fakeDb(ledgers: Record<string, SignedMandate[]>) {
    return {
        findMetaEnvelopesByOntology: vi.fn(
            async (ontology: string, eName: string) => {
                if (ontology !== AUTH_MANDATE_ONTOLOGY) return [];
                return (ledgers[eName] ?? []).map((entry, i) => ({
                    id: `entry-${i}`,
                    ontology,
                    acl: [eName],
                    envelopes: [],
                    parsed: { kind: "login", ename: eName, ...entry },
                }));
            },
        ),
    };
}

function verifier(
    ledgers: Record<string, SignedMandate[]>,
    remoteCheck: RemoteCheck = vi.fn(async () => ({
        ok: false as const,
        code: "UNREACHABLE" as const,
    })),
    now = () => NOW,
) {
    const db = fakeDb(ledgers);
    return {
        db,
        remoteCheck,
        verifier: new AuthMandateVerifier(db as unknown as LedgerDb, {
            verify,
            remoteCheck,
            now,
        }),
    };
}

const proveLocal = (
    v: AuthMandateVerifier,
    mandate: SignedMandate | string | null,
    platform: unknown = APP,
) =>
    v.prove({
        header:
            typeof mandate === "string" || mandate === null
                ? mandate
                : encodeMandateHeader(mandate),
        onBehalfOf: ALICE,
        platform,
        vaultEName: ALICE,
    });

afterEach(() => {
    Reflect.deleteProperty(process.env, "EVAULT_TRUST_ON_BEHALF_OF");
    Reflect.deleteProperty(process.env, "EVAULT_AUTH_MANDATE_MAX_AGE_DAYS");
    verify.mockClear();
});

describe("AuthMandateVerifier on the user's own vault", () => {
    it("proves the latest login held in the ledger", async () => {
        const current = login(5);
        const { verifier: v, db } = verifier({ [ALICE]: [login(90), current] });
        expect(await proveLocal(v, current)).toEqual({ ok: true });
        expect(db.findMetaEnvelopesByOntology).toHaveBeenCalledWith(
            AUTH_MANDATE_ONTOLOGY,
            ALICE,
        );
    });

    it("binds the mandate to the token's platform by origin", async () => {
        const current = login(5);
        const { verifier: v } = verifier({ [ALICE]: [current] });
        expect(await proveLocal(v, current, `${APP}/`)).toEqual({ ok: true });
        expect(await proveLocal(v, current, "https://blabsy.example")).toEqual({
            ok: false,
            code: "WRONG_AUDIENCE",
        });
    });

    it("cannot bind to a token whose platform is not a URL", async () => {
        const current = login(5);
        const { verifier: v } = verifier({ [ALICE]: [current] });
        expect(await proveLocal(v, current, "@platform-ename")).toEqual({
            ok: false,
            code: "NO_PLATFORM",
        });
        expect(await proveLocal(v, current, null)).toEqual({
            ok: false,
            code: "NO_PLATFORM",
        });
    });

    it("reports a missing or unreadable header", async () => {
        const { verifier: v } = verifier({});
        expect(await proveLocal(v, null)).toEqual({
            ok: false,
            code: "MISSING",
        });
        expect(await proveLocal(v, "%%%")).toEqual({
            ok: false,
            code: "MALFORMED",
        });
    });

    it("refuses an older login, a revoked one and one never recorded", async () => {
        const old = login(60);
        const current = login(5);
        const { verifier: v } = verifier({ [ALICE]: [old, current] });
        expect(await proveLocal(v, old)).toEqual({
            ok: false,
            code: "NOT_LATEST",
        });

        const { verifier: revoked } = verifier({
            [ALICE]: [current, revocation(1)],
        });
        expect(await proveLocal(revoked, current)).toEqual({
            ok: false,
            code: "REVOKED",
        });

        const { verifier: empty } = verifier({ [ALICE]: [] });
        expect(await proveLocal(empty, current)).toEqual({
            ok: false,
            code: "NOT_IN_LEDGER",
        });
    });

    it("skips ledger records that do not carry a signed entry", async () => {
        const current = login(5);
        const db = {
            findMetaEnvelopesByOntology: vi.fn(async () => [
                {
                    id: "junk",
                    ontology: AUTH_MANDATE_ONTOLOGY,
                    acl: [],
                    envelopes: [],
                    parsed: { kind: "login" },
                },
                {
                    id: "ok",
                    ontology: AUTH_MANDATE_ONTOLOGY,
                    acl: [],
                    envelopes: [],
                    parsed: current,
                },
            ]),
        };
        const v = new AuthMandateVerifier(db as unknown as LedgerDb, {
            verify,
            now: () => NOW,
        });
        expect(await proveLocal(v, current)).toEqual({ ok: true });
    });

    it("applies the configured maximum age", async () => {
        const weekOld = login(7 * 24 * 60);
        const { verifier: v } = verifier({ [ALICE]: [weekOld] });
        expect(await proveLocal(v, weekOld)).toEqual({ ok: true });
        process.env.EVAULT_AUTH_MANDATE_MAX_AGE_DAYS = "3";
        expect(await proveLocal(v, weekOld)).toEqual({
            ok: false,
            code: "EXPIRED",
        });
    });

    it("caches signature checks but re-reads the ledger every time", async () => {
        const current = login(5);
        const ledger = [current];
        const { verifier: v, db } = verifier({ [ALICE]: ledger });
        await proveLocal(v, current);
        const verifications = verify.mock.calls.length;
        await proveLocal(v, current);
        expect(verify.mock.calls.length).toBe(verifications);
        expect(db.findMetaEnvelopesByOntology).toHaveBeenCalledTimes(2);

        // A newer login lands: the next request sees it at once.
        ledger.push(login(1));
        expect(await proveLocal(v, current)).toEqual({
            ok: false,
            code: "NOT_LATEST",
        });
    });
});

describe("AuthMandateVerifier on another vault", () => {
    const proveRemote = (v: AuthMandateVerifier, mandate: SignedMandate) =>
        v.prove({
            header: encodeMandateHeader(mandate),
            onBehalfOf: ALICE,
            platform: APP,
            vaultEName: "@group-vault",
        });

    it("asks the user's vault instead of reading its own", async () => {
        const current = login(5);
        const remoteCheck = vi.fn<
            Parameters<RemoteCheck>,
            ReturnType<RemoteCheck>
        >(async () => ({ ok: true }));
        const { verifier: v, db } = verifier({}, remoteCheck);
        expect(await proveRemote(v, current)).toEqual({ ok: true });
        expect(remoteCheck).toHaveBeenCalledWith(ALICE, {
            ...current,
            audience: APP,
        });
        expect(db.findMetaEnvelopesByOntology).not.toHaveBeenCalled();
    });

    it("caches the answer for a minute, then asks again", async () => {
        const current = login(5);
        let now = NOW;
        const remoteCheck = vi.fn<
            Parameters<RemoteCheck>,
            ReturnType<RemoteCheck>
        >(async () => ({ ok: true }));
        const { verifier: v } = verifier({}, remoteCheck, () => now);
        await proveRemote(v, current);
        await proveRemote(v, current);
        expect(remoteCheck).toHaveBeenCalledTimes(1);
        now = new Date(NOW.getTime() + 61_000);
        await proveRemote(v, current);
        expect(remoteCheck).toHaveBeenCalledTimes(2);
    });

    it("does not remember an outage", async () => {
        const current = login(5);
        const remoteCheck = vi
            .fn<Parameters<RemoteCheck>, ReturnType<RemoteCheck>>()
            .mockResolvedValueOnce({ ok: false, code: "UNREACHABLE" })
            .mockResolvedValueOnce({ ok: true });
        const { verifier: v } = verifier({}, remoteCheck);
        expect(await proveRemote(v, current)).toEqual({
            ok: false,
            code: "UNREACHABLE",
        });
        expect(await proveRemote(v, current)).toEqual({ ok: true });
    });
});

describe("configuration", () => {
    it("trusts unproven assertions only when explicitly told to", () => {
        expect(trustsUnprovenOnBehalfOf()).toBe(false);
        process.env.EVAULT_TRUST_ON_BEHALF_OF = "1";
        expect(trustsUnprovenOnBehalfOf()).toBe(false);
        process.env.EVAULT_TRUST_ON_BEHALF_OF = "true";
        expect(trustsUnprovenOnBehalfOf()).toBe(true);
    });

    it("falls back to 30 days for a missing or bad maximum age", () => {
        const thirtyDays = 30 * 24 * 60 * 60 * 1000;
        expect(configuredMaxAgeMs()).toBe(thirtyDays);
        process.env.EVAULT_AUTH_MANDATE_MAX_AGE_DAYS = "-1";
        expect(configuredMaxAgeMs()).toBe(thirtyDays);
        process.env.EVAULT_AUTH_MANDATE_MAX_AGE_DAYS = "abc";
        expect(configuredMaxAgeMs()).toBe(thirtyDays);
        process.env.EVAULT_AUTH_MANDATE_MAX_AGE_DAYS = "7";
        expect(configuredMaxAgeMs()).toBe(7 * 24 * 60 * 60 * 1000);
    });
});
