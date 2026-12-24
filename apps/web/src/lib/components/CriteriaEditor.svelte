<script lang="ts">
	import type { CriteriaCut } from '@claudio/agent/criteria';
	import type { AcceptanceCriterionResult } from '@claudio/core';
	import { tick } from 'svelte';
	import { i18n } from '#lib/i18n/index.js';
	import Icon from './Icon.svelte';

	type Status = AcceptanceCriterionResult['status'];
	type Criterion = { text: string; status?: Status };
	type Item = { key: number; text: string; earlier?: { text: string; status: Status } };

	/**
	 * The acceptance criteria of a review, edited before it starts. Claudio can
	 * propose them from the ticket; each one goes into the form as a `criteria` field.
	 * Empty means Claudio takes the checklist of the pull request or derives them itself.
	 * With `onlyUnchecked`, results of the earlier review stay as they are and only the other criteria are tested.
	 */
	let {
		initial = [],
		source = null,
		onlyUnchecked = false,
		repo,
		pr,
		followUpOf = null,
		language
	}: {
		initial?: Criterion[];
		source?: 'checklist' | null;
		onlyUnchecked?: boolean;
		repo: string;
		pr: number;
		followUpOf?: number | null;
		language: string;
	} = $props();
	const i = i18n();

	// The list starts from `initial` once; afterwards it is the person's (the page re-creates the editor to reset it).
	// svelte-ignore state_referenced_locally
	let items = $state<Item[]>(initial.map(({ text, status }, k) => ({ key: k, text, earlier: onlyUnchecked && status ? { text, status } : undefined })));
	// svelte-ignore state_referenced_locally
	let next = initial.length;
	let busy = $state(false);
	let remarks = $state('');
	let cut = $state<CriteriaCut[]>([]);
	// svelte-ignore state_referenced_locally
	let fromChecklist = $state(source === 'checklist');
	let error = $state<string | null>(null);
	let list = $state<HTMLElement>();

	const PREVIEW = 4;
	const TONE: Record<Status, string> = { passed: 'pass', failed: 'block', blocked: 'major', not_testable: 'hint' };
	let expanded = $state(false);
	/** The result of the earlier review; a changed text is a new criterion. */
	const earlierStatus = (it: Item) => (it.earlier && it.earlier.text === it.text ? it.earlier.status : null);
	const isOpen = (it: Item) => !['passed', 'failed'].includes(earlierStatus(it) ?? '');
	const openNumbers = $derived(items.flatMap((it, k) => (isOpen(it) ? [k + 1] : [])));
	// Folded: when continuing, what is still to be tested; otherwise the first few.
	const isShown = (it: Item, k: number) => expanded || (onlyUnchecked ? isOpen(it) : k < PREVIEW);
	const foldable = $derived(onlyUnchecked ? openNumbers.length < items.length : items.length > PREVIEW);
	const hint = $derived.by(() => {
		if (!items.length) return i.t('review.criteriaHintEmpty');
		if (onlyUnchecked) return openNumbers.length ? i.t('review.criteriaHintContinue', { numbers: openNumbers.join(', '), n: openNumbers.length }) : i.t('review.criteriaHintContinueNone');
		return i.t(fromChecklist ? 'review.criteriaHintChecklist' : 'review.criteriaHintSet');
	});

	async function toggle() {
		expanded = !expanded;
		await tick();
		if (!expanded && list && list.getBoundingClientRect().top < 0) list.scrollIntoView({ block: 'start' });
	}

	function add(text = '', focus = true) {
		if (!isShown({ key: next, text }, items.length)) expanded = true;
		items.push({ key: next++, text });
		if (focus) requestAnimationFrame(() => (list?.querySelector<HTMLTextAreaElement>('li:last-child textarea'))?.focus());
	}
	function remove(key: number) {
		items = items.filter((it) => it.key !== key);
		if (!items.length) fromChecklist = false;
	}
	function clear() {
		items = [];
		fromChecklist = false;
	}
	function move(k: number, dir: -1 | 1) {
		const j = k + dir;
		if (j < 0 || j >= items.length) return;
		[items[k], items[j]] = [items[j]!, items[k]!];
		if (!isShown(items[k]!, k) || !isShown(items[j]!, j)) expanded = true;
	}

	async function propose() {
		if (items.some((it) => it.text.trim()) && !confirm(i.t('review.criteriaReplace'))) return;
		busy = true;
		error = null;
		remarks = '';
		cut = [];
		try {
			const res = await fetch('/reviews/new/criteria', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ repo, pr, followUpOf, language })
			});
			const data = (await res.json().catch(() => ({}))) as { criteria?: string[]; remarks?: string; cut?: CriteriaCut[]; error?: string; message?: string };
			if (!res.ok || !data.criteria) throw new Error(data.error ?? data.message ?? String(res.status));
			items = data.criteria.map((text) => ({ key: next++, text }));
			expanded = true;
			fromChecklist = false;
			remarks = data.remarks ?? '';
			cut = data.cut ?? [];
		} catch (e) {
			error = (e as Error).message;
		} finally {
			busy = false;
		}
	}

	// Grow with the text, so a criterion is readable at once. Only for browsers without `field-sizing`, which also follows the width.
	function autosize(el: HTMLTextAreaElement) {
		if (CSS.supports('field-sizing', 'content')) return;
		const fit = () => {
			el.style.height = 'auto';
			el.style.height = `${el.scrollHeight + 2}px`;
		};
		fit();
		el.addEventListener('input', fit);
		return { destroy: () => el.removeEventListener('input', fit) };
	}
