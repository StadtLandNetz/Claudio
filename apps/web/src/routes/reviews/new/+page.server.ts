import { error, fail, redirect } from '@sveltejs/kit';
import { ReviewRequestSchema, criterionText, parseChecklist, parseRepoPath, repoHref, repoPath, roleFitsInstance, uncheckedCriteria, verdict, withTests } from '@claudio/core';
import { createReview, dismissedFindingIds, listRoles, listTestScripts, previousReviewOf, testResultsByReview } from '@claudio/db';
import { requireRepo } from '#lib/server/access.js';
import { DEFAULT_AUTOMATION, resolveInstanceUrl } from '#lib/server/automation.js';
import { keyOptional } from '#lib/server/anthropic.js';
import { db } from '#lib/server/db.js';
import { DEMO_FIXTURE, DEMO_REPO, demoPullRequest } from '#lib/server/demo.js';
import { devFixtures } from '#lib/server/env.js';
import { forgeErrorMessage, userForge } from '#lib/server/forge.js';
import { serverI18n, type I18n } from '#lib/i18n/index.js';
import { budgetBlocks, viewportsOf } from '#lib/server/runs.js';
import type { Actions, PageServerLoad } from './$types';
import { accountProvider } from '#lib/server/i18n.js';

async function context(url: URL, user: App.Locals['user'], t: I18n['t']) {
	const key = parseRepoPath(url.searchParams.get('repo') ?? '');
	if (!key) error(404, t('system.notFound'));
	const prNumber = Number(url.searchParams.get('pr'));
	const { repo } = await requireRepo(user, key, 'write');
	if (!Number.isInteger(prNumber) || prNumber <= 0) error(400, t('review.prNumberMissing'));
	const roles = await listRoles(db(), repo.id);
	if (!repo.dataConfirmed || roles.length === 0) redirect(303, repoHref(repo, 'tab=settings'));
	if (!repo.anthropicKeyEnc && !keyOptional(repo)) redirect(303, `${repoHref(repo, 'tab=settings')}#anthropic`);

	const fixture = repo.fullName === DEMO_REPO && devFixtures() ? DEMO_FIXTURE : null;
	let pr: { title: string; headRef: string; headSha: string | null; url: string; body: string } | null = null;
	let prError: string | null = null;
	if (fixture) {
		const p = demoPullRequest();
		if (p.number === prNumber) pr = { title: p.title, headRef: p.headRef, headSha: null, url: p.url, body: p.body };
	} else {
		const forge = await userForge(user, repo.provider);
		if (!forge) prError = t('review.prNeedsGithub');
		else
			try {
				const p = await forge.getChange(repo, prNumber);
				pr = { title: p.title, headRef: p.headRef, headSha: p.headSha ?? null, url: p.url, body: p.body };
			} catch (e) {
				prError = forgeErrorMessage(e, repo.provider);
			}
	}
	return { repo, roles, prNumber, pr, prError, fixture };
}

/** The latest finished review of this pull request: a new one can build on it (re-review). */
async function previousOf(repoId: number, prNumber: number) {
	const prev = await previousReviewOf(db(), repoId, prNumber);
	if (!prev?.report) return null;
	const [dismissedOf, testsOf] = await Promise.all([dismissedFindingIds(db(), [prev.id]), testResultsByReview(db(), [prev.id])]);
	const dismissed = dismissedOf.get(prev.id) ?? [];
	return {
		id: prev.id,
		createdAt: prev.createdAt,
		verdict: withTests(verdict(prev.report, prev.report.request.strictness, dismissed), testsOf.get(prev.id), prev.report.status),
		openFindings: prev.report.findings.filter((f) => !dismissed.includes(f.id)).length,
		unchecked: uncheckedCriteria(prev.report).unchecked,
		criteria: prev.report.acceptanceCriteria.map((a) => ({ text: criterionText(a.criterion), status: a.status })),
		request: prev.report.request,
		headSha: prev.headSha ?? prev.report.pr.headSha ?? null
	};
}

type SuggestedInstance = { url: string; source: string | null; note?: string };

/** Pre-fills the instance: the PR's GitHub deployment, the URL template, or the repo's default instance. */
async function suggestedInstance(ctx: Awaited<ReturnType<typeof context>>, user: App.Locals['user'], t: I18n['t']): Promise<SuggestedInstance> {
	const { repo, pr, prNumber, fixture } = ctx;
	const fallback = { url: repo.defaultInstanceUrl ?? '', source: null };
	if (!pr) return fallback;
	const forge = fixture ? null : await userForge(user, repo.provider);
	const settings = repo.automation ?? DEFAULT_AUTOMATION;
	const resolved = await resolveInstanceUrl(repo, settings, forge, fixture, { prNumber, headSha: pr.headSha, branch: pr.headRef }).catch(() => null);
	if (!resolved || 'missing' in resolved) return fallback;
	return {
		url: resolved.url,
		source: resolved.source === 'deployment' ? t('review.sourceDeployment', { env: resolved.environment ?? settings.deploymentEnvironment ?? '' }) : t('review.sourceTemplate'),
		note: 'note' in resolved ? resolved.note : undefined
	};
}

