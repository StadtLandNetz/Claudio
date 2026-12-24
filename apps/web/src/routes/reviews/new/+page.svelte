<script lang="ts">
	import { changeRef, preselectedRoles, roleFitsInstance } from '@claudio/core';
	import { tick } from 'svelte';
	import { enhance } from '$app/forms';
	import CriteriaEditor from '#lib/components/CriteriaEditor.svelte';
	import ViewportChoice from '#lib/components/ViewportChoice.svelte';
	import { i18n } from '#lib/i18n/index.js';
	import type { PageProps } from './$types';

	let { data, form }: PageProps = $props();
	const i = i18n();
	let submitting = $state(false);
	// A pull request that was reviewed before: by default only what changed is checked again.
	// svelte-ignore state_referenced_locally
	let followUp = $state(Boolean(data.previous));
	// Continuing repeats the earlier review for its unchecked criteria, so the form starts with that review's choices.
	const continued = $derived(data.continueRun ? (data.previous?.request ?? null) : null);

	// svelte-ignore state_referenced_locally
	let instanceUrl = $state(data.defaultInstanceUrl);
	const fittingRoles = $derived(data.roles.filter((r) => roleFitsInstance(r, instanceUrl)));
	const noFittingRole = $derived(fittingRoles.length === 0 && URL.canParse(instanceUrl));
	// No error while the address is still being typed.
	let typingAddress = $state(false);
	const someRolesBound = $derived(data.roles.some((r) => r.hosts.length));
	// What the person ticked (or the earlier review used); until then the ticks follow the address.
	// svelte-ignore state_referenced_locally
	const earlierRoles = fittingRoles.filter((r) => continued?.roles.includes(r.name));
	// A role added since the earlier review is often the reason to continue it.
	// svelte-ignore state_referenced_locally
	let pickedRoles = $state(earlierRoles.length ? fittingRoles.filter((r) => earlierRoles.includes(r) || r.hosts.length).map((r) => r.name) : null);
	const tickedRoles = $derived(pickedRoles ?? preselectedRoles(data.roles, instanceUrl));
	const tickRole = (name: string, on: boolean) => (pickedRoles = on ? [...tickedRoles, name] : tickedRoles.filter((r) => r !== name));

	let errorNotice = $state<HTMLElement>();
	const earlierCriteria = $derived(followUp ? (data.previous?.criteria ?? []) : []);
	const settingsHref = $derived(`/repos/${data.repoPath}?tab=settings#roles`);
</script>

<svelte:head><title>{i.t('review.start')} · Claudio</title></svelte:head>

