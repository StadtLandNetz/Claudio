import { ReviewRequestSchema, roleFitsInstance, type Language, type Provider, type ReviewRequest } from '@claudio/core';
import type { AutoReviewDefaults } from '@claudio/db';

export const DEFAULT_AUTO_REVIEW: AutoReviewDefaults = {
	roles: [],
	budget: 'standard',
	strictness: 'normal',
	postComment: true,
	runTests: true,
	testSelection: 'affected',
	followUp: true,
	viewports: ['desktop'],
	scope: 'full',
	unattended: false,
	laterState: false
};

export type AutoReviewInput = {
	repo: string;
	provider: Provider;
	prNumber: number;
	instanceUrl: string;
	language: Language;
	/** The repository's settings; what they lack comes from DEFAULT_AUTO_REVIEW. */
	defaults: Partial<AutoReviewDefaults> | null;
	roles: readonly { name: string; hosts?: readonly string[] | null }[];
	/** From the comment ("/claudio review quick"); wins over the settings. */
	budget?: AutoReviewDefaults['budget'];
	followUpOf?: number;
	/** The offline demo: nothing to clone and no pull request to comment on. */
	demo: boolean;
};

/**
 * The request of a review that a comment, label, push or deployment starts. Without a usable
 * role nothing starts: another role than the chosen ones is never used instead.
 */
export function autoReviewRequest(input: AutoReviewInput): { request: ReviewRequest } | { invalid: string } | { noRole: 'chosen' | 'any' } {
	const defaults = { ...DEFAULT_AUTO_REVIEW, ...input.defaults };
	const fitting = input.roles.filter((role) => roleFitsInstance(role, input.instanceUrl)).map((role) => role.name);
	const roles = defaults.roles.filter((name) => fitting.includes(name));
	if (defaults.roles.length && !roles.length) return { noRole: 'chosen' };
	if (input.roles.length && !fitting.length) return { noRole: 'any' };
	const parsed = ReviewRequestSchema.safeParse({
		repo: input.repo,
		provider: input.provider,
		pr: input.prNumber,
		instanceUrl: input.instanceUrl,
		roles,
		budget: input.budget ?? defaults.budget,
		strictness: defaults.strictness,
		scope: defaults.scope,
		unattended: defaults.unattended,
		laterState: defaults.laterState,
		postComment: defaults.postComment && !input.demo,
		language: input.language,
		cloneRepo: !input.demo,
		followUpOf: input.followUpOf,
		viewports: defaults.viewports?.length ? defaults.viewports : ['desktop'],
		// The worker picks the tests after the checkout, when it knows what the change reaches.
		regressionTests: defaults.runTests ? (defaults.testSelection ?? 'affected') : 'none'
	});
	return parsed.success ? { request: parsed.data } : { invalid: parsed.error.issues[0]?.message ?? '' };
}
