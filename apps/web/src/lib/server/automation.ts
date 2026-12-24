import { AnalysisRequestSchema, changeRef, envMatches, renderCommitStatus } from '@claudio/core';
import {
	createAnalysis,
	createReview,
	findActiveReview,
	getUser,
	listAnalyses,
	listRoles,
	tokenFor,
	notify,
	previousReviewOf,
	type Repo
} from '@claudio/db';
import { botForge, decideTrigger, forgeFor, gitlabBotUsername, renderInstanceUrl, type AutomationSettings, type Forge, type TriggerDecision } from '@claudio/forge';
import { DEFAULT_AUTO_REVIEW, autoReviewRequest } from '#lib/auto-review.js';
import { DEFAULT_LOCALE, isLocale, serverI18n, type Locale } from '#lib/i18n/index.js';
import { keyOptional } from './anthropic.js';
import { budgetBlocks } from './runs.js';
import { db } from './db.js';
import { DEMO_FIXTURE, DEMO_REPO } from './demo.js';
import { devFixtures } from './env.js';
import { requestI18n } from './i18n.js';

export const DEFAULT_AUTOMATION: AutomationSettings = {
	instanceUrlTemplate: '',
	onComment: true,
	onLabel: true,
	onPush: false,
	analyzeOnMerge: false,
	commitStatus: true,
	deploymentEnvironment: ''
};

export type EventResult = {
	action: 'review' | 'analysis' | 'ignored';
	reason: string;
	id?: number;
	/** For Slack: why an automatic review did not start, in the language of the person it acts for. */
	notice?: string;
	prNumber?: number;
	prTitle?: string | null;
};

/**
 * The person who set up the automation: automated runs act with their token and
 * post to GitHub or GitLab in their language.
 */
async function automationUser(repo: Repo): Promise<{ token: string | null; userId: number; locale: Locale }> {
	const userId = repo.automationUserId ?? repo.createdBy;
	const user = await getUser(db(), userId);
	const { token } = user ? await tokenFor(db(), user.id, repo.provider) : { token: null };
	return { token, userId, locale: isLocale(user?.locale) ? user.locale : DEFAULT_LOCALE };
}

/**
 * Turns a verified GitHub or GitLab event into a review or analysis job, and tells the
 * repository's Slack channel about automatic reviews: started, or why not.
 */
export async function handleWebhookEvent(repo: Repo, event: string, payload: Record<string, any>, baseUrl: string): Promise<EventResult> {
	const settings = repo.automation ?? DEFAULT_AUTOMATION;
	// GitLab marks no comment as a bot's: Claudio's own are recognised by the bot's name.
	const bot = repo.provider === 'gitlab' ? await gitlabBotUsername() : null;
	const decision = decideTrigger(repo.provider, event, payload, settings, repo.defaultBranch, { botUsernames: bot ? [bot] : [] });
	if (decision.kind === 'ignore') return { action: 'ignored', reason: decision.reason };
	const result = await handleDecision(repo, settings, decision, baseUrl);
	if (decision.kind === 'review' || decision.kind === 'deployment') {
		const { locale } = await automationUser(repo);
		const prNumber = decision.kind === 'review' ? decision.prNumber : (result.prNumber ?? 0);
		const trigger = decision.kind === 'review' ? decision.trigger : 'deployment';
		// Duplicates (a review already runs) are not worth a message; reasons a person can fix are.
		const quiet = result.action === 'ignored' && (!result.notice || prNumber === 0);
		if (!quiet) {
			await notify(
				repo,
				{
					kind: 'automation',
					started: result.action === 'review',
					prNumber,
					prTitle: result.prTitle ?? (decision.kind === 'review' ? decision.title : null) ?? null,
					trigger,
					reason: result.notice ?? result.reason,
					reviewId: result.action === 'review' ? result.id : undefined
				},
				{ language: locale, baseUrl, log: (m) => console.log(`[webhook] ${m}`) }
			);
		}
	}
	return result;
}

type Decision = Exclude<TriggerDecision, { kind: 'ignore' }>;

