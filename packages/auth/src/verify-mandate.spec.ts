import {
	buildMandatePayload,
	decodeMandateHeader,
	encodeMandateHeader,
} from "@metastate-foundation/delegation";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { buildAuthOffer } from "./auth-offer.js";
import { verifyLoginSignature } from "./verify-login.js";
import { verifyLogin, verifyLoginMandate } from "./verify-mandate.js";

/**
 * The Registry and eVault lookups are replaced by a key table, but the
 * signatures are real P-256 signatures checked with WebCrypto, made the way a
 * software-key wallet makes them.
 */
const keys = vi.hoisted(() => new Map<string, CryptoKey>());

vi.mock("signature-validator", () => ({
	verifySignature: vi.fn(
		async (opts: { eName: string; signature: string; payload: string }) => {
			const key = keys.get(opts.eName);
			if (!key) return { valid: false, error: "No key binding certificates" };
			const ok = await crypto.subtle.verify(
				{ name: "ECDSA", hash: "SHA-256" },
				key,
				Buffer.from(opts.signature, "base64"),
				new TextEncoder().encode(opts.payload),
			);
			return ok
				? { valid: true, publicKey: "zpublic" }
				: { valid: false, error: "Signature verification failed" };
		},
	),
}));

const ALICE = "@alice";
const BASE = "https://pictique.example";
const REGISTRY = "http://registry.test";
const NOW = new Date("2026-11-30T12:00:00.000Z");

let signAsAlice: (payload: string) => Promise<string>;

beforeAll(async () => {
	const pair = await crypto.subtle.generateKey(
		{ name: "ECDSA", namedCurve: "P-256" },
		false,
		["sign", "verify"],
	);
	keys.set(ALICE, pair.publicKey);
	signAsAlice = async (payload) =>
		Buffer.from(
			await crypto.subtle.sign(
				{ name: "ECDSA", hash: "SHA-256" },
				pair.privateKey,
				new TextEncoder().encode(payload),
			),
		).toString("base64");
});

function mandateFor(
	session: string,
	overrides: Partial<{ ename: string; audience: string; issuedAt: string }> = {},
) {
	return buildMandatePayload({
		ename: overrides.ename ?? ALICE,
		audience: overrides.audience ?? BASE,
		session,
		issuedAt: overrides.issuedAt ?? NOW.toISOString(),
	});
}

const minutesFromNow = (m: number) =>
	new Date(NOW.getTime() + m * 60_000).toISOString();

describe("verifyLoginMandate", () => {
	it("accepts a fresh mandate and hands back what to keep", async () => {
		const mandate = mandateFor("s1");
		const signature = await signAsAlice(mandate);
		const result = await verifyLoginMandate({
			eName: ALICE,
			session: "s1",
			mandate,
			signature,
			expectedAudience: `${BASE}/api/auth`,
			registryBaseUrl: REGISTRY,
			now: NOW,
		});
		expect(result).toEqual({
			valid: true,
			publicKey: "zpublic",
			mandate: { payload: mandate, signature },
		});
	});

	const cases: [string, () => string, Record<string, unknown>, string][] = [
		["a mandate for another session", () => mandateFor("other"), {}, "wrong_session"],
		[
			"a mandate naming someone else",
			() => mandateFor("s1", { ename: "@bob" }),
			{},
			"wrong_ename",
		],
		[
			"a mandate for another platform",
			() => mandateFor("s1", { audience: "https://blabsy.example" }),
			{},
			"wrong_audience",
		],
		[
			"a stale mandate",
			() => mandateFor("s1", { issuedAt: minutesFromNow(-10) }),
			{},
			"stale_mandate",
		],
		[
			"a mandate dated in the future",
			() => mandateFor("s1", { issuedAt: minutesFromNow(10) }),
			{},
			"future_mandate",
		],
		["a bare session", () => "s1", {}, "malformed_mandate"],
	];

	for (const [name, build, extra, error] of cases) {
		it(`refuses ${name}`, async () => {
			const mandate = build();
			const result = await verifyLoginMandate({
				eName: ALICE,
				session: "s1",
				mandate,
				signature: await signAsAlice(mandate),
				expectedAudience: BASE,
				registryBaseUrl: REGISTRY,
				now: NOW,
				...extra,
			});
			expect(result).toEqual({ valid: false, error });
		});
	}

	it("refuses a mandate signed by another key", async () => {
		const mandate = mandateFor("s1");
		const result = await verifyLoginMandate({
			eName: ALICE,
			session: "s1",
			mandate,
			signature: await signAsAlice(mandateFor("s2")),
			expectedAudience: BASE,
			registryBaseUrl: REGISTRY,
			now: NOW,
		});
		expect(result).toMatchObject({ valid: false, error: "Signature verification failed" });
		expect(result.mandate).toBeUndefined();
	});
});

