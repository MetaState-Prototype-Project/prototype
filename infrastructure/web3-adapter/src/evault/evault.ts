import { GraphQLClient } from "graphql-request";
import { v4 } from "uuid";

export interface MetaEnvelope {
	id?: string | null;
	schemaId: string;
	// biome-ignore lint/suspicious/noExplicitAny: <explanation>
	data: Record<string, any>;
	w3id: string;
}

/**
 * A user's latest login on this platform, signed by their wallet (a
 * `w3ds-mandate/v1` payload). The platform keeps it from the login and
 * presents it whenever it writes for that user.
 */
export interface AuthMandate {
	payload: string;
	signature: string;
}

/** Looks up the stored mandate for a user, or nothing when there is none. */
export type MandateProvider = (
	ename: string,
) => Promise<AuthMandate | null | undefined>;

/** Who a write is made for, when the platform acts on a user's behalf. */
export interface ActingFor {
	onBehalfOf?: string;
}

/**
 * The `X-AUTH-MANDATE` value: base64url of `{payload, signature}`, the same
 * encoding as `encodeMandateHeader` in @metastate-foundation/delegation.
 */
export function encodeMandateHeader(mandate: AuthMandate): string {
	return Buffer.from(
		JSON.stringify({ payload: mandate.payload, signature: mandate.signature }),
		"utf8",
	).toString("base64url");
}

// Configuration constants
const CONFIG = {
	REQUEST_TIMEOUT: 5000, // 5 seconds
	CONNECTION_TIMEOUT: 5000, // 5 seconds
	TOKEN_REFRESH_THRESHOLD: 5 * 60 * 1000, // 5 minutes before expiry
	MAX_RETRIES: process.env.CI || process.env.VITEST ? 1 : 3, // Reduce retries in CI/test environments
	RETRY_DELAY: process.env.CI || process.env.VITEST ? 50 : 1000, // Reduced delay for tests
	CONNECTION_POOL_SIZE: 10,
	HEALTH_CHECK_TIMEOUT: 2000, // 2 seconds for health check
	MAX_HEALTH_CHECK_FAILURES: 1, // Max consecutive failures before re-resolution (much more aggressive!)
	GRAPHQL_TIMEOUT: 5000, // 5 seconds for GraphQL requests before considering endpoint unhealthy
} as const;

const STORE_META_ENVELOPE = `
  mutation StoreMetaEnvelope($input: MetaEnvelopeInput!) {
    storeMetaEnvelope(input: $input) {
      metaEnvelope {
        id
        ontology
        parsed
      }
    }
  }
`;

const FETCH_META_ENVELOPE = `
  query FetchMetaEnvelope($id: String!) {
    getMetaEnvelopeById(id: $id) {
      id
      ontology
      parsed
    }
  }
`;

const UPDATE_META_ENVELOPE = `
  mutation UpdateMetaEnvelopeById($id: String!, $input: MetaEnvelopeInput!) {
    updateMetaEnvelopeById(id: $id, input: $input) {
      metaEnvelope {
        id
        ontology
        parsed
      }
      envelopes {
        id
        ontology
        value
        valueType
      }
    }
  }
`;

const UPLOAD_FILE = `
  mutation UploadFile($input: UploadFileInput!) {
    uploadFile(input: $input) {
      uri
      metaEnvelopeId
      publicUrl
      errors {
        field
        message
        code
      }
    }
  }
`;

export interface UploadFileInput {
	filename: string;
	contentType: string;
	/** Base64-encoded file content (raw base64 or a data: URI). */
	content: string;
	acl?: string[];
}

export interface UploadFileResult {
	uri: string;
	metaEnvelopeId: string;
	publicUrl: string;
}

interface UploadFileResponse {
	uploadFile: {
		uri: string | null;
		metaEnvelopeId: string | null;
		publicUrl: string | null;
		errors?: Array<{
			field?: string | null;
			message: string;
			code?: string | null;
		}> | null;
	};
}

interface MetaEnvelopeResponse {
	getMetaEnvelopeById: {
		id: string;
		ontology: string;
		parsed: Record<string, unknown> | null;
	};
}

