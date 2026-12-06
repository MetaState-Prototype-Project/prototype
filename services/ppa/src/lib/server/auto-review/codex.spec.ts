import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseReport, runCodex } from "./codex";

const finding = {
    rule: "Registry",
    file: "src/sync.ts",
    line: 3,
    problem: "Hardcodes the eVault URL.",
    fix: "Resolve it through the Registry.",
};

describe("parseReport", () => {
    it("accepts a well-formed report", () => {
        const report = parseReport(
            JSON.stringify({
                verdict: "pass",
                summary: "Fine.",
                blocking: [],
                advisories: [finding],
            }),
        );
        expect(report).toEqual({
            verdict: "pass",
            summary: "Fine.",
            blocking: [],
            advisories: [finding],
        });
    });

    it("turns a pass that lists blocking findings into a fail", () => {
        const report = parseReport(
            JSON.stringify({
                verdict: "pass",
                summary: "Mostly fine.",
                blocking: [finding],
                advisories: [],
            }),
        );
        expect(report.verdict).toBe("fail");
    });

    it("rejects a fail with nothing to fix, and malformed output", () => {
        expect(() =>
            parseReport(
                JSON.stringify({
                    verdict: "fail",
                    summary: "Bad.",
                    blocking: [],
                    advisories: [],
                }),
            ),
        ).toThrow("without saying why");
        expect(() =>
            parseReport(JSON.stringify({ verdict: "maybe", summary: "?" })),
        ).toThrow("no verdict");
        expect(() => parseReport("not json")).toThrow();
    });

    it("rejects an incomplete blocking finding instead of passing", () => {
        expect(() =>
            parseReport(
                JSON.stringify({
                    verdict: "pass",
                    summary: "Fine.",
                    blocking: [{ ...finding, fix: "" }],
                    advisories: [],
                }),
            ),
        ).toThrow("incomplete blocking finding");
    });

    it("drops incomplete advisories, and caps long text", () => {
        const report = parseReport(
            JSON.stringify({
                verdict: "pass",
                summary: "x".repeat(5000),
                blocking: [],
                advisories: [
                    {
                        rule: "R",
                        file: "f",
                        line: -4,
                        problem: "",
                        fix: "do it",
                    },
                    finding,
                ],
            }),
        );
        expect(report.advisories).toEqual([finding]);
        expect(report.summary.length).toBe(600);
    });
});

describe("runCodex", () => {
    let dir: string;

    /** A stand-in `codex` that answers as the real one would, or misbehaves. */
    async function fakeCodex(name: string, body: string): Promise<string> {
        const file = path.join(dir, name);
        await writeFile(file, `#!/usr/bin/env node\n${body}\n`);
        await chmod(file, 0o755);
        return file;
    }

    const answer = `
const args = process.argv.slice(2);
const out = args[args.indexOf("--output-last-message") + 1];
let prompt = "";
process.stdin.on("data", (c) => (prompt += c));
process.stdin.on("end", () => {
  if (!args.includes("read-only") || args.at(-1) !== "-") process.exit(3);
  require("fs").writeFileSync(out, JSON.stringify({
    verdict: "pass", summary: "Read " + prompt.length + " chars.", blocking: [], advisories: [],
  }));
});`;

    beforeAll(async () => {
        dir = await mkdtemp(path.join(tmpdir(), "ppa-codex-spec-"));
    });
    afterAll(async () => {
        await rm(dir, { recursive: true, force: true });
    });

    it("runs read-only, feeds the prompt on stdin and parses the report", async () => {
        const bin = await fakeCodex("ok", answer);
        const report = await runCodex({
            bin,
            dir,
            prompt: "p".repeat(200_000),
            timeoutMs: 10_000,
        });
        expect(report.summary).toBe("Read 200000 chars.");
    });

    it("fails when codex exits non-zero", async () => {
        const bin = await fakeCodex(
            "crash",
            'console.error("boom"); process.exit(2);',
        );
        await expect(
            runCodex({ bin, dir, prompt: "p", timeoutMs: 10_000 }),
        ).rejects.toThrow("codex exec failed");
    });

    it("fails on a timeout instead of waiting forever", async () => {
        const bin = await fakeCodex("hang", "setInterval(() => {}, 1000);");
        await expect(
            runCodex({ bin, dir, prompt: "p", timeoutMs: 300 }),
        ).rejects.toThrow("timed out");
    });
});
