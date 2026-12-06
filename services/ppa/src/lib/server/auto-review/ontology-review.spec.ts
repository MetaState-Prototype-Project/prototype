import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Submission } from "../ontology";
import type { CodexReport } from "./codex";
import type { GitHub, PullFile, PullState, PullSummary } from "./github";
import {
    type OntologyDeps,
    PullReviewStore,
    reviewOntologies,
    watchPullRequests,
} from "./ontology-review";
import { type Registry, schemaEntry } from "./registry";
import { jobKey } from "./state";

const DIR = "services/ontology/schemas";
const NEW_ID = "3f8b2c1e-9d4a-4e7b-8c2f-6a1d5e9b7c40";
const OLD_ID = "550e8400-e29b-41d4-a716-446655440001";

const domainFile = JSON.stringify({
    $schema: "http://json-schema.org/draft-07/schema#",
    schemaId: "d4fb2883-dd78-47a2-b5fa-e2df1af268c5",
    title: "Domain",
    domain: "governance",
    type: "object",
    properties: { id: { oneOf: [{ const: "mobility" }, { const: "social" }] } },
});
const postFile = JSON.stringify({
    $schema: "http://json-schema.org/draft-07/schema#",
    schemaId: OLD_ID,
    title: "SocialMediaPost",
    domain: "social",
    type: "object",
    properties: { content: { type: "string", description: "Text" } },
    additionalProperties: false,
});
const shipmentFile = JSON.stringify({
    $schema: "http://json-schema.org/draft-07/schema#",
    schemaId: NEW_ID,
    title: "Shipment",
    domain: "mobility",
    type: "object",
    properties: {
        shipper: { type: "string", description: "eName of the shipper" },
    },
    additionalProperties: false,
});

const PASS: CodexReport = {
    verdict: "pass",
    summary: "A generic shipment record.",
    blocking: [],
    advisories: [],
};

function submission(requestedOntologies: string[]): Submission {
    return {
        ename: "@platform",
        platformName: "demo",
        displayName: "Demo",
        version: "1.0.0",
        requestedOntologies,
        submissionProof: { signature: "signed-application" },
    } as unknown as Submission;
}

/** Each pull request's current head commit; `sha<n>` unless moved. */
type Commits = Record<number, string>;
const headOf = (commits: Commits, n: number) => commits[n] ?? `sha${n}`;

function fakeRegistry(
    heads: Record<string, Record<string, string>>,
    commits: Commits,
) {
    const files: Record<string, string> = {
        [`${DIR}/domain.json`]: domainFile,
        [`${DIR}/socialMediaPost.json`]: postFile,
    };
    const main = new Map(
        Object.entries(files)
            .map(([p, raw]) => schemaEntry(p, raw))
            .filter((e) => e !== null)
            .map((e) => [e.id, e]),
    );
    const state = { overlays: 0, cleanedUp: false };
    const registry: Registry = {
        dir: "/tmp/registry",
        main,
        mainFile: async (p) => files[p] ?? null,
        fetchPull: async (n) => headOf(commits, n),
        read: async (commit, p) => heads[commit]?.[p] ?? null,
        overlay: async () => {
            state.overlays++;
        },
        cleanup: async () => {
            state.cleanedUp = true;
        },
    };
    return { registry, state };
}

function fakeGitHub(options: {
    pulls: PullSummary[];
    files: Record<number, PullFile[]>;
    state?: Partial<PullState>;
    commits: Commits;
}) {
    const calls = {
        comments: [] as Array<[number, string]>,
        merges: [] as Array<[number, string]>,
    };
    const github: GitHub = {
        openPullsTouching: async () => options.pulls,
        pullFiles: async (n) => options.files[n] ?? [],
        pullState: async (n) => ({
            state: "OPEN",
            headSha: headOf(options.commits, n),
            mergeable: "MERGEABLE",
            failingChecks: [],
            ...options.state,
        }),
        comment: async (n, body) => {
            calls.comments.push([n, body]);
        },
        merge: async (n, sha) => {
            calls.merges.push([n, sha]);
        },
    };
    return { github, calls };
}

const pull = (number: number): PullSummary => ({
    number,
    title: `Add schemas ${number}`,
    url: `https://github.com/o/r/pull/${number}`,
    author: "someone",
    headSha: `sha${number}`,
    isDraft: false,
    baseRef: "main",
});