export const load: PageServerLoad = async ({ url, locals }) => {
	// Texts name the repository's GitHub or GitLab, known from its path.
	const { t } = serverI18n(locals.locale, parseRepoPath(url.searchParams.get('repo') ?? '')?.provider ?? accountProvider(locals.user));
	const ctx = await context(url, locals.user, t);
	const { repo, roles, prNumber, pr, prError } = ctx;
	const [tests, previous] = await Promise.all([listTestScripts(db(), repo.id).then((all) => all.filter((t) => t.runInReviews)), previousOf(repo.id, prNumber)]);
	const continueRun = url.searchParams.get('continue') === '1' && (previous?.unchecked ?? 0) > 0;
	// The open criteria belong to the instance of the earlier review, which need not be the one suggested for the pull request.
	const instance: SuggestedInstance = continueRun && previous ? { url: previous.request.instanceUrl, source: null } : await suggestedInstance(ctx, locals.user, t);
	const checklist = pr ? parseChecklist(pr.body) : null;
	return {
		budgetBlocked: await budgetBlocks(repo, t),
		previous,
		/** Only the criteria the previous review left unchecked (link "?continue=1"). */
		continueRun,
		checklist,
		reviewTests: tests.map((t) => t.name),
		repo: repo.fullName,
		repoPath: repoPath(repo),
		prNumber,
		pr: pr && { title: pr.title, headRef: pr.headRef, headSha: pr.headSha, url: pr.url },
		prError,
		roles: roles.map((r) => ({ name: r.name, description: r.description, hosts: r.hosts ?? [] })),
		defaultInstanceUrl: instance.url,
		instanceSource: instance.source,
		instanceNote: instance.note ?? null
	};
};

/** The criteria from the form: one per field with its line breaks, empty ones dropped; none means Claudio finds them itself. */
function criteriaOf(f: FormData): string[] | undefined {
	const list = f
		.getAll('criteria')
		.map((v) => String(v).replace(/[^\S\n]+/g, ' ').replace(/ ?\n ?/g, '\n').trim())
		.filter(Boolean);
	return list.length ? list : undefined;
}

export const actions: Actions = {
	default: async ({ url, request, locals }) => {
		const { t } = serverI18n(locals.locale, parseRepoPath(url.searchParams.get('repo') ?? '')?.provider ?? accountProvider(locals.user));
		const { repo, roles, prNumber, pr, fixture } = await context(url, locals.user, t);
		if (!pr) return fail(400, { error: t('review.prLoadFailed') });
		const blocked = await budgetBlocks(repo, t);
		if (blocked) return fail(400, { error: blocked });
		const f = await request.formData();
		const instanceUrl = String(f.get('instanceUrl') ?? '').trim();
		const chosen = f.getAll('roles').map(String);
		if (URL.canParse(instanceUrl)) {
			const fitting = roles.filter((r) => roleFitsInstance(r, instanceUrl)).map((r) => r.name);
			if (!fitting.length) return fail(400, { error: t('review.noFittingRole') });
			if (chosen.some((name) => !fitting.includes(name))) return fail(400, { error: t('review.rolesDoNotFit') });
		}
		const parsed = ReviewRequestSchema.safeParse({
			repo: repo.fullName,
			provider: repo.provider,
			pr: prNumber,
			instanceUrl,
			roles: chosen,
			driver: 'playwright',
			budget: f.get('budget'),
			verbosity: f.get('verbosity'),
			strictness: f.get('strictness'),
			language: f.get('language'),
			postComment: f.get('postComment') === 'on' && !fixture,
			cloneRepo: !fixture,
			extraInstructions: String(f.get('extraInstructions') ?? '').trim() || undefined,
			criteria: criteriaOf(f),
			// Sent even when empty: the prerequisites of the checklist must not come back when a person removed them.
			setup: String(f.get('setup') ?? '').trim(),
			scope: f.get('scope') ?? undefined,
			unattended: f.get('unattended') === 'on',
			laterState: f.get('laterState') === 'on',
			viewports: viewportsOf(f),
			followUpOf: f.get('followUp') === 'on' ? (await previousOf(repo.id, prNumber))?.id : undefined,
			followUpMode: f.get('followUpMode') ?? undefined,
			// Regression tests run against the same instance; the worker picks them after the checkout.
			regressionTests: f.get('regressionTests') ?? 'none'
		});
		if (!parsed.success) {
			const issue = parsed.error.issues[0];
			const message = issue?.path[0] === 'instanceUrl' ? t('review.instanceUrlInvalid') : (issue?.message ?? t('review.checkInput'));
			return fail(400, { error: message });
		}
		const id = await createReview(db(), {
			repoId: repo.id,
			prNumber,
			prTitle: pr.title,
			request: parsed.data,
			fixture,
			startedBy: locals.user!.id
		});
		redirect(303, `/reviews/${id}`);
	}
};
