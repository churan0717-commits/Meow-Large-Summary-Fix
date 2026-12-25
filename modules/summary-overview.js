import { memoryExcerpt } from './summary-reader.js';
import { sourceDescription, activeRecords } from './summary-model.js';
import { archiveRecords } from './summary-archive.js';
import { isSaveOnlyJob } from './summary-job.js';

function setText(ui, selector, text) {
    const node = ui.querySelector(selector);
    if (node && node.textContent !== text) node.textContent = text;
}

function setHidden(ui, selector, hidden) {
    const node = ui.querySelector(selector);
    if (node) node.hidden = hidden;
}

// These choices only affect an explicitly launched action in this chat.
export function readRunOptions(ui, settings, job) {
    const visible = ui?.querySelector('.als-once-visibility')?.value;
    const mode = ui?.querySelector('.als-once-mode')?.value;
    const source = ui?.querySelector('.als-once-source')?.value;
    return {
        source: !job && ['checkpoint', 'all'].includes(source) ? source : 'visible',
        modeOverride: !job && ['incremental', 'merged'].includes(mode) ? mode : null,
        hideAfter: visible === 'keep' ? false : visible === 'hide' ? true
            : job ? job.hideAfter !== false : settings.hideAfter !== false,
    };
}

export function resetRunOptions(ui) {
    for (const selector of ['.als-once-source', '.als-once-mode', '.als-once-visibility']) {
        const select = ui?.querySelector(selector);
        if (select) select.value = selector === '.als-once-source' ? 'visible' : '';
    }
    const options = ui?.querySelector('.als-once-options');
    if (options) options.hidden = true;
    ui?.querySelector('.als-once-toggle')?.setAttribute?.('aria-expanded', 'false');
}

export function bindOverview(ui, refresh, actions) {
    for (const [id, action] of Object.entries(actions)) {
        ui.querySelector('.als-' + id).addEventListener('click', () => void action());
    }
    ui.querySelector('.als-next-action').addEventListener('click', ({ currentTarget }) => {
        const id = currentTarget.dataset.action;
        if (!currentTarget.disabled && Object.hasOwn(actions, id)) void actions[id]();
    });
    const toggle = ui.querySelector('.als-once-toggle');
    const panel = ui.querySelector('.als-once-options');
    toggle.addEventListener('click', () => {
        panel.hidden = !panel.hidden;
        toggle.setAttribute('aria-expanded', String(!panel.hidden));
    });
    panel.addEventListener('change', refresh);
}

export function renderRunOptions(ui, { primary, review, job, once, busy, scope, hasMemory, settings }) {
    const toggle = ui.querySelector('.als-once-toggle');
    if (!toggle) return;
    const canChoose = !busy && scope.total > 0 && (!primary || ['view-current', 'rebuild', 'resume'].includes(primary.id))
        && !['compact', 'compress'].includes(job?.operation);
    toggle.hidden = !canChoose;
    if (!canChoose) {
        ui.querySelector('.als-once-options').hidden = true;
        toggle.setAttribute('aria-expanded', 'false');
    }
    const locked = Boolean(job || review);
    const rebuilding = Boolean(review || job?.operation === 'rebuild' || once.source !== 'visible');
    const source = ui.querySelector('.als-once-source');
    source.querySelector('[value="checkpoint"]').disabled = !hasMemory;
    ui.querySelector('.als-source-field').hidden = locked;
    ui.querySelector('.als-mode-field').hidden = locked || rebuilding;
    const mode = once.modeOverride === 'merged' ? '合并全文' : '追加新增';
    const visibility = ui.querySelector('.als-once-visibility');
    const hideDefault = job ? job.hideAfter !== false : settings.hideAfter !== false;
    visibility.options[0].textContent = (job ? '沿用任务' : '跟随设置') + (hideDefault ? ' · 隐藏旧消息' : ' · 不隐藏');
    const note = ui.querySelector('.als-once-note');
    const choices = [
        !locked && rebuilding && (once.source === 'all' ? '从头整理' : '从有效总结继续'),
        !locked && !rebuilding && once.modeOverride && mode,
        visibility.value && (once.hideAfter ? '按保留条数隐藏' : '只总结，不隐藏'),
    ].filter(Boolean);
    note.hidden = !canChoose || !choices.length;
    note.textContent = choices.length ? '仅本次 · ' + choices.join(' · ') : '';
    ui.querySelector('.als-once-help').textContent = job ? '沿用上次的资料和写入方式。可以单独调整保存后的显隐。'
        : rebuilding ? '将核对原文范围，可能读取隐藏楼层。确认后合并为完整记忆，旧版保留在记录中。'
        : '只影响这一次。整理时可能同时带上已有总结和保留的原文。';
    const label = ui.querySelector('.als-run span');
    if (label) label.textContent = rebuilding && !locked ? '核对原文范围' : '立即总结';
}

