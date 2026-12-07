import { describe, expect, it } from "vitest";
import { isProvisionSecret } from "../middleware/provisionAuth";
import { parseProvisionRequest } from "./ProvisioningService";

describe("parseProvisionRequest", () => {
    it("accepts a platform key request", () => {
        expect(
            parseProvisionRequest({
                ename: " @abc ",
                label: "gitw3:target:7",
                name: "App",
                webhookBaseUrl: "https://app.example/path",
            }),
        ).toEqual({
            ename: "@abc",
            label: "gitw3:target:7",
            name: "App",
            webhookBaseUrl: "https://app.example",
        });
    });

    it.each([
        [{ label: "x" }, "ename is required"],
        [{ ename: "@a" }, "label is required"],
        [{ ename: "catchall:host", label: "x" }, "ename is invalid"],
        [{ ename: "@a b", label: "x" }, "ename is invalid"],
        [{ ename: "@a", label: "bad label!" }, "label is invalid"],
        [
            { ename: "@a", label: "x", webhookBaseUrl: "ftp://x" },
            "webhookBaseUrl must be an http(s) URL",
        ],
    ])("rejects %j", (body, message) => {
        expect(() => parseProvisionRequest(body)).toThrow(message);
    });
});

describe("isProvisionSecret", () => {
    it("matches only the configured secret", () => {
        expect(isProvisionSecret("s3cret", "s3cret")).toBe(true);
        expect(isProvisionSecret("s3cret!", "s3cret")).toBe(false);
        expect(isProvisionSecret("", "")).toBe(false);
        expect(isProvisionSecret("anything", "")).toBe(false);
    });
});
