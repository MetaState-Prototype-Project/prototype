import { describe, expect, it } from "vitest";
import { sha256Hex } from "./canonical";
import {
    DEFAULT_MANDATE_MAX_AGE_MS,
    MandateError,
    type SignedMandate,
    buildMandatePayload,
    buildRevocationPayload,
    decodeMandateHeader,
    encodeMandateHeader,
    evaluateMandate,
    mandateAudience,
    parseMandatePayload,
    parseRevocationPayload,
} from "./mandate";
import { AUTH_MANDATE_ONTOLOGY } from "./ontologies";
import { MAX_PAYLOAD_LENGTH, isReservedPayload } from "./payloads";
import { isCoreScope } from "./scopes";

const ALICE = "@alice";
const APP = "https://pictique.example";
const OTHER_APP = "https://blabsy.example";
const NOW = new Date("2026-11-30T12:00:00.000Z");

const at = (minutesBeforeNow: number) =>
    new Date(NOW.getTime() - minutesBeforeNow * 60_000).toISOString();

/** Only `fakeSig` makes signatures `verify` accepts. */
const fakeSig = async (eName: string, payload: string) =>
    `sig:${eName}:${await sha256Hex(payload)}`;
const verify = async (eName: string, payload: string, signature: string) =>
    signature === (await fakeSig(eName, payload));

async function login(
    minutesAgo: number,
    opts: {
        ename?: string;
        audience?: string;
        session?: string;
        signer?: string;
    } = {},
): Promise<SignedMandate> {
    const ename = opts.ename ?? ALICE;
    const payload = buildMandatePayload({
        ename,
        audience: opts.audience ?? APP,
        session: opts.session ?? `session-${minutesAgo}`,
        issuedAt: at(minutesAgo),
    });
    return { payload, signature: await fakeSig(opts.signer ?? ename, payload) };
}

async function revoke(
    minutesAgo: number,
    opts: { audience?: string; signer?: string } = {},
): Promise<SignedMandate> {
    const payload = buildRevocationPayload({
        ename: ALICE,
        audience: opts.audience ?? APP,
        revokedAt: at(minutesAgo),
    });
    return { payload, signature: await fakeSig(opts.signer ?? ALICE, payload) };
}

const evaluate = (
    mandate: SignedMandate,
    ledger: SignedMandate[],
    extra: Partial<Parameters<typeof evaluateMandate>[0]> = {},
) =>
    evaluateMandate({
        mandate,
        expect: { ename: ALICE, audience: APP },
        ledger,
        verify,
        now: NOW,
        ...extra,
    });

describe("mandate payloads", () => {
    const fields = {
        ename: ALICE,
        audience: APP,
        session: "s1",
        issuedAt: "2026-11-30T12:00:00.000Z",
    };

    it("round-trips and sits in the reserved space", () => {
        const payload = buildMandatePayload(fields);
        expect(payload.startsWith("w3ds-mandate/v1\n")).toBe(true);
        expect(isReservedPayload(payload)).toBe(true);
        expect(parseMandatePayload(payload)).toEqual(fields);
    });

    it("is the same whatever order the fields come in", () => {
        const reversed = Object.fromEntries(Object.entries(fields).reverse());
        expect(buildMandatePayload(reversed as typeof fields)).toBe(
            buildMandatePayload(fields),
        );
    });

    it("refuses anything that is not a bare origin as the audience", () => {
        for (const audience of [
            "https://pictique.example/api/auth",
            "https://pictique.example/",
            "pictique",
            "ftp://pictique.example",
            "",
        ]) {
            expect(() => buildMandatePayload({ ...fields, audience })).toThrow(
                MandateError,
            );
        }
    });

    it("refuses bad enames, sessions and timestamps", () => {
        expect(() =>
            buildMandatePayload({ ...fields, ename: "alice" }),
        ).toThrow();
        expect(() => buildMandatePayload({ ...fields, session: "" })).toThrow();
        expect(() =>
            buildMandatePayload({ ...fields, issuedAt: "2026-11-30" }),
        ).toThrow();
        expect(() =>
            buildMandatePayload({ ...fields, issuedAt: "yesterday" }),
        ).toThrow();
    });

    it("refuses payloads over the signable length", () => {
        expect(() =>
            buildMandatePayload({
                ...fields,
                session: "x".repeat(MAX_PAYLOAD_LENGTH),
            }),
        ).toThrow(MandateError);
    });

    it("only parses the exact canonical encoding", () => {
        const payload = buildMandatePayload(fields);
        const body = JSON.parse(payload.slice("w3ds-mandate/v1\n".length));
        const spaced = `w3ds-mandate/v1\n${JSON.stringify(body, null, 1)}`;
        expect(parseMandatePayload(spaced)).toBeNull();
        expect(
            parseMandatePayload(
                `w3ds-mandate/v1\n${JSON.stringify({ ...body, extra: "x" })}`,
            ),
        ).toBeNull();
        expect(parseMandatePayload("w3ds-mandate/v1\nnot json")).toBeNull();
        expect(parseMandatePayload("some-uuid")).toBeNull();
        expect(parseMandatePayload(undefined)).toBeNull();
    });

    it("keeps logins and revocations apart", () => {
        const revocation = buildRevocationPayload({
            ename: ALICE,
            audience: APP,
            revokedAt: fields.issuedAt,
        });
        expect(isReservedPayload(revocation)).toBe(true);
        expect(parseRevocationPayload(revocation)).toEqual({
            ename: ALICE,
            audience: APP,
            revokedAt: fields.issuedAt,
        });
        expect(parseMandatePayload(revocation)).toBeNull();
        expect(parseRevocationPayload(buildMandatePayload(fields))).toBeNull();
    });

    it("derives the audience from any platform URL", () => {
        expect(mandateAudience("https://pictique.example/api/auth?x=1")).toBe(
            APP,
        );
        expect(mandateAudience("http://localhost:4444")).toBe(
            "http://localhost:4444",
        );
        expect(mandateAudience("pictique")).toBeNull();
        expect(mandateAudience("javascript:alert(1)")).toBeNull();
        expect(mandateAudience(undefined)).toBeNull();
    });

    it("makes the ledger a core ontology that can never be delegated", () => {
        expect(isCoreScope(`ontology:${AUTH_MANDATE_ONTOLOGY}`)).toBe(true);
    });
});

