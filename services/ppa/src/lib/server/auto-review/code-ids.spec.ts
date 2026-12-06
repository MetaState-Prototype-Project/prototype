import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { scanUuids } from "./code-ids";

const A = "660D6086-F9BD-4F9A-A07C-A3F5C220ABF7";
const B = "ef9bc65e-1325-4065-b5b8-eb63d00801e4";
const C = "9282c53c-5d80-4f7a-b243-ce5c68db1888";

let dir: string;
beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "ppa-code-ids-"));
});
afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
});

describe("scanUuids", () => {
    it("finds every UUID in the app's own code, lowercased and once", async () => {
        await mkdir(path.join(dir, "lib"), { recursive: true });
        await writeFile(
            path.join(dir, "lib/ontologies.js"),
            `export const PACKAGE = "${A}";\nconst again = "${A.toLowerCase()}";`,
        );
        await writeFile(
            path.join(dir, "mapping.json"),
            JSON.stringify({ schemaId: B }),
        );
        expect(await scanUuids(dir)).toEqual([A.toLowerCase(), B].sort());
    });

    it("skips dependencies, build output, lockfiles and binaries", async () => {
        for (const sub of ["node_modules/x", ".git", "dist"]) {
            await mkdir(path.join(dir, sub), { recursive: true });
            await writeFile(path.join(dir, sub, "f.js"), C);
        }
        await writeFile(path.join(dir, "pnpm-lock.yaml"), C);
        await writeFile(
            path.join(dir, "logo.png"),
            Buffer.concat([Buffer.from([0, 1, 2]), Buffer.from(C)]),
        );
        expect(await scanUuids(dir)).toEqual([]);
    });
});
