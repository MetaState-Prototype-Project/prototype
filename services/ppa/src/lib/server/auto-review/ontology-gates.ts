/**
 * The parts of the ontology design rules a machine can check exactly. These
 * run before Codex and independently of it, so a pull request that breaks
 * one is never merged, whatever Codex makes of it.
 */

import { SCHEMA_PATH, type SchemaEntry } from "./registry";
import type { Finding } from "./state";

export interface SchemaChange {
    path: string;
    status: string;
    /** The file at the pull request's head; null when it was removed. */
    head: string | null;
    /** Main's copy; null when the pull request adds the file. */
    base: string | null;
}

const DRAFT_07 = "http://json-schema.org/draft-07/schema#";
const UUID_V4 =
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const PASCAL_CASE = /^[A-Z][A-Za-z0-9]*$/;
const DOMAIN_FILE = "services/ontology/schemas/domain.json";

type Json = Record<string, unknown>;

function parse(raw: string | null): Json | null {
    if (raw === null) return null;
    try {
        const value = JSON.parse(raw);
        return value && typeof value === "object" && !Array.isArray(value)
            ? (value as Json)
            : null;
    } catch {
        return null;
    }
}

function properties(schema: Json): Record<string, Json> {
    const value = schema.properties;
    return value && typeof value === "object" && !Array.isArray(value)
        ? (value as Record<string, Json>)
        : {};
}

function required(schema: Json): string[] {
    return Array.isArray(schema.required)
        ? schema.required.filter((r): r is string => typeof r === "string")
        : [];
}

/** The domain ids main publishes, read from its Domain schema. */
export function publishedDomains(main: Map<string, SchemaEntry>): Set<string> {
    const domain = [...main.values()].find((s) => s.path === DOMAIN_FILE);
    const id = domain ? properties(domain.json).id : undefined;
    const options = Array.isArray(id?.oneOf) ? id.oneOf : [];
    return new Set(
        options
            .map((o) => (o as { const?: unknown }).const)
            .filter((c): c is string => typeof c === "string"),
    );
}

const hasText = (value: unknown) =>
    typeof value === "string" && value.trim() !== "";

/**
 * A field explains itself, or points with a local $ref at a definition that
 * does: in draft-07 a $ref's siblings are ignored, so that is where the
 * description of a shared shape lives.
 */
