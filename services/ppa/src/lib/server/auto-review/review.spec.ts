import {
    type DimensionAnswer,
    type Framework,
    type IdentityLevel,
    computeBaselineLevel,
} from "$lib/levels";
import { describe, expect, it } from "vitest";
import frameworkJson from "../../../../config/certification-framework.json";
import type { Assessed, DecisionInput } from "../decision";
import type { Submission } from "../ontology";
import type { CodexReport } from "./codex";
import type { OntologyOutcome } from "./ontology-review";
import { type ReviewDeps, composeStatement, reviewSubmission } from "./review";

const framework = frameworkJson as unknown as Framework;

function option(id: string, level: number): number {
    const dimension = framework.dimensions.find((d) => d.id === id);
    if (!dimension) throw new Error(`no dimension ${id}`);
    return dimension.options.findIndex((o) => o.level === level);
}

function submission(overrides: Partial<Submission> = {}): Submission {
    return {
        ename: "@platform",
        platformName: "demo",
        displayName: "Demo",
        description: "",
        category: "",
        version: "1.0.0",
        url: "https://demo.example",
        logoUrl: null,
        authorEnames: [],
        requestedOntologies: ["550e8400-e29b-41d4-a716-446655440000"],
        requestedDomains: ["identity"],
        submissionProof: {
            statement: {
                repository: "owner/demo",
                manifestCommitId: "a".repeat(40),
            },
            signature: "sig",
        } as unknown as Submission["submissionProof"],
        submissionHistory: [],
        submissionEnvelopeId: "env",
        submittedAt: "2026-12-01T00:00:00Z",
        raw: {},
        ...overrides,
    };
}

const PASS: CodexReport = {
    verdict: "pass",
    summary: "Stores everything in the user's eVault.",
    blocking: [],
    advisories: [
        {
            rule: "Webhooks",
            file: "src/webhook.ts",
            line: 12,
            problem: "Does not log the eventId.",
            fix: "Log the eventId for tracing.",
        },
    ],
};

const FAIL: CodexReport = {
    verdict: "fail",
    summary: "Keeps user posts only in its own database.",
    blocking: [
        {
            rule: "eVault is the source of truth",
            file: "src/posts.ts",
            line: 40,
            problem: "Posts are never written to the author's eVault.",
            fix: "Write each post to the author's eVault through the web3 adapter.",
        },
    ],
    advisories: [],
};

/**
 * Real level math over the real framework; only the I/O is faked. The derived
 * rows are fixed at what a verified, repository-backed release earns.
 */
function deps(options: {
    report?: CodexReport;
    ial?: IdentityLevel;
    decided?: boolean;
    current?: boolean;
    identityError?: string;
    ontologies?: OntologyOutcome;
}) {
    const recorded: DecisionInput[] = [];
    const rechecks: boolean[] = [];
    const identityRow = { IAL1: -1, IAL2: 0, IAL3: 2, IAL4: 5 } as const;
    const ial = options.ial ?? "IAL3";
    let cleanedUp = false;

    const d: ReviewDeps = {
        reviewer: "@ppa-bot",
        framework: async () => framework,
        checkout: async () => ({
            dir: "/tmp/x",
            cleanup: async () => {
                cleanedUp = true;
            },
        }),
        rules: async () => "rules",
        prompt: () => "prompt",
        schemaIds: async () => [],
        ontologies: async () =>
            options.ontologies ?? {
                registered: [],
                merged: [],
                pending: [],
                blocking: [],
            },
        codex: async () => options.report ?? PASS,
        assess: async (_s, reviewerAnswers) => {
            const answers: DimensionAnswer[] = [
                {
                    id: "w3ds-compatibility",
                    option: option("w3ds-compatibility", 5),
                },
                {
                    id: "source-available",
                    option: option("source-available", 5),
                },
                {
                    id: "identity-assurance",
                    option: option("identity-assurance", identityRow[ial]),
                },
                ...reviewerAnswers,
            ];
            return {
                framework,
                identities: options.identityError
                    ? [
                          {
                              ename: "@signer",
                              role: "release signer",
                              ial: "IAL1",
                              idDocuments: 0,
                              attestations: 0,
                              verifiedAttesters: 0,
                              error: options.identityError,
                          },
                      ]
                    : [],
                minimumIal: ial,
                answers,
                computed: (() => {
                    const c = computeBaselineLevel(framework, answers, ial);
                    if (!c) throw new Error("no automated track");
                    return c;
                })(),
            } satisfies Assessed;
        },
        decided: async (_s, recheck) => {
            rechecks.push(recheck);
            return options.decided ?? false;
        },
        current: async () => options.current ?? true,
        record: async (input) => {
            recorded.push(input);
            return {} as never;
        },
    };
    return { d, recorded, rechecks, cleanedUp: () => cleanedUp };
}

