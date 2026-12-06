/**
 * The automated reviewer's loop: find applications nobody has decided, review
 * them one at a time, and keep the job ledger the status page reads.
 */

import {
    accreditationKey,
    currentAccreditations,
    listSubmissions,
} from "../aaas";
import { assess, recordDecision } from "../decision";
import {
    autoReviewDir,
    autoReviewEnabled,
    autoReviewerEName,
    codexBin,
    codexModel,
    ghBin,
    gitAuthHeader,
    ontologyPrReviewEnabled,
    ontologyRepository,
    repositoryBaseUrl,
} from "../env";
import { loadFramework } from "../framework";
import type { Accreditation, Submission } from "../ontology";
import { submissionSupersedesDecision } from "../submission-proof";
import { checkoutCommit } from "./checkout";
import { scanUuids } from "./code-ids";
import { runCodex } from "./codex";
import { ghCli } from "./github";
import {
    type OntologyDeps,
    PullReviewStore,
    reviewOntologies,
    watchPullRequests,
} from "./ontology-review";
import { buildPrompt, loadOntologyRules, loadRules } from "./prompt";
import { openRegistry } from "./registry";
import { type ReviewDeps, reviewSubmission } from "./review";
import { JobStore, jobKey, newJob } from "./state";

const POLL_MS = 60_000;
const FIRST_POLL_MS = 5_000;
const CODEX_TIMEOUT_MS = 15 * 60_000;
/** A job that fails this many times goes to a human instead of retrying. */
const MAX_ATTEMPTS = 3;
/** How often ontology pull requests with changes asked of them are re-checked. */
const WATCH_MS = 5 * 60_000;

export function jobStore(): JobStore {
    return new JobStore(autoReviewDir());
}

/** Whether a decision is in force for this exact signed application. */
function inForce(
    submission: Submission,
    decisions: Map<string, Accreditation>,
): boolean {
    const decision = decisions.get(
        accreditationKey(submission.ename, submission.version),
    );
    return (
        !!decision &&
        !submissionSupersedesDecision(submission.submissionProof, decision)
    );
}

const codex = (dir: string, prompt: string) =>
    runCodex({
        bin: codexBin(),
        model: codexModel() || undefined,
        dir,
        prompt,
        timeoutMs: CODEX_TIMEOUT_MS,
    });

function ontologyDeps(): OntologyDeps {
    const repository = ontologyRepository();
    return {
        pullRequests: ontologyPrReviewEnabled(),
        registry: () => openRegistry(repository),
        github: () => ghCli(ghBin(), repository),
        rules: () => loadOntologyRules(),
        codex,
        store: new PullReviewStore(autoReviewDir()),
    };
}

function productionDeps(): ReviewDeps {
    const reviewer = autoReviewerEName();
    const ontologies = ontologyDeps();
    return {
        reviewer,
        framework: loadFramework,
        checkout: (submission) => {
            const baseUrl = repositoryBaseUrl();
            if (!baseUrl) throw new Error("PPA_REPOSITORY_BASE_URL is not set");
            const statement = submission.submissionProof.statement;
            return checkoutCommit({
                baseUrl,
                repository: statement.repository,
                commit: statement.manifestCommitId,
                authHeader: gitAuthHeader() || undefined,
            });
        },
        rules: () => loadRules(),
        prompt: buildPrompt,
        codex,
        schemaIds: scanUuids,
        ontologies: (submission, codeIds) =>
            reviewOntologies(submission, ontologies, codeIds),
        assess: (submission, answers) =>
            assess(submission, answers, "automated"),
        current: async (submission) => {
            const latest = (await listSubmissions()).find(
                (s) => s.ename === submission.ename,
            );
            return !!latest && jobKey(latest) === jobKey(submission);
        },
        decided: async (submission, recheck) => {
            const decisions = await currentAccreditations();
            if (!inForce(submission, decisions)) return false;
            const decision = decisions.get(
                accreditationKey(submission.ename, submission.version),
            );
            // A recheck may replace the reviewer's own decision, never a
            // human's.
            return !(recheck && decision?.reviewedByEName === reviewer);
        },
        record: recordDecision,
    };
}

