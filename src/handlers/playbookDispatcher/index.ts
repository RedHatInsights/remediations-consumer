import * as Joi from '@hapi/joi';
import { Message } from 'kafkajs';
import * as db from '../../db';
import * as probes from '../../probes';
import { parse, validate } from '../common';

// List of valid playbook run statuses
const validStatuses = ['success', 'failure', 'running', 'timeout', 'canceled'] as const;

const schema = Joi.object({
    id: Joi.string().required(),
    // Always present on platform.playbook-dispatcher.runs, but legacy rows may be "unknown"
    org_id: Joi.string().required(),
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

function isUsableOrgId(orgId: string): boolean {
    const normalized = orgId.trim();
    return normalized.length > 0 && normalized !== 'unknown';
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
            org_id: string;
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

        return {
            id: validated.id,
            org_id: validated.org_id,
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
        // playbook_runs is committed before remediations calls PD, so a lookup miss is not a
        // race — it means deleted plan / bad label / replay. Always require the run to exist.
        const tenantOrgId = await db.findPlaybookRunTenantOrgId(db.get(), remediations_run_id);
        if (!tenantOrgId) {
            probes.dispatcherRunUnauthorized(id, remediations_run_id, org_id, status, 'missing_run');
            return;
        }

        // PD always sends org_id; legacy rows may be "unknown". Skip equality only for that
        // placeholder — remediations.tenant_org_id is still required/non-null on the plan.
        if (isUsableOrgId(org_id) && tenantOrgId !== org_id) {
            probes.dispatcherRunUnauthorized(id, remediations_run_id, org_id, status, 'org_mismatch');
            return;
        }

        await db.createOrUpdateDispatcherRun(db.get(), id, status, remediations_run_id);
        probes.dispatcherRunSuccess(id, status);
    } catch (err) {
        if (err instanceof Error) {
            probes.dispatcherRunError(id, status, err);
        }
    }
}
