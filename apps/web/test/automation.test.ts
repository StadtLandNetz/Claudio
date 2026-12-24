import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AccessLevel } from '@claudio/forge';
import type { Repo } from '@claudio/db';

const world = vi.hoisted(() => ({ level: 'write' as string | Error, comments: [] as string[], reviews: [] as any[], analyses: [] as any[] }));
vi.mock('#lib/server/db.js', () => ({ db: () => ({}) }));
vi.mock('#lib/server/env.js', () => ({ devFixtures: () => false }));
vi.mock('#lib/server/i18n.js', () => ({ requestI18n: () => ({}) }));
vi.mock('#lib/server/anthropic.js', () => ({ keyOptional: () => false }));
vi.mock('#lib/server/runs.js', () => ({ budgetBlocks: async () => null }));
vi.mock('@claudio/db', () => ({
	createAnalysis: async (_db: unknown, a: any) => world.analyses.push(a),
	createReview: async (_db: unknown, r: any) => world.reviews.push(r),
	findActiveReview: async () => undefined,
	getUser: async () => ({ id: 1, locale: 'de' }),
	listAnalyses: async () => [],
	listRoles: async () => [
		{ name: 'planner', hosts: ['*.preview.example.test'] },
		{ name: 'live', hosts: ['app.example.test'] }
	],
	tokenFor: async () => ({ token: 't' }),
	notify: async () => undefined,
	previousReviewOf: async () => undefined
}));
vi.mock('@claudio/forge', async (original) => ({
	...(await original<typeof import('@claudio/forge')>()),
	botForge: async () => ({
		getUserAccessLevel: async (): Promise<AccessLevel> => {
			if (world.level instanceof Error) throw world.level;
			return world.level as AccessLevel;
		},
		getChange: async () => ({ open: true, headSha: 'abc', headRef: 'f', title: 'T' }),
		setCommitStatus: async () => undefined,
		postComment: async (_repo: unknown, _number: number, body: string) => world.comments.push(body),
		reactToComment: async () => undefined
	})
}));
const { handleWebhookEvent } = await import('#lib/server/automation.js');

const repo = {
	id: 1,
	provider: 'github',
	fullName: 'o/r',
	defaultBranch: 'main',
	createdBy: 1,
	dataConfirmed: true,
	anthropicKeyEnc: 'x',
	defaultInstanceUrl: 'https://pr-1.preview.example.test',
	autoReview: null,
	automation: { instanceUrlTemplate: 'https://pr-{pr}.preview.example.test', onComment: true, onLabel: true, onPush: true, analyzeOnMerge: true, commitStatus: false, deploymentEnvironment: '' }
} as unknown as Repo;
const comment = { action: 'created', issue: { number: 17, title: 'T', pull_request: {} }, comment: { id: 9, body: '/claudio review thorough', user: { type: 'User', id: 3, login: 'anna' } } };
const send = (event: string, payload: Record<string, any>, over: Partial<Repo> = {}) => handleWebhookEvent({ ...repo, ...over }, event, payload, 'https://claudio.test');

describe('automation', () => {
	beforeEach(() => {
		world.level = 'write';
		world.comments.length = world.reviews.length = world.analyses.length = 0;
	});

	it('starts a review for a comment by somebody with write access', async () => {
		expect(await send('issue_comment', comment)).toMatchObject({ action: 'review', prNumber: 17 });
		expect(world.reviews[0].request).toMatchObject({ budget: 'thorough', roles: [] });
	});

	it.each(['none', 'read', new Error('API down')])('ignores a comment without an answer when the author has no write access (%s)', async (level) => {
		world.level = level;
		for (const over of [{}, { anthropicKeyEnc: null }]) {
			expect(await send('issue_comment', comment, over)).toMatchObject({ action: 'ignored', reason: 'the author of the comment has no write access' });
		}
		expect([world.reviews, world.comments]).toEqual([[], []]);
	});

	it('leaves the choice of roles for an analysis after a merge to the instance', async () => {
		expect(await send('push', { ref: 'refs/heads/main', after: 'f00' })).toMatchObject({ action: 'analysis' });
		expect(world.analyses[0].request.roles).toEqual([]);
	});
});
