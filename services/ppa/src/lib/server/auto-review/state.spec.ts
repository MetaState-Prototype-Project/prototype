import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Submission } from "../ontology";
import { JobStore, jobKey, newJob } from "./state";

const submission = (ename: string, signature: string) =>
    ({
        ename,
        platformName: "demo",
        displayName: "Demo",
        version: "1.0.0",
        submissionProof: { signature },
    }) as unknown as Submission;

describe("JobStore", () => {
    let dir: string;
    let store: JobStore;

    beforeEach(async () => {
        dir = await mkdtemp(path.join(tmpdir(), "ppa-jobs-"));
        store = new JobStore(dir);
    });
    afterEach(async () => {
        await rm(dir, { recursive: true, force: true });
    });

    it("keys each signed application separately, reapplications included", () => {
        expect(jobKey(submission("@a", "sig-1"))).toBe(
            jobKey(submission("@a", "sig-1")),
        );
        expect(jobKey(submission("@a", "sig-1"))).not.toBe(
            jobKey(submission("@a", "sig-2")),
        );
    });

    it("round-trips jobs and finds the latest one for a platform", async () => {
        const first = {
            ...newJob(submission("@a", "sig-1")),
            queuedAt: "2026-12-01T00:00:00Z",
        };
        const second = {
            ...newJob(submission("@a", "sig-2")),
            queuedAt: "2026-12-02T00:00:00Z",
        };
        const other = newJob(submission("@b", "sig-3"));
        await Promise.all([
            store.put(first),
            store.put(second),
            store.put(other),
        ]);

        expect(await store.get(first.key)).toEqual(first);
        expect(await store.list()).toHaveLength(3);
        expect((await store.latestFor("@a"))?.key).toBe(second.key);
        expect(await store.latestFor("@nobody")).toBeNull();
    });

    it("puts jobs interrupted mid-review back in the queue", async () => {
        const interrupted = {
            ...newJob(submission("@a", "sig-1")),
            status: "reviewing" as const,
        };
        const done = {
            ...newJob(submission("@b", "sig-2")),
            status: "granted" as const,
        };
        await store.put(interrupted);
        await store.put(done);

        expect(await store.requeueInterrupted()).toBe(1);
        expect((await store.get(interrupted.key))?.status).toBe("queued");
        expect((await store.get(done.key))?.status).toBe("granted");
    });

    it("re-queues only denials for a recheck", async () => {
        const denied = {
            ...newJob(submission("@a", "sig-1")),
            status: "denied" as const,
            attempts: 1,
        };
        const granted = {
            ...newJob(submission("@b", "sig-2")),
            status: "granted" as const,
        };
        await store.put(denied);
        await store.put(granted);

        expect(
            await store.recheck([denied.key, granted.key, "f".repeat(64)]),
        ).toBe(1);
        expect(await store.get(denied.key)).toMatchObject({
            status: "queued",
            recheck: true,
            attempts: 0,
        });
        expect((await store.get(granted.key))?.status).toBe("granted");
    });

    it("refuses keys that are not job hashes", async () => {
        await expect(store.get("../../etc/passwd")).resolves.toBeNull();
        await expect(
            store.put({ ...newJob(submission("@a", "s")), key: "../x" }),
        ).rejects.toThrow("bad job key");
    });

    it("lists nothing before the directory exists", async () => {
        expect(await new JobStore(path.join(dir, "missing")).list()).toEqual(
            [],
        );
    });
});
