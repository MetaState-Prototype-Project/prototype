import { describe, expect, it } from "vitest";
import frameworkJson from "../../config/certification-framework.json";
import {
    computeBaselineLevel,
    computeLevel,
    type DimensionAnswer,
    type Framework,
} from "./levels";

const framework = frameworkJson as unknown as Framework;

/**
 * The cheapest answer for a dimension that still satisfies `level`. Some rows
 * (W3DS compatibility, source availability) have a single option that
 * satisfies every level because the framework requires them throughout, so
 * "the highest option at or below N" is the wrong way to model a platform
 * sitting at level N.
 */
function pick(id: string, level: number): DimensionAnswer {
    const dimension = framework.dimensions.find((d) => d.id === id);
    if (!dimension) throw new Error(`no dimension ${id}`);
    let best = Infinity;
    let option = -1;
    dimension.options.forEach((o, i) => {
        if (o.level >= level && o.level < best) {
            best = o.level;
            option = i;
        }
    });
    if (option === -1) throw new Error(`${id} cannot reach level ${level}`);
    return { id, option };
}

const allAt = (level: number) => framework.dimensions.map((d) => pick(d.id, level));

describe("computeLevel", () => {
    it("awards the level every dimension supports", () => {
        expect(computeLevel(framework, allAt(5), "IAL4").level).toBe("L5");
        expect(computeLevel(framework, allAt(3), "IAL4").level).toBe("L3");
        expect(computeLevel(framework, allAt(0), "IAL2").level).toBe("L0");
    });

    it("lets one weak dimension drag the result without pinning it", () => {
        const answers = [
            ...allAt(5).filter((a) => a.id !== "code-review"),
            pick("code-review", 1),
        ];
        const result = computeLevel(framework, answers, "IAL4");
        // Geometric mean of fifteen 5s and a single 1 — well below 5, but not
        // dragged all the way down to it the way a strict minimum would.
        expect(result.score).toBeGreaterThan(1);
        expect(result.score).toBeLessThan(5);
        expect(result.level).toBe("L4");
        expect(result.limiting).toBe("code-review");
    });

    it("punishes a weakness far harder than an arithmetic mean would", () => {
        const answers = [
            ...allAt(5).filter((a) => a.id !== "code-review"),
            pick("code-review", 1),
        ];
        const { score } = computeLevel(framework, answers, "IAL4");
        const arithmetic =
            (5 * (framework.dimensions.length - 1) + 1) / framework.dimensions.length;
        expect(score).toBeLessThan(arithmetic);
    });

    it("does not let one L0 row collapse an otherwise strong assessment", () => {
        // L0 is a real answer on this scale, so a plain geometric mean would
        // multiply the whole product by zero and award L0 regardless.
        const answers = [
            ...allAt(5).filter((a) => a.id !== "functional-review"),
            pick("functional-review", 0),
        ];
        const result = computeLevel(framework, answers, "IAL4");
        expect(result.score).toBeGreaterThan(3);
        expect(result.level).toBe("L4");
        expect(result.limiting).toBe("functional-review");
    });

    it("still weighs several weak rows heavily", () => {
        // Two rows at L0 and three at L1, against a spread up to L5.
        const weak = ["functional-review", "code-review"];
        const weaker = ["provenance", "actor-reputation", "key-assurance"];
        const answers = [
            ...allAt(5).filter(
                (a) => !weak.includes(a.id) && !weaker.includes(a.id),
            ),
            ...weak.map((id) => pick(id, 0)),
            ...weaker.map((id) => pick(id, 1)),
        ];
        const result = computeLevel(framework, answers, "IAL4");
        const arithmetic =
            result.perDimension.reduce((a, d) => a + d.level, 0) /
            result.perDimension.length;
        expect(result.score).toBeLessThan(arithmetic);
        expect(result.level).toBe("L2");
    });

    it("caps at the identity floor even when every dimension is perfect", () => {
        // L3+ requires IAL4; IAL3 can therefore support no more than L2.
        const result = computeLevel(framework, allAt(5), "IAL3");
        expect(result.level).toBe("L2");
        expect(result.limiting).toBe("identity");
    });

    it("still reports what the evidence alone supported when capped", () => {
        // Without this the reviewer sees a mean of 5 next to an award of L2 and
        // reasonably reads it as a bug rather than as the identity floor.
        const result = computeLevel(framework, allAt(5), "IAL3");

        expect(result.scoredLevel).toBe("L5");
        expect(result.level).toBe("L2");
    });

    it("reports the same level twice when nothing capped it", () => {
        const result = computeLevel(framework, allAt(3), "IAL4");

        expect(result.scoredLevel).toBe("L3");
        expect(result.level).toBe("L3");
    });

    it("refuses any level for an anonymous responsible party", () => {
        expect(computeLevel(framework, allAt(5), "IAL1").level).toBeNull();
    });

    it("treats an unanswered baseline dimension as no evidence", () => {
        const answers = allAt(5).filter((a) => a.id !== "code-review");
        const result = computeLevel(framework, answers, "IAL4");
        expect(result.level).toBeNull();
        expect(result.blocked).toBe(true);
        expect(result.limiting).toBe("code-review");
    });

    it("needs no interview, roles or reputation up to L2", () => {
        const baselineOnly = new Set(framework.baseline?.dimensions ?? []);
        // Only the baseline rows answered, at the level L2 asks of them.
        const answers = allAt(2).filter((a) => baselineOnly.has(a.id));
        const result = computeLevel(framework, answers, "IAL3");
        expect(result.level).toBe("L2");
        expect(result.basis).toBe("baseline");
    });

    it("lets weak higher-level rows no longer drag a release below L2", () => {
        const answers = allAt(2).map((a) =>
            a.id === "interview" ? pick("interview", 1) : a,
        );
        expect(computeLevel(framework, answers, "IAL3").level).toBe("L2");
    });

    it("still needs the full matrix above L2", () => {
        const answers = allAt(5).filter((a) => a.id !== "interview");
        const result = computeLevel(framework, answers, "IAL4");
        expect(result.level).toBe("L2");
        expect(result.basis).toBe("baseline");
        expect(computeLevel(framework, allAt(5), "IAL4").level).toBe("L5");
    });

    it("reports every dimension's satisfied level for display", () => {
        const result = computeLevel(framework, allAt(2), "IAL3");
        expect(result.perDimension).toHaveLength(framework.dimensions.length);
        expect(result.perDimension.every((d) => d.level >= 2)).toBe(true);
    });
});

