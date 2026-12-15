import { afterEach, describe, expect, it, vi } from "vitest";

/** Captures how each GraphQL client is built and what each request sends. */
const graphql = vi.hoisted(() => ({
	constructed: [] as { endpoint: string; options: unknown }[],
	requests: [] as unknown[][],
}));

vi.mock("graphql-request", () => ({
	GraphQLClient: class {
		constructor(endpoint: string, options: unknown) {
			graphql.constructed.push({ endpoint, options });
		}
		async request(...args: unknown[]) {
			graphql.requests.push(args);
			return {
				storeMetaEnvelope: { metaEnvelope: { id: "meta-1" } },
				updateMetaEnvelopeById: { metaEnvelope: { id: "meta-1" } },
			};
		}
	},
	gql: (s: TemplateStringsArray) => s.join(""),
}));

import {
	type AuthMandate,
	EVaultClient,
	encodeMandateHeader,
} from "../evault/evault";

const OWNER = "@alice";
const MANDATE: AuthMandate = {
	payload:
		'w3ds-mandate/v1\n{"audience":"https://pictique.example","ename":"@alice","issuedAt":"2026-11-30T12:00:00.000Z","session":"sessão"}',
	signature: "MEUCIQ+/==",
};

/** The private lookups the tests answer without the network. */
type Lookups = {
	resolveEndpoint: (w3id: string) => Promise<string>;
	ensurePlatformToken: () => Promise<string>;
};

/** A client whose endpoint and token are resolved without the network. */
function client(
	provider?: (ename: string) => Promise<AuthMandate | undefined>,
) {
	const c = new EVaultClient(
		"http://registry.test",
		"https://pictique.example",
		provider,
	);
	vi.spyOn(c as unknown as Lookups, "resolveEndpoint").mockResolvedValue(
		"http://evault.test/graphql",
	);
	vi.spyOn(c as unknown as Lookups, "ensurePlatformToken").mockResolvedValue(
		"platform-token",
	);
	return c;
}

const envelope = {
	id: null,
	w3id: OWNER,
	schemaId: "schema-1",
	data: { text: "hi" },
};

afterEach(() => {
	graphql.constructed.length = 0;
	graphql.requests.length = 0;
	vi.restoreAllMocks();
});

describe("mandate headers", () => {
	it("encodes the header exactly as @metastate-foundation/delegation does", () => {
		// The same vector is produced by encodeMandateHeader in the delegation
		// package; the eVault decodes with that package.
		expect(encodeMandateHeader(MANDATE)).toBe(
			"eyJwYXlsb2FkIjoidzNkcy1tYW5kYXRlL3YxXG57XCJhdWRpZW5jZVwiOlwiaHR0cHM6Ly9waWN0aXF1ZS5leGFtcGxlXCIsXCJlbmFtZVwiOlwiQGFsaWNlXCIsXCJpc3N1ZWRBdFwiOlwiMjAyNi0xMS0zMFQxMjowMDowMC4wMDBaXCIsXCJzZXNzaW9uXCI6XCJzZXNzw6NvXCJ9Iiwic2lnbmF0dXJlIjoiTUVVQ0lRKy89PSJ9",
		);
	});

	it("sends the user's mandate with writes made on their behalf", async () => {
		const provider = vi.fn(async () => MANDATE);
		const c = client(provider);
		await c.storeMetaEnvelope(envelope, { onBehalfOf: OWNER });
		await c.updateMetaEnvelopeById("meta-1", envelope, { onBehalfOf: OWNER });
		await c.storeReference(`${OWNER}/meta-1`, "@bob", { onBehalfOf: OWNER });

		const expected = {
			"X-ON-BEHALF-OF": OWNER,
			"X-AUTH-MANDATE": encodeMandateHeader(MANDATE),
		};
		expect(graphql.requests).toHaveLength(3);
		for (const args of graphql.requests) {
			expect(args[2]).toEqual(expected);
		}
		expect(provider).toHaveBeenCalledWith(OWNER);
	});

	it("claims nothing when there is no mandate for the user", async () => {
		const c = client(async () => undefined);
		await c.storeMetaEnvelope(envelope, { onBehalfOf: OWNER });
		expect(graphql.requests[0]).toHaveLength(2);
	});

	it("still writes, as the platform, when the mandate lookup fails", async () => {
		const c = client(async () => {
			throw new Error("db down");
		});
		await expect(
			c.storeMetaEnvelope(envelope, { onBehalfOf: OWNER }),
		).resolves.toBe("meta-1");
		expect(graphql.requests[0]).toHaveLength(2);
	});
});

/** Platforms that never configure a mandate provider must see no change. */
describe("legacy requests", () => {
	it("legacy: a client without a provider sends exactly authorization and X-ENAME", async () => {
		const c = client();
		await c.storeMetaEnvelope(envelope);
		expect(graphql.constructed).toEqual([
			{
				endpoint: "http://evault.test/graphql",
				options: {
					headers: { authorization: "Bearer platform-token", "X-ENAME": OWNER },
				},
			},
		]);
	});

	it("legacy: requests carry no per-request headers, even if a user is named", async () => {
		const c = client();
		await c.storeMetaEnvelope(envelope);
		await c.storeMetaEnvelope(envelope, { onBehalfOf: OWNER });
		await c.updateMetaEnvelopeById("meta-1", envelope);
		await c.storeReference(`${OWNER}/meta-1`, "@bob");
		expect(graphql.requests).toHaveLength(4);
		for (const args of graphql.requests) {
			expect(args).toHaveLength(2);
		}
		expect(graphql.requests[0][1]).toEqual({
			input: { ontology: "schema-1", payload: { text: "hi" }, acl: ["*"] },
		});
	});
});