export function renderProgress(ui, { job, activeRun, archive, locked, incomplete }) {
    const progressNote = ui.querySelector('.als-progress-note');
    if (progressNote) {
        progressNote.hidden = !job || Boolean(activeRun);
        progressNote.textContent = job?.invalid ? '本地进度无法读取，请放弃进度后重新总结。'
            : isSaveOnlyJob(job) ? '正文已生成，可以直接重试保存，不再调用模型。'
            : job?.result ? (job.operation === 'compress' ? '继续时会从最近一版压缩结果接着处理。' : '正文已生成，继续时会重试保存，不再调用模型。')
                : job?.steps.length ? `已完成 ${job.steps.length} 次生成${job.total ? `，原文共 ${job.total} 段` : ''}，继续时只处理未完成部分。`
                    : job ? '本轮还没有生成结果，继续后会从本轮开头处理。' : '';
        if (job?.storageError) progressNote.textContent += ' 浏览器存储失败，进度仅保留在本页；刷新前请导出草稿。';
    }
    const discardProgress = ui.querySelector('.als-discard-progress');
    if (discardProgress) {
        discardProgress.hidden = !job || Boolean(activeRun);
        discardProgress.disabled = locked;
    }
    const incompletePanel = ui.querySelector('.als-incomplete-result');
    if (incompletePanel) incompletePanel.hidden = !incomplete || (activeRun?.archiveId === archive?.archiveId && activeRun?.stage === 'generating');
    const incompleteText = ui.querySelector('.als-incomplete-text');
    if (incompleteText) incompleteText.value = incomplete?.content ?? '';
    setText(ui, '.als-incomplete-reason', incomplete?.reason ?? '');
    setText(ui, '.als-draft-state', incomplete?.storageError ? '浏览器存储操作失败。已有正文仍可复制或下载；刷新前请先导出。'
        : incomplete?.persisted ? '已保存在当前浏览器，刷新后可继续查看。未完成正文不会自动注入或隐藏消息。'
        : '正文正在本页暂存，尚未确认写入本地；请按需导出。');
    for (const selector of ['.als-incomplete-copy', '.als-incomplete-download']) {
        const button = ui.querySelector(selector);
        if (button) button.disabled = !incomplete?.content;
    }
    const deleteDraft = ui.querySelector('.als-incomplete-delete');
    if (deleteDraft) deleteDraft.disabled = locked;
    const retryDraft = ui.querySelector('.als-incomplete-retry');
    if (retryDraft) { retryDraft.hidden = !incomplete?.storageError; retryDraft.disabled = locked; }
}

const excerpts = new WeakMap();

export function renderOverviewActions(ui, { primary, activeRun, controls, busy, scope, job, hasMemory, journal, once, entry, current }) {
    const hasJobRange = Number.isInteger(job?.hideEnd);
    setText(ui, '.als-hidden-count', `${scope.hiddenCount} 条`);
    setText(ui, '.als-hide-count', `${scope.pendingCount} 条`);
    setText(ui, '.als-keep-count', `${scope.keptCount} 条`);
    setText(ui, '.als-hide-range', scope.pendingCount ? `第 0–${scope.hideEnd} 层内` : '无待隐藏消息');
    setText(ui, '.als-keep-range', scope.hideEnd < 0 && scope.total ? '原文显隐保持不变' : hasJobRange ? '本次范围外的原文保留' : scope.recentCount ? `最近 ${scope.recentCount} 条不新增隐藏` : '等待聊天内容');
    for (const [selector, count] of [['.als-range-hidden', scope.hiddenCount], ['.als-range-old', scope.pendingCount], ['.als-range-recent', scope.keptCount]]) {
        const segment = ui.querySelector(selector);
        if (segment) { segment.style.flexGrow = String(count); segment.hidden = !count; }
    }
    const reading = primary?.id === 'view-current' && !activeRun;
    const lastRecord = entry ? activeRecords(archiveRecords(entry)).at(-1) : null;
    setHidden(ui, '.als-scope', !scope.range || Boolean(primary));
    setHidden(ui, '.als-memory-result', !reading);
    setHidden(ui, '.als-view-current', !hasMemory || (reading && !busy));
    setHidden(ui, '.als-empty-memory', !current || hasMemory || Boolean(job));
    setText(ui, '.als-scope-title', once.source !== 'visible' ? '核对原文后合并为完整记忆'
        : scope.sourceEnd !== null ? `上次总结到第 ${scope.sourceEnd} 层 · 新增 ${scope.added} 条`
        : scope.hiddenCount || entry ? '整理当前可见剧情' : `本次总结全部 ${scope.total} 条消息`);
    const readNote = scope.sourceEnd !== null && once.source === 'visible' ? '本次也可能读到旧总结和保留的原文。' : '';
    setText(ui, '.als-scope-description', readNote + (scope.hideEnd < 0 ? '保存后不隐藏任何消息。'
        : `保存后隐藏较早的 ${scope.pendingCount} 条，保留 ${scope.keptCount} 条可见原文。隐藏范围截至第 ${scope.hideEnd} 层。`));
    if (reading) {
        const excerpt = ui.querySelector('.als-memory-excerpt');
        const source = lastRecord?.content && entry.content.endsWith(lastRecord.content) ? lastRecord.content : entry.content;
        if (excerpt && excerpts.get(ui) !== source) {
            excerpt.textContent = memoryExcerpt(source);
            excerpts.set(ui, source);
        }
    } else {
        excerpts.delete(ui);
        setText(ui, '.als-memory-excerpt', '');
    }
    const nextAction = ui.querySelector('.als-next-action');
    if (nextAction) {
        nextAction.hidden = !primary || Boolean(activeRun) || (reading && busy);
        nextAction.textContent = primary?.label ?? '';
        nextAction.dataset.action = primary?.id ?? '';
        nextAction.disabled = busy || Boolean(primary && controls[`.als-${primary.id}`]);
    }
    const runButton = ui.querySelector('.als-run');
    if (runButton) {
        runButton.hidden = Boolean(activeRun) || Boolean(primary);
        runButton.classList?.toggle('als-primary', !primary);
    }

    const detail = ui.querySelector('.als-last-operation');
    if (detail) detail.textContent = entry ? `${sourceDescription(lastRecord)}。`
        + (journal?.phase === 'undone' ? '最近一次总结已撤销。' : '')
        : '当前存档暂无总结。';
}