async function handleDecision(repo: Repo, settings: AutomationSettings, decision: Decision, baseUrl: string): Promise<EventResult> {
	const fixture = repo.fullName === DEMO_REPO && devFixtures() ? DEMO_FIXTURE : null;
	const { token, userId, locale } = await automationUser(repo);
	const { t } = serverI18n(locale, repo.provider);
	// Claudio's own identity (GitHub App, GitLab bot) where it has one; otherwise the token of the person who set up the automation.
	const bot = fixture ? null : await botForge(repo).catch(() => null);
	const forge = bot ?? (token && !fixture ? forgeFor(repo.provider, token) : null);

	// A comment can come from anyone who can read the repository, and a run costs money and logs in with its roles.
	if (decision.kind === 'review' && decision.trigger === 'comment' && !fixture) {
		const level = decision.author && (await forge?.getUserAccessLevel(repo, decision.author).catch(() => null));
		if (level !== 'write' && level !== 'admin') return { action: 'ignored', reason: 'the author of the comment has no write access' };
	}

	// Every model call of this repo runs on its own key; without one, nothing starts.
	if (!repo.anthropicKeyEnc && !keyOptional(repo)) {
		if (forge && decision.kind === 'review' && decision.trigger === 'comment') {
			await forge.postComment(repo, decision.prNumber, t('system.cannotReview', { reason: t('system.noKey') })).catch(() => undefined);
		}
		return { action: 'ignored', reason: 'no Anthropic API key for this repository', notice: t('system.noKey') };
	}

	if (decision.kind === 'analysis') {
		if (!repo.defaultInstanceUrl) return { action: 'ignored', reason: 'no default instance URL for the analysis' };
		if ((await listAnalyses(db(), { repoId: repo.id, activeOnly: true })).length > 0) return { action: 'ignored', reason: 'an analysis is already running' };
		const request = AnalysisRequestSchema.parse({ repo: repo.fullName, provider: repo.provider, branch: decision.branch, instanceUrl: repo.defaultInstanceUrl, budget: 'quick' });
		const id = await createAnalysis(db(), { repoId: repo.id, request, fixture, startedBy: userId });
		return { action: 'analysis', reason: `push to ${decision.branch}`, id };
	}

	if (!repo.dataConfirmed) return { action: 'ignored', reason: 'the repository is not cleared for reviews (test data confirmation missing)', notice: t('system.notCleared') };
	const blocked = await budgetBlocks(repo, t);
	if (blocked) {
		if (forge && decision.kind === 'review' && decision.trigger === 'comment') {
			await forge.postComment(repo, decision.prNumber, t('system.cannotReview', { reason: blocked })).catch(() => undefined);
		}
		return { action: 'ignored', reason: 'monthly budget used up', notice: blocked, prNumber: decision.kind === 'review' ? decision.prNumber : undefined };
	}

	// A review instance finished deploying: review the open PR it belongs to.
	if (decision.kind === 'deployment') {
		if (!forge) return { action: 'ignored', reason: `no ${repo.provider} access to find the pull request` };
		const pulls = (await forge.changesForCommit(repo, decision.sha)).filter((p) => !p.draft);
		if (pulls.length === 0) return { action: 'ignored', reason: 'no open, non-draft pull request with this head commit' };
		const results = [];
		for (const p of pulls) {
			results.push(
				await queueReview(repo, settings, forge, baseUrl, userId, locale, fixture, {
					prNumber: p.number,
					headSha: decision.sha,
					branch: p.branch,
					title: p.title,
					trigger: 'deployment',
					instanceUrl: decision.url
				})
			);
		}
		const started = results.find((r) => r.action === 'review') ?? results[0]!;
		return { ...started, prNumber: pulls[0]!.number, prTitle: pulls[0]!.title };
	}

	// Review. Comment events carry no head commit; fetch it.
	let { headSha, branch, title } = decision;
	if ((!headSha || !branch) && forge) {
		const head = await forge.getChange(repo, decision.prNumber);
		if (!head.open) return { action: 'ignored', reason: 'pull request is closed' };
		headSha = head.headSha ?? null;
		branch = head.headRef;
		title = head.title;
	}

	const resolved = await resolveInstanceUrl(repo, settings, forge, fixture, { prNumber: decision.prNumber, headSha, branch }, locale);
	if ('missing' in resolved) {
		if (forge && decision.trigger === 'comment') {
			await forge.postComment(repo, decision.prNumber, t('system.cannotReview', { reason: resolved.missing })).catch(() => undefined);
		}
		return { action: 'ignored', reason: resolved.reason, notice: resolved.missing, prNumber: decision.prNumber, prTitle: title };
	}

	const result = await queueReview(repo, settings, forge, baseUrl, userId, locale, fixture, {
		prNumber: decision.prNumber,
		headSha,
		branch,
		title,
		trigger: decision.trigger,
		budget: decision.budget,
		instanceUrl: resolved.url
	});
	if (result.notice && forge && decision.trigger === 'comment') {
		await forge.postComment(repo, decision.prNumber, t('system.cannotReview', { reason: result.notice })).catch(() => undefined);
	}
	if (result.action === 'review' && forge && decision.trigger === 'comment' && decision.commentId) {
		await forge.reactToComment(repo, decision.prNumber, decision.commentId).catch(() => undefined);
	}
	return { ...result, prNumber: decision.prNumber, prTitle: title };
}

