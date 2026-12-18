import * as Joi from '@hapi/joi';
import { Message } from 'kafkajs';
import * as db from '../../db';
import * as probes from '../../probes';
import { parse, validate } from '../common';

// List of valid playbook run statuses
const validStatuses = ['success', 'failure', 'running', 'timeout', 'canceled'] as const;

const schema = Joi.object({
    id: Joi.string().required(),
    // Always present on platform.playbook-dispatcher.runs, but legacy rows may be "unknown".
    // Accept numbers too — JSON may decode digit-only org ids as numbers.
    org_id: Joi.alternatives().try(Joi.string(), Joi.number()).required(),
    status: Joi.string().valid(...validStatuses).required(),
    service: Joi.string().required(),
    labels: Joi.object({
        'playbook-run': Joi.string().required()
    }).required()
});

interface DispatcherRunMessage {
    id: string;
    org_id: string;
    status: typeof validStatuses[number];
    remediations_run_id: string;
}

function normalizeOrgId(orgId: unknown): string | undefined {
    if (typeof orgId === 'string') {
        return orgId;
    }

    if (typeof orgId === 'number' && Number.isFinite(orgId)) {
        return String(orgId);
    }

    return undefined;
}

function isBlankOrgId(orgId: string): boolean {
    return orgId.trim().length === 0;
}

function isLegacyUnknownOrgId(orgId: string): boolean {
    // Only the exact legacy PD placeholder skips tenant equality.
    return orgId === 'unknown';
}

function parseMessage(message: Message): DispatcherRunMessage | undefined {
    try {
        const parsed = parse(message);

        if (!parsed?.payload) {
            probes.dispatcherRunErrorParse(message, new Error('Message parse failed or payload missing'));
            return;
        }

        const validated = validate(parsed.payload, schema) as unknown as {
            id: string;
            org_id: string | number;
            status: string;
            service: string;
            labels: { 'playbook-run': string };
        };

        if (!validated) {
            probes.dispatcherRunErrorParse(message, new Error('Schema validation failed'));
            return;
        }

        // Only process if service is 'remediations'
        if (validated.service !== 'remediations') {
            return;
        }

        const orgId = normalizeOrgId(validated.org_id);
        if (orgId === undefined) {
            probes.dispatcherRunErrorParse(message, new Error('org_id must be a string or number'));
            return;
        }

        return {
            id: validated.id,
            org_id: orgId,
            status: validated.status as typeof validStatuses[number],
            remediations_run_id: validated.labels['playbook-run']
        };
    } catch (err) {
        if (err instanceof Error) {
            probes.dispatcherRunErrorParse(message, err);
        }
    }
}

export default async function onMessage(message: Message) {
    const eventType = message.headers?.event_type?.toString();
    if (eventType !== 'create' && eventType !== 'update') {
        return;
    }

    const parsed = parseMessage(message);
    if (!parsed) {
        return;
    }

    const { id, org_id, status, remediations_run_id } = parsed;

    try {
        if (isBlankOrgId(org_id)) {
            probes.dispatcherRunUnauthorized(id, remediations_run_id, org_id, status, 'invalid_org_id');
            return;
        }

        // playbook_runs is committed before remediations calls PD, so a lookup miss is not a
        // race — it means deleted plan / bad label / replay. Always require the run to exist.
        const tenantOrgId = await db.findPlaybookRunTenantOrgId(db.get(), remediations_run_id);
        if (!tenantOrgId) {
            probes.dispatcherRunUnauthorized(id, remediations_run_id, org_id, status, 'missing_run');
            return;
        }

        // PD always sends org_id; legacy rows may be exact "unknown". Skip equality only for that
        // placeholder — remediations.tenant_org_id is still required/non-null on the plan.
        if (!isLegacyUnknownOrgId(org_id) && tenantOrgId !== org_id.trim()) {
            probes.dispatcherRunUnauthorized(id, remediations_run_id, org_id, status, 'org_mismatch');
            return;
        }

        const writeResult = await db.createOrUpdateDispatcherRun(db.get(), id, status, remediations_run_id);
        if (writeResult === 'run_mismatch') {
            probes.dispatcherRunUnauthorized(id, remediations_run_id, org_id, status, 'run_mismatch');
            return;
        }

        probes.dispatcherRunSuccess(id, status);
    } catch (err) {
        if (err instanceof Error) {
            probes.dispatcherRunError(id, status, err);
        }
    }
}
