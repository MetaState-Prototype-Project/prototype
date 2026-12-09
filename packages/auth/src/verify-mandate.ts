import {
	MAX_CLOCK_SKEW_MS,
	mandateAudience,
	parseMandatePayload,
	type SignedMandate,
} from "@metastate-foundation/delegation";
import { verifySignature } from "signature-validator";
import type { LoginVerificationResult } from "./types.js";
import { verifyLoginSignature } from "./verify-login.js";

export type MandateLoginError =
	| "malformed_mandate"
	| "wrong_session"
	| "wrong_ename"
	| "wrong_audience"
	| "stale_mandate"
	| "future_mandate";

export interface MandateLoginConfig {
	eName: string;
	/** The session the platform issued in its offer. */
	session: string;
	/** The signed `w3ds-mandate/v1` string the wallet posted. */
	mandate: string;
	signature: string;
	/** Any URL of this platform; compared by origin with the mandate's audience. */
	expectedAudience: string;
	registryBaseUrl: string;
	now?: Date;
}

export interface MandateLoginResult extends LoginVerificationResult {
	/** The mandate to keep and present when acting for the user. */
	mandate?: SignedMandate;
}

/**
 * Verifies a login made with a mandate: the wallet signed a structured
 * payload naming the user, this platform's origin, the session and the time,
 * instead of the bare session. A valid result carries the signed mandate,
 * which the platform stores (replacing any older one for the user) and sends
 * as `X-AUTH-MANDATE` whenever it acts for the user.
 */
export async function verifyLoginMandate(
	config: MandateLoginConfig,
): Promise<MandateLoginResult> {
	const fields = parseMandatePayload(config.mandate);
	if (!fields) return { valid: false, error: "malformed_mandate" };
	if (fields.session !== config.session) {
		return { valid: false, error: "wrong_session" };
	}
	if (fields.ename !== config.eName) {
		return { valid: false, error: "wrong_ename" };
	}
	if (fields.audience !== mandateAudience(config.expectedAudience)) {
		return { valid: false, error: "wrong_audience" };
	}
	// The wallet signs right before posting, so the mandate must be fresh.
	const now = (config.now ?? new Date()).getTime();
	const issuedAt = Date.parse(fields.issuedAt);
	if (issuedAt > now + MAX_CLOCK_SKEW_MS) {
		return { valid: false, error: "future_mandate" };
	}
	if (now - issuedAt > MAX_CLOCK_SKEW_MS) {
		return { valid: false, error: "stale_mandate" };
	}

	const result = await verifySignature({
		eName: config.eName,
		signature: config.signature,
		payload: config.mandate,
		registryBaseUrl: config.registryBaseUrl,
	});
	if (!result.valid) {
		return { valid: false, error: result.error, publicKey: result.publicKey };
	}
	return {
		valid: true,
		publicKey: result.publicKey,
		mandate: { payload: config.mandate, signature: config.signature },
	};
}

/** What a wallet posts to a platform's login callback. */
export interface LoginRequestBody {
	ename: string;
	session: string;
	signature: string;
	/** Present only from wallets that answered a `mandate=v1` offer. */
	mandate?: unknown;
}

export interface VerifyLoginOptions {
	registryBaseUrl: string;
	/** Any URL of this platform, typically its public base URL. */
	expectedAudience: string;
	now?: Date;
}

/**
 * The single login check for a platform that offers mandates. A wallet that
 * signed a mandate is held to it; a wallet that predates mandates, or a
 * platform offer without `mandate=v1`, gets the unchanged legacy check and no
 * mandate in the result.
 */
export async function verifyLogin(
	body: LoginRequestBody,
	options: VerifyLoginOptions,
): Promise<MandateLoginResult> {
	if (body.mandate === undefined || body.mandate === null) {
		return verifyLoginSignature({
			eName: body.ename,
			signature: body.signature,
			session: body.session,
			registryBaseUrl: options.registryBaseUrl,
		});
	}
	if (typeof body.mandate !== "string") {
		return { valid: false, error: "malformed_mandate" };
	}
	return verifyLoginMandate({
		eName: body.ename,
		session: body.session,
		mandate: body.mandate,
		signature: body.signature,
		expectedAudience: options.expectedAudience,
		registryBaseUrl: options.registryBaseUrl,
		now: options.now,
	});
}
