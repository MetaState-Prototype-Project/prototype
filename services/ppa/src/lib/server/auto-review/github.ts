/**
 * The few GitHub operations the ontology reviewer needs, through the `gh`
 * CLI and whatever account it is logged in as.
 */

import { execFile } from "node:child_process";

const GH_TIMEOUT_MS = 60_000;

export interface PullSummary {
    number: number;
    title: string;
    url: string;
    author: string;
    headSha: string;
    isDraft: boolean;
    baseRef: string;
}

export interface PullFile {
    path: string;
    status: "added" | "modified" | "removed" | "renamed" | string;
    previousPath: string | null;
    /** The diff GitHub shows, absent for very large files. */
    patch: string | null;
}

export interface PullState {
    state: string;
    headSha: string;
    mergeable: "MERGEABLE" | "CONFLICTING" | "UNKNOWN" | string;
    /** Names of checks that have finished unsuccessfully. */
    failingChecks: string[];
}

export interface GitHub {
    /** Open pull requests that touch the given directory. */
    openPullsTouching(dir: string): Promise<PullSummary[]>;
    pullFiles(number: number): Promise<PullFile[]>;
    pullState(number: number): Promise<PullState>;
    comment(number: number, body: string): Promise<void>;
    /** Squash-merges, refusing if the head has moved off `headSha`. */
    merge(number: number, headSha: string): Promise<void>;
}

interface RawPull {
    number: number;
    title?: string;
    url?: string;
    author?: { login?: string } | null;
    headRefOid?: string;
    isDraft?: boolean;
    baseRefName?: string;
    files?: Array<{ path?: string }>;
}

interface RawFile {
    filename: string;
    status: string;
    previous_filename?: string;
    patch?: string;
}

interface RawState {
    state: string;
    headRefOid: string;
    mergeable: string;
    statusCheckRollup?: unknown;
}

const FAILED = new Set([
    "FAILURE",
    "CANCELLED",
    "TIMED_OUT",
    "ACTION_REQUIRED",
    "STARTUP_FAILURE",
    "ERROR",
]);

export function failingChecks(rollup: unknown): string[] {
    if (!Array.isArray(rollup)) return [];
    return rollup
        .filter((c) => {
            const check = c as { conclusion?: string; state?: string };
            return (
                FAILED.has(check.conclusion ?? "") ||
                FAILED.has(check.state ?? "")
            );
        })
        .map((c) => {
            const check = c as { name?: string; context?: string };
            return check.name || check.context || "a check";
        });
}

export function ghCli(bin: string, repository: string): GitHub {
    const gh = (args: string[], input?: string) =>
        new Promise<string>((resolve, reject) => {
            const child = execFile(
                bin,
                args,
                {
                    timeout: GH_TIMEOUT_MS,
                    maxBuffer: 64 * 1024 * 1024,
                    env: {
                        ...process.env,
                        GH_PROMPT_DISABLED: "1",
                        NO_COLOR: "1",
                    },
                },
                (error, stdout, stderr) => {
                    if (error) {
                        reject(
                            new Error(
                                `gh ${args[0]} ${args[1] ?? ""} failed: ${String(stderr).trim().slice(-500) || error.message}`,
                            ),
                        );
                    } else {
                        resolve(stdout);
                    }
                },
            );
            child.stdin?.end(input ?? "");
        });
    const repo = ["--repo", repository];

    return {
        async openPullsTouching(dir) {
            const raw = await gh([
                "pr",
                "list",
                ...repo,
                "--state",
                "open",
                "--limit",
                "300",
                "--json",
                "number,title,url,author,headRefOid,isDraft,baseRefName,files",
            ]);
            const prefix = dir.endsWith("/") ? dir : `${dir}/`;
            return (JSON.parse(raw) as RawPull[])
                .filter((p) =>
                    (p.files ?? []).some((f) => f.path?.startsWith(prefix)),
                )
                .map((p) => ({
                    number: p.number,
                    title: p.title ?? "",
                    url: p.url ?? "",
                    author: p.author?.login ?? "",
                    headSha: p.headRefOid ?? "",
                    isDraft: !!p.isDraft,
                    baseRef: p.baseRefName ?? "",
                }));
        },

        async pullFiles(number) {
            const raw = await gh([
                "api",
                "--paginate",
                "--slurp",
                `repos/${repository}/pulls/${number}/files?per_page=100`,
            ]);
            const pages = JSON.parse(raw) as RawFile[][];
            return pages.flat().map((f) => ({
                path: f.filename,
                status: f.status,
                previousPath: f.previous_filename ?? null,
                patch: typeof f.patch === "string" ? f.patch : null,
            }));
        },

        async pullState(number) {
            const raw = await gh([
                "pr",
                "view",
                String(number),
                ...repo,
                "--json",
                "state,headRefOid,mergeable,statusCheckRollup",
            ]);
            const p = JSON.parse(raw) as RawState;
            return {
                state: p.state,
                headSha: p.headRefOid,
                mergeable: p.mergeable,
                failingChecks: failingChecks(p.statusCheckRollup),
            };
        },

        async comment(number, body) {
            await gh(
                ["pr", "comment", String(number), ...repo, "--body-file", "-"],
                body,
            );
        },

        async merge(number, headSha) {
            await gh([
                "pr",
                "merge",
                String(number),
                ...repo,
                "--squash",
                "--admin",
                "--match-head-commit",
                headSha,
            ]);
        },
    };
}
