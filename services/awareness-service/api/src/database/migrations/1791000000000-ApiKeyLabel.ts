import type { MigrationInterface, QueryRunner } from "typeorm";

/** Labels the keys a provisioner issues, so each of its apps holds one key. */
export class ApiKeyLabel1791000000000 implements MigrationInterface {
    name = "ApiKeyLabel1791000000000";

    public async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`ALTER TABLE "api_keys" ADD "label" varchar`);
        await queryRunner.query(
            `CREATE INDEX "idx_api_keys_consumer_label" ON "api_keys" ("consumerId", "label") WHERE "label" IS NOT NULL`,
        );
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`DROP INDEX "idx_api_keys_consumer_label"`);
        await queryRunner.query(`ALTER TABLE "api_keys" DROP COLUMN "label"`);
    }
}
