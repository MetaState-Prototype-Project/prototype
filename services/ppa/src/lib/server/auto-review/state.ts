/**
 * The automated reviewer's job ledger: one JSON file per signed application.
 *
 * Decisions themselves live in the platform's eVault; this only records what
 * the reviewer is doing, so the applicant can watch it and a restart picks up
 * where it left off.
 */

import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Submission } from "../ontology";

export type JobStatus =
    | "queued"
    | "reviewing"
    | "granted"
    | "denied"
    | "needs-human"
    | "skipped";

export interface Finding {
    rule: string;
    file: string;
    line: number | null;
    problem: string;
    fix: string;
}

export interface AutoReviewJob {
    /** sha256 of the application's signature: one job per signed application. */
    key: string;
    ename: string;
    platformName: string;
    displayName: string;
    version: string;
    status: JobStatus;
    queuedAt: string;
    startedAt: string | null;
    finishedAt: string | null;
    attempts: number;
    summary: string | null;
    blocking: Finding[];
    advisories: Finding[];
    level: string | null;
    statement: string | null;
    /** Why the job stopped short of a decision; never shown to the applicant. */
    error: string | null;
    /**
     * Reviewed again after something it was denied for changed, such as an
     * ontology pull request merging. May replace the reviewer's own denial,
     * never a human's decision.
     */
    recheck?: boolean;
}

/**
 * Each signed application, including every reapplication, has its own
 * signature, so keying on it reviews each one exactly once.
 */
export function jobKey(submission: Submission): string {
    return createHash("sha256")
        .update(submission.submissionProof.signature)
        .digest("hex");
}

export function newJob(submission: Submission): AutoReviewJob {
    return {
        key: jobKey(submission),
        ename: submission.ename,
        platformName: submission.platformName,
        displayName: submission.displayName,
        version: submission.version,
        status: "queued",
        queuedAt: new Date().toISOString(),
        startedAt: null,
        finishedAt: null,
        attempts: 0,
        summary: null,
        blocking: [],
        advisories: [],
        level: null,
        statement: null,
        error: null,
    };
}

export class JobStore {
    constructor(private readonly dir: string) {}

    private file(key: string): string {
        if (!/^[0-9a-f]{64}$/.test(key)) throw new Error(`bad job key ${key}`);
        return path.join(this.dir, `${key}.json`);
    }

    async get(key: string): Promise<AutoReviewJob | null> {
        try {
            return JSON.parse(await readFile(this.file(key), "utf8"));
        } catch {
            return null;
        }
    }

    /** Written to a temp file and renamed, so a crash never leaves half a job. */
    async put(job: AutoReviewJob): Promise<void> {
        await mkdir(this.dir, { recursive: true });
        const target = this.file(job.key);
        const temp = `${target}.${process.pid}.tmp`;
        await writeFile(temp, `${JSON.stringify(job, null, 2)}\n`);
        await rename(temp, target);
    }

    async list(): Promise<AutoReviewJob[]> {
        let names: string[];
        try {
            names = await readdir(this.dir);
        } catch {
            return [];
        }
        const jobs = await Promise.all(
            names
                .filter((n) => /^[0-9a-f]{64}\.json$/.test(n))
                .map((n) => this.get(n.slice(0, -5))),
        );
        return jobs.filter((j): j is AutoReviewJob => j !== null);
    }

    /** The most recent job for a platform, for its status page. */
    async latestFor(ename: string): Promise<AutoReviewJob | null> {
        const jobs = (await this.list()).filter((j) => j.ename === ename);
        jobs.sort((a, b) => (a.queuedAt < b.queuedAt ? 1 : -1));
        return jobs[0] ?? null;
    }

    /**
     * Puts denied applications back in the queue for another review. Returns
     * how many were re-queued.
     */
    async recheck(keys: string[]): Promise<number> {
        let count = 0;
        for (const key of keys) {
            const job = await this.get(key);
            if (job?.status !== "denied") continue;
            await this.put({
                ...job,
                status: "queued",
                recheck: true,
                attempts: 0,
                startedAt: null,
                finishedAt: null,
                error: null,
            });
            count++;
        }
        return count;
    }

    /**
     * A job interrupted mid-review by a restart goes back in the queue rather
     * than sitting at "reviewing" forever.
     */
    async requeueInterrupted(): Promise<number> {
        let count = 0;
        for (const job of await this.list()) {
            if (job.status === "reviewing") {
                await this.put({ ...job, status: "queued" });
                count++;
            }
        }
        return count;
    }
}
