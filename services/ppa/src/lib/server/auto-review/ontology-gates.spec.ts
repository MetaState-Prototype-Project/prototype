import { describe, expect, it } from "vitest";
import { type SchemaChange, checkSchemaChanges } from "./ontology-gates";
import type { SchemaEntry } from "./registry";

const DIR = "services/ontology/schemas";

function entry(file: string, json: Record<string, unknown>): SchemaEntry {
    return {
        id: String(json.schemaId),
        title: String(json.title ?? ""),
        domain: String(json.domain ?? ""),
        path: `${DIR}/${file}`,
        json,
    };
}

const domainSchema = {
    $schema: "http://json-schema.org/draft-07/schema#",
    schemaId: "d4fb2883-dd78-47a2-b5fa-e2df1af268c5",
    title: "Domain",
    domain: "governance",
    type: "object",
    properties: {
        id: {
            oneOf: [
                { const: "mobility" },
                { const: "social" },
                { const: "governance" },
            ],
        },
    },
};

const post = {
    $schema: "http://json-schema.org/draft-07/schema#",
    schemaId: "550e8400-e29b-41d4-a716-446655440001",
    title: "SocialMediaPost",
    domain: "social",
    type: "object",
    properties: {
        authorId: { type: "string", description: "eName of the author" },
        content: { type: "string", description: "The post's text" },
        createdAt: {
            type: "string",
            format: "date-time",
            description: "When it was written",
        },
    },
    required: ["authorId", "createdAt"],
    additionalProperties: false,
};

const main = new Map(
    [
        entry("domain.json", domainSchema),
        entry("socialMediaPost.json", post),
    ].map((e) => [e.id, e]),
);

const shipment = {
    $schema: "http://json-schema.org/draft-07/schema#",
    schemaId: "3f8b2c1e-9d4a-4e7b-8c2f-6a1d5e9b7c40",
    title: "Shipment",
    domain: "mobility",
    type: "object",
    properties: {
        shipper: {
            type: "string",
            pattern: "^@[^\\s]+$",
            description: "eName of the shipper",
        },
    },
    required: ["shipper"],
    additionalProperties: false,
};

const added = (file: string, json: unknown): SchemaChange => ({
    path: `${DIR}/${file}`,
    status: "added",
    head: JSON.stringify(json),
    base: null,
});

const modified = (json: unknown): SchemaChange => ({
    path: `${DIR}/socialMediaPost.json`,
    status: "modified",
    head: JSON.stringify(json),
    base: JSON.stringify(post),
});

const rules = (changes: SchemaChange[]) =>
    checkSchemaChanges(changes, main).map((f) => f.problem);

describe("checkSchemaChanges", () => {
    it("passes a clean new schema", () => {
        expect(
            checkSchemaChanges([added("shipment.json", shipment)], main),
        ).toEqual([]);
    });

    it("passes a compatible change: one new optional field", () => {
        const next = {
            ...post,
            properties: {
                ...post.properties,
                location: {
                    type: "string",
                    description: "Where it was posted",
                },
            },
        };
        expect(checkSchemaChanges([modified(next)], main)).toEqual([]);
    });

    it("refuses anything outside the schemas directory", () => {
        const findings = checkSchemaChanges(
            [
                added("shipment.json", shipment),
                {
                    path: "package.json",
                    status: "modified",
                    head: "{}",
                    base: "{}",
                },
                {
                    path: `${DIR}/../../x.json`,
                    status: "added",
                    head: "{}",
                    base: null,
                },
            ],
            main,
        );
        expect(findings.map((f) => f.rule)).toEqual(["Scope", "Scope"]);
    });

    it("refuses removing a schema or changing the domain list", () => {
        const findings = checkSchemaChanges(
            [
                {
                    path: `${DIR}/socialMediaPost.json`,
                    status: "removed",
                    head: null,
                    base: JSON.stringify(post),
                },
                {
                    path: `${DIR}/domain.json`,
                    status: "modified",
                    head: "{}",
                    base: "{}",
                },
            ],
            main,
        );
        expect(findings).toHaveLength(2);
    });

    it("holds a new schema to the hygiene rules", () => {
        const problems = rules([
            added("freightly_shipments.json", {
                ...shipment,
                $schema: "http://json-schema.org/draft-04/schema#",
                schemaId: "550e8400-e29b-11d4-a716-446655440002",
                title: "freightly_shipments",
                domain: "logistics",
                additionalProperties: true,
                properties: { ref: { type: "string" } },
            }),
        ]);
        expect(problems).toEqual([
            expect.stringContaining("not draft-07"),
            expect.stringContaining("not a published domain"),
            expect.stringContaining("not a UUIDv4"),
            expect.stringContaining("not a PascalCase name"),
            expect.stringContaining("additionalProperties"),
            expect.stringContaining("no description: ref"),
        ]);
    });

    it("accepts a field that refers to a described definition", () => {
        const withRef = {
            ...shipment,
            properties: {
                ...shipment.properties,
                window: { $ref: "#/definitions/window" },
                other: { $ref: "#/definitions/bare" },
            },
            definitions: {
                window: { type: "object", description: "When it may arrive" },
                bare: { type: "object" },
            },
        };
        expect(rules([added("shipment.json", withRef)])).toEqual([
            "These fields have no description: other.",
        ]);
    });

    it("wants the file named after the title", () => {
        expect(
            rules([
                added("package.json", { ...shipment, title: "FreightPackage" }),
            ]),
        ).toEqual(["The file is not named after its title FreightPackage."]);
    });

    it("refuses reused ids and titles, including between the pull request's own files", () => {
        const problems = rules([
            added("shipment.json", shipment),
            added("shipment2.json", { ...shipment, title: "Shipment2" }),
            added("socialMediaPost2.json", {
                ...shipment,
                schemaId: "0f6e5a3c-1b2d-4c8e-9f0a-1b2c3d4e5f60",
                title: "SocialMediaPost",
            }),
        ]);
        expect(problems).toEqual(
            expect.arrayContaining([
                expect.stringContaining(
                    `schemaId ${shipment.schemaId} is already used by ${DIR}/shipment.json`,
                ),
                expect.stringContaining(
                    "The title SocialMediaPost is already used",
                ),
            ]),
        );
    });

    it("refuses breaking changes to a published schema", () => {
        const { content: _, ...rest } = post.properties;
        const problems = rules([
            modified({
                ...post,
                title: "Post",
                required: [...post.required, "location"],
                properties: {
                    ...rest,
                    body: { type: "string", description: "The text" },
                    createdAt: {
                        type: "integer",
                        description: "Unix epoch seconds",
                    },
                    location: { type: "string", description: "Where" },
                },
            }),
        ]);
        expect(problems).toEqual([
            "The pull request renames a published schema.",
            "New required fields: location. Existing records do not have them.",
            "Fields removed or renamed: content.",
            "The type, format, pattern or reference of these fields changed: createdAt.",
        ]);
    });
});
