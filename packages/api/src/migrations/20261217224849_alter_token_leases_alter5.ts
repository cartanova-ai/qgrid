import { type Knex } from "knex";

export async function up(knex: Knex): Promise<void> {
  await knex.raw(
    `CREATE INDEX token_leases_started_at_index ON token_leases USING btree(started_at ASC NULLS LAST);`,
  );
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.alterTable("token_leases", (table) => {
    table.dropIndex(["started_at"], "token_leases_started_at_index");
  });
}
