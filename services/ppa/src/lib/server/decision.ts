/**
 * Issuing a decision: the one write path shared by human reviewers and the
 * automated reviewer, so both are held to the same checks and produce the same
 * records.
 */

import { randomUUID } from "node:crypto";
import {
    type AccessLevel,
    type ComputedLevel,
    type DimensionAnswer,
    type Framework,
    type IdentityLevel,
    computeAutomatedLevel,
    computeLevel,
} from "$lib/levels";
import { accreditationKey, currentAccreditations } from "./aaas";
import { storeAccreditation, storeAssessment } from "./evault";
import { deriveAnswers, loadFramework } from "./framework";
import {
    type ActorIdentity,
    accountableActors,
    deriveIdentity,
    minimumIdentity,
} from "./identity";
import { jwksUri, signAccreditation } from "./jwt";
import type { Accreditation, Assessment, Submission } from "./ontology";
import { collectReputation } from "./reputation";

/** A decision the request itself got wrong, reported back to the reviewer. */
export class DecisionError extends Error {
    constructor(
        readonly status: number,
        message: string,
    ) {
        super(message);
    }
}

export interface DecisionInput {
    submission: Submission;
    decision: "granted" | "denied";
    /** Awarded level; ignored when denied. */
    level: AccessLevel | null;
    /** Requested domains, already validated against the domain list. */
    domains: string[];
    statement: string;
    /** Reviewer-sourced rows only; derived rows are always recomputed here. */
    reviewerAnswers: DimensionAnswer[];
    reviewedByEName: string;
    overrideReason?: string;
    /**
     * "full" judges the whole matrix, as a human reviewer does. "automated"
     * judges only the framework's automated rows and records only those.
     */
    track?: "full" | "automated";
    /** A prior `assess` of the same answers, to avoid gathering it twice. */
    assessed?: Assessed;
}

export interface DecisionResult {
    accreditation: Accreditation;
    assessment: Assessment;
}

export interface Assessed {
    framework: Framework;
    identities: (ActorIdentity & { role: string })[];
    minimumIal: IdentityLevel;
    /** Every answer the decision is judged on, derived rows recomputed. */
    answers: DimensionAnswer[];
    computed: ComputedLevel;
}

/**
 * The evidence behind a decision: who is accountable and how well identified,
 * the derived rows, and the level it all supports on the chosen track.
 */
export async function assess(
    submission: Submission,
    reviewerAnswers: DimensionAnswer[],
    track: "full" | "automated" = "full",
): Promise<Assessed> {
    const framework = await loadFramework();
    if (track === "automated" && !framework.automatedReview) {
        throw new DecisionError(
            500,
            "The certification framework defines no automated track.",
        );
    }

    const cache = new Map();
    const roles = accountableActors(submission);
    const identities = await Promise.all(
        roles.map(async (actor) => ({
            ...(await deriveIdentity(actor.ename, cache)),
            role: actor.role,
        })),
    );
    const minimumIal = minimumIdentity(identities);
    const reputation = await collectReputation(
        submission.platformName,
        identities,
    );
    // The derived rows are recomputed rather than trusted from the caller, so
    // a crafted post cannot claim evidence the app did not establish.
    const derived = deriveAnswers(framework, {
        submission,
        minimumIal,
        actors: identities,
        reputation,
    });
    const reviewerIds = new Set(
        framework.dimensions
            .filter((d) => d.source === "reviewer")
            .map((d) => d.id),
    );
    const automatedIds = new Set(framework.automatedReview?.dimensions ?? []);
    const answers: DimensionAnswer[] = [
        ...derived.map((d) => ({ id: d.id, option: d.option })),
        ...reviewerAnswers.filter((a) => reviewerIds.has(a.id)),
    ].filter((a) => track === "full" || automatedIds.has(a.id));

    const computed =
        track === "automated"
            ? computeAutomatedLevel(framework, answers, minimumIal)
            : computeLevel(framework, answers, minimumIal);
    if (!computed) throw new DecisionError(500, "No level could be computed.");

    return { framework, identities, minimumIal, answers, computed };
}