function described(schema: Json, property: Json | undefined): boolean {
    if (!property) return false;
    if (hasText(property.description)) return true;
    const ref = typeof property.$ref === "string" ? property.$ref : "";
    const name = ref.match(/^#\/definitions\/([^/]+)$/)?.[1];
    const definitions = schema.definitions as Record<string, Json> | undefined;
    return !!name && hasText(definitions?.[name]?.description);
}

/** What a field means is its type, format and target; none of them may change. */
function meaning(property: Json): string {
    return JSON.stringify([
        property.type ?? null,
        property.format ?? null,
        property.$ref ?? null,
        property.pattern ?? null,
    ]);
}

/**
 * Every exact rule a pull request's schema changes break. An empty list means
 * the pull request may go on to Codex's review.
 */
export function checkSchemaChanges(
    changes: SchemaChange[],
    main: Map<string, SchemaEntry>,
): Finding[] {
    const findings: Finding[] = [];
    const add = (file: string, rule: string, problem: string, fix: string) =>
        findings.push({ rule, file, line: null, problem, fix });

    const domains = publishedDomains(main);
    const changed = new Set(changes.map((c) => c.path));
    // Ids and titles the registry will hold besides each changed file's own.
    const idsElsewhere = new Map<string, string>();
    const titlesElsewhere = new Map<string, string>();
    for (const entry of main.values()) {
        if (changed.has(entry.path)) continue;
        idsElsewhere.set(entry.id.toLowerCase(), entry.path);
        if (entry.title)
            titlesElsewhere.set(entry.title.toLowerCase(), entry.path);
    }

    for (const change of changes) {
        const file = change.path;
        if (!SCHEMA_PATH.test(file)) {
            add(
                file,
                "Scope",
                "This pull request changes a file outside services/ontology/schemas. Only schema files are merged automatically.",
                "Move every change that is not a schema file into a separate pull request.",
            );
            continue;
        }
        if (file === DOMAIN_FILE) {
            add(
                file,
                "Hygiene",
                "The pull request changes the published domain list, which only the maintainers change.",
                "Use one of the published domains, and raise a new domain with the maintainers separately.",
            );
            continue;
        }
        if (change.status === "removed" || change.head === null) {
            add(
                file,
                "Compatibility",
                "The pull request removes a published schema, which breaks every app and record that uses it.",
                "Keep the schema. Describe a replacement in a new schema and mark this one as superseded in its description.",
            );
            continue;
        }
        if (change.status === "renamed") {
            add(
                file,
                "Compatibility",
                "The pull request renames a published schema file.",
                "Keep the existing file name.",
            );
            continue;
        }

        const head = parse(change.head);
        if (!head) {
            add(
                file,
                "Hygiene",
                "The file is not a valid JSON object.",
                "Fix the JSON syntax.",
            );
            continue;
        }
        const base = parse(change.base);
        const schemaId = typeof head.schemaId === "string" ? head.schemaId : "";
        const title = typeof head.title === "string" ? head.title : "";

        if (head.$schema !== DRAFT_07) {
            add(
                file,
                "Hygiene",
                `"$schema" is ${JSON.stringify(head.$schema ?? null)}, not draft-07.`,
                `Set "$schema" to "${DRAFT_07}".`,
            );
        }
        if (head.type !== "object") {
            add(
                file,
                "Structure",
                'The schema\'s top-level "type" is not "object".',
                'Set "type" to "object".',
            );
        }
        if (!domains.has(String(head.domain ?? ""))) {
            add(
                file,
                "Hygiene",
                `"domain" is ${JSON.stringify(head.domain ?? null)}, which is not a published domain.`,
                `Use one of: ${[...domains].sort().join(", ")}.`,
            );
        }
        const clash = idsElsewhere.get(schemaId.toLowerCase());
        if (clash) {
            add(
                file,
                "Hygiene",
                `schemaId ${schemaId} is already used by ${clash}.`,
                "Generate a fresh random UUIDv4.",
            );
        } else if (schemaId) {
            idsElsewhere.set(schemaId.toLowerCase(), file);
        }
        const titleClash = titlesElsewhere.get(title.toLowerCase());
        if (title && titleClash) {
            add(
                file,
                "Reuse",
                `The title ${title} is already used by ${titleClash}.`,
                "Extend or reference the existing schema instead of adding a parallel one.",
            );
        } else if (title) {
            titlesElsewhere.set(title.toLowerCase(), file);
        }

        if (!base) {
            // A new schema: hold it to every hygiene rule in full.
            if (!UUID_V4.test(schemaId)) {
                add(
                    file,
                    "Hygiene",
                    "schemaId is not a UUIDv4.",
                    "Generate a fresh random UUIDv4.",
                );
            }
            if (!PASCAL_CASE.test(title)) {
                add(
                    file,
                    "Hygiene",
                    `The title ${JSON.stringify(title)} is not a PascalCase name.`,
                    "Use a singular PascalCase noun, such as Shipment.",
                );
            } else {
                const expected = `${title[0].toLowerCase()}${title.slice(1)}.json`;
                if (!file.endsWith(`/${expected}`)) {
                    add(
                        file,
                        "Hygiene",
                        `The file is not named after its title ${title}.`,
                        `Rename the file to ${expected}.`,
                    );
                }
            }
            if (head.additionalProperties !== false) {
                add(
                    file,
                    "Structure",
                    'The schema is open: "additionalProperties" is not false.',
                    'Set "additionalProperties": false at the top level.',
                );
            }
            const props = properties(head);
            if (Object.keys(props).length === 0) {
                add(
                    file,
                    "Structure",
                    "The schema declares no properties.",
                    "Declare the fields the record holds.",
                );
            }
            const undescribed = Object.entries(props)
                .filter(([, p]) => !described(head, p))
                .map(([name]) => name);
            if (undescribed.length > 0) {
                add(
                    file,
                    "Hygiene",
                    `These fields have no description: ${undescribed.join(", ")}.`,
                    "Give every field a description of what it means.",
                );
            }
            continue;
        }

        // A change to a published schema: every record already written must
        // still validate, and every app must still read it the same way.
        if (base.schemaId !== head.schemaId) {
            add(
                file,
                "Compatibility",
                "The pull request changes a published schemaId.",
                `Keep schemaId ${String(base.schemaId)}.`,
            );
        }
        if (base.title !== head.title) {
            add(
                file,
                "Compatibility",
                "The pull request renames a published schema.",
                `Keep the title ${String(base.title)}.`,
            );
        }
        if (base.domain !== head.domain) {
            add(
                file,
                "Compatibility",
                "The pull request moves a published schema to another domain.",
                `Keep the domain ${String(base.domain)}.`,
            );
        }
        const wasRequired = new Set(required(base));
        const newlyRequired = required(head).filter((r) => !wasRequired.has(r));
        if (newlyRequired.length > 0) {
            add(
                file,
                "Compatibility",
                `New required fields: ${newlyRequired.join(", ")}. Existing records do not have them.`,
                "Make the new fields optional.",
            );
        }
        const before = properties(base);
        const after = properties(head);
        const removed = Object.keys(before).filter((k) => !(k in after));
        if (removed.length > 0) {
            add(
                file,
                "Compatibility",
                `Fields removed or renamed: ${removed.join(", ")}.`,
                "Keep every existing field. Add new ones beside them.",
            );
        }
        const changedMeaning = Object.keys(before).filter(
            (k) => k in after && meaning(before[k]) !== meaning(after[k]),
        );
        if (changedMeaning.length > 0) {
            add(
                file,
                "Compatibility",
                `The type, format, pattern or reference of these fields changed: ${changedMeaning.join(", ")}.`,
                "Leave existing fields as they are. Add a new field for the new meaning.",
            );
        }
        if (
            base.additionalProperties === false &&
            head.additionalProperties !== false
        ) {
            add(
                file,
                "Structure",
                "The pull request opens a closed schema.",
                'Keep "additionalProperties": false.',
            );
        }
        const undescribed = Object.keys(after)
            .filter((k) => !(k in before))
            .filter((k) => !described(head, after[k]));
        if (undescribed.length > 0) {
            add(
                file,
                "Hygiene",
                `These new fields have no description: ${undescribed.join(", ")}.`,
                "Give every field a description of what it means.",
            );
        }
    }
    return findings;
}
