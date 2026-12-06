import type { Framework } from "$lib/levels";
import { beforeEach, describe, expect, it, vi } from "vitest";
import frameworkJson from "../../../config/certification-framework.json";
import type { Accreditation, Assessment, Submission } from "./ontology";

const framework = frameworkJson as unknown as Framework;
let ial: "IAL1" | "IAL2" | "IAL3" | "IAL4" = "IAL3";
const stored: { assessments: Assessment[]; accreditations: Accreditation[] } = {
    assessments: [],
    accreditations: [],
};

vi.mock("./aaas", () => ({
    accreditationKey: (e: string, v: string) => `${e}@${v}`,
    currentAccreditations: async () => new Map(),
}));
vi.mock("./evault", () => ({
    storeAssessment: async (a: Assessment) => {
        stored.assessments.push(a);
        return "assessment-envelope";
    },
    storeAccreditation: async (a: Accreditation) => {
        stored.accreditations.push(a);
    },
}));
vi.mock("./identity", () => ({
    accountableActors: () => [{ ename: "@signer", role: "release signer" }],
    deriveIdentity: async (ename: string) => ({
        ename,
        ial,
        idDocuments: 1,
        attestations: 0,
        verifiedAttesters: 0,
    }),
    minimumIdentity: () => ial,
}));
vi.mock("./reputation", () => ({
    collectReputation: async () => ({
        minimumActorReferences: 0,
        platformReferences: 0,
        independentReviews: 0,
        error: null,
    }),
}));
vi.mock("./jwt", () => ({
    signAccreditation: async () => "signed.jws",
    jwksUri: () => "https://ppa.example/.well-known/jwks.json",
}));
vi.mock("./framework", async (importOriginal) => ({
    ...(await importOriginal<typeof import("./framework")>()),
    loadFramework: async () => framework,
}));

const { recordDecision, DecisionError } = await import("./decision");

function option(id: string, level: number): number {
    const dimension = framework.dimensions.find((d) => d.id === id);
    if (!dimension) throw new Error(`no dimension ${id}`);
    return dimension.options.findIndex((o) => o.level === level);
}

const submission = {
    ename: "@platform",
    platformName: "demo",
    displayName: "Demo",
    version: "1.0.0",
    requestedDomains: ["identity", "social"],
    authorEnames: [],
    submissionEnvelopeId: "env",
    submissionProof: {
        statement: {
            repository: "owner/demo",
            manifestCommitId: "a".repeat(40),
            issuedAt: "2026-12-01T00:00:00Z",
        },
    },
} as unknown as Submission;

const automatedPass = [
    {
        id: "code-review",
        option: option("code-review", 2),
        note: "Looks right.",
    },
    {
        id: "functional-review",
        option: option("functional-review", 2),
        note: "200",
    },
];

beforeEach(() => {
    ial = "IAL3";
    stored.assessments = [];
    stored.accreditations = [];
});

describe("recordDecision", () => {
    it("records an automated grant over the automated rows only", async () => {
        const { accreditation, assessment } = await recordDecision({
            submission,
            decision: "granted",
            level: "L2",
            domains: ["identity", "social"],
            statement: "Automated review: granted L2.",
            reviewerAnswers: automatedPass,
            reviewedByEName: "@ppa-bot",
            track: "automated",
        });

        expect(accreditation).toMatchObject({
            decision: "granted",
            level: "L2",
            computedLevel: "L2",
        });
        expect(assessment.dimensions.map((d) => d.id).sort()).toEqual(
            [...(framework.automatedReview?.dimensions ?? [])].sort(),
        );
        expect(
            assessment.dimensions.find((d) => d.id === "code-review")?.note,
        ).toBe("Looks right.");
        expect(stored.accreditations[0].assessmentEnvelopeId).toBe(
            "assessment-envelope",
        );
        expect(stored.accreditations[0].reviewedByEName).toBe("@ppa-bot");
    });

    it("refuses an automated award above what the evidence supports", async () => {
        ial = "IAL2";
        await expect(
            recordDecision({
                submission,
                decision: "granted",
                level: "L2",
                domains: ["identity"],
                statement: "x",
                reviewerAnswers: automatedPass,
                reviewedByEName: "@ppa-bot",
                track: "automated",
            }),
        ).rejects.toThrow("The assessment supports L0");
        expect(stored.accreditations).toHaveLength(0);
    });

    it("still makes a human explain an award that differs from the matrix", async () => {
        const attempt = recordDecision({
            submission,
            decision: "granted",
            level: "L4",
            domains: ["identity"],
            statement: "x",
            reviewerAnswers: [],
            reviewedByEName: "@human",
        });
        await expect(attempt).rejects.toBeInstanceOf(DecisionError);
        await expect(attempt).rejects.toThrow("supports no level yet");
    });

    it("never grants domains the platform did not ask for", async () => {
        await expect(
            recordDecision({
                submission,
                decision: "granted",
                level: "L2",
                domains: ["finance"],
                statement: "x",
                reviewerAnswers: automatedPass,
                reviewedByEName: "@ppa-bot",
                track: "automated",
            }),
        ).rejects.toThrow("Approve at least one");
    });

    it("records a denial with no level and no domains", async () => {
        const { accreditation } = await recordDecision({
            submission,
            decision: "denied",
            level: null,
            domains: ["identity"],
            statement: "Fix these.",
            reviewerAnswers: [
                { id: "code-review", option: option("code-review", -1) },
            ],
            reviewedByEName: "@ppa-bot",
            track: "automated",
        });
        expect(accreditation).toMatchObject({
            decision: "denied",
            level: null,
            domains: [],
        });
    });
});