/** Queue every application that has no decision and no job yet. */
export async function enqueueUndecided(store: JobStore): Promise<void> {
    const [submissions, decisions] = await Promise.all([
        listSubmissions(),
        currentAccreditations(),
    ]);
    for (const submission of submissions) {
        if (inForce(submission, decisions)) continue;
        if (await store.get(jobKey(submission))) continue;
        await store.put(newJob(submission));
        console.info(
            `[ppa/auto-review] queued ${submission.ename}@${submission.version}`,
        );
    }
}

/** Review every queued job, one at a time. */
export async function processQueue(
    store: JobStore,
    deps: ReviewDeps,
): Promise<void> {
    const queued = (await store.list())
        .filter((j) => j.status === "queued")
        .sort((a, b) => (a.queuedAt < b.queuedAt ? -1 : 1));
    if (queued.length === 0) return;

    const submissions = await listSubmissions();
    for (const job of queued) {
        const submission = submissions.find((s) => jobKey(s) === job.key);
        if (!submission) {
            // Withdrawn or replaced by a newer application, which has its own job.
            await store.put({
                ...job,
                status: "skipped",
                finishedAt: new Date().toISOString(),
                error: "The application is no longer in the queue.",
            });
            continue;
        }

        const started = {
            ...job,
            status: "reviewing" as const,
            startedAt: new Date().toISOString(),
            attempts: job.attempts + 1,
        };
        await store.put(started);
        try {
            const outcome = await reviewSubmission(submission, deps, {
                recheck: !!job.recheck,
            });
            await store.put({
                ...started,
                finishedAt: new Date().toISOString(),
                error: null,
                recheck: false,
                ...(outcome.status === "skipped"
                    ? { status: "skipped" as const }
                    : {
                          status: outcome.status,
                          level: outcome.level,
                          statement: outcome.statement,
                          summary: outcome.report.summary,
                          blocking: outcome.report.blocking,
                          advisories: outcome.report.advisories,
                      }),
            });
            console.info(
                `[ppa/auto-review] ${submission.ename}@${submission.version}: ${outcome.status}`,
            );
        } catch (error) {
            // Infrastructure failures never become a denial: retry, then hand
            // the application to a human.
            const message =
                error instanceof Error ? error.message : String(error);
            const giveUp = started.attempts >= MAX_ATTEMPTS;
            console.error(
                `[ppa/auto-review] ${submission.ename}@${submission.version} attempt ${started.attempts} failed:`,
                message,
            );
            await store.put({
                ...started,
                status: giveUp ? "needs-human" : "queued",
                finishedAt: giveUp ? new Date().toISOString() : null,
                error: message.slice(0, 2000),
            });
        }
    }
}

const RUNNING = Symbol.for("ppa.autoReview");
const globals = globalThis as typeof globalThis & { [RUNNING]?: boolean };

/** Starts the loop once per process, and only when configured. */
export function startAutoReview(): void {
    if (globals[RUNNING] || !autoReviewEnabled()) return;
    globals[RUNNING] = true;

    const store = jobStore();
    const deps = productionDeps();
    const ontologies = ontologyDeps();
    let busy = false;
    let lastWatch = 0;

    const tick = async () => {
        if (busy) return;
        busy = true;
        try {
            await enqueueUndecided(store);
            if (Date.now() - lastWatch >= WATCH_MS) {
                lastWatch = Date.now();
                const waiting = await watchPullRequests(ontologies);
                const n = await store.recheck(waiting);
                if (n > 0) {
                    console.info(
                        `[ppa/auto-review] re-queued ${n} application(s) whose ontology pull request merged`,
                    );
                }
            }
            await processQueue(store, deps);
        } catch (error) {
            console.error("[ppa/auto-review] tick failed:", error);
        } finally {
            busy = false;
            setTimeout(tick, POLL_MS).unref();
        }
    };

    void store.requeueInterrupted().then((n) => {
        if (n > 0)
            console.info(`[ppa/auto-review] re-queued ${n} interrupted job(s)`);
    });
    console.info(`[ppa/auto-review] on, reviewing as ${autoReviewerEName()}`);
    setTimeout(tick, FIRST_POLL_MS).unref();
}
