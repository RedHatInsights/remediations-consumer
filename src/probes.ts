'use strict';

import log from './util/log';
import { client } from './metrics';
import config from './config';
import { Message } from 'kafkajs'

function createCounter (name: string, help: string, ...labelNames: string[]) {
    return new client.Counter({
        name: `${config.metrics.prefix}${name}`, help, labelNames
    });
}

export function sanitizeMessageForLogging(message: Message, maxLength: number = 1000) {
    const valueBuffer = Buffer.isBuffer(message.value) ? message.value : Buffer.from(message.value || '');
    const value = valueBuffer.toString('utf8');
    return {
        partition: message.partition,
        timestamp: message.timestamp,
        size: valueBuffer.length,
        valueTruncated: value.substring(0, maxLength) + (value.length > maxLength ? '...' : ''),
        hasKey: message.key !== null && message.key !== undefined
    };
}

const counters = {
    incoming: createCounter('messages_total', 'Total number of messages processed', 'topic'),
    inventory: createCounter('inventory_total', 'Total number of inventory messages processed', 'result', 'type'),
    advisor: createCounter('advisor_total', 'Total number of advisor update messages processed', 'result'),
    compliance: createCounter('compliance_total', 'Total number of compliance update messages processed', 'result'),
    patch: createCounter('patch_total', 'Total number of patch update messages processed', 'result'),
    vulnerability: createCounter(
        'vulnerability_total', 'Total number of vulnerability update messages processed', 'result'),
    dispatcherRun: createCounter('dispatcher_run_update_total', 'Dispatcher run status updates', 'result', 'status')
};

// https://www.robustperception.io/existential-issues-with-metrics
['success', 'unknown', 'error'].forEach(result =>
    ['delete', 'update'].forEach(type =>
        counters.inventory.labels(result, type).inc(0)
    )
);
// Parse errors don't have a specific operation type
counters.inventory.labels('error_parse', 'unknown').inc(0);
['success', 'unknown_host', 'unknown_issue', 'error', 'error_parse'].forEach(value => counters.advisor.labels(value).inc(0));
['success', 'unknown_host', 'unknown_issue', 'error', 'error_parse'].forEach(value => counters.compliance.labels(value).inc(0));
['success', 'unknown_host', 'unknown_issue', 'error', 'error_parse'].forEach(value => counters.patch.labels(value).inc(0));
['success', 'unknown_host', 'unknown_issue', 'error', 'error_parse'].forEach(value => counters.vulnerability.labels(value).inc(0));
['updated', 'not_found', 'error', 'error_parse', 'unauthorized'].forEach(result =>
    ['success', 'failure', 'running', 'timeout', 'canceled'].forEach(
        status => counters.dispatcherRun.labels(result, status).inc(0)
    )
);

export function incomingMessage (topic: string, message: Message) {
    log.trace({ message: sanitizeMessageForLogging(message) }, 'incoming message');
    counters.incoming.labels(topic).inc();
};

export function inventoryRemoveSuccess (id: string, references: number) {
    log.info({ id, references }, 'host removed');
    counters.inventory.labels('success', 'delete').inc();
};

export function inventoryRemoveUnknown (id: string) {
    log.debug({ id }, 'host not known');
    counters.inventory.labels('unknown', 'delete').inc();
};

export function inventoryRemoveError (id: string, err: Error) {
    log.error({ id, err }, 'error removing host');
    counters.inventory.labels('error', 'delete').inc();
};

export function inventoryErrorParse (message: Message, err: Error) {
    log.error({ message: sanitizeMessageForLogging(message), err }, 'error parsing inventory message');
    counters.inventory.labels('error_parse', 'unknown').inc();
};

export function inventoryUpdateSuccess (id: string) {
    log.info({ id }, 'system updated');
    counters.inventory.labels('success', 'update').inc();
};

export function inventoryUpdateError (id: string, err: Error) {
    log.error({ id, err }, 'error updating system');
    counters.inventory.labels('error', 'update').inc();
};

export function advisorUpdateSuccess (host_id: string, issues: string[], references: number) {
    log.info({ host_id, references }, 'advisor issues successfully updated');
    log.debug({ issues }, 'updated advisor issues');
    counters.advisor.labels('success').inc();
};

export function advisorHostUnknown (host_id: string) {
    log.debug({ host_id }, 'advisor host_id not known');
    counters.advisor.labels('unknown_host').inc();
};

export function advisorIssueUnknown (host_id: string, issues: string[]) {
    log.debug({ host_id, issues }, 'advisor issue_id not known');
    counters.advisor.labels('unknown_issue').inc();
};

export function advisorUpdateError (host_id: string, issues: string[], err: Error) {
    log.error({ host_id, issues, err }, 'error updating advisor issue');
    counters.advisor.labels('error').inc();
};