interface StoreMetaEnvelopeResponse {
	storeMetaEnvelope: {
		metaEnvelope: {
			id: string;
			ontology: string;
			envelopes: Array<{
				id: string;
				ontology: string;
				// biome-ignore lint/suspicious/noExplicitAny: <explanation>
				value: any;
				valueType: string;
			}>;
			// biome-ignore lint/suspicious/noExplicitAny: <explanation>
			parsed: any;
		};
		envelopes: Array<{
			id: string;
			ontology: string;
			// biome-ignore lint/suspicious/noExplicitAny: <explanation>
			value: any;
			valueType: string;
		}>;
	};
	updateMetaEnvelopeById: {
		metaEnvelope: {
			id: string;
			ontology: string;
			envelopes: Array<{
				id: string;
				ontology: string;
				// biome-ignore lint/suspicious/noExplicitAny: <explanation>
				value: any;
				valueType: string;
			}>;
			// biome-ignore lint/suspicious/noExplicitAny: <explanation>
			parsed: any;
		};
		envelopes: Array<{
			id: string;
			ontology: string;
			// biome-ignore lint/suspicious/noExplicitAny: <explanation>
			value: any;
			valueType: string;
		}>;
	};
}

interface PlatformTokenResponse {
	token: string;
	expiresAt?: number; // Unix timestamp when token expires
}

interface TokenInfo {
	token: string;
	expiresAt: number;
	obtainedAt: number;
}

export class EVaultClient {
	private clients: Map<string, GraphQLClient> = new Map();
	private endpoints: Map<string, string> = new Map();
	private tokenInfo: TokenInfo | null = null;
	private isDisposed = false;

	// Health check tracking
	private healthCheckFailures: Map<string, number> = new Map();
	private lastHealthCheck: Map<string, number> = new Map();

	/**
	 * @param mandateProvider - Optional. With it, writes made for a user carry
	 *   `X-ON-BEHALF-OF` and the user's mandate; without it, requests are sent
	 *   exactly as before.
	 */
	constructor(
		private registryUrl: string,
		private platform: string,
		private mandateProvider?: MandateProvider,
	) {}

	/**
	 * Headers that let the eVault treat a write as the user's own. Sent only
	 * when a mandate exists: an unbacked `X-ON-BEHALF-OF` would be ignored by
	 * the eVault anyway, so nothing is claimed without one.
	 */
	private async actingHeaders(
		acting?: ActingFor,
	): Promise<Record<string, string> | undefined> {
		const onBehalfOf = acting?.onBehalfOf;
		if (!onBehalfOf || !this.mandateProvider) return undefined;
		let mandate: AuthMandate | null | undefined;
		try {
			mandate = await this.mandateProvider(onBehalfOf);
		} catch (error) {
			if (!process.env.CI && !process.env.VITEST) {
				console.error("Failed to look up auth mandate:", error);
			}
			return undefined;
		}
		if (!mandate?.payload || !mandate.signature) return undefined;
		return {
			"X-ON-BEHALF-OF": onBehalfOf,
			"X-AUTH-MANDATE": encodeMandateHeader(mandate),
		};
	}

	/** Sends a request, adding per-request headers only when there are any. */
	private send<T>(
		client: GraphQLClient,
		document: string,
		variables: Record<string, unknown>,
		headers: Record<string, string> | undefined,
	): Promise<T> {
		return headers
			? client.request<T>(document, variables, headers)
			: client.request<T>(document, variables);
	}

	/**
	 * Cleanup method to properly dispose of resources
	 */
	public dispose(): void {
		if (this.isDisposed) return;

		this.isDisposed = true;
		this.clients.clear();
		this.endpoints.clear();
		this.healthCheckFailures.clear();
		this.lastHealthCheck.clear();
		this.tokenInfo = null;
	}

	/**
	 * Retry wrapper with exponential backoff
	 */
	private async withRetry<T>(
		operation: () => Promise<T>,
		maxRetries: number = CONFIG.MAX_RETRIES,
	): Promise<T> {
		let lastError: Error;

		for (let attempt = 0; attempt <= maxRetries; attempt++) {
			try {
				return await operation();
			} catch (error) {
				lastError = error as Error;

				// Don't retry on the last attempt
				if (attempt === maxRetries) break;

				// Don't retry on certain errors
				if (error instanceof Error) {
					const isRetryable = !(
						error.message.includes("401") ||
						error.message.includes("403") ||
						error.message.includes("404")
					);

					if (!isRetryable) break;
				}

				// Exponential backoff
				const delay = CONFIG.RETRY_DELAY * 2 ** attempt;
				await new Promise((resolve) => setTimeout(resolve, delay));
			}
		}

		// biome-ignore lint/style/noNonNullAssertion: <explanation>
		throw lastError!;
	}