/**
 * Where the PR's review instance runs: its deployment in the configured
 * environment (GitHub Deployments, GitLab environments), else the repo's URL template.
 */
export async function resolveInstanceUrl(
	repo: Repo,
	settings: AutomationSettings,
	forge: Forge | null,
	fixture: string | null,
	pr: { prNumber: number; headSha: string | null; branch: string | null },
	locale?: Locale
): Promise<{ url: string; source: 'deployment' | 'template'; environment?: string; note?: string } | { missing: string; reason: string }> {
	const { t } = locale ? serverI18n(locale, repo.provider) : requestI18n();
	const env = settings.deploymentEnvironment?.trim();
	if (env && forge && pr.headSha) {
		const lookup = (environment?: string) => forge.findPreviewDeployment(repo, { sha: pr.headSha!, number: pr.prNumber, environment }).catch(() => null);
		// The configured environment first; then any non-production one, in case the setting names the wrong environment.
		const found = (await lookup(env)) ?? (await lookup());
		if (found) {
			const notes = [
				!envMatches(env, found.environment)
					? t('system.instanceOtherEnvironment', { env, found: found.environment })
					: null,
				found.exact ? null : t('system.instanceEarlierCommit', { sha: found.sha.slice(0, 7) })
			].filter(Boolean);
			return { url: found.url, source: 'deployment', environment: found.environment, note: notes.join(' ') || undefined };
		}
	}
	const template = settings.instanceUrlTemplate || (fixture ? (repo.defaultInstanceUrl ?? '') : '');
	if (template) return { url: renderInstanceUrl(template, { number: pr.prNumber, branch: pr.branch ?? '', sha: pr.headSha ?? '' }), source: 'template' };
	if (env) return { missing: t('system.instanceNoDeployment', { env }), reason: `no ${env} deployment for this pull request` };
	return { missing: t('system.instanceNoTemplate'), reason: 'no instance URL template' };
}

async function queueReview(
	repo: Repo,
	settings: AutomationSettings,
	forge: Forge | null,
	baseUrl: string,
	userId: number,
	locale: Locale,
	fixture: string | null,
	input: { prNumber: number; headSha: string | null; branch: string | null; title: string | null; trigger: string; budget?: 'quick' | 'standard' | 'thorough'; instanceUrl: string }
): Promise<EventResult> {
	const { prNumber, headSha, title, trigger, instanceUrl } = input;
	if (await findActiveReview(db(), repo.id, prNumber, trigger === 'push' || trigger === 'deployment' ? headSha : null)) {
		return { action: 'ignored', reason: 'a review of this pull request is already queued or running' };
	}

	// A pull request that was reviewed before gets a re-review: the earlier findings re-checked, only the changes tested.
	const previous = (repo.autoReview?.followUp ?? DEFAULT_AUTO_REVIEW.followUp) ? await previousReviewOf(db(), repo.id, prNumber) : undefined;
	const built = autoReviewRequest({
		repo: repo.fullName,
		provider: repo.provider,
		prNumber,
		instanceUrl,
		// The report, the PR comment and the commit status follow the language of the person the run acts for.
		language: locale,
		defaults: repo.autoReview,
		roles: await listRoles(db(), repo.id),
		budget: input.budget,
		followUpOf: previous?.id,
		demo: Boolean(fixture)
	});
	if ('noRole' in built) {
		const { t } = serverI18n(locale, repo.provider);
		return { action: 'ignored', reason: 'no role fits this instance', notice: t(built.noRole === 'chosen' ? 'system.noFittingRole' : 'review.noFittingRole') };
	}
	if ('invalid' in built) return { action: 'ignored', reason: `invalid review request: ${built.invalid}` };

	const id = await createReview(db(), {
		repoId: repo.id,
		prNumber,
		prTitle: title,
		request: built.request,
		fixture,
		startedBy: userId,
		trigger,
		headSha
	});

	// Visible feedback on GitHub or GitLab. Failures here must not lose the review.
	if (forge && settings.commitStatus && headSha) {
		await forge
			.setCommitStatus(repo, headSha, 'pending', renderCommitStatus(locale, { kind: 'pending' }, repo.provider), { targetUrl: `${baseUrl}/reviews/${id}`, ref: input.branch ?? undefined })
			.catch(() => undefined);
	}
	return { action: 'review', reason: `${trigger} on ${changeRef(repo.provider, prNumber)}`, id };
}
