/**
 * One automated review: check out the signed commit, have Codex read it
 * against the W3DS rules, then grant up to the automated track's ceiling or
 * deny with a fix list.
 *
 * The app is not expected to be live: PPA approval is what lets a release be
 * deployed, so a review can only ever be of the code.
 */

import type { DimensionAnswer, Framework } from "$lib/levels";
import type { Assessed, DecisionInput, DecisionResult } from "../decision";
import type { Submission } from "../ontology";
import type { Checkout } from "./checkout";
import type { CodexReport } from "./codex";
import type { OntologyOutcome } from "./ontology-review";
import type { Finding } from "./state";

export interface ReviewDeps {
    reviewer: string;
    framework(): Promise<Framework>;
    checkout(submission: Submission): Promise<Checkout>;
    rules(): Promise<string>;
    prompt(
        submission: Submission,
        rules: string,
        ontologies: OntologyOutcome,
    ): string;
    /**
     * Checks the requested ontologies are registered, reviewing and merging
     * the pull requests that add any that are not.
     */
    ontologies(submission: Submission): Promise<OntologyOutcome>;
    codex(dir: string, prompt: string): Promise<CodexReport>;
    assess(
        submission: Submission,
        answers: DimensionAnswer[],
    ): Promise<Assessed>;
    /**
     * True when a decision is in force for this exact application that this
     * review must not replace. On a recheck the reviewer's own automated
     * decision may be replaced; a human's never is.
     */
    decided(submission: Submission, recheck: boolean): Promise<boolean>;
    /**
     * True while this exact signed application is still the platform's
     * current one: not withdrawn, and not replaced by a newer application.
     */
    current(submission: Submission): Promise<boolean>;
    record(input: DecisionInput): Promise<DecisionResult>;
}

export type ReviewOutcome =
    | { status: "skipped" }
    | {
          status: "granted" | "denied";
          level: string | null;
          statement: string;
          report: CodexReport;
      };

function optionAt(framework: Framework, id: string, level: number): number {
    const dimension = framework.dimensions.find((d) => d.id === id);
    const index = dimension?.options.findIndex((o) => o.level === level) ?? -1;
    if (index < 0) {
        throw new Error(`The framework has no ${id} option at level ${level}`);
    }
    return index;
}

function formatFinding(f: Finding, n: number): string {
    const where = f.file ? ` ${f.file}${f.line ? `:${f.line}` : ""}` : "";
    return `${n}. [${f.rule}]${where} — ${f.problem}\n   Fix: ${f.fix}`;
}

const REAPPLY =
    "Fix these, then reapply from the W3DS tab in GitW3. Your reapplication is reviewed automatically.";

/** The statement the applicant reads, published and signed with the decision. */
export function composeStatement(options: {
    decision: "granted" | "denied";
    level: string | null;
    maxLevel: string;
    limiting: string | null;
    summary: string;
    blocking: Finding[];
    advisories: Finding[];
    merged?: OntologyOutcome["merged"];
}): string {
    const { decision, level, maxLevel, limiting, summary } = options;
    const parts: string[] = [];
    const merged = (options.merged ?? []).map(
        (m) =>
            `The ontology pull request ${m.url} (${m.titles.join(", ")}) passed the automated ontology review and has been merged into the registry.`,
    );

    if (decision === "granted") {
        parts.push(`Automated review: granted ${level}.`, summary, ...merged);
        // At the ceiling the identity floor is not what holds it back, even
        // when it caps the same level the policy would.
        if (limiting === "identity" && level !== maxLevel) {
            parts.push(
                `Your level is capped by identity assurance. Every accountable person on this release needs a passport-verified identity in the eID wallet to reach L1 and L2. Once they have one, reapply from the W3DS tab in GitW3 and you will be reviewed for up to ${maxLevel} automatically.`,
            );
        } else if (level === maxLevel) {
            parts.push(
                `${maxLevel} is the highest level the automated review awards. For a higher level, ask the PPA reviewers for a full review.`,
            );
        }
        if (options.advisories.length > 0) {
            parts.push(
                `Suggestions, not required:\n${options.advisories.map((f, i) => formatFinding(f, i + 1)).join("\n")}`,
            );
        }
    } else {
        parts.push("Automated review: not accredited yet.", summary, ...merged);
        parts.push(
            `${REAPPLY}\n${options.blocking.map((f, i) => formatFinding(f, i + 1)).join("\n")}`,
        );
    }
    return parts.join("\n\n");
}

