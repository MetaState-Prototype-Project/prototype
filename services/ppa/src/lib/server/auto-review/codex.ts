/**
 * Running Codex over a checked-out release and reading back its verdict.
 *
 * Codex only reports; it never decides. Its answer is validated against a
 * fixed shape, and the level math, the cap and the signature all happen in
 * PPA's own code.
 */

import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Finding } from "./state";

export interface CodexReport {
    verdict: "pass" | "fail";
    summary: string;
    blocking: Finding[];
    advisories: Finding[];
}

const FINDING_SCHEMA = {
    type: "object",
    additionalProperties: false,
    required: ["rule", "file", "line", "problem", "fix"],
    properties: {
        rule: { type: "string" },
        file: { type: "string" },
        line: { type: ["integer", "null"] },
        problem: { type: "string" },
        fix: { type: "string" },
    },
} as const;

/** The only answer shape Codex may give. */
export const REPORT_SCHEMA = {
    type: "object",
    additionalProperties: false,
    required: ["verdict", "summary", "blocking", "advisories"],
    properties: {
        verdict: { type: "string", enum: ["pass", "fail"] },
        summary: { type: "string" },
        blocking: { type: "array", items: FINDING_SCHEMA },
        advisories: { type: "array", items: FINDING_SCHEMA },
    },
} as const;

const MAX_FINDINGS = 20;
const MAX_TEXT = 600;

function text(value: unknown, max = MAX_TEXT): string | null {
    if (typeof value !== "string") return null;
    const trimmed = value.trim();
    return trimmed ? trimmed.slice(0, max) : null;
}

function finding(value: unknown): Finding | null {
    if (!value || typeof value !== "object") return null;
    const v = value as Record<string, unknown>;
    const problem = text(v.problem);
    const fix = text(v.fix);
    if (!problem || !fix) return null;
    return {
        rule: text(v.rule, 120) ?? "W3DS",
        file: text(v.file, 300) ?? "",
        line:
            typeof v.line === "number" && Number.isInteger(v.line) && v.line > 0
                ? v.line
                : null,
        problem,
        fix,
    };
}

/**
 * Validates Codex's final message. Anything that is not a well-formed report
 * is rejected rather than repaired, so a confused or manipulated run fails
 * closed instead of producing a verdict.
 */
export function parseReport(raw: string): CodexReport {
    const data = JSON.parse(raw) as Record<string, unknown>;
    if (data.verdict !== "pass" && data.verdict !== "fail") {
        throw new Error("Codex report has no verdict");
    }
    const summary = text(data.summary);
    if (!summary) throw new Error("Codex report has no summary");
    const entries = (value: unknown) => (Array.isArray(value) ? value : []);
    // A blocker Codex could not describe is still a blocker: an incomplete one
    // rejects the whole report rather than being dropped into a pass.
    const blocking = entries(data.blocking)
        .map((raw) => {
            const parsed = finding(raw);
            if (!parsed)
                throw new Error(
                    "Codex report has an incomplete blocking finding",
                );
            return parsed;
        })
        .slice(0, MAX_FINDINGS);
    // Advisories are optional reading; an incomplete one is just left out.
    const advisories = entries(data.advisories)
        .map(finding)
        .filter((f): f is Finding => f !== null)
        .slice(0, MAX_FINDINGS);
    // A pass that lists blocking findings contradicts itself; the findings win.
    const verdict = blocking.length > 0 ? "fail" : data.verdict;
    if (verdict === "fail" && blocking.length === 0) {
        throw new Error("Codex failed the release without saying why");
    }
    return { verdict, summary, blocking, advisories };
}

export interface CodexRun {
    bin: string;
    model?: string;
    /** The checked-out release; Codex can read it and nothing else. */
    dir: string;
    prompt: string;
    timeoutMs: number;
}

/**
 * One `codex exec` in a read-only sandbox. The prompt goes in on stdin, since
 * the W3DS rules alone are larger than a comfortable argument.
 */
export async function runCodex(options: CodexRun): Promise<CodexReport> {
    const work = await mkdtemp(path.join(tmpdir(), "ppa-codex-"));
    try {
        const schemaFile = path.join(work, "schema.json");
        const outFile = path.join(work, "report.json");
        await writeFile(schemaFile, JSON.stringify(REPORT_SCHEMA));

        const args = [
            "exec",
            "--sandbox",
            "read-only",
            "--ephemeral",
            "--skip-git-repo-check",
            "--cd",
            options.dir,
            "--output-schema",
            schemaFile,
            "--output-last-message",
            outFile,
            ...(options.model ? ["--model", options.model] : []),
            "-",
        ];

        await new Promise<void>((resolve, reject) => {
            const child = execFile(
                options.bin,
                args,
                {
                    timeout: options.timeoutMs,
                    killSignal: "SIGKILL",
                    maxBuffer: 32 * 1024 * 1024,
                },
                (error, _stdout, stderr) => {
                    if (error) {
                        const reason = error.killed
                            ? `timed out after ${options.timeoutMs}ms`
                            : `${error.message}\n${String(stderr).slice(-2000)}`;
                        reject(new Error(`codex exec failed: ${reason}`));
                    } else {
                        resolve();
                    }
                },
            );
            child.stdin?.end(options.prompt);
        });

        return parseReport(await readFile(outFile, "utf8"));
    } finally {
        await rm(work, { recursive: true, force: true });
    }
}
