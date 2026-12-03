import { describe, expect, it } from "vitest";
import { externalUrlFor } from "./externalUrl";

describe("externalUrlFor", () => {
    it("opens ordinary external links", () => {
        expect(externalUrlFor("https://example.com/menu")).toBe(
            "https://example.com/menu",
        );
        expect(externalUrlFor("mailto:a@b.co")).toBe("mailto:a@b.co");
    });

    it("keeps internal QR codes in the wallet", () => {
        expect(externalUrlFor("w3ds://auth?session=1&redirect=x")).toBeNull();
        expect(externalUrlFor("w3ds://sign?session=1")).toBeNull();
        expect(
            externalUrlFor(
                "https://app.example/login?session=1&redirect=https%3A%2F%2Fapp.example%2Fcb",
            ),
        ).toBeNull();
        expect(
            externalUrlFor("https://vote.example/blind-vote?session=1"),
        ).toBeNull();
    });

    it("ignores non-URLs and unsafe schemes", () => {
        expect(externalUrlFor("hello world")).toBeNull();
        expect(externalUrlFor("javascript:alert(1)")).toBeNull();
    });
});
