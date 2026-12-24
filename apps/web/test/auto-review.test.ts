import { describe, expect, it } from 'vitest';
import { DEFAULT_AUTO_REVIEW, autoReviewRequest, type AutoReviewInput } from '../src/lib/auto-review.js';

const live = { name: 'live', hosts: null };
const planner = { name: 'planner', hosts: ['*.preview.example.com'] };
const admin = { name: 'admin', hosts: ['*.preview.example.com'] };

const build = (extra: Partial<AutoReviewInput> = {}) =>
	autoReviewRequest({
		repo: 'acme/app',
		provider: 'github',
		prNumber: 17,
		instanceUrl: 'https://pr-17.preview.example.com',
		language: 'de',
		defaults: null,
		roles: [live, planner, admin],
		demo: false,
		...extra
	});
const request = (extra?: Partial<AutoReviewInput>) => {
	const built = build(extra);
	if (!('request' in built)) throw new Error(JSON.stringify(built));
	return built.request;
};

describe('the request of an automatic review', () => {
	it('keeps the behaviour of repositories that never saved the newer settings', () => {
		const { scope, unattended, laterState, ...older } = DEFAULT_AUTO_REVIEW;
		const r = request({ defaults: older });
		expect(r).toMatchObject({ scope: 'full', unattended: false, laterState: false, budget: 'standard', regressionTests: 'affected', postComment: true, cloneRepo: true, roles: [] });
		// Read from the pull request by the runner, for every kind of start.
		expect(r.criteria).toBeUndefined();
		expect(r.setup).toBeUndefined();
	});

	it('takes scope, unattended and later state from the settings, and the budget from the comment', () => {
		expect(request({ defaults: { scope: 'criteria', unattended: true, laterState: true, budget: 'quick' }, budget: 'thorough', followUpOf: 5 })).toMatchObject({
			scope: 'criteria',
			unattended: true,
			laterState: true,
			budget: 'thorough',
			followUpOf: 5,
			followUpMode: 'changes'
		});
	});

	it('keeps only chosen roles that exist and fit the instance', () => {
		expect(request({ defaults: { roles: ['planner', 'gone', 'admin'] } }).roles).toEqual(['planner', 'admin']);
		expect(request({ defaults: { roles: ['live', 'planner'] }, instanceUrl: 'https://app.example.com' }).roles).toEqual(['live']);
	});

	it('does not start with other roles than the chosen ones', () => {
		expect(build({ defaults: { roles: ['planner'] }, instanceUrl: 'https://app.example.com' })).toEqual({ noRole: 'chosen' });
		expect(build({ defaults: { roles: ['planner', 'gone'] }, instanceUrl: 'https://app.example.com' })).toEqual({ noRole: 'chosen' });
		expect(build({ roles: [planner], instanceUrl: 'https://app.example.com' })).toEqual({ noRole: 'any' });
	});

	it('goes on without a choice when every chosen role was deleted, as the settings show it', () => {
		expect(request({ defaults: { roles: ['gone'] } }).roles).toEqual([]);
	});

	it('neither clones nor comments for the demo, and names what is invalid', () => {
		expect(request({ demo: true })).toMatchObject({ postComment: false, cloneRepo: false });
		expect(build({ roles: [], instanceUrl: 'nowhere' })).toHaveProperty('invalid');
	});
});
