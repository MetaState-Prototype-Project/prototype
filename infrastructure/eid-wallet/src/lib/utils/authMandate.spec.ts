import {
    parseMandatePayload,
    parseRevocationPayload,
} from "@metastate-foundation/delegation/src/mandate";
import { isReservedPayload } from "@metastate-foundation/delegation/src/payloads";
import { describe, expect, it } from "vitest";
import {
    authCallbackBody,
    deeplinkLoginUrl,
    isMandateRequested,
    ledgerAcl,
    ledgerRecord,
    planAuthSigning,
    revocationPayload,
} from "./authMandate";

const ENAME = "@e4d1c2b0-5a6f-4c1e-9b1d-3f2a7c8e9d10";
const SESSION = "6f1c2a7e-6a8b-4d3e-9c1f-2b7a8e9d0c11";
const REDIRECT = "https://pictique.example/api/auth";
const NOW = new Date("2026-11-30T12:00:00.000Z");

describe("isMandateRequested", () => {
    it("only accepts the version this wallet signs", () => {
        expect(isMandateRequested("v1")).toBe(true);
        for (const value of [null, undefined, "", "v2", "true", "1"]) {
            expect(isMandateRequested(value)).toBe(false);
        }
    });
});

describe("planAuthSigning with a mandate offer", () => {
    it("signs a mandate bound to the redirect's origin", () => {
        const plan = planAuthSigning({
            session: SESSION,
            redirect: REDIRECT,
            mandateRequested: true,
            ename: ENAME,
            now: NOW,
        });
        expect(plan.bytes).toBe(plan.mandate);
        expect(plan.audience).toBe("https://pictique.example");
        expect(parseMandatePayload(plan.bytes)).toEqual({
            ename: ENAME,
            audience: "https://pictique.example",
            session: SESSION,
            issuedAt: NOW.toISOString(),
        });
    });

    it("refuses to sign without an eName or a usable redirect", () => {
        expect(() =>
            planAuthSigning({
                session: SESSION,
                redirect: REDIRECT,
                mandateRequested: true,
                ename: null,
            }),
        ).toThrow("W3ID");
        expect(() =>
            planAuthSigning({
                session: SESSION,
                redirect: "not a url",
                mandateRequested: true,
                ename: ENAME,
            }),
        ).toThrow("redirect");
    });
});

describe("callback with a mandate", () => {
    it("adds the mandate to the posted body and the deep-link URL", () => {
        const fields = {
            ename: ENAME,
            session: SESSION,
            signature: "sig",
            appVersion: "1.2.3",
            mandate: "w3ds-mandate/v1\n{}",
        };
        expect(authCallbackBody(fields)).toEqual(fields);
        expect(
            deeplinkLoginUrl(REDIRECT, fields).searchParams.get("mandate"),
        ).toBe("w3ds-mandate/v1\n{}");
    });
});

describe("ledger entries", () => {
    it("records a signed login with the fields its payload states", () => {
        const plan = planAuthSigning({
            session: SESSION,
            redirect: REDIRECT,
            mandateRequested: true,
            ename: ENAME,
            now: NOW,
        });
        expect(ledgerRecord({ payload: plan.bytes, signature: "sig" })).toEqual(
            {
                kind: "login",
                ename: ENAME,
                audience: "https://pictique.example",
                payload: plan.bytes,
                signature: "sig",
                issuedAt: NOW.toISOString(),
            },
        );
    });

    it("records a revocation for a platform's origin", () => {
        const payload = revocationPayload(ENAME, REDIRECT, NOW);
        expect(parseRevocationPayload(payload)).toEqual({
            ename: ENAME,
            audience: "https://pictique.example",
            revokedAt: NOW.toISOString(),
        });
        expect(ledgerRecord({ payload, signature: "sig" })).toMatchObject({
            kind: "revocation",
            issuedAt: NOW.toISOString(),
        });
    });

    it("refuses to record anything else", () => {
        expect(() =>
            ledgerRecord({ payload: SESSION, signature: "sig" }),
        ).toThrow();
    });

    it("makes entries readable by the owner and unchangeable by anyone", () => {
        expect(ledgerAcl(ENAME)).toEqual({
            v: 1,
            grants: [{ ename: ENAME, perms: 0x01 }],
            denials: { enames: [], conditions: [] },
            default_perms: 0,
            require: [],
        });
    });
});

/**
 * Platforms whose offers carry no `mandate` flag must receive exactly what
 * they always have. These pin the bytes signed and the wire format.
 */
describe("legacy logins", () => {
    it("legacy: an offer without the flag signs the bare session", () => {
        for (const ename of [ENAME, null, undefined]) {
            const plan = planAuthSigning({
                session: SESSION,
                redirect: REDIRECT,
                mandateRequested: false,
                ename,
            });
            expect(plan).toEqual({ bytes: SESSION });
            expect(isReservedPayload(plan.bytes)).toBe(false);
        }
    });

    it("legacy: an unusable redirect does not affect a legacy login", () => {
        expect(
            planAuthSigning({
                session: SESSION,
                redirect: "not a url",
                mandateRequested: false,
            }),
        ).toEqual({ bytes: SESSION });
    });

    it("legacy: the posted body is exactly ename, session, signature, appVersion", () => {
        const body = authCallbackBody({
            ename: ENAME,
            session: SESSION,
            signature: "sig",
            appVersion: "1.2.3",
        });
        expect(JSON.stringify(body)).toBe(
            JSON.stringify({
                ename: ENAME,
                session: SESSION,
                signature: "sig",
                appVersion: "1.2.3",
            }),
        );
    });

    it("legacy: the deep-link URL is unchanged", () => {
        const url = deeplinkLoginUrl(REDIRECT, {
            ename: ENAME,
            session: SESSION,
            signature: "a+b/c=",
            appVersion: "1.2.3",
        });
        const expected = new URL("/deeplink-login", REDIRECT);
        expected.searchParams.set("ename", ENAME);
        expected.searchParams.set("session", SESSION);
        expected.searchParams.set("signature", "a+b/c=");
        expected.searchParams.set("appVersion", "1.2.3");
        expect(url.toString()).toBe(expected.toString());
        expect(url.searchParams.has("mandate")).toBe(false);
    });
});