describe("computeBaselineLevel", () => {
    /** Exactly the option at `level`, so a test can name -1 and 2 directly. */
    const at = (id: string, level: number): DimensionAnswer => {
        const dimension = framework.dimensions.find((d) => d.id === id);
        const option = dimension?.options.findIndex((o) => o.level === level) ?? -1;
        if (option < 0) throw new Error(`${id} has no option at ${level}`);
        return { id, option };
    };
    const identityRow = { IAL1: -1, IAL2: 0, IAL3: 2, IAL4: 5 } as const;

    function automated(
        ial: keyof typeof identityRow,
        review: { code: number; live: number },
    ) {
        return computeBaselineLevel(
            framework,
            [
                at("w3ds-compatibility", 5),
                at("source-available", 5),
                at("identity-assurance", identityRow[ial]),
                at("code-review", review.code),
                at("functional-review", review.live),
                // Rows outside the automated track are ignored, however low.
                at("interview", 1),
                at("key-assurance", 0),
            ],
            ial,
        );
    }
    const pass = { code: 2, live: 2 };

    it("awards L2 for a passing review by passport-verified actors", () => {
        expect(automated("IAL3", pass)?.level).toBe("L2");
    });

    it("caps at the policy's maximum even when the evidence supports more", () => {
        const result = automated("IAL4", pass);
        expect(result?.scoredLevel).toBe("L3");
        expect(result?.level).toBe("L2");
        expect(result?.limiting).toBe("baseline");
    });

    it("keeps the identity floor, so IAL2 actors get L0", () => {
        const result = automated("IAL2", pass);
        expect(result?.level).toBe("L0");
        expect(result?.limiting).toBe("identity");
    });

    it("blocks on blocking findings, an unreachable app or anonymous actors", () => {
        expect(automated("IAL3", { code: -1, live: 2 })?.blocked).toBe(true);
        expect(automated("IAL3", { code: 2, live: -1 })?.blocked).toBe(true);
        expect(automated("IAL1", pass)?.blocked).toBe(true);
    });

    it("is unavailable when the framework defines no baseline", () => {
        const { baseline: _, ...manualOnly } = framework;
        expect(computeBaselineLevel(manualOnly, [], "IAL3")).toBeNull();
    });
});