describe("verifyLogin", () => {
	const options = { registryBaseUrl: REGISTRY, expectedAudience: BASE, now: NOW };

	it("takes the mandate path when the wallet sent a mandate", async () => {
		const mandate = mandateFor("s1");
		const signature = await signAsAlice(mandate);
		const result = await verifyLogin(
			{ ename: ALICE, session: "s1", signature, mandate },
			options,
		);
		expect(result.valid).toBe(true);
		expect(result.mandate).toEqual({ payload: mandate, signature });
	});

	it("does not accept a session signature dressed up with a mandate", async () => {
		const result = await verifyLogin(
			{
				ename: ALICE,
				session: "s1",
				signature: await signAsAlice("s1"),
				mandate: mandateFor("s1"),
			},
			options,
		);
		expect(result.valid).toBe(false);
	});

	it("refuses a mandate that is not a string", async () => {
		const result = await verifyLogin(
			{ ename: ALICE, session: "s1", signature: "x", mandate: { payload: "x" } },
			options,
		);
		expect(result).toEqual({ valid: false, error: "malformed_mandate" });
	});

	it("re-exports a header codec that round-trips a verified mandate", async () => {
		const mandate = mandateFor("s1");
		const signed = { payload: mandate, signature: await signAsAlice(mandate) };
		expect(decodeMandateHeader(encodeMandateHeader(signed))).toEqual(signed);
	});
});

/**
 * Platforms that never opted into mandates, and wallets that predate them,
 * must keep working exactly as before. Nothing here may be loosened to make a
 * mandate test pass.
 */
describe("legacy logins", () => {
	it("legacy: an offer without mandate keeps its exact format", () => {
		const { uri, session } = buildAuthOffer({ baseUrl: BASE, platform: "pictique" });
		expect(uri).toBe(
			`w3ds://auth?redirect=${BASE}/api/auth&session=${session}&platform=pictique`,
		);
		expect(
			buildAuthOffer({ baseUrl: BASE, platform: "pictique", mandate: false }).uri,
		).not.toContain("mandate");
	});

	it("legacy: an offer with mandate only appends the flag", () => {
		const { uri, session } = buildAuthOffer({
			baseUrl: BASE,
			platform: "pictique",
			mandate: true,
		});
		expect(uri).toBe(
			`w3ds://auth?redirect=${BASE}/api/auth&session=${session}&platform=pictique&mandate=v1`,
		);
	});

	it("legacy: a wallet signing the bare session still logs in", async () => {
		const result = await verifyLoginSignature({
			eName: ALICE,
			session: "6f1c2a7e-6a8b-4d3e-9c1f-2b7a8e9d0c11",
			signature: await signAsAlice("6f1c2a7e-6a8b-4d3e-9c1f-2b7a8e9d0c11"),
			registryBaseUrl: REGISTRY,
		});
		expect(result).toEqual({ valid: true, error: undefined, publicKey: "zpublic" });
	});

	it("legacy: a platform on verifyLogin still accepts a wallet without mandates", async () => {
		const session = "6f1c2a7e-6a8b-4d3e-9c1f-2b7a8e9d0c11";
		const body = { ename: ALICE, session, signature: await signAsAlice(session) };
		const result = await verifyLogin(body, {
			registryBaseUrl: REGISTRY,
			expectedAudience: BASE,
		});
		expect(result.valid).toBe(true);
		expect(result.mandate).toBeUndefined();
		const withNull = await verifyLogin({ ...body, mandate: null }, {
			registryBaseUrl: REGISTRY,
			expectedAudience: BASE,
		});
		expect(withNull.valid).toBe(true);
	});

	it("legacy: a wrong session signature is still refused", async () => {
		const result = await verifyLoginSignature({
			eName: ALICE,
			session: "s1",
			signature: await signAsAlice("s2"),
			registryBaseUrl: REGISTRY,
		});
		expect(result.valid).toBe(false);
	});

	it("legacy: a mandate can never be replayed as a bare-session login", async () => {
		const mandate = mandateFor("s1");
		const result = await verifyLoginSignature({
			eName: ALICE,
			session: mandate,
			signature: await signAsAlice(mandate),
			registryBaseUrl: REGISTRY,
		});
		expect(result).toEqual({ valid: false, error: "reserved_payload" });
	});
});
