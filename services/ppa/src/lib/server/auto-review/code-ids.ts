/**
 * The ontology ids a release uses, read from its code.
 *
 * A platform asks for access by domain and never lists its ontologies, so
 * the code is the only place they appear. Every UUID in the release's text
 * files is collected; matching them against the registry and the open
 * ontology pull requests tells which of them are schema ids.
 */

import { open, readdir } from "node:fs/promises";
import path from "node:path";

const UUID =
    /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;

/** Dependencies, build output and VCS data: never the app's own code. */
const SKIP_DIRS = new Set([
    ".git",
    "node_modules",
    "dist",
    "build",
    ".next",
    ".svelte-kit",
    ".turbo",
    "coverage",
    "vendor",
    "target",
]);
const SKIP_FILES = new Set([
    "pnpm-lock.yaml",
    "package-lock.json",
    "yarn.lock",
    "bun.lockb",
    "Cargo.lock",
]);
const MAX_FILE_BYTES = 512 * 1024;
const MAX_FILES = 20_000;

async function readText(file: string): Promise<string | null> {
    const handle = await open(file, "r");
    try {
        const { size } = await handle.stat();
        if (size > MAX_FILE_BYTES) return null;
        const buffer = Buffer.alloc(size);
        await handle.read(buffer, 0, size, 0);
        // A NUL byte early on means binary, not code.
        if (buffer.subarray(0, 8192).includes(0)) return null;
        return buffer.toString("utf8");
    } finally {
        await handle.close();
    }
}

/** Every distinct UUID in the release's text files, lowercased. */
export async function scanUuids(root: string): Promise<string[]> {
    const found = new Set<string>();
    const pending = [root];
    let files = 0;
    while (pending.length > 0 && files < MAX_FILES) {
        const dir = pending.pop() as string;
        let entries: import("node:fs").Dirent[];
        try {
            entries = await readdir(dir, { withFileTypes: true });
        } catch {
            continue;
        }
        for (const entry of entries) {
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) {
                if (!SKIP_DIRS.has(entry.name)) pending.push(full);
            } else if (entry.isFile() && !SKIP_FILES.has(entry.name)) {
                if (++files > MAX_FILES) break;
                const text = await readText(full).catch(() => null);
                for (const match of text?.match(UUID) ?? []) {
                    found.add(match.toLowerCase());
                }
            }
        }
    }
    return [...found].sort();
}
