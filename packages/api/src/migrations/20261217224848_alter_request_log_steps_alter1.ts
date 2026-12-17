import { type Knex } from "knex";

export async function up(knex: Knex): Promise<void> {
  await knex.raw(
    `CREATE INDEX request_log_steps_request_log_id_tool_call_id_index ON request_log_steps USING btree(request_log_id ASC NULLS LAST, tool_call_id ASC NULLS LAST);`,
  );
  await knex.raw(
    `CREATE INDEX request_log_steps_request_log_id_type_step_index_index ON request_log_steps USING btree(request_log_id ASC NULLS LAST, type ASC NULLS LAST, step_index ASC NULLS LAST);`,
  );
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.alterTable("request_log_steps", (table) => {
    table.dropIndex(
      ["request_log_id", "tool_call_id"],
      "request_log_steps_request_log_id_tool_call_id_index",
    );
    table.dropIndex(
      ["request_log_id", "type", "step_index"],
      "request_log_steps_request_log_id_type_step_index_index",
    );
  });
}
