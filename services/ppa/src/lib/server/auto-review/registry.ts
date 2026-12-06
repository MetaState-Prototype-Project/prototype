/**
 * A local copy of the ontology registry as it is on main, for checking which
 * schemas exist and for reviewing a pull request against them.
 *
 * Only `services/ontology/schemas` is checked out (sparse, blobs fetched on
 * demand), so this stays small even though the schemas live in the monorepo.
 */

import { execFile } from "node:child_process";
import {
    mkdir,
    mkdtemp,
    readFile,
    readdir,
    rm,
    writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
const GIT_TIMEOUT_MS = 180_000;

export const SCHEMAS_DIR = "services/ontology/schemas";
/**
 * A schema file the automated reviewer may handle: directly in the schemas
 * directory, a plain name, JSON. Anything else is never written or merged.
 */
export const SCHEMA_PATH =
    /^services\/ontology\/schemas\/[A-Za-z0-9_-]+\.json$/;
/** Where main's copy of each file a pull request changes is put for review. */
export const BASE_DIR = ".ppa-base";

export interface SchemaEntry {
    id: string;
    title: string;
    domain: string;
    /** Repository-relative path. */
    path: string;
    json: Record<string, unknown>;
}

export interface Registry {
    /** The checkout Codex reviews in. */
    dir: string;
    /** Every schema on main, by schemaId. */
    main: Map<string, SchemaEntry>;
    /** Main's copy of a file, or null when main has no such file. */
    mainFile(repoPath: string): Promise<string | null>;
    /** Fetches a pull request's head and returns its commit. */
    fetchPull(number: number): Promise<string>;
    /** A file at a fetched commit, or null when it does not exist there. */
    read(commit: string, repoPath: string): Promise<string | null>;
    /**
     * Lays a pull request's files over main, so the checkout looks like the
     * registry after the merge, and keeps main's copies under BASE_DIR.
     */
    overlay(files: Array<{ path: string; head: string | null }>): Promise<void>;
    cleanup(): Promise<void>;
}

const REPOSITORY = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

function parse(raw: string): Record<string, unknown> | null {
    try {
        const value = JSON.parse(raw);
        return value && typeof value === "object" && !Array.isArray(value)
            ? (value as Record<string, unknown>)
            : null;
    } catch {
        return null;
    }
}

export function schemaEntry(repoPath: string, raw: string): SchemaEntry | null {
    const json = parse(raw);
    if (!json || typeof json.schemaId !== "string") return null;
    return {
        id: json.schemaId,
        title: typeof json.title === "string" ? json.title : "",
        domain: typeof json.domain === "string" ? json.domain : "",
        path: repoPath,
        json,
    };
}

/** Opens a sparse checkout of `repository`'s main branch from GitHub. */
export async function openRegistry(repository: string): Promise<Registry> {
    if (!REPOSITORY.test(repository) || repository.includes("..")) {
        throw new Error(`Not a repository name: ${repository}`);
    }
    const dir = await mkdtemp(path.join(tmpdir(), "ppa-ontology-"));
    const cleanup = () => rm(dir, { recursive: true, force: true });
    const env = { ...process.env, GIT_TERMINAL_PROMPT: "0" };
    const git = (...args: string[]) =>
        run("git", args, {
            cwd: dir,
            env,
            timeout: GIT_TIMEOUT_MS,
            maxBuffer: 16 * 1024 * 1024,
        });

    try {
        await git("init", "-q");
        await git(
            "remote",
            "add",
            "origin",
            `https://github.com/${repository}.git`,
        );
        await git("sparse-checkout", "set", "--no-cone", `/${SCHEMAS_DIR}/`);
        await git(
            "fetch",
            "-q",
            "--depth",
            "1",
            "--filter=blob:none",
            "origin",
            "main",
        );
        await git(
            "-c",
            "advice.detachedHead=false",
            "checkout",
            "-q",
            "FETCH_HEAD",
        );
        const mainCommit = (await git("rev-parse", "HEAD")).stdout.trim();

        const main = new Map<string, SchemaEntry>();
        const schemas = path.join(dir, SCHEMAS_DIR);
        for (const name of await readdir(schemas)) {
            if (!name.endsWith(".json")) continue;
            const repoPath = `${SCHEMAS_DIR}/${name}`;
            const entry = schemaEntry(
                repoPath,
                await readFile(path.join(schemas, name), "utf8"),
            );
            if (entry) main.set(entry.id, entry);
        }

        const read = async (commit: string, repoPath: string) => {
            try {
                return (await git("show", `${commit}:${repoPath}`)).stdout;
            } catch {
                return null;
            }
        };

        return {
            dir,
            main,
            mainFile: (repoPath) => read(mainCommit, repoPath),
            fetchPull: async (number) => {
                if (!Number.isInteger(number) || number <= 0) {
                    throw new Error(`Not a pull request number: ${number}`);
                }
                await git(
                    "fetch",
                    "-q",
                    "--depth",
                    "1",
                    "--filter=blob:none",
                    "origin",
                    `refs/pull/${number}/head`,
                );
                return (await git("rev-parse", "FETCH_HEAD")).stdout.trim();
            },
            read,
            overlay: async (files) => {
                // Back to main first, so one pull request's files never
                // leak into the next one's review.
                await git("checkout", "-q", "--", ".");
                await git("clean", "-fdq");
                await rm(path.join(dir, BASE_DIR), {
                    recursive: true,
                    force: true,
                });
                for (const file of files) {
                    if (!SCHEMA_PATH.test(file.path)) continue;
                    const target = path.join(dir, file.path);
                    const base = await read(mainCommit, file.path);
                    if (base !== null) {
                        const copy = path.join(dir, BASE_DIR, file.path);
                        await mkdir(path.dirname(copy), { recursive: true });
                        await writeFile(copy, base);
                    }
                    if (file.head === null) {
                        await rm(target, { force: true });
                    } else {
                        await mkdir(path.dirname(target), { recursive: true });
                        await writeFile(target, file.head);
                    }
                }
            },
            cleanup,
        };
    } catch (error) {
        await cleanup();
        throw error;
    }
}
