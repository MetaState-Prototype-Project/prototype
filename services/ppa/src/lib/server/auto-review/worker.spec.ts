import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Submission } from "../ontology";
import type { ReviewDeps } from "./review";
import { JobStore, jobKey, newJob } from "./state";

let submissions: Submission[] = [];
let decisions = new Map<string, unknown>();

vi.mock("../aaas", () => ({
    accreditationKey: (e: string, v: string) => `${e}@${v}`,
    currentAccreditations: async () => decisions,
    listSubmissions: async () => submissions,
}));
vi.mock("../submission-proof", () => ({
    submissionSupersedesDecision: () => false,
}));

let reviewImpl: () => Promise<unknown> = async () => ({ status: "skipped" });
vi.mock("./review", () => ({
    reviewSubmission: () => reviewImpl(),
}));

const { enqueueUndecided, probeUrl, processQueue } = await import("./worker");

const submission = (ename: string, signature: string) =>
    ({
        ename,
        platformName: "demo",
        displayName: "Demo",
        version: "1.0.0",
        submissionProof: { signature },
    }) as unknown as Submission;

describe("probeUrl", () => {
    it("only fetches public https addresses", async () => {
        expect(await probeUrl("http://demo.example")).toMatchObject({
            reachable: false,
            detail: "the URL must use https",
        });
        for (const host of [
            "127.0.0.1",
            "10.1.2.3",
            "192.168.0.4",
            "169.254.169.254",
            "[::1]",
            // URL normalises these to ::ffff:7f00:1 and ::ffff:a00:1.
            "[::ffff:127.0.0.1]",
            "[::ffff:10.0.0.1]",
        ]) {
            expect(await probeUrl(`https://${host}/`)).toMatchObject({
                reachable: false,
                detail: "the host is not a public address",
            });
        }
        expect((await probeUrl("not a url")).reachable).toBe(false);
    });
});

describe("the queue", () => {
    let dir: string;
    let store: JobStore;
    const deps = {} as ReviewDeps;

    beforeEach(async () => {
        dir = await mkdtemp(path.join(tmpdir(), "ppa-worker-"));
        store = new JobStore(dir);
        submissions = [];
        decisions = new Map();
    });
    afterEach(async () => {
        await rm(dir, { recursive: true, force: true });
    });

    it("queues each undecided application once, and leaves decided ones alone", async () => {
        submissions = [submission("@a", "sig-a"), submission("@b", "sig-b")];
        decisions.set("@b@1.0.0", { decision: "granted" });

        await enqueueUndecided(store);
        await enqueueUndecided(store);

        const jobs = await store.list();
        expect(jobs.map((j) => j.ename)).toEqual(["@a"]);
    });

    it("records the outcome of a review", async () => {
        submissions = [submission("@a", "sig-a")];
        await store.put(newJob(submissions[0]));
        reviewImpl = async () => ({
            status: "denied",
            level: null,
            statement: "Fix these.",
            report: {
                verdict: "fail",
                summary: "s",
                blocking: [],
                advisories: [],
            },
        });

        await processQueue(store, deps);

        expect(await store.get(jobKey(submissions[0]))).toMatchObject({
            status: "denied",
            statement: "Fix these.",
            attempts: 1,
        });
    });

    it("retries failures, then hands the application to a human instead of denying it", async () => {
        submissions = [submission("@a", "sig-a")];
        await store.put(newJob(submissions[0]));
        reviewImpl = async () => {
            throw new Error("codex exec failed: timed out");
        };

        await processQueue(store, deps);
        expect((await store.get(jobKey(submissions[0])))?.status).toBe(
            "queued",
        );
        await processQueue(store, deps);
        await processQueue(store, deps);

        expect(await store.get(jobKey(submissions[0]))).toMatchObject({
            status: "needs-human",
            attempts: 3,
            error: "codex exec failed: timed out",
        });
    });

    it("drops a job whose application left the queue", async () => {
        const gone = submission("@a", "sig-a");
        await store.put(newJob(gone));

        await processQueue(store, deps);

        expect((await store.get(jobKey(gone)))?.status).toBe("skipped");
    });
});