export async function recordDecision(
    input: DecisionInput,
): Promise<DecisionResult> {
    const { submission, decision, statement, reviewedByEName } = input;
    const track = input.track ?? "full";
    const ename = submission.ename;

    // A decision approves what the platform asked for, or less. It can never
    // hand out access the platform never requested, so the grant is
    // intersected with the request rather than trusted from the caller.
    const askedFor = new Set(submission.requestedDomains);
    const domains = input.domains.filter((d) => askedFor.has(d));

    if (decision === "granted" && domains.length === 0) {
        throw new DecisionError(
            400,
            submission.requestedDomains.length === 0
                ? "This platform has not requested any areas of access, so there is nothing to approve."
                : "Approve at least one of the areas this platform requested.",
        );
    }

    const {
        framework,
        identities,
        minimumIal,
        answers: allAnswers,
        computed,
    } = input.assessed ??
    (await assess(submission, input.reviewerAnswers, track));

    const level = decision === "granted" ? input.level : null;
    const overrideReason = input.overrideReason?.trim() ?? "";

    // An award that differs from the evidence has to say why, so a divergence
    // between judgement and matrix is never silent.
    if (decision === "granted" && level !== computed.level && !overrideReason) {
        throw new DecisionError(
            400,
            computed.level === null
                ? `The assessment supports no level yet. Explain why you are awarding ${level} anyway.`
                : `The assessment supports ${computed.level}. Explain why you are awarding ${level} instead.`,
        );
    }

    // A version can be refused and reapply, so name the decision this one
    // replaces instead of leaving the order to be inferred.
    const applicantResponse =
        submission.submissionProof.statement.responseToDecision?.trim() || null;
    const applicantSubmittedAt =
        submission.submissionProof.statement.issuedAt ?? null;
    const previous =
        (
            await currentAccreditations().catch(
                () => new Map<string, Accreditation>(),
            )
        ).get(accreditationKey(ename, submission.version)) ?? null;

    const accreditationId = randomUUID();
    const assessmentId = randomUUID();
    const notes = new Map(
        input.reviewerAnswers.map((a) => [a.id, a.note ?? null]),
    );

    const jws = await signAccreditation({
        accreditationId,
        platformEName: ename,
        platformName: submission.platformName,
        platformVersion: submission.version,
        domains: decision === "granted" ? domains : [],
        decision,
        level,
        statement,
        reviewedByEName,
        submissionEnvelopeId: submission.submissionEnvelopeId,
        supersedes: previous?.accreditationId ?? null,
        applicantResponse,
        frameworkVersion: framework.frameworkVersion,
        computedLevel: computed.level,
        minimumIal,
    });

    const accreditation: Accreditation = {
        accreditationId,
        platformEName: ename,
        platformName: submission.platformName,
        platformVersion: submission.version,
        decision,
        level,
        domains: decision === "granted" ? domains : [],
        statement,
        reviewedByEName,
        issuerJwksUri: jwksUri(),
        submissionEnvelopeId: submission.submissionEnvelopeId,
        supersedes: previous?.accreditationId ?? null,
        applicantResponse,
        applicantSubmittedAt,
        frameworkVersion: framework.frameworkVersion,
        computedLevel: computed.level,
        minimumIal,
        assessmentEnvelopeId: "",
        jws,
        createdAt: new Date().toISOString(),
    };

    const assessment: Assessment = {
        assessmentId,
        platformEName: ename,
        platformVersion: submission.version,
        frameworkVersion: framework.frameworkVersion,
        dimensions: allAnswers.map((answer) => {
            const dimension = framework.dimensions.find(
                (d) => d.id === answer.id,
            );
            const option = dimension?.options[answer.option];
            return {
                id: answer.id,
                answer: option?.label ?? "",
                level: option?.level ?? -1,
                source: dimension?.source ?? "reviewer",
                note: notes.get(answer.id) ?? null,
            };
        }),
        actors: identities.map((actor) => ({
            ename: actor.ename,
            role: actor.role,
            ial: actor.ial,
            idDocuments: actor.idDocuments,
            attestations: actor.attestations,
            verifiedAttesters: actor.verifiedAttesters,
            overridden: false,
            note: actor.error ?? null,
        })),
        minimumIal,
        computedLevel: computed.level,
        limitingDimension: computed.limiting,
        awardedLevel: level as Assessment["awardedLevel"],
        overrideReason: overrideReason || null,
        reviewedByEName,
        createdAt: new Date().toISOString(),
    };

    // Findings first: the certificate cites the assessment, so the evidence
    // must exist before anything points at it.
    const assessmentEnvelopeId = await storeAssessment(assessment);
    await storeAccreditation({ ...accreditation, assessmentEnvelopeId });
    return { accreditation, assessment };
}