describe("reviewSubmission", () => {
    it("grants L2 to a passing release by passport-verified actors", async () => {
        const { d, recorded, cleanedUp } = deps({});
        const outcome = await reviewSubmission(submission(), d);

        expect(outcome).toMatchObject({ status: "granted", level: "L2" });
        expect(cleanedUp()).toBe(true);
        expect(recorded).toHaveLength(1);
        const input = recorded[0];
        expect(input).toMatchObject({
            decision: "granted",
            level: "L2",
            domains: ["identity"],
            reviewedByEName: "@ppa-bot",
            track: "automated",
        });
        // The recorded answers are the ones the level was computed from.
        expect(input.reviewerAnswers).toEqual([
            {
                id: "code-review",
                option: option("code-review", 2),
                note: PASS.summary,
            },
        ]);
        expect(input.statement).toContain("Automated review: granted L2.");
        expect(input.statement).toContain(
            "highest level the automated review awards",
        );
        expect(input.statement).toContain("Suggestions, not required:");
    });

    it("grants L0 when identity caps it, and says how to get further", async () => {
        const { d, recorded } = deps({ ial: "IAL2" });
        const outcome = await reviewSubmission(submission(), d);

        expect(outcome).toMatchObject({ status: "granted", level: "L0" });
        expect(recorded[0].statement).toContain("capped by identity assurance");
    });

    it("denies with Codex's fixes when the code has blocking findings", async () => {
        const { d, recorded } = deps({ report: FAIL });
        const outcome = await reviewSubmission(submission(), d);

        expect(outcome).toMatchObject({ status: "denied", level: null });
        const statement = recorded[0].statement;
        expect(statement).toContain("Automated review: not accredited yet.");
        expect(statement).toContain("reapply from the W3DS tab in GitW3");
        expect(statement).toContain(
            "1. [eVault is the source of truth] src/posts.ts:40 — Posts are never written",
        );
        expect(statement).toContain(
            "Fix: Write each post to the author's eVault",
        );
        expect(recorded[0].reviewerAnswers[0].option).toBe(
            option("code-review", -1),
        );
    });

    it("never asks for a live app, since approval is what allows deployment", async () => {
        const { d, recorded } = deps({});
        await reviewSubmission(submission({ url: "" }), d);

        expect(recorded[0].decision).toBe("granted");
        expect(recorded[0].reviewerAnswers.map((a) => a.id)).toEqual([
            "code-review",
        ]);
    });

    it("denies anonymous releases with the identity fix", async () => {
        const { d, recorded } = deps({ ial: "IAL1" });
        await reviewSubmission(submission(), d);

        expect(recorded[0].decision).toBe("denied");
        expect(recorded[0].statement).toContain("[Identity]");
    });

    it("denies a platform that requests no access, rather than granting nothing", async () => {
        const { d, recorded } = deps({});
        await reviewSubmission(submission({ requestedDomains: [] }), d);

        expect(recorded[0].decision).toBe("denied");
        expect(recorded[0].statement).toContain("[Requested access]");
    });

    it("skips an application withdrawn or replaced while it was reviewed", async () => {
        const { d, recorded } = deps({ current: false });
        const outcome = await reviewSubmission(submission(), d);

        expect(outcome.status).toBe("skipped");
        expect(recorded).toHaveLength(0);
    });

    it("retries an identity outage instead of denying the applicant", async () => {
        const { d, recorded } = deps({
            ial: "IAL1",
            identityError: "resolve failed",
        });
        await expect(reviewSubmission(submission(), d)).rejects.toThrow(
            "Could not read the identity of @signer",
        );
        expect(recorded).toHaveLength(0);
    });

    it("tells the decision guard when it is a recheck", async () => {
        const { d, rechecks } = deps({});
        await reviewSubmission(submission(), d);
        await reviewSubmission(submission(), d, { recheck: true });
        expect(rechecks).toEqual([false, true]);
    });

    it("never overwrites a decision a human made while Codex was reading", async () => {
        const { d, recorded } = deps({ decided: true });
        const outcome = await reviewSubmission(submission(), d);

        expect(outcome.status).toBe("skipped");
        expect(recorded).toHaveLength(0);
    });

    it("grants the domain of a declared ontology merged during the review", async () => {
        const { d, recorded } = deps({
            ontologies: {
                pending: [],
                registered: [
                    {
                        id: "x",
                        title: "Shipment",
                        domain: "mobility",
                        declared: true,
                    },
                ],
                merged: [
                    {
                        number: 7,
                        url: "https://github.com/o/r/pull/7",
                        titles: ["Shipment"],
                    },
                ],
                blocking: [],
            },
        });
        const outcome = await reviewSubmission(submission(), d);

        expect(outcome.status).toBe("granted");
        expect(recorded[0].domains).toEqual(["identity", "mobility"]);
        expect(recorded[0].submission.requestedDomains).toEqual([
            "identity",
            "mobility",
        ]);
        expect(recorded[0].statement).toContain(
            "https://github.com/o/r/pull/7 (Shipment) passed the automated ontology review",
        );
    });

    it("denies while a requested ontology is still unregistered", async () => {
        const { d, recorded } = deps({
            ontologies: {
                registered: [],
                merged: [],
                pending: [],
                blocking: [
                    {
                        rule: "Ontology registration",
                        file: "",
                        line: null,
                        problem:
                            "Shipment is proposed in a pull request that does not pass yet.",
                        fix: "Fix what the review lists, then reapply.",
                    },
                ],
            },
        });
        const outcome = await reviewSubmission(submission(), d);

        expect(outcome.status).toBe("denied");
        expect(recorded[0].statement).toContain("[Ontology registration]");
    });

    it("asks for the domain of an ontology the code uses but the platform does not request", async () => {
        const { d, recorded } = deps({
            ontologies: {
                registered: [
                    {
                        id: "a",
                        title: "Shipment",
                        domain: "mobility",
                        declared: false,
                    },
                    {
                        id: "b",
                        title: "Package",
                        domain: "mobility",
                        declared: false,
                    },
                    {
                        id: "c",
                        title: "User",
                        domain: "identity",
                        declared: false,
                    },
                ],
                merged: [],
                pending: [],
                blocking: [],
            },
        });
        const outcome = await reviewSubmission(submission(), d);

        expect(outcome.status).toBe("denied");
        // Found only in the code, so it grants nothing by itself.
        expect(recorded[0].submission.requestedDomains).toEqual(["identity"]);
        expect(recorded[0].statement).toContain(
            "[Requested access] .w3ds/platform.json — The code uses Shipment, Package, in the mobility domain, which the platform does not request.",
        );
        expect(recorded[0].statement).toContain('Add "mobility" to "domains"');
        expect(recorded[0].statement).not.toContain("identity domain");
    });

    it("passes the ids found in the checkout to the ontology check", async () => {
        const { d } = deps({});
        let seen: string[] = [];
        d.schemaIds = async (dir) => [`id-from-${dir}`];
        d.ontologies = async (_s, ids) => {
            seen = ids;
            return { registered: [], merged: [], pending: [], blocking: [] };
        };
        await reviewSubmission(submission(), d);
        expect(seen).toEqual(["id-from-/tmp/x"]);
    });

    it("cleans up the checkout even when Codex fails", async () => {
        const { d, cleanedUp } = deps({});
        d.codex = async () => {
            throw new Error("codex exec failed: timed out");
        };
        await expect(reviewSubmission(submission(), d)).rejects.toThrow(
            "timed out",
        );
        expect(cleanedUp()).toBe(true);
    });
});

describe("composeStatement", () => {
    it("lists every fix in order", () => {
        const statement = composeStatement({
            decision: "denied",
            level: null,
            maxLevel: "L2",
            limiting: null,
            summary: "Two problems.",
            blocking: [
                FAIL.blocking[0],
                { ...FAIL.blocking[0], file: "", line: null, rule: "Identity" },
            ],
            advisories: [],
        });
        expect(statement).toMatch(
            /1\. \[eVault is the source of truth\][\s\S]*2\. \[Identity\] —/,
        );
    });
});
