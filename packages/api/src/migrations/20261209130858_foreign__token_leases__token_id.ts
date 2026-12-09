import { type Knex } from "knex";

export async function up(knex: Knex): Promise<void> {
  return knex.schema.alterTable("token_leases", (table) => {
    // create fk
    table.foreign("token_id").references("tokens.id").onUpdate("CASCADE").onDelete("SET NULL");
  });
}

export async function down(knex: Knex): Promise<void> {
  return knex.schema.alterTable("token_leases", (table) => {
    // drop fk
    table.dropForeign(["token_id"]);
  });
}