	/**
	 * Requests a platform token from the registry
	 * @returns Promise<string> - The platform token
	 */
	private async requestPlatformToken(): Promise<TokenInfo> {
		try {
			const response = await fetch(
				new URL("/platforms/certification", this.registryUrl).toString(),
				{
					method: "POST",
					headers: {
						"Content-Type": "application/json",
					},
					body: JSON.stringify({ platform: this.platform }),
				},
			);

			if (!response.ok) {
				throw new Error(`HTTP error! status: ${response.status}`);
			}

			const data = (await response.json()) as PlatformTokenResponse;
			const now = Date.now();
			const expiresAt = data.expiresAt || now + 3600000; // Default 1 hour

			return {
				token: data.token,
				expiresAt,
				obtainedAt: now,
			};
		} catch (error) {
			if (!process.env.CI && !process.env.VITEST) {
				console.error("Error requesting platform token:", error);
			}
			throw new Error("Failed to request platform token");
		}
	}

	/**
	 * Checks if token needs refresh
	 */
	private isTokenExpired(): boolean {
		if (!this.tokenInfo) return true;

		const now = Date.now();
		const timeUntilExpiry = this.tokenInfo.expiresAt - now;

		return timeUntilExpiry <= CONFIG.TOKEN_REFRESH_THRESHOLD;
	}

	/**
	 * Ensures we have a valid platform token, requesting one if needed
	 * @returns Promise<string> - The platform token
	 */
	private async ensurePlatformToken(): Promise<string> {
		if (!this.tokenInfo || this.isTokenExpired()) {
			this.tokenInfo = await this.requestPlatformToken();
		}
		return this.tokenInfo.token;
	}

	private async resolveEndpoint(w3id: string): Promise<string> {
		try {
			const enrichedW3id = w3id.startsWith("@") ? w3id : `@${w3id}`;
			const response = await fetch(
				new URL(`/resolve?w3id=${enrichedW3id}`, this.registryUrl).toString(),
			);

			if (!response.ok) {
				throw new Error(`HTTP error! status: ${response.status}`);
			}

			const data = await response.json();
			return new URL("/graphql", data.uri).toString();
		} catch (error) {
			if (!process.env.CI && !process.env.VITEST) {
				console.error("Error resolving eVault endpoint:", error);
			}
			throw new Error("Failed to resolve eVault endpoint");
		}
	}

	private async ensureClient(w3id: string): Promise<GraphQLClient> {
		if (this.isDisposed) {
			throw new Error("EVaultClient has been disposed");
		}

		// Check if we already have a client for this specific w3id
		if (this.clients.has(w3id)) {
			const client = this.clients.get(w3id);
			const endpoint = this.endpoints.get(w3id);

			if (client && endpoint) {
				// Check if the cached endpoint is still healthy
				if (await this.isEndpointHealthy(w3id, endpoint)) {
					return client;
				}
				this.removeCachedClient(w3id);
			}
		}

		// Resolve endpoint for this specific w3id
		const endpoint = await this.resolveEndpoint(w3id).catch(() => null);
		if (!endpoint) throw new Error("Failed to resolve endpoint");

		// Get platform token and create client with authorization and X-ENAME headers
		const token = await this.ensurePlatformToken();
		const client = new GraphQLClient(endpoint, {
			headers: {
				authorization: `Bearer ${token}`,
				"X-ENAME": w3id,
			},
		});

		// Cache the client and endpoint for this specific w3id
		this.clients.set(w3id, client);
		this.endpoints.set(w3id, endpoint);

		// Initialize health check tracking
		this.healthCheckFailures.set(w3id, 0);
		this.lastHealthCheck.set(w3id, Date.now());

		return client;
	}

	/**
	 * Check if a cached endpoint is still healthy
	 */
	private async isEndpointHealthy(
		w3id: string,
		endpoint: string,
	): Promise<boolean> {
		try {
			// Extract base URL from GraphQL endpoint
			const baseUrl = endpoint.replace("/graphql", "");

			// Check if we should perform health check (avoid too frequent checks)
			const now = Date.now();
			const lastCheck = this.lastHealthCheck.get(w3id) || 0;
			const timeSinceLastCheck = now - lastCheck;

			// Only check every 10 seconds to avoid performance impact
			if (timeSinceLastCheck < 10000) {
				return true; // Assume healthy if checked recently
			}

			// Perform health check on the whois endpoint
			const healthCheckUrl = `${baseUrl}/whois`;

			const controller = new AbortController();
			const timeoutId = setTimeout(
				() => controller.abort(),
				CONFIG.HEALTH_CHECK_TIMEOUT,
			);

			const response = await fetch(healthCheckUrl, {
				method: "HEAD",
				signal: controller.signal,
			});

			clearTimeout(timeoutId);

			if (response.ok) {
				// Reset failure count on success
				this.healthCheckFailures.set(w3id, 0);
				this.lastHealthCheck.set(w3id, now);
				return true;
			}
			throw new Error(`Health check failed with status: ${response.status}`);
		} catch (error) {
			// Silently handle health check failures in test mode

			// Increment failure count
			const currentFailures = this.healthCheckFailures.get(w3id) || 0;
			const newFailures = currentFailures + 1;
			this.healthCheckFailures.set(w3id, newFailures);
			this.lastHealthCheck.set(w3id, Date.now());

			// If we've had too many consecutive failures, mark as unhealthy
			if (newFailures >= CONFIG.MAX_HEALTH_CHECK_FAILURES) {
				return false;
			}

			// Still allow some failures before marking as unhealthy
			return true;
		}
	}

