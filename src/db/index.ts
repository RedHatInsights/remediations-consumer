import log from '../util/log';
import { knex, Knex } from 'knex';
import { PlaybookRun, RemediationIssues, RemediationIssueSystems, Remediations } from '../handlers/models';
import { validateIssueId } from '../validation/issueId';

const EQ = '=';

interface DbConfig {
    connection:
        Record<'user' | 'password' | 'database'| 'host', string> &
        Record<'port', number> &
        Partial<Record<'ssl', Record<'ca', string | undefined>>>;
    ssl: Record<'enabled', boolean>;
    pool: Record<'min' | 'max', number>;
}

export function buildConfiguration (config: DbConfig) {
    const opts = {
        client: 'pg',
        connection: config.connection,
        pool: config.pool,
        asyncStackTraces: true,
        acquireConnectionTimeout: 10000
    };

    if (!config.ssl.enabled || !opts.connection.ssl?.ca) {
        delete opts.connection.ssl;
    }

    return Object.freeze(opts);
}

let knexInstance: any = null;

export function get (): Knex {
    if (knexInstance === null) {
        throw new Error('not connected');
    }

    return knexInstance;
}

export async function start (config: DbConfig): Promise<Knex> {
    knexInstance = knex(buildConfiguration(config));
    await knexInstance.raw('SELECT 1 AS result');
    knexInstance.on('query', (data: any) => log.trace({sql: data.sql, bindings: data.bindings}, 'executing SQL query'));
    return knexInstance;
}

export async function deleteSystem (system_id: string, dryRun = false): Promise<number> {
    const knex = get();

    if (dryRun) {
        // Count how many rows would be affected in both tables
        const [issueSystemsResult, systemsResult] = await Promise.all([
            knex('remediation_issue_systems').where({ system_id }).count(),
            knex('systems').where({ id: system_id }).count()
        ]);

        const issueSystemsCount = typeof issueSystemsResult[0].count === 'number'
            ? issueSystemsResult[0].count
            : parseInt(issueSystemsResult[0].count as string);
        const systemsCount = typeof systemsResult[0].count === 'number'
            ? systemsResult[0].count
            : parseInt(systemsResult[0].count as string);

        return issueSystemsCount + systemsCount;
    }

    let issueSystemsCount = 0;
    let systemsCount = 0;

    try {
        issueSystemsCount = await knex('remediation_issue_systems').where({ system_id }).delete();
    } catch (e) {
        if (e instanceof Error) {
            log.warn({ system_id, error: e }, 'Failed to delete from remediation_issue_systems');
        }
    }

    try {
        systemsCount = await knex('systems').where({ id: system_id }).delete();
    } catch (e) {
        if (e instanceof Error) {
            log.warn({ system_id, error: e }, 'Failed to delete from systems table');
        }
    }

    return issueSystemsCount + systemsCount;
}

export async function findHostIssues (knex: Knex, host_id: string) {
    return knex(RemediationIssues.TABLE)
    .select(RemediationIssues.issue_id)
    .join(RemediationIssueSystems.TABLE, RemediationIssueSystems.remediation_issue_id, RemediationIssues.id)
    .where(RemediationIssueSystems.system_id, EQ, host_id);
}

export async function updateIssues (knex: Knex, host_id: string, issues: string[], prefix: string) {
    const invalidIssues = issues.filter(issue => !validateIssueId(issue));
    if (invalidIssues.length > 0) {
        log.warn({ invalidIssues, host_id }, 'Rejecting update due to invalid issue IDs');
        throw Object.assign(
            new Error('Invalid issue IDs detected'),
            { data: { invalidIssues } }
        );
    }

    if (issues.length === 0) {
        return knex.raw(
            `UPDATE remediation_issue_systems
             SET resolved = TRUE
             FROM remediation_issues
             WHERE remediation_issues.id = remediation_issue_systems.remediation_issue_id
             AND remediation_issues.issue_id LIKE ?
             AND remediation_issue_systems.system_id = ?`,
            [prefix, host_id]
        );
    }

    const placeholders = issues.map(() => '?').join(',');

    return knex.raw(
        `UPDATE remediation_issue_systems
         SET resolved = remediation_issues.issue_id NOT IN (${placeholders})
         FROM remediation_issues
         WHERE remediation_issues.id = remediation_issue_systems.remediation_issue_id
         AND remediation_issues.issue_id LIKE ?
         AND remediation_issue_systems.system_id = ?`,
        [...issues, prefix, host_id]
    );
}

/**
 * Resolves the tenant org for a remediations playbook run.
 *
 * Joins playbook_runs to remediations so Kafka handlers can authorize updates
 * against the message org_id before writing.
 */
export async function findPlaybookRunTenantOrgId(
    knex: Knex,
    remediations_run_id: string
): Promise<string | undefined> {
    const row = await knex(PlaybookRun.TABLE)
    .join(
        Remediations.TABLE,
        `${Remediations.TABLE}.${Remediations.id}`,
        `${PlaybookRun.TABLE}.${PlaybookRun.remediation_id}`
    )
    .where(`${PlaybookRun.TABLE}.${PlaybookRun.id}`, remediations_run_id)
    .select(`${Remediations.TABLE}.${Remediations.tenant_org_id}`)
    .first();

    return row?.tenant_org_id;
}

/**
 * Inserts or updates a dispatcher run record
 *
 * If no record with the given dispatcher_run_id exists, a new one is inserted with the
 * provided status and remediations_run_id
 *
 * If a record already exists for the same remediations_run_id, only status and updated_at
 * are updated. If it exists for a different remediations_run_id, the write is rejected.
 *
 * Uses INSERT ... ON CONFLICT so concurrent Kafka consumers stay race-safe, with a
 * WHERE clause so a conflicting row for another remediations run is not overwritten.
 *
 * This handles both 'create' and 'update' events from playbook-dispatcher Kafka messages
 */
export async function createOrUpdateDispatcherRun(
    knex: Knex,
    dispatcher_run_id: string,
    status: string,
    remediations_run_id: string
): Promise<'write_success' | 'run_mismatch'> {
    const now = new Date();

    const rows = await knex('dispatcher_runs')
    .insert({
        dispatcher_run_id,
        status,
        remediations_run_id,
        created_at: now,
        updated_at: now
    })
    .onConflict('dispatcher_run_id')
    .merge({
        status,
        updated_at: now
    })
    .whereRaw('dispatcher_runs.remediations_run_id = EXCLUDED.remediations_run_id')
    .returning('dispatcher_run_id');

    if (!rows.length) {
        return 'run_mismatch';
    }

    return 'write_success';
}

/**
 * Updates an existing system record
 *
 * Only updates systems that already exist in the table (part of remediation plans)
 * This function is used by the inventory consumer to update system details when
 * inventory sends update events for systems we're tracking
 */
export async function updateSystem(
    knex: Knex,
    id: string,
    hostname?: string,
    display_name?: string,
    ansible_hostname?: string
) {
    const now = new Date();

    // Only update fields that are explicitly provided (undefined fields are ignored)
    // This preserves existing data if inventory sends partial updates
    const updateFields: any = { updated_at: now };
    if (hostname) {updateFields.hostname = hostname;}

    if (display_name) {updateFields.display_name = display_name;}

    if (ansible_hostname) {updateFields.ansible_hostname = ansible_hostname;}

    await knex('systems')
    .where({ id })
    .update(updateFields);
}

export function stop () {
    if (knex !== null) {
        return knexInstance.destroy();
    }
}
