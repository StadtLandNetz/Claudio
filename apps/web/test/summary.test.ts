import { describe, expect, it } from 'vitest';
import type { ReportLike } from '@claudio/core';
import { summarize, type ReviewLike } from '../src/lib/server/summary.js';

type AcStatus = ReportLike['acceptanceCriteria'][number]['status'];
const review = (criteria: AcStatus[], status: ReportLike['status'] = 'completed'): ReviewLike => ({
	id: 1,
	repoFullName: 'acme/app',
	repoProvider: 'github',
	prNumber: 17,
	prTitle: null,
	status,
	report: { status, request: { strictness: 'normal' }, acceptanceCriteria: criteria.map((s) => ({ status: s })), findings: [] },
	costUsd: null,
	startedByLogin: 'demo',
	createdAt: new Date(2026, 9, 1),
	finishedAt: null
});

describe('a review in a list', () => {
	it('is incomplete while criteria are unchecked', () => {
		expect(summarize(review(['passed', 'blocked', 'not_testable']))).toMatchObject({ verdict: 'inconclusive', acPassed: 1, acUnchecked: 2, acTotal: 3 });
		expect(summarize(review(['passed', 'passed']))).toMatchObject({ verdict: 'approve', acUnchecked: 0 });
		expect(summarize(review(['failed', 'blocked']))).toMatchObject({ verdict: 'request_changes', acUnchecked: 1 });
	});

	it('asks for changes when a regression test failed, unless the run was cut', () => {
		const failed = [{ name: 'login', outcome: 'failed' as const }];
		expect(summarize(review(['passed', 'blocked']), [], undefined, failed).verdict).toBe('request_changes');
		expect(summarize(review(['passed', 'blocked'], 'budget_exceeded'), [], undefined, failed).verdict).toBe('inconclusive');
	});
});
