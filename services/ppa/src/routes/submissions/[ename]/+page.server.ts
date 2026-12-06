import { error, fail } from "@sveltejs/kit";
import type { Actions, PageServerLoad } from "./$types";
import {
    accreditationKey,
    currentAccreditations,
    listAccreditations,
    findMessenger,
    getAuthors,
    listSubmissions,
} from "$lib/server/aaas";
import { DecisionError, recordDecision } from "$lib/server/decision";
import { type Accreditation } from "$lib/server/ontology";
import { isAccessLevel, type AccessLevel, type DimensionAnswer } from "$lib/levels";
import { listDomains, validDomains } from "$lib/server/domains";
import { collectReputation } from "$lib/server/reputation";
import { deriveAnswers, loadFramework } from "$lib/server/framework";
import {
    accountableActors,
    deriveIdentity,
    minimumIdentity,
    type ActorIdentity,
} from "$lib/server/identity";
import { repositoryBaseUrl } from "$lib/server/env";
import { submissionSupersedesDecision } from "$lib/server/submission-proof";

export const load: PageServerLoad = async ({ params }) => {
    const ename = decodeURIComponent(params.ename);

    const [submissions, messenger, decided, domains, allDecisions] =
        await Promise.all([
            listSubmissions(),
            findMessenger(),
            currentAccreditations().catch(() => new Map<string, Accreditation>()),
            listDomains(),
            listAccreditations().catch(() => [] as Accreditation[]),
        ]);

    const submission = submissions.find((s) => s.ename === ename);
    if (!submission) {
        throw error(404, "This platform isn't awaiting review.");
    }

    const recordedDecision =
        decided.get(accreditationKey(ename, submission.version)) ?? null;
    // Every decision ever taken on this platform, oldest first, so the page
    // can show the exchange rather than only its latest turn.
    const history = allDecisions
        .filter((d) => d.platformEName === ename)
        .sort((a, b) => (a.createdAt < b.createdAt ? -1 : 1));

    const framework = await loadFramework();

    // Identity is derived per actor and reduced to the weakest, because that is
    // what the framework caps the level on.
    const cache = new Map();
    const roles = accountableActors(submission);
    const identities = await Promise.all(
        roles.map(async (actor) => ({
            ...(await deriveIdentity(actor.ename, cache)),
            role: actor.role,
        })),
    );
    const minimumIal = minimumIdentity(identities as ActorIdentity[]);

    const reputation = await collectReputation(submission.platformName, identities);
    const derivedAnswers = deriveAnswers(framework, {
        submission,
        minimumIal,
        actors: identities as ActorIdentity[],
        reputation,
    });

    // Built here so the page never has to know about configuration.
    const base = repositoryBaseUrl();
    const repository = submission.submissionProof.statement.repository;
    let repositoryUrl: string | null = null;
    if (base && repository) {
        try {
            repositoryUrl = new URL(
                repository.replace(/^\/+/, ""),
                base.endsWith("/") ? base : `${base}/`,
            ).toString();
        } catch {
            console.warn(
                `[ppa] PPA_REPOSITORY_BASE_URL is not a usable base URL: ${base}`,
            );
        }
    }

    return {
        submission,
        history,
        framework,
        actors: identities,
        minimumIal,
        derivedAnswers,
        reputation,
        repositoryUrl,
        authors: await getAuthors(submission.authorEnames, messenger),
        messengerConfigured: messenger !== null,
        domains,
        // Only what this platform asked for is offered to the reviewer.
        requestedDomains: domains.filter((d) =>
            submission.requestedDomains.includes(d.id),
        ),
        currentDecision:
            recordedDecision &&
            !submissionSupersedesDecision(
                submission.submissionProof,
                recordedDecision,
            )
                ? recordedDecision
                : null,
    };
};

export const actions: Actions = {
    /**
     * Issue a decision: sign it, then write it into the PPA's eVault. The JWS
     * is produced first so that nothing is ever persisted unsigned.
     */
    decide: async ({ request, params, locals }) => {
        const reviewer = locals.user?.ename;
        if (!reviewer) return fail(401, { message: "Your session has ended. Sign in again." });

        const form = await request.formData();
        const decision = String(form.get("decision") ?? "");
        const rawLevel = String(form.get("level") ?? "");
        const statement = String(form.get("statement") ?? "").trim();
        const requested = await validDomains(
            form.getAll("domains").map((d) => String(d)),
        );

        if (decision !== "granted" && decision !== "denied") {
            return fail(400, { message: "Choose whether to grant or deny access." });
        }
        if (!statement) {
            return fail(400, {
                message: "Add a short explanation — it is published with your decision.",
                decision,
                level: rawLevel,
            });
        }
        if (decision === "granted" && !isAccessLevel(rawLevel)) {
            return fail(400, {
                message: "Choose an access level.",
                decision,
                statement,
            });
        }


        const ename = decodeURIComponent(params.ename);
        const submission = (await listSubmissions()).find((s) => s.ename === ename);
        if (!submission) {
            return fail(404, { message: "This platform is no longer awaiting review." });
        }

        // The matrix arrives as one field per dimension. Derived rows are not
        // read from the form at all; recordDecision recomputes them.
        const framework = await loadFramework();
        const reviewerAnswers: DimensionAnswer[] = [];
        for (const dimension of framework.dimensions) {
            if (dimension.source !== "reviewer") continue;
            const raw = form.get(`dimension:${dimension.id}`);
            if (raw === null) continue;
            const option = Number.parseInt(String(raw), 10);
            if (Number.isNaN(option) || !dimension.options[option]) continue;
            reviewerAnswers.push({ id: dimension.id, option });
        }

        try {
            const { accreditation, assessment } = await recordDecision({
                submission,
                decision,
                level: decision === "granted" ? (rawLevel as AccessLevel) : null,
                domains: requested,
                statement,
                reviewerAnswers,
                reviewedByEName: reviewer,
                overrideReason: String(form.get("overrideReason") ?? ""),
            });
            return { issued: accreditation, assessment };
        } catch (err) {
            if (err instanceof DecisionError) {
                return fail(err.status, {
                    message: err.message,
                    decision,
                    statement,
                    level: rawLevel,
                });
            }
            console.error("[ppa] failed issuing accreditation:", err);
            return fail(500, {
                message: "Something went wrong issuing the decision. Try again.",
            });
        }
    },
};
