import { describe, expect, it } from "vitest";
import { scannedItemFor } from "./scannedItem";

describe("scannedItemFor", () => {
    it("keeps the wallet's own QR codes in the wallet", () => {
        expect(scannedItemFor("w3ds://auth?session=1&redirect=x")).toBeNull();
        expect(scannedItemFor("w3ds://sign?session=1")).toBeNull();
        expect(
            scannedItemFor(
                "https://app.example/login?session=1&redirect=https%3A%2F%2Fapp.example%2Fcb",
            ),
        ).toBeNull();
        expect(
            scannedItemFor("https://vote.example/blind-vote?session=1"),
        ).toBeNull();
    });

    it("offers links and contact schemes as a tap-to-open action", () => {
        expect(scannedItemFor("https://example.com/menu")).toMatchObject({
            kind: "link",
            openUrl: "https://example.com/menu",
        });
        expect(scannedItemFor("tel:+15551234")).toMatchObject({
            kind: "phone",
            fields: [{ value: "+15551234" }],
            openUrl: "tel:+15551234",
        });
        expect(scannedItemFor("mailto:a@b.co")).toMatchObject({
            kind: "email",
            openUrl: "mailto:a@b.co",
        });
        expect(scannedItemFor("SMSTO:+15551234:hello")).toMatchObject({
            kind: "sms",
            openUrl: "sms:+15551234",
        });
    });

    it("opens locations with the platform's maps handler", () => {
        expect(scannedItemFor("geo:52.52,13.40", false)?.openUrl).toBe(
            "https://maps.apple.com/?ll=52.52,13.40&q=52.52,13.40",
        );
        expect(scannedItemFor("geo:52.52,13.40", true)?.openUrl).toBe(
            "geo:52.52,13.40?q=52.52,13.40",
        );
    });

    it("shows plain text and unsafe schemes without an action", () => {
        expect(scannedItemFor("hello world")).toEqual({
            kind: "text",
            fields: [{ label: null, value: "hello world" }],
            openUrl: null,
        });
        expect(scannedItemFor("javascript:alert(1)")).toMatchObject({
            kind: "text",
            openUrl: null,
        });
    });

    it("parses Wi-Fi codes, including escaped separators", () => {
        expect(
            scannedItemFor("WIFI:T:WPA;S:Cafe\\;Bar;P:p\\:ss;;")?.fields,
        ).toEqual([
            { label: "network", value: "Cafe;Bar" },
            { label: "password", value: "p:ss" },
            { label: "security", value: "WPA" },
        ]);
        expect(scannedItemFor("WIFI:T:nopass;S:Open;;")?.fields).toEqual([
            { label: "network", value: "Open" },
        ]);
    });

    it("parses MECARD and vCard contacts", () => {
        expect(
            scannedItemFor("MECARD:N:Doe,Jane;TEL:+15551234;EMAIL:j@d.co;;")
                ?.fields,
        ).toEqual([
            { label: "name", value: "Jane Doe" },
            { label: "phone", value: "+15551234", href: "tel:+15551234" },
            { label: "email", value: "j@d.co", href: "mailto:j@d.co" },
        ]);
        expect(
            scannedItemFor(
                "BEGIN:VCARD\r\nVERSION:3.0\r\nN:Doe;Jane;;;\r\nitem1.TEL;TYPE=CELL:+15551234\r\nORG:Acme;Sales\r\nEND:VCARD",
            ),
        ).toEqual({
            kind: "contact",
            fields: [
                { label: "name", value: "Jane Doe" },
                { label: "phone", value: "+15551234", href: "tel:+15551234" },
                { label: "organization", value: "Acme, Sales" },
            ],
            openUrl: null,
        });
    });
});