describe("evaluateMandate", () => {
    it("accepts the latest login that is in the ledger", async () => {
        const current = await login(10);
        const result = await evaluate(current, [await login(60), current]);
        expect(result).toEqual({
            ok: true,
            mandate: parseMandatePayload(current.payload),
        });
    });

    it("refuses a malformed mandate", async () => {
        const current = await login(10);
        expect(
            await evaluate({ payload: "uuid", signature: "x" }, [current]),
        ).toEqual({
            ok: false,
            code: "MALFORMED",
        });
        expect(
            await evaluate({ payload: current.payload } as SignedMandate, [
                current,
            ]),
        ).toEqual({ ok: false, code: "MALFORMED" });
    });

    it("refuses a mandate for another user", async () => {
        const bob = await login(10, { ename: "@bob" });
        expect(await evaluate(bob, [bob])).toEqual({
            ok: false,
            code: "WRONG_ENAME",
        });
    });

    it("refuses a mandate given to another platform", async () => {
        const elsewhere = await login(10, { audience: OTHER_APP });
        expect(await evaluate(elsewhere, [elsewhere])).toEqual({
            ok: false,
            code: "WRONG_AUDIENCE",
        });
    });

    it("compares the expected audience by origin", async () => {
        const current = await login(10);
        const result = await evaluate(current, [current], {
            expect: { ename: ALICE, audience: `${APP}/some/path` },
        });
        expect(result.ok).toBe(true);
    });

    it("refuses a mandate dated in the future beyond the skew", async () => {
        const future = await login(-10);
        expect(await evaluate(future, [future])).toEqual({
            ok: false,
            code: "FUTURE",
        });
        const slightlyAhead = await login(-1);
        expect((await evaluate(slightlyAhead, [slightlyAhead])).ok).toBe(true);
    });

    it("refuses a mandate past its maximum age", async () => {
        const old = await login(DEFAULT_MANDATE_MAX_AGE_MS / 60_000 + 1);
        expect(await evaluate(old, [old])).toEqual({
            ok: false,
            code: "EXPIRED",
        });
        const recent = await login(30);
        expect(
            await evaluate(recent, [recent], { maxAgeMs: 10 * 60_000 }),
        ).toEqual({
            ok: false,
            code: "EXPIRED",
        });
    });

    it("refuses a mandate the user did not sign", async () => {
        const forged = await login(10, { signer: "@mallory" });
        expect(await evaluate(forged, [forged])).toEqual({
            ok: false,
            code: "BAD_SIGNATURE",
        });
    });

    it("refuses an older login once a newer one exists", async () => {
        const old = await login(60);
        expect(await evaluate(old, [old, await login(10)])).toEqual({
            ok: false,
            code: "NOT_LATEST",
        });
    });

    it("ignores newer logins on other platforms or by other users", async () => {
        const current = await login(60);
        const result = await evaluate(current, [
            current,
            await login(10, { audience: OTHER_APP }),
            await login(5, { ename: "@bob" }),
        ]);
        expect(result.ok).toBe(true);
    });

    it("ignores forged ledger entries", async () => {
        const current = await login(60);
        const forgedNewer = await login(10, { signer: "@mallory" });
        const forgedRevocation = await revoke(5, { signer: "@mallory" });
        const result = await evaluate(current, [
            current,
            forgedNewer,
            forgedRevocation,
        ]);
        expect(result.ok).toBe(true);
    });

    it("does not let a replayed old entry win over the latest", async () => {
        const old = await login(60);
        const latest = await login(10);
        // The old entry written again after the latest: storage order is irrelevant.
        expect(await evaluate(old, [old, latest, old])).toEqual({
            ok: false,
            code: "NOT_LATEST",
        });
        expect((await evaluate(latest, [old, latest, old])).ok).toBe(true);
    });

    it("ignores ledger logins dated past the clock", async () => {
        const current = await login(10);
        const result = await evaluate(current, [current, await login(-60)]);
        expect(result.ok).toBe(true);
    });

    it("refuses a mandate the ledger does not hold", async () => {
        const current = await login(10);
        expect(await evaluate(current, [])).toEqual({
            ok: false,
            code: "NOT_IN_LEDGER",
        });
        expect(await evaluate(current, [await login(60)])).toEqual({
            ok: false,
            code: "NOT_IN_LEDGER",
        });
    });

    it("refuses a mandate revoked at or after it was issued", async () => {
        const current = await login(10);
        expect(await evaluate(current, [current, await revoke(5)])).toEqual({
            ok: false,
            code: "REVOKED",
        });
        expect(await evaluate(current, [current, await revoke(10)])).toEqual({
            ok: false,
            code: "REVOKED",
        });
    });

    it("lets a login made after a revocation through", async () => {
        const current = await login(5);
        const result = await evaluate(current, [
            await login(60),
            await revoke(30),
            current,
        ]);
        expect(result.ok).toBe(true);
    });

    it("only applies a revocation to its own platform", async () => {
        const current = await login(10);
        const result = await evaluate(current, [
            current,
            await revoke(5, { audience: OTHER_APP }),
        ]);
        expect(result.ok).toBe(true);
    });
});

