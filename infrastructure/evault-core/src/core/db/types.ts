import type { AclBlock } from "../acl";

/**
 * Represents a meta-envelope that contains multiple envelopes of data.
 */
export type MetaEnvelope<T extends Record<string, any> = Record<string, any>> =
    {
        ontology: string;
        payload: T;
        acl: string[];
        /**
         * The granular access policy. When present it is authoritative and the
         * legacy `acl` array is ignored; when absent the array is interpreted
         * through `fromLegacyAcl`.
         */
        _acl?: AclBlock;
    };

/**
 * Represents an individual envelope containing a single piece of data.
 */
export type Envelope<T = any> = {
    id: string;
    value: T;
    ontology: string;
    valueType: string;
};

/**
 * Base result type for all database operations that return a meta-envelope.
 * Includes the parsed payload structure reconstructed from the envelopes.
 * Note: eName is stored internally but not exposed in GraphQL responses.
 */
export type MetaEnvelopeResult<
    T extends Record<string, any> = Record<string, any>
> = {
    id: string;
    ontology: string;
    acl: string[];
    /** The granular access policy, when the record carries one. */
    _acl?: AclBlock;
    envelopes: Envelope<T[keyof T]>[];
    parsed: T;
    // eName is stored internally but never returned in API responses
    eName?: string;
};

/**
 * Result type for storing a new meta-envelope.
 *
 * `envelopes` are the envelopes touched by this operation. `mergedPayload`,
 * when present, is the FULL post-write state of the meta-envelope (every
 * field, not just the touched ones) — used by callers that need to fan out
 * a webhook with the complete merged state rather than the partial diff.
 */
export type StoreMetaEnvelopeResult<
    T extends Record<string, any> = Record<string, any>
> = {
    metaEnvelope: {
        id: string;
        ontology: string;
        acl: string[];
        _acl?: AclBlock;
    };
    envelopes: Envelope<T[keyof T]>[];
    mergedPayload?: Record<string, any>;
};

/**
 * Result type for searching meta-envelopes.
 */
export type SearchMetaEnvelopesResult<
    T extends Record<string, any> = Record<string, any>
> = MetaEnvelopeResult<T>[];

/**
 * Result type for retrieving all envelopes.
 */
export type GetAllEnvelopesResult<T = any> = Envelope<T>[];

/**
 * Operation type for envelope operation logs.
 */
export type EnvelopeOperationType =
    | "create"
    | "update"
    | "delete"
    | "update_envelope_value";

/**
 * A single envelope operation log entry (returned by GET /logs).
 */
export type EnvelopeOperationLogEntry = {
    id: string;
    eName: string;
    metaEnvelopeId: string;
    envelopeHash: string;
    operation: EnvelopeOperationType;
    platform: string | null;
    /** The user the writing platform said it acted for, when it named one. */
    author?: string | null;
    timestamp: string;
    ontology?: string;
};

/**
 * Parameters for appending an envelope operation log.
 */
export type AppendEnvelopeOperationLogParams = {
    eName: string;
    metaEnvelopeId: string;
    envelopeHash: string;
    operation: EnvelopeOperationType;
    platform: string | null;
    author?: string | null;
    timestamp: string;
    ontology?: string;
};

/**
 * Result of getEnvelopeOperationLogs (paginated).
 */
export type GetEnvelopeOperationLogsResult = {
    logs: EnvelopeOperationLogEntry[];
    nextCursor: string | null;
    hasMore: boolean;
};

// ============================================================================
// Pagination Types for Idiomatic GraphQL API
// ============================================================================

/**
 * Search mode for MetaEnvelope queries.
 */
export type SearchMode = "CONTAINS" | "STARTS_WITH" | "EXACT";

/**
 * Search input for MetaEnvelope queries.
 */
export type MetaEnvelopeSearchInput = {
    term?: string;
    caseSensitive?: boolean;
    fields?: string[];
    mode?: SearchMode;
};

/**
 * Filter input for MetaEnvelope queries.
 */
export type MetaEnvelopeFilterInput = {
    ontologyId?: string;
    search?: MetaEnvelopeSearchInput;
};

/**
 * Pagination info for Relay-style connections.
 */
export type PageInfo = {
    hasNextPage: boolean;
    hasPreviousPage: boolean;
    startCursor: string | null;
    endCursor: string | null;
};

/**
 * Edge type for MetaEnvelope connections.
 */
export type MetaEnvelopeEdge<T extends Record<string, any> = Record<string, any>> = {
    cursor: string;
    node: MetaEnvelopeResult<T>;
};

/**
 * Connection type for paginated MetaEnvelope queries.
 */
export type MetaEnvelopeConnection<T extends Record<string, any> = Record<string, any>> = {
    edges: MetaEnvelopeEdge<T>[];
    pageInfo: PageInfo;
    totalCount: number;
};

/**
 * One recorded state of a MetaEnvelope. Versions are immutable: every write
 * appends one, and a delete appends a tombstone (`parsed` null) rather than
 * removing anything.
 */
export type MetaEnvelopeVersion<T extends Record<string, any> = Record<string, any>> = {
    metaEnvelopeId: string;
    version: number;
    operation: "create" | "update" | "delete";
    ontology: string;
    parsed: T | null;
    requestingPlatform: string | null;
    /** The user the writing platform said it acted for, when it named one. */
    author: string | null;
    /** Set when this version was written by rolling back to an earlier one. */
    restoredFromVersion: number | null;
    createdAt: string;
};

export type MetaEnvelopeVersionConnection<T extends Record<string, any> = Record<string, any>> = {
    edges: { cursor: string; node: MetaEnvelopeVersion<T> }[];
    pageInfo: PageInfo;
    totalCount: number;
};

/**
 * Options for paginated MetaEnvelope queries.
 */
export type FindMetaEnvelopesPaginatedOptions = {
    filter?: MetaEnvelopeFilterInput;
    first?: number;
    after?: string;
    last?: number;
    before?: string;
    /**
     * Whether the reader may see a record under its `_acl`. When given, a
     * record it rejects leaves no trace: not in the page, not in
     * `totalCount`, and not in `hasNextPage`.
     */
    isVisible?: (record: { _acl?: MetaEnvelope["_acl"] }) => Promise<boolean>;
};

/** What kind of subject an eVault belongs to. */
export type VaultType = "user" | "group" | "company";

/** An eVault's type and pinned manifest, kept on its per-eName node. */
export type VaultConfig = {
    vaultType: VaultType | null;
    manifestId: string | null;
    /** Epoch ms when the manifest was pinned. */
    manifestPinnedAt: number | null;
};