	/**
	 * Remove cached client and endpoint for a specific w3id
	 */
	private removeCachedClient(w3id: string): void {
		this.clients.delete(w3id);
		this.endpoints.delete(w3id);
		this.healthCheckFailures.delete(w3id);
		this.lastHealthCheck.delete(w3id);
	}

	/**
	 * Wrapper for GraphQL requests with timeout handling
	 */
	private async withTimeout<T>(
		w3id: string,
		operation: () => Promise<T>,
	): Promise<T> {
		const controller = new AbortController();
		const timeoutId = setTimeout(() => {
			controller.abort();
			this.removeCachedClient(w3id);
		}, CONFIG.GRAPHQL_TIMEOUT);

		try {
			const result = await operation();
			clearTimeout(timeoutId);
			return result;
		} catch (error) {
			clearTimeout(timeoutId);

			if (error instanceof Error && error.name === "AbortError") {
				throw new Error(`Request timeout after ${CONFIG.GRAPHQL_TIMEOUT}ms`);
			}

			throw error;
		}
	}

	/**
	 * Manually trigger a health check for a specific w3id
	 * Useful for testing or forcing re-resolution
	 */
	public async forceHealthCheck(w3id: string): Promise<boolean> {
		if (!this.clients.has(w3id)) {
			return false;
		}

		const endpoint = this.endpoints.get(w3id);
		if (!endpoint) {
			return false;
		}

		// Force health check by clearing last check time
		this.lastHealthCheck.set(w3id, 0);

		const isHealthy = await this.isEndpointHealthy(w3id, endpoint);

		if (!isHealthy) {
			this.removeCachedClient(w3id);
		}

		return isHealthy;
	}

	/**
	 * Get health status for all cached endpoints
	 */
	public getHealthStatus(): Record<
		string,
		{
			endpoint: string;
			failures: number;
			lastCheck: number;
			isHealthy: boolean;
		}
	> {
		const status: Record<
			string,
			{
				endpoint: string;
				failures: number;
				lastCheck: number;
				isHealthy: boolean;
			}
		> = {};

		for (const [w3id, endpoint] of this.endpoints) {
			const failures = this.healthCheckFailures.get(w3id) || 0;
			const lastCheck = this.lastHealthCheck.get(w3id) || 0;
			const isHealthy = failures < CONFIG.MAX_HEALTH_CHECK_FAILURES;

			status[w3id] = {
				endpoint,
				failures,
				lastCheck,
				isHealthy,
			};
		}

		return status;
	}

	/**
	 * Clear all cached clients (useful for testing or forcing fresh connections)
	 */
	public clearCache(): void {
		this.clients.clear();
		this.endpoints.clear();
		this.healthCheckFailures.clear();
		this.lastHealthCheck.clear();
	}

	async storeMetaEnvelope(
		envelope: MetaEnvelope,
		acting?: ActingFor,
	): Promise<string> {
		return this.withRetry(async () => {
			if (this.isDisposed) {
				throw new Error("EVaultClient has been disposed");
			}

			const client = await this.ensureClient(envelope.w3id).catch((error) => {
				throw new Error(
					`Failed to establish client connection: ${error instanceof Error ? error.message : String(error)}`,
				);
			});
			const headers = await this.actingHeaders(acting);

			const response = await this.withTimeout(envelope.w3id, () =>
				this.send<StoreMetaEnvelopeResponse>(
					client,
					STORE_META_ENVELOPE,
					{
						input: {
							ontology: envelope.schemaId,
							payload: envelope.data,
							acl: ["*"],
						},
					},
					headers,
				),
			).catch((error) => {
				throw new Error(
					`Failed to store meta envelope: ${error instanceof Error ? error.message : String(error)}`,
				);
			});

			if (!response || !response.storeMetaEnvelope) {
				throw new Error("Failed to store meta envelope: Invalid response");
			}
			return response.storeMetaEnvelope.metaEnvelope.id;
		});
	}