export function advisorUpdateErrorParse (message: Message, err: Error) {
    log.error({ message: sanitizeMessageForLogging(message), err }, 'error parsing advisor message');
    counters.compliance.labels('error_parse').inc();
};

export function complianceUpdateSuccess (host_id: string, issues: string[], references: number) {
    log.info({ host_id, references }, 'compliance issues successfully updated');
    log.debug({ issues }, 'updated compliance issues');
    counters.compliance.labels('success').inc();
};

export function complianceHostUnknown (host_id: string) {
    log.debug({ host_id }, 'compliance host_id not known');
    counters.compliance.labels('unknown_host').inc();
};

export function complianceIssueUnknown (host_id: string, issues: string[]) {
    log.debug({ host_id, issues }, 'compliance issue_id not known');
    counters.compliance.labels('unknown_issue').inc();
};

export function complianceUpdateError (host_id: string, issues: Array<string>, err: Error) {
    log.error({ host_id, issues, err }, 'error updating compliance issue');
    counters.compliance.labels('error').inc();
};

export function complianceUpdateErrorParse (message: Message, err: Error) {
    log.error({ message: sanitizeMessageForLogging(message), err }, 'error parsing compliance message');
    counters.compliance.labels('error_parse').inc();
};

export function patchUpdateSuccess (host_id: string, issues: string[], references: number) {
    log.info({ host_id, references }, 'patch issues successfully updated');
    log.debug({ issues }, 'updated patch issues')
    counters.patch.labels('success').inc();
};

export function patchHostUnknown (host_id: string) {
    log.debug({ host_id }, 'patch host_id not known');
    counters.patch.labels('unknown_host').inc();
};

export function patchIssueUnknown (host_id: string, issues: string[]) {
    log.debug({ host_id, issues }, 'patch issue_id not known');
    counters.patch.labels('unknown_issue').inc();
};

export function patchUpdateError (host_id: string, issues: Array<string>, err: Error) {
    log.error({ host_id, issues, err }, 'error updating patch issue');
    counters.patch.labels('error').inc();
};

export function patchUpdateErrorParse (message: Message, err: Error) {
    log.error({ message: sanitizeMessageForLogging(message), err }, 'error parsing patch message');
    counters.patch.labels('error_parse').inc();
};

export function vulnerabilityUpdateSuccess (host_id: string, issues: string[], references: number) {
    log.info({ host_id, references }, 'vulnerability issues successfully updated');
    log.debug({ issues }, 'updated vulnerabilitiy issues');
    counters.vulnerability.labels('success').inc();
};

export function vulnerabilityHostUnknown (host_id: string) {
    log.debug({ host_id }, 'vulnerability host_id not known');
    counters.vulnerability.labels('unknown_host').inc();
};

export function vulnerabilityIssueUnknown (host_id: string, issues: string[]) {
    log.debug({ host_id, issues }, 'vulnerability issue_id not known');
    counters.vulnerability.labels('unknown_issue').inc();
};

export function vulnerabilityUpdateError (host_id: string, issues: Array<string>, err: Error) {
    log.error({ host_id, issues, err }, 'error updating vulnerability issue');
    counters.vulnerability.labels('error').inc();
};

export function vulnerabilityUpdateErrorParse (message: Message, err: Error) {
    log.error({ message: sanitizeMessageForLogging(message), err }, 'error parsing vulnerability message');
    counters.vulnerability.labels('error_parse').inc();
};

export function dispatcherRunSuccess(run_id: string, status: 'success' | 'failure' | 'running' | 'timeout' | 'canceled') {
    log.info({ run_id, status }, `Dispatcher run created or updated with status: ${status}`);
    counters.dispatcherRun.labels('success', status).inc();
}

export function dispatcherRunError(run_id: string, status: string, err: Error) {
    log.error({ run_id, status, err }, 'error updating dispatcher run');
    counters.dispatcherRun.labels('error', status).inc();
};

export function dispatcherRunErrorParse(message: Message, err: Error, status = 'unknown') {
    log.error({ message: sanitizeMessageForLogging(message), err }, 'error parsing dispatcher run message');
    counters.dispatcherRun.labels('error_parse', status).inc();
};

export function dispatcherRunUnauthorized(
    run_id: string,
    remediations_run_id: string,
    org_id: string,
    status: string,
    reason: 'missing_run' | 'org_mismatch' | 'invalid_org_id' | 'run_mismatch'
) {
    log.warn(
        { run_id, remediations_run_id, org_id, status, reason },
        'rejecting dispatcher run update due to tenant authorization failure'
    );
    counters.dispatcherRun.labels('unauthorized', status).inc();
};
