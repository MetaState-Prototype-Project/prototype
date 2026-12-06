/**
 * A clean copy of exactly the commit the applicant signed, for review.
 */

import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
const GIT_TIMEOUT_MS = 120_000;

export interface Checkout {
    dir: string;
    cleanup: () => Promise<void>;
}

/** `owner/name`, as the signed release statement carries it. */
const REPOSITORY = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const COMMIT = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

export function repositoryCloneUrl(base: string, repository: string): string {
    if (!REPOSITORY.test(repository) || repository.includes("..")) {
        throw new Error(`Not a repository name: ${repository}`);
    }
    return new URL(
        `${repository}.git`,
        base.endsWith("/") ? base : `${base}/`,
    ).toString();
}

/**
 * Fetches `commit` from the forge into a fresh temporary directory and checks
 * it out detached. Fetching the commit directly is tried first; forges that
 * refuse to serve an unadvertised commit get a full fetch instead. The
 * resulting HEAD is compared with the signed commit, so a review can never be
 * of different code than the applicant signed.
 */
export async function checkoutCommit(options: {
    baseUrl: string;
    repository: string;
    commit: string;
    authHeader?: string;
}): Promise<Checkout> {
    const commit = options.commit.toLowerCase();
    if (!COMMIT.test(commit)) throw new Error(`Not a commit id: ${commit}`);
    const url = repositoryCloneUrl(options.baseUrl, options.repository);

    const dir = await mkdtemp(path.join(tmpdir(), "ppa-review-"));
    const cleanup = () => rm(dir, { recursive: true, force: true });

    // The auth header travels in git's environment, never on the command line
    // where any local user could read it from the process list.
    const env: NodeJS.ProcessEnv = {
        ...process.env,
        GIT_TERMINAL_PROMPT: "0",
        ...(options.authHeader
            ? {
                  GIT_CONFIG_COUNT: "1",
                  GIT_CONFIG_KEY_0: "http.extraHeader",
                  GIT_CONFIG_VALUE_0: options.authHeader,
              }
            : {}),
    };
    const git = (...args: string[]) =>
        run("git", args, { cwd: dir, env, timeout: GIT_TIMEOUT_MS });

    try {
        await git("init", "-q");
        await git("remote", "add", "origin", url);
        try {
            await git("fetch", "-q", "--depth", "1", "origin", commit);
        } catch {
            await git("fetch", "-q", "origin");
        }
        await git("-c", "advice.detachedHead=false", "checkout", "-q", commit);
        const { stdout } = await git("rev-parse", "HEAD");
        if (stdout.trim() !== commit) {
            throw new Error(
                `Checked out ${stdout.trim()}, expected the signed ${commit}`,
            );
        }
        return { dir, cleanup };
    } catch (error) {
        await cleanup();
        throw error;
    }
}
