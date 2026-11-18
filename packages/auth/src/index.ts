export { signToken, verifyToken } from "./jwt.js";
export { createAuthMiddleware } from "./middleware.js";
export { createAuthGuard } from "./guard.js";
export { buildAuthOffer } from "./auth-offer.js";
export type { AuthOffer } from "./auth-offer.js";
export { verifyLoginSignature } from "./verify-login.js";
export { verifyLogin, verifyLoginMandate } from "./verify-mandate.js";
export type {
	LoginRequestBody,
	MandateLoginConfig,
	MandateLoginError,
	MandateLoginResult,
	VerifyLoginOptions,
} from "./verify-mandate.js";
export {
	AUTH_MANDATE_HEADER,
	decodeMandateHeader,
	encodeMandateHeader,
} from "@metastate-foundation/delegation";
export type { SignedMandate } from "@metastate-foundation/delegation";
export type {
	AuthUser,
	JwtPayload,
	AuthMiddlewareConfig,
	AuthOfferConfig,
	LoginVerificationConfig,
	LoginVerificationResult,
} from "./types.js";
export {
	clearJwksCache,
	normalizeEName,
	verifyEnameSignature,
} from "./ename-signature.js";
export type {
	EnameKeyType,
	EnameVerificationError,
	VerifyEnameSignatureOptions,
	VerifyEnameSignatureResult,
} from "./ename-signature.js";
export { verifyDelegatedSignature } from "./delegated-signature.js";
export type {
	DelegatedSignatureError,
	VerifyDelegatedSignatureOptions,
	VerifyDelegatedSignatureResult,
} from "./delegated-signature.js";
export {
	buildDelegatedSignRequest,
	buildGrantSignRequest,
} from "./sign-requests.js";
export type {
	DelegatedSignRequestOptions,
	GrantSignRequestOptions,
	SignRequest,
} from "./sign-requests.js";