<div class="page-title">
	<div>
		<p class="crumbs"><a href="/repos/{data.repoPath}?tab=pulls">{data.repo}</a></p>
		<h1>{i.t('review.start')}</h1>
		{#if data.pr}
			<p class="lead pr">
				<a href={data.pr.url} target="_blank" rel="noopener noreferrer">{changeRef(i.provider, data.prNumber)} {data.pr.title}</a>
				<span class="faint">{i.t('review.branch', { ref: data.pr.headRef })}</span>
			</p>
		{/if}
	</div>
</div>

{#if !data.pr}
	<p class="notice error">{data.prError ?? i.t('review.prNotFound', { n: data.prNumber })}</p>
{/if}
{#if data.budgetBlocked}
	<p class="notice error">{i.t('review.budgetBlocked', { reason: data.budgetBlocked })}</p>
{/if}

<form
	method="POST"
	class="sheet form"
	use:enhance={() => {
		submitting = true;
		return async ({ update }) => {
			await update({ reset: false });
			submitting = false;
			await tick();
			errorNotice?.scrollIntoView({ block: 'center' });
			errorNotice?.focus({ preventScroll: true });
		};
	}}
>
	{#if form?.error}<p class="notice error" role="alert" tabindex="-1" bind:this={errorNotice}>{form.error}</p>{/if}

	<label class="field">
		<span>{i.t('review.instanceUrl')}</span>
		<input type="url" name="instanceUrl" required bind:value={instanceUrl} oninput={() => (typingAddress = true)} onblur={() => (typingAddress = false)} placeholder="https://pr-{data.prNumber}.preview.example.de" />
		<small>
			{i.t('review.instanceUrlHelp')}
			{#if data.instanceSource}{i.t('review.suggested', { source: data.instanceSource })}{/if}
			{#if data.instanceNote}{data.instanceNote}{/if}
		</small>
	</label>

	<fieldset>
		<legend>{i.t('review.signInAs')}</legend>
		{#if noFittingRole && !typingAddress}
			<p class="notice error" role="alert">{i.t('review.noFittingRole')} <a href={settingsHref} target="_blank" rel="noopener noreferrer">{i.t('review.rolesSettingsLink')}</a></p>
		{:else if !fittingRoles.length}
			<p class="muted">{i.t('review.rolesNeedInstance')}</p>
		{:else}
			<div class="options">
				{#each fittingRoles as role (role.name)}
					{@const about = [role.description, someRolesBound && !role.hosts.length && i.t('review.roleEverywhere')].filter(Boolean).join(', ')}
					<label class="check">
						<input type="checkbox" name="roles" value={role.name} checked={tickedRoles.includes(role.name)} onchange={(e) => tickRole(role.name, e.currentTarget.checked)} />
						<span>{role.name}{#if about}<span class="faint"> {about}</span>{/if}</span>
					</label>
				{/each}
			</div>
		{/if}
		<small>{i.t('review.rolesHelp')}</small>
	</fieldset>

	<ViewportChoice selected={continued?.viewports} />

	{#if data.previous}
		<label class="check followup">
			<input type="checkbox" name="followUp" bind:checked={followUp} />
			<span>
				{i.t(data.continueRun ? 'review.continueOption' : 'review.followUpOption', { id: data.previous.id })}
				<span class="faint">
					{i.t('review.followUpMeta', {
						date: i.formatDate(data.previous.createdAt),
						verdict: i.labels.verdict[data.previous.verdict],
						n: data.previous.openFindings
					})}
				</span>
				{#if data.continueRun}
					<span class="muted">{i.t('review.continueHint', { n: data.previous.unchecked })}</span>
					{#if data.pr?.headSha && data.previous.headSha && data.pr.headSha !== data.previous.headSha}
						<span class="muted">{i.t('review.continueOutdated')}</span>
					{/if}
				{:else}
					<span class="faint">{i.t('review.followUpHint')}</span>
					{#if data.previous.unchecked}
						<!-- A full page load: the form starts over with the earlier review's choices. -->
						<a href="?repo={encodeURIComponent(data.repoPath)}&pr={data.prNumber}&continue=1" data-sveltekit-reload>{i.t('review.continueLink', { n: data.previous.unchecked })}</a>
					{/if}
				{/if}
			</span>
		</label>
		{#if data.continueRun && followUp}<input type="hidden" name="followUpMode" value="untested" />{/if}
	{/if}

	{#key followUp}
		<CriteriaEditor
			repo={data.repoPath}
			pr={data.prNumber}
			followUpOf={followUp ? (data.previous?.id ?? null) : null}
			initial={earlierCriteria.length ? earlierCriteria : (data.checklist?.criteria ?? []).map((text) => ({ text }))}
			source={!earlierCriteria.length && data.checklist ? 'checklist' : null}
			onlyUnchecked={data.continueRun && followUp}
			language={i.locale}
		/>
	{/key}

	<label class="field">
		<span>{i.t('review.setup')}</span>
		<textarea name="setup" rows="3">{continued?.setup ?? data.checklist?.setup ?? ''}</textarea>
		<small>{i.t('review.setupHelp')}</small>
	</label>

	<div class="grid">
		<label class="field">
			<span>{i.t('review.scope')}</span>
			<select name="scope">
				{#each Object.entries(i.labels.scope) as [value, label] (value)}
					<option {value} selected={value === (continued && followUp ? 'criteria' : 'full')}>{label}</option>
				{/each}
			</select>
		</label>
		<label class="field">
			<span>{i.t('review.budget')}</span>
			<select name="budget">
				{#each Object.entries(i.labels.budget) as [value, label] (value)}
					<option {value} selected={value === (followUp ? (continued?.budget ?? 'quick') : 'standard')}>{label}</option>
				{/each}
			</select>
		</label>
		<label class="field">
			<span>{i.t('review.strictness')}</span>
			<select name="strictness">
				{#each Object.entries(i.labels.strictness) as [value, label] (value)}
					<option {value} selected={value === (continued?.strictness ?? 'normal')}>{label}</option>
				{/each}
			</select>
		</label>
	</div>

	<label class="field">
		<span>{i.t('review.extraInstructions')}</span>
		<textarea name="extraInstructions" rows="3" placeholder={i.t('review.extraInstructionsPlaceholder')}>{continued?.extraInstructions ?? ''}</textarea>
	</label>

	{#if data.reviewTests.length}
		<label class="field">
			<span>{i.t('review.regressionTests')}</span>
			<select name="regressionTests">
				<option value="affected" selected={!continued || !followUp}>{i.t('review.testsAffected')}</option>
				<option value="all">{i.t('review.testsAll', { n: data.reviewTests.length })}</option>
				<option value="none" selected={Boolean(continued) && followUp}>{i.t('review.testsNone')}</option>
			</select>
			<small>
				{i.t('review.testsIndependent')}
				{i.t('review.testsHelp')}
				<span class="faint">{data.reviewTests.join(', ')}</span>
			</small>
		</label>
	{/if}

	<label class="check">
		<input type="checkbox" name="postComment" />
		<span>{i.t('review.postComment')}</span>
	</label>

	<details open={Boolean(continued?.unattended || continued?.laterState)}>
		<summary class="faint">{i.t('review.moreOptions')}</summary>
		<div class="fields">
			<label class="check">
				<input type="checkbox" name="unattended" checked={continued?.unattended ?? false} />
				<span>{i.t('review.unattended')} <span class="faint">{i.t('review.unattendedHint')}</span></span>
			</label>
			<label class="check">
				<input type="checkbox" name="laterState" checked={continued?.laterState ?? false} />
				<span>{i.t('review.laterState')} <span class="faint">{i.t('review.laterStateHint')}</span></span>
			</label>
			<div class="grid">
				<label class="field">
					<span>{i.t('review.verbosity')}</span>
					<select name="verbosity">
						{#each Object.entries(i.labels.verbosity) as [value, label] (value)}
							<option {value} selected={value === 'normal'}>{label}</option>
						{/each}
					</select>
				</label>
				<label class="field">
					<span>{i.t('review.reportLanguage')}</span>
					<select name="language">
						{#each Object.entries(i.labels.reportLanguage) as [value, label] (value)}
							<option {value} selected={value === i.locale}>{label}</option>
						{/each}
					</select>
				</label>
			</div>
		</div>
	</details>

	<div class="actions">
		<button class="btn primary" type="submit" disabled={!data.pr || submitting || noFittingRole || Boolean(data.budgetBlocked)}>
			{submitting ? i.t('review.queueing') : i.t('review.start')}
		</button>
		<span class="faint">{i.t('review.changeLater')}</span>
	</div>
</form>

<style>
	.pr {
		display: flex;
		align-items: baseline;
		gap: 0.25rem 0.6rem;
		flex-wrap: wrap;
	}
	.pr a {
		color: var(--ink);
		font-weight: 500;
	}
	.notice {
		margin-bottom: 1rem;
	}
	.form {
		display: grid;
		gap: 0.9rem;
		padding: 1rem;
		max-width: 46rem;
	}
	.form .notice {
		margin: 0;
	}
	fieldset {
		display: grid;
		gap: 0.4rem;
	}
	legend {
		margin-bottom: 0.4rem;
	}
	fieldset small {
		color: var(--ink-3);
		font-size: var(--text-xs);
	}
	.options {
		display: flex;
		flex-wrap: wrap;
		gap: 0.4rem 1.25rem;
	}
	.grid {
		display: grid;
		grid-template-columns: repeat(auto-fit, minmax(12rem, 1fr));
		gap: 0.9rem;
	}
	.actions {
		display: flex;
		align-items: center;
		gap: 0.6rem;
		flex-wrap: wrap;
	}
	.followup {
		padding: 0.6rem 0.75rem;
		border: 1px solid color-mix(in srgb, var(--accent) 30%, transparent);
		border-radius: var(--radius-s);
		background: var(--accent-soft);
	}
	.followup .faint,
	.followup .muted {
		display: block;
	}
	textarea[name='setup'] {
		max-height: 14rem;
		field-sizing: content;
	}
	details[open] summary {
		margin-bottom: 0.6rem;
	}
	/* The role description follows the name inline */
	.options .faint {
		margin-left: 0.3rem;
	}
</style>