const addsShipment = (file = "shipment.json"): PullFile[] => [
    {
        path: `${DIR}/${file}`,
        status: "added",
        previousPath: null,
        patch: `+  "schemaId": "${NEW_ID}",`,
    },
];

let dir: string;
beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "ppa-ontology-spec-"));
});
afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
});

function setup(options: {
    heads: Record<string, Record<string, string>>;
    commits?: Commits;
    pulls: PullSummary[];
    files: Record<number, PullFile[]>;
    report?: CodexReport;
    state?: Partial<PullState>;
    pullRequests?: boolean;
}) {
    const commits = options.commits ?? {};
    const { registry, state } = fakeRegistry(options.heads, commits);
    const { github, calls } = fakeGitHub({ ...options, commits });
    let codexRuns = 0;
    const deps: OntologyDeps = {
        pullRequests: options.pullRequests ?? true,
        registry: async () => registry,
        github: () => github,
        rules: async () => "rules",
        codex: async () => {
            codexRuns++;
            return options.report ?? PASS;
        },
        store: new PullReviewStore(dir),
        wait: async () => {},
    };
    return { deps, calls, state, codexRuns: () => codexRuns };
}

describe("reviewOntologies", () => {
    it("does nothing on GitHub when every requested ontology is registered", async () => {
        const { deps, calls, state } = setup({
            heads: {},
            pulls: [pull(1)],
            files: {},
        });
        const outcome = await reviewOntologies(submission([OLD_ID]), deps);

        expect(outcome).toEqual({
            registered: [
                {
                    id: OLD_ID,
                    title: "SocialMediaPost",
                    domain: "social",
                    declared: true,
                },
            ],
            merged: [],
            pending: [],
            blocking: [],
        });
        expect(calls.comments).toEqual([]);
        expect(state.cleanedUp).toBe(true);
    });

    it("finds the pull request for a schema id that is only in the code", async () => {
        const { deps, calls } = setup({
            heads: { sha12: { [`${DIR}/shipment.json`]: shipmentFile } },
            pulls: [pull(12)],
            files: { 12: addsShipment() },
        });
        // GitW3 platforms list domains, not ontologies: the ids come from code,
        // mixed with unrelated UUIDs such as eNames.
        const unrelated = "31673f11-57e1-5c74-bae7-c54e913a445d";
        const outcome = await reviewOntologies(submission([]), deps, [
            NEW_ID.toUpperCase(),
            OLD_ID,
            unrelated,
        ]);

        expect(calls.merges).toEqual([[12, "sha12"]]);
        expect(outcome.registered).toEqual([
            expect.objectContaining({
                title: "SocialMediaPost",
                declared: false,
            }),
            expect.objectContaining({ title: "Shipment", declared: false }),
        ]);
        // An id that matches nothing is just some other UUID.
        expect(outcome.blocking).toEqual([]);
    });

    it("lists what is still waiting in a pull request, for Codex to know", async () => {
        const { deps } = setup({
            heads: { sha12: { [`${DIR}/shipment.json`]: shipmentFile } },
            pulls: [pull(12)],
            files: { 12: addsShipment() },
            report: {
                verdict: "fail",
                summary: "s",
                blocking: [
                    {
                        rule: "Naming",
                        file: "",
                        line: null,
                        problem: "p",
                        fix: "f",
                    },
                ],
                advisories: [],
            },
        });
        const outcome = await reviewOntologies(submission([]), deps, [NEW_ID]);
        expect(outcome.pending).toEqual([
            {
                id: NEW_ID,
                title: "Shipment",
                url: "https://github.com/o/r/pull/12",
            },
        ]);
        expect(outcome.blocking).toHaveLength(1);
    });

    it("merges a passing pull request that adds a requested ontology", async () => {
        const { deps, calls, state } = setup({
            heads: { sha12: { [`${DIR}/shipment.json`]: shipmentFile } },
            pulls: [pull(11), pull(12)],
            files: { 11: [], 12: addsShipment() },
        });
        const outcome = await reviewOntologies(
            submission([OLD_ID, NEW_ID]),
            deps,
        );

        expect(calls.merges).toEqual([[12, "sha12"]]);
        expect(state.overlays).toBe(1);
        expect(outcome.blocking).toEqual([]);
        expect(outcome.merged).toEqual([
            {
                number: 12,
                url: "https://github.com/o/r/pull/12",
                titles: ["Shipment"],
            },
        ]);
        expect(outcome.registered.map((o) => o.domain)).toEqual([
            "social",
            "mobility",
        ]);
        expect(calls.comments[0][1]).toContain(
            "Automated ontology review: merged",
        );
    });

    it("comments with the fixes and does not merge when Codex finds a breach", async () => {
        const { deps, calls } = setup({
            heads: { sha12: { [`${DIR}/shipment.json`]: shipmentFile } },
            pulls: [pull(12)],
            files: { 12: addsShipment() },
            report: {
                verdict: "fail",
                summary: "Carries sync state.",
                blocking: [
                    {
                        rule: "Data only",
                        file: `${DIR}/shipment.json`,
                        line: 9,
                        problem: "lastSyncedAt is sync bookkeeping.",
                        fix: "Remove lastSyncedAt.",
                    },
                ],
                advisories: [],
            },
        });
        const outcome = await reviewOntologies(submission([NEW_ID]), deps);

        expect(calls.merges).toEqual([]);
        expect(calls.comments).toHaveLength(1);
        expect(calls.comments[0][1]).toContain(
            "1. **Data only** `shipment.json:9`: lastSyncedAt is sync bookkeeping.",
        );
        expect(outcome.blocking).toEqual([
            expect.objectContaining({
                rule: "Ontology registration",
                problem: expect.stringContaining(
                    "Shipment is proposed in https://github.com/o/r/pull/12",
                ),
            }),
        ]);
    });

    it("reviews each pull request head once, and never repeats a comment", async () => {
        const options = {
            heads: { sha12: { [`${DIR}/shipment.json`]: shipmentFile } },
            pulls: [pull(12)],
            files: { 12: addsShipment() },
            report: {
                ...PASS,
                verdict: "fail" as const,
                blocking: [
                    {
                        rule: "Naming",
                        file: "",
                        line: null,
                        problem: "p",
                        fix: "f",
                    },
                ],
            },
        };
        const first = setup(options);
        await reviewOntologies(submission([NEW_ID]), first.deps);
        const second = setup(options);
        await reviewOntologies(submission([NEW_ID]), second.deps);

        expect(first.codexRuns()).toBe(1);
        expect(second.codexRuns()).toBe(0);
        expect(second.calls.comments).toEqual([]);
    });

    it("keeps quiet on records whose comment predates the findings key", async () => {
        const options = {
            heads: { sha12: { [`${DIR}/shipment.json`]: shipmentFile } },
            pulls: [pull(12)],
            files: { 12: addsShipment() },
            report: {
                ...PASS,
                verdict: "fail" as const,
                blocking: [
                    {
                        rule: "Naming",
                        file: "",
                        line: null,
                        problem: "p",
                        fix: "f",
                    },
                ],
            },
        };
        const { deps, calls } = setup(options);
        await deps.store.put({
            ...(await deps.store.get(12)),
            comments: ["0".repeat(64)],
        });
        await reviewOntologies(submission([NEW_ID]), deps);
        expect(calls.comments).toEqual([]);

        // New findings after that are posted as usual.
        const next = setup({
            ...options,
            heads: { sha12b: { [`${DIR}/shipment.json`]: shipmentFile } },
            commits: { 12: "sha12b" },
            report: {
                ...options.report,
                blocking: [
                    {
                        rule: "Naming",
                        file: "",
                        line: null,
                        problem: "q",
                        fix: "f",
                    },
                ],
            },
        });
        await reviewOntologies(submission([NEW_ID]), next.deps);
        expect(next.calls.comments).toHaveLength(1);
    });

    it("never sends a pull request that breaks an exact rule to Codex", async () => {
        const { deps, calls, codexRuns } = setup({
            heads: { sha12: { [`${DIR}/package.json`]: shipmentFile } },
            pulls: [pull(12)],
            files: {
                12: [
                    ...addsShipment("package.json"),
                    {
                        path: "services/ppa/src/hooks.server.ts",
                        status: "modified",
                        previousPath: null,
                        patch: "+x",
                    },
                ],
            },
        });
        const outcome = await reviewOntologies(submission([NEW_ID]), deps);

        expect(codexRuns()).toBe(0);
        expect(calls.merges).toEqual([]);
        expect(calls.comments[0][1]).toContain(
            "Rename the file to shipment.json",
        );
        expect(calls.comments[0][1]).toContain(
            "outside services/ontology/schemas",
        );
        expect(outcome.blocking).toHaveLength(1);
    });

    it("does not merge a pull request that conflicts with main", async () => {
        const { deps, calls } = setup({
            heads: { sha12: { [`${DIR}/shipment.json`]: shipmentFile } },
            pulls: [pull(12)],
            files: { 12: addsShipment() },
            state: { mergeable: "CONFLICTING" },
        });
        await reviewOntologies(submission([NEW_ID]), deps);

        expect(calls.merges).toEqual([]);
        expect(calls.comments[0][1]).toContain("conflicts with main");
    });

    it("retries instead of reviewing a pull request that moved mid-review", async () => {
        const { deps, calls } = setup({
            heads: { sha12: { [`${DIR}/shipment.json`]: shipmentFile } },
            pulls: [pull(12)],
            files: { 12: addsShipment() },
            state: { headSha: "newer" },
        });
        await expect(
            reviewOntologies(submission([NEW_ID]), deps),
        ).rejects.toThrow("moved");
        expect(calls.merges).toEqual([]);
    });

    it("reports an ontology no pull request adds", async () => {
        const { deps } = setup({
            heads: {},
            pulls: [pull(12)],
            files: { 12: [] },
        });
        const outcome = await reviewOntologies(submission([NEW_ID]), deps);

        expect(outcome.blocking).toEqual([
            expect.objectContaining({
                problem: expect.stringContaining(
                    "no open pull request adds it",
                ),
            }),
        ]);
    });

    it("leaves GitHub alone when pull request review is off", async () => {
        const { deps, calls } = setup({
            heads: { sha12: { [`${DIR}/shipment.json`]: shipmentFile } },
            pulls: [pull(12)],
            files: { 12: addsShipment() },
            pullRequests: false,
        });
        const outcome = await reviewOntologies(submission([NEW_ID]), deps);

        expect(calls.merges).toEqual([]);
        expect(calls.comments).toEqual([]);
        expect(outcome.blocking[0].problem).toContain(
            "not in the registry yet",
        );
    });

    describe("watching pull requests it asked changes of", () => {
        const failing: CodexReport = {
            verdict: "fail",
            summary: "Carries sync state.",
            blocking: [
                {
                    rule: "Data only",
                    file: "",
                    line: null,
                    problem: "lastSyncedAt is sync bookkeeping.",
                    fix: "Remove it.",
                },
            ],
            advisories: [],
        };
        const app = submission([NEW_ID]);

        async function askedForChanges() {
            const first = setup({
                heads: { sha12: { [`${DIR}/shipment.json`]: shipmentFile } },
                pulls: [pull(12)],
                files: { 12: addsShipment() },
                report: failing,
            });
            await reviewOntologies(app, first.deps);
            expect(first.calls.comments).toHaveLength(1);
        }

        it("merges once a new push passes, and hands back the waiting applications", async () => {
            await askedForChanges();
            const later = setup({
                heads: { sha12b: { [`${DIR}/shipment.json`]: shipmentFile } },
                commits: { 12: "sha12b" },
                pulls: [],
                files: { 12: addsShipment() },
            });
            const waiting = await watchPullRequests(later.deps);

            expect(later.calls.merges).toEqual([[12, "sha12b"]]);
            expect(later.calls.comments[0][1]).toContain("merged");
            expect(waiting).toEqual([jobKey(app)]);
            // Merged, so it is no longer watched.
            expect(await watchPullRequests(later.deps)).toEqual([]);
        });

        it("leaves an unchanged pull request alone: no new review, no new comment", async () => {
            await askedForChanges();
            const later = setup({
                heads: { sha12: { [`${DIR}/shipment.json`]: shipmentFile } },
                pulls: [],
                files: { 12: addsShipment() },
                report: PASS,
            });
            expect(await watchPullRequests(later.deps)).toEqual([]);
            expect(later.codexRuns()).toBe(0);
            expect(later.calls.comments).toEqual([]);
            expect(later.calls.merges).toEqual([]);
        });

        it("hands back the waiting applications when someone else merges it", async () => {
            await askedForChanges();
            const later = setup({
                heads: {},
                pulls: [],
                files: {},
                state: { state: "MERGED" },
            });
            expect(await watchPullRequests(later.deps)).toEqual([jobKey(app)]);
            expect(later.calls.merges).toEqual([]);
            expect(await watchPullRequests(later.deps)).toEqual([]);
        });

        it("does nothing when pull request review is off", async () => {
            await askedForChanges();
            const later = setup({
                heads: {},
                pulls: [],
                files: {},
                pullRequests: false,
            });
            expect(await watchPullRequests(later.deps)).toEqual([]);
        });
    });
});
