import {
    accreditationKey,
    currentAccreditations,
    listAccreditations,
    listSubmissions,
} from "$lib/server/aaas";
import { jobStore } from "$lib/server/auto-review/worker";
import { autoReviewEnabled, autoReviewerEName } from "$lib/server/env";
import type { Accreditation } from "$lib/server/ontology";
import { submissionSupersedesDecision } from "$lib/server/submission-proof";
import { error } from "@sveltejs/kit";
import type { PageServerLoad } from "./$types";

/** Where an application stands, in the applicant's terms. */
export type Stage = "received" | "reviewing" | "human" | "decided";

/**
 * Public: an applicant follows their application here without signing in.
 * It shows only what the published decision records already say, plus the
 * review's progress, so nothing here is more than anyone could read already.
 */
export const load: PageServerLoad = async ({ params }) => {
    const ename = decodeURIComponent(params.ename);

    const [submissions, decisions, job] = await Promise.all([
        listSubmissions().catch(() => []),
        currentAccreditations().catch(() => new Map<string, Accreditation>()),
        jobStore()
            .latestFor(ename)
            .catch(() => null),
    ]);
    const submission = submissions.find((s) => s.ename === ename) ?? null;

    let decision: Accreditation | null = null;
    if (submission) {
        const recorded =
            decisions.get(accreditationKey(ename, submission.version)) ?? null;
        if (
            recorded &&
            !submissionSupersedesDecision(submission.submissionProof, recorded)
        ) {
            decision = recorded;
        }
    } else {
        // No longer in submission: show its most recent decision, if any.
        const all = await listAccreditations().catch(() => []);
        decision =
            all
                .filter((d) => d.platformEName === ename)
                .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))[0] ??
            null;
    }

    if (!submission && !decision && !job) {
        throw error(404, "There is no application for this platform.");
    }

    let stage: Stage;
    if (decision) stage = "decided";
    else if (job?.status === "reviewing") stage = "reviewing";
    else if (job?.status === "needs-human" || job?.status === "skipped") {
        stage = "human";
    } else if (job?.status === "granted" || job?.status === "denied") {
        // Written, but not yet back through the directory.
        stage = "decided";
    } else if (job || autoReviewEnabled()) stage = "received";
    else stage = "human";

    const shown =
        decision ??
        (job && (job.status === "granted" || job.status === "denied")
            ? {
                  decision: job.status,
                  level: job.level,
                  statement: job.statement ?? "",
                  createdAt: job.finishedAt ?? job.queuedAt,
                  reviewedByEName: autoReviewerEName(),
              }
            : null);

    return {
        ename,
        name:
            submission?.displayName ||
            submission?.platformName ||
            decision?.platformName ||
            job?.displayName ||
            ename,
        version:
            submission?.version ?? decision?.platformVersion ?? job?.version,
        stage,
        decision: shown && {
            decision: shown.decision,
            level: shown.level,
            statement: shown.statement,
            createdAt: shown.createdAt,
            automated:
                !!autoReviewerEName() &&
                shown.reviewedByEName === autoReviewerEName(),
        },
    };
};