	async storeReference(
		referenceId: string,
		w3id: string,
		acting?: ActingFor,
	): Promise<void> {
		return this.withRetry(async () => {
			const client = await this.ensureClient(w3id);
			const headers = await this.actingHeaders(acting);

			const response = await this.send<StoreMetaEnvelopeResponse>(
				client,
				STORE_META_ENVELOPE,
				{
					input: {
						ontology: "reference",
						payload: {
							_by_reference: referenceId,
						},
						acl: ["*"],
					},
				},
				headers,
			).catch(() => null);

			if (!response) {
				if (!process.env.CI && !process.env.VITEST) {
					console.error("Failed to store reference");
				}
				throw new Error("Failed to store reference");
			}
		});
	}

	/**
	 * Uploads a file to the owner eVault's object storage and returns the
	 * resulting `w3ds://file` URI alongside the public object-storage URL.
	 */
	async uploadFile(
		w3id: string,
		input: UploadFileInput,
	): Promise<UploadFileResult> {
		return this.withRetry(async () => {
			if (this.isDisposed) {
				throw new Error("EVaultClient has been disposed");
			}

			const client = await this.ensureClient(w3id).catch((error) => {
				throw new Error(
					`Failed to establish client connection: ${error instanceof Error ? error.message : String(error)}`,
				);
			});

			const response = await this.withTimeout(w3id, () =>
				client.request<UploadFileResponse>(UPLOAD_FILE, {
					input: {
						filename: input.filename,
						contentType: input.contentType,
						content: input.content,
						acl: input.acl ?? ["*"],
					},
				}),
			).catch((error) => {
				throw new Error(
					`Failed to upload file: ${error instanceof Error ? error.message : String(error)}`,
				);
			});

			const result = response?.uploadFile;
			if (!result) {
				throw new Error("Failed to upload file: Invalid response");
			}
			if (result.errors && result.errors.length > 0) {
				throw new Error(
					`Failed to upload file: ${result.errors.map((e) => e.message).join("; ")}`,
				);
			}
			if (!result.uri || !result.metaEnvelopeId || !result.publicUrl) {
				throw new Error("Failed to upload file: incomplete response");
			}

			return {
				uri: result.uri,
				metaEnvelopeId: result.metaEnvelopeId,
				publicUrl: result.publicUrl,
			};
		});
	}

	async fetchMetaEnvelope(id: string, w3id: string): Promise<MetaEnvelope> {
		return this.withRetry(async () => {
			const client = await this.ensureClient(w3id);

			try {
				const response = await client.request<MetaEnvelopeResponse>(
					FETCH_META_ENVELOPE,
					{
						id,
					},
				);
				if (!response.getMetaEnvelopeById) {
					throw new Error(`MetaEnvelope with id ${id} not found`);
				}
				// Map GraphQL response (ontology, parsed) to MetaEnvelope interface (schemaId, data)
				return {
					id: response.getMetaEnvelopeById.id,
					schemaId: response.getMetaEnvelopeById.ontology,
					data: response.getMetaEnvelopeById.parsed || {},
					w3id,
				};
			} catch (error) {
				// Only log errors in non-test environments
				if (!process.env.CI && !process.env.VITEST) {
					console.error("Error fetching meta envelope:", error);
				}
				throw error;
			}
		});
	}

	async updateMetaEnvelopeById(
		id: string,
		envelope: MetaEnvelope,
		acting?: ActingFor,
	): Promise<void> {
		return this.withRetry(async () => {
			const client = await this.ensureClient(envelope.w3id).catch(() => null);
			if (!client) throw new Error("Failed to establish client connection");
			const headers = await this.actingHeaders(acting);

			try {
				const variables = {
					id,
					input: {
						ontology: envelope.schemaId,
						payload: envelope.data,
						acl: ["*"],
					},
				};

				const response = await this.send<StoreMetaEnvelopeResponse>(
					client,
					UPDATE_META_ENVELOPE,
					variables,
					headers,
				);
			} catch (error) {
				if (!process.env.CI && !process.env.VITEST) {
					console.error("Error updating meta envelope:", error);
				}
				throw error;
			}
		});
	}
}