describe("mandate header", () => {
    it("round-trips a signed mandate, including non-ASCII", async () => {
        const signed = await login(1, { session: "sessão-✓" });
        const header = encodeMandateHeader(signed);
        expect(header).toMatch(/^[A-Za-z0-9_-]+$/);
        expect(decodeMandateHeader(header)).toEqual(signed);
    });

    it("matches the vector web3-adapter encodes independently", () => {
        // infrastructure/web3-adapter/src/__tests__/mandate-headers.test.ts
        // pins the same string; change both together or neither.
        expect(
            encodeMandateHeader({
                payload:
                    'w3ds-mandate/v1\n{"audience":"https://pictique.example","ename":"@alice","issuedAt":"2026-11-30T12:00:00.000Z","session":"sessão"}',
                signature: "MEUCIQ+/==",
            }),
        ).toBe(
            "eyJwYXlsb2FkIjoidzNkcy1tYW5kYXRlL3YxXG57XCJhdWRpZW5jZVwiOlwiaHR0cHM6Ly9waWN0aXF1ZS5leGFtcGxlXCIsXCJlbmFtZVwiOlwiQGFsaWNlXCIsXCJpc3N1ZWRBdFwiOlwiMjAyNi0xMS0zMFQxMjowMDowMC4wMDBaXCIsXCJzZXNzaW9uXCI6XCJzZXNzw6NvXCJ9Iiwic2lnbmF0dXJlIjoiTUVVQ0lRKy89PSJ9",
        );
    });

    it("rejects anything that is not an encoded mandate", () => {
        expect(decodeMandateHeader(undefined)).toBeNull();
        expect(decodeMandateHeader("")).toBeNull();
        expect(decodeMandateHeader("not base64!")).toBeNull();
        expect(decodeMandateHeader(btoa("not json"))).toBeNull();
        expect(
            decodeMandateHeader(
                encodeMandateHeader({ payload: "x", signature: "" }),
            ),
        ).toBeNull();
        expect(decodeMandateHeader("a".repeat(9000))).toBeNull();
    });
});
