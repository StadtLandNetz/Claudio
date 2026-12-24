import { describe, expect, it, vi } from 'vitest';
import { ReviewRequestSchema } from '@claudio/core';

const repo = { id: 1, provider: 'github', fullName: 'o/r', dataConfirmed: true, anthropicKeyEnc: 'x', defaultInstanceUrl: null, automation: { instanceUrlTemplate: 'https://pr-{pr}.preview.example.test' } };
const request = ReviewRequestSchema.parse({ repo: 'o/r', pr: 17, instanceUrl: 'https://stack-top.preview.example.test' });
const criterion = (number: number, status: string) => ({ number, criterion: `K${number}`, status, notes: '', evidenceIds: [], createdAt: 't' });

vi.mock('#lib/server/db.js', () => ({ db: () => ({}) }));
vi.mock('#lib/server/env.js', () => ({ devFixtures: () => false }));
vi.mock('#lib/server/i18n.js', () => ({ accountProvider: () => 'github', requestI18n: () => ({ t: (key: string) => key }) }));
vi.mock('#lib/server/anthropic.js', () => ({ keyOptional: () => false }));
vi.mock('#lib/server/runs.js', () => ({ budgetBlocks: async () => null, viewportsOf: () => ['desktop'] }));
vi.mock('#lib/server/access.js', () => ({ requireRepo: async () => ({ repo }) }));
vi.mock('#lib/server/forge.js', () => ({
	forgeErrorMessage: String,
	userForge: async () => ({ getChange: async () => ({ title: 'T', headRef: 'f', headSha: 'abc', url: 'u', body: '' }) })
}));
vi.mock('@claudio/db', () => ({
	createReview: async () => 1,
	dismissedFindingIds: async () => new Map(),
	listRoles: async () => [{ name: 'planner', hosts: [] }],
	listTestScripts: async () => [],
	previousReviewOf: async () => ({ id: 4, createdAt: new Date(), headSha: 'abc', report: { status: 'completed', request, pr: {}, findings: [], acceptanceCriteria: [criterion(1, 'passed'), criterion(2, 'not_testable')] } }),
	testResultsByReview: async () => new Map()
}));
const { load } = await import('../src/routes/reviews/new/+page.server.js');

const open = async (query: string) => (await load({ url: new URL(`https://claudio.test/reviews/new?repo=o/r&pr=17${query}`), locals: { locale: 'de', user: { id: 1 } } } as any)) as Record<string, unknown>;

describe('the instance the start form suggests', () => {
	it('is the one of the pull request, also when it was reviewed elsewhere before', async () => {
		expect(await open('')).toMatchObject({ continueRun: false, defaultInstanceUrl: 'https://pr-17.preview.example.test', instanceSource: expect.any(String) });
	});

	it('is the one of the earlier review when its unchecked criteria are continued', async () => {
		expect(await open('&continue=1')).toMatchObject({ continueRun: true, defaultInstanceUrl: 'https://stack-top.preview.example.test', instanceSource: null, instanceNote: null });
	});
});
