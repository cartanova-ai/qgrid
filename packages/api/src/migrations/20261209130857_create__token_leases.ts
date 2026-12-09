import { type Knex } from "knex";

export async function up(knex: Knex): Promise<void> {
  await knex.schema.createTable("token_leases", (table) => {
    table.increments().primary();
    table
      .timestamp("created_at", { useTz: true, precision: 3 })
      .notNullable()
      .defaultTo(knex.raw("CURRENT_TIMESTAMP"));
    table.integer("token_id").nullable();
    table.string("token_name", 100).notNullable();
    table.string("borrower", 100).notNullable();
    table.string("hostname", 120).nullable();
    table.string("cwd", 500).nullable();
    table.string("session_id", 120).nullable();
    table.text("status").notNullable().defaultTo("active");
    table
      .timestamp("started_at", { useTz: true, precision: 3 })
      .notNullable()
      .defaultTo(knex.raw("CURRENT_TIMESTAMP"));
    table.timestamp("last_reported_at", { useTz: true, precision: 3 }).nullable();
    table.timestamp("ended_at", { useTz: true, precision: 3 }).nullable();
    table.timestamp("expires_at", { useTz: true, precision: 3 }).nullable();
    table.integer("start_five_hour_pct").nullable();
    table.integer("end_five_hour_pct").nullable();
    table.string("start_five_hour_resets_at", 64).nullable();
    table.string("end_five_hour_resets_at", 64).nullable();
    table.integer("start_seven_day_pct").nullable();
    table.integer("end_seven_day_pct").nullable();
    table.string("start_seven_day_resets_at", 64).nullable();
    table.string("end_seven_day_resets_at", 64).nullable();
    table.integer("input_tokens").notNullable().defaultTo(knex.raw("0"));
    table.integer("output_tokens").notNullable().defaultTo(knex.raw("0"));
    table.integer("cache_read_tokens").notNullable().defaultTo(knex.raw("0"));
    table.integer("cache_creation_tokens").notNullable().defaultTo(knex.raw("0"));
    table.integer("cache_creation_5m_tokens").notNullable().defaultTo(knex.raw("0"));
    table.integer("cache_creation_1h_tokens").notNullable().defaultTo(knex.raw("0"));
    table.integer("cost_usd").notNullable().defaultTo(knex.raw("0"));
    table.integer("turn_count").notNullable().defaultTo(knex.raw("0"));
    table.jsonb("model_usage").nullable();
    table.integer("exit_code").nullable();
  });
  await knex.raw(
    `CREATE INDEX token_leases_token_name_started_at_index ON token_leases USING btree(token_name, started_at);`,
  );
  await knex.raw(
    `CREATE INDEX token_leases_borrower_started_at_index ON token_leases USING btree(borrower, started_at);`,
  );
  await knex.raw(`CREATE INDEX token_leases_status_index ON token_leases USING btree(status);`);
}

export async function down(knex: Knex): Promise<void> {
  return knex.schema.dropTable("token_leases");
}