</script>

<fieldset class="criteria">
	<legend>{i.t('review.criteria')}</legend>
	<p class="hint">{hint}</p>

	{#if items.length}
		<ol bind:this={list}>
			{#each items as it, k (it.key)}
				{@const status = earlierStatus(it)}
				<li hidden={!isShown(it, k)}>
					{#if isShown(it, k)}
						<span class="n" aria-hidden="true">{k + 1}</span>
						<div>
							<textarea name="criteria" rows="1" bind:value={it.text} use:autosize aria-label={i.t('review.criterionN', { n: k + 1 })}></textarea>
							{#if status}<span class="status"><span class="dot {TONE[status]}" aria-hidden="true"></span>{i.labels.ac[status]}</span>{/if}
						</div>
						<span class="tools">
							<button type="button" class="btn ghost small" title={i.t('review.moveUp')} aria-label={i.t('review.moveUp')} disabled={k === 0} onclick={() => move(k, -1)}>↑</button>
							<button type="button" class="btn ghost small" title={i.t('review.moveDown')} aria-label={i.t('review.moveDown')} disabled={k === items.length - 1} onclick={() => move(k, 1)}>↓</button>
							<button type="button" class="btn ghost small" title={i.t('review.removeCriterion')} aria-label={i.t('review.removeCriterion')} onclick={() => remove(it.key)}><Icon name="x" size={12} /></button>
						</span>
					{:else}
						<input type="hidden" name="criteria" value={it.text} />
					{/if}
				</li>
			{/each}
		</ol>
		{#if foldable}
			<div class="more-row">
				<button type="button" aria-expanded={expanded} onclick={toggle}>{expanded ? i.t('common.showLess') : i.t('common.showAll', { n: items.length })}</button>
			</div>
		{/if}
	{/if}

	{#if remarks || cut.length}
		<p class="notice">
			{remarks}{#if remarks && cut.length}<br />{/if}
			{#if cut.length}{i.t('review.criteriaCut', { parts: cut.map((part) => i.t(`review.cut_${part}`)).join(', ') })}{/if}
		</p>
	{/if}
	{#if error}<p class="notice error" role="alert">{error}</p>{/if}

	<div class="actions">
		<button type="button" class="btn small" onclick={propose} disabled={busy}>{busy ? i.t('review.criteriaProposing') : i.t('review.criteriaPropose')}</button>
		<button type="button" class="btn ghost small" onclick={() => add()}><Icon name="plus" size={12} /> {i.t('review.addCriterion')}</button>
		{#if items.length}<button type="button" class="btn ghost small" onclick={clear}>{i.t('review.clearCriteria')}</button>{/if}
	</div>
</fieldset>

<style>
	p.hint {
		color: var(--ink-3);
		font-size: var(--text-xs);
	}
	ol {
		display: grid;
		gap: 0.4rem;
		margin: 0;
		padding: 0;
		list-style: none;
	}
	li {
		display: grid;
		grid-template-columns: 1.25rem minmax(0, 1fr) auto;
		gap: 0.4rem;
		align-items: start;
	}
	li[hidden] {
		display: none;
	}
	.status {
		font-size: var(--text-xs);
	}
	.n {
		padding-top: 0.35rem;
		text-align: right;
		font-size: var(--text-xs);
		color: var(--ink-3);
	}
	textarea {
		min-height: var(--control-h);
		resize: none;
		overflow: hidden;
		field-sizing: content;
	}
	.tools {
		display: flex;
		gap: 0.1rem;
		padding-top: 0.1rem;
	}
	.notice {
		margin: 0;
	}
	.actions {
		display: flex;
		gap: 0.4rem;
		flex-wrap: wrap;
	}
</style>
