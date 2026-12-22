export function up (knex) {
    return knex.schema.createTable('remediations', function (table) {
        table.uuid('id').primary().notNullable();
        table.string('tenant_org_id').notNullable();
    });
}

export function down (knex) {
    return knex.schema.dropTable('remediations');
}