export async function reviewSubmission(
    submission: Submission,
    deps: ReviewDeps,
    options: { recheck?: boolean } = {},
): Promise<ReviewOutcome> {
    // Ontologies first: a pull request that passes is merged whatever the
    // app's own review finds, so the applicant has one thing less to wait on.
    const ontologies = await deps.ontologies(submission);
    // An ontology merged just now is not in the ontology service's listing
    // yet, so its domain is added here rather than waiting for a redeploy.
    const requestedDomains = [
        ...new Set([
            ...submission.requestedDomains,
            ...ontologies.registered.map((o) => o.domain).filter(Boolean),
        ]),
    ];
    const asked: Submission = { ...submission, requestedDomains };

    const checkout = await deps.checkout(submission);
    let report: CodexReport;
    try {
        report = await deps.codex(
            checkout.dir,
            deps.prompt(submission, await deps.rules(), ontologies),
        );
    } finally {
        await checkout.cleanup();
    }

    // Problems PPA establishes itself are reported the same way as Codex's,
    // so the applicant gets one list of everything to fix.
    const blocking = [...report.blocking, ...ontologies.blocking];
    if (asked.requestedDomains.length === 0) {
        blocking.push({
            rule: "Requested access",
            file: ".w3ds/platform.json",
            line: null,
            problem:
                "The platform does not declare any ontology it works with, so there is no access to approve.",
            fix: "Declare the ontologies the platform reads and writes in .w3ds/platform.json.",
        });
    }

    const codePassed = report.verdict === "pass";
    const framework = await deps.framework();
    const policy = framework.baseline;
    if (!policy) throw new Error("The framework defines no baseline.");

    const answers: DimensionAnswer[] = [
        {
            id: "code-review",
            option: optionAt(framework, "code-review", codePassed ? 2 : -1),
            note: report.summary,
        },
    ];
    const assessed = await deps.assess(submission, answers);
    // An unreadable eVault looks like an unverified person. That is an outage,
    // not evidence, so it goes to the retry path instead of becoming a denial.
    const unreadable = assessed.identities.filter((i) => i.error);
    if (unreadable.length > 0) {
        throw new Error(
            `Could not read the identity of ${unreadable.map((i) => i.ename).join(", ")}`,
        );
    }
    const { computed, minimumIal } = assessed;

    if (computed.blocked && minimumIal === "IAL1") {
        blocking.push({
            rule: "Identity",
            file: "",
            line: null,
            problem:
                "No accountable person on this release has a verified identity.",
            fix: "Have the release signer and every author verify their identity in the eID wallet, then reapply.",
        });
    }

    const granted =
        computed.level !== null &&
        blocking.length === 0 &&
        asked.requestedDomains.length > 0;
    const decision = granted ? "granted" : "denied";
    const level = granted ? computed.level : null;
    const statement = composeStatement({
        decision,
        level,
        maxLevel: policy.maxLevel,
        limiting: computed.limiting,
        summary: report.summary,
        blocking,
        advisories: report.advisories,
        merged: ontologies.merged,
    });

    // A review can take minutes. Never overwrite a human who decided in the
    // meantime, and never decide an application that was withdrawn or replaced
    // while it ran — a replacement for the same version would otherwise be
    // granted on the old commit.
    if (
        !(await deps.current(submission)) ||
        (await deps.decided(submission, !!options.recheck))
    ) {
        return { status: "skipped" };
    }

    await deps.record({
        submission: asked,
        decision,
        level,
        domains: asked.requestedDomains,
        statement,
        reviewerAnswers: answers,
        reviewedByEName: deps.reviewer,
        track: "automated",
        assessed,
    });
    return {
        status: decision,
        level,
        statement,
        report: { ...report, blocking },
    };
}
