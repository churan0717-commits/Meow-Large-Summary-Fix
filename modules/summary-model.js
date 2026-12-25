// Pure data rules. No host state, network calls or DOM access.
export function textDigest(text) {
    let a = 2166136261;
    let b = 2246822519;
    for (let i = 0; i < text.length; i++) {
        const value = text.charCodeAt(i);
        a = Math.imul(a ^ value, 16777619);
        b = Math.imul(b ^ value, 3266489917);
    }
    return `${text.length}:${(a >>> 0).toString(16)}:${(b >>> 0).toString(16)}`;
}

export function messageFingerprint(message) {
    // Visibility is deliberately separate: hiding must not change provenance.
    return textDigest(JSON.stringify([
        String(message?.mes ?? ''), String(message?.name ?? ''), Boolean(message?.is_user),
        message?.send_date ?? null, message?.swipe_id ?? null, message?.extra?.reasoning ?? null,
    ]));
}

export function historyDigest(chat, end = chat.length - 1) {
    if (end < 0) return textDigest('[]');
    if (end >= chat.length) return null;
    return textDigest(JSON.stringify(chat.slice(0, end + 1).map(messageFingerprint)));
}

// Short-lived reader for one synchronous validation. It preserves the stored
// digest format, but hashes each message only once across multiple endpoints.
// Never retain this reader across awaits or chat mutations.
export function createHistoryDigestReader(chat) {
    const digests = [];
    let a = 2166136261, b = 2246822519, length = 0;
    const append = text => {
        for (let i = 0; i < text.length; i++) {
            const value = text.charCodeAt(i);
            a = Math.imul(a ^ value, 16777619);
            b = Math.imul(b ^ value, 3266489917);
        }
        length += text.length;
    };
    append('[');
    return (end = chat.length - 1) => {
        if (!Number.isInteger(end)) return historyDigest(chat, end);
        if (end < 0) return textDigest('[]');
        if (end >= chat.length) return null;
        while (digests.length <= end) {
            const index = digests.length;
            append((index ? ',' : '') + (index in chat ? JSON.stringify(messageFingerprint(chat[index])) : 'null'));
            // Finish a copy of the rolling prefix, leaving it open for the next message.
            digests.push(`${length + 1}:${(Math.imul(a ^ 93, 16777619) >>> 0).toString(16)}:${(Math.imul(b ^ 93, 3266489917) >>> 0).toString(16)}`);
        }
        return digests[end];
    };
}

export function summarySourceChanged(chat, metadata, digest = end => historyDigest(chat, end)) {
    if (!Number.isInteger(metadata?.sourceEnd) || metadata.sourceEnd < 0 || !metadata.sourceDigest) return false;
    return digest(metadata.sourceEnd) !== metadata.sourceDigest;
}

// A user's explicit choice to keep old memory does not repair its provenance.
// Bind the choice to this archive, summary revision and changed source prefix.
export function sourceChangeAccepted(chat, metadata, digest = end => historyDigest(chat, end)) {
    const choice = metadata?.sourceChangeAcknowledgement;
    return Boolean(choice && typeof metadata.archiveId === 'string' && metadata.archiveId
        && choice.archiveId === metadata.archiveId
        && choice.summaryRound === metadata.round
        && choice.summarySourceEnd === metadata.sourceEnd && choice.summarySourceDigest === metadata.sourceDigest
        && Number.isInteger(choice.end) && choice.end >= -1 && choice.end < chat.length
        && typeof choice.digest === 'string' && choice.digest
        && choice.digest === digest(choice.end));
}

export function memoryUpdateCheckpoint(records, chat) {
    // Rebuilding this archive must never resurrect a draft the user replaced.
    const ordered = activeRecords(records);
    const edit = ordered.findLastIndex(record => record.operation === 'manual-edit');
    const valid = branchRecords(edit < 0 ? ordered : ordered.slice(edit), chat);
    const last = valid.at(-1);
    const content = combineRecords(valid).trim();
    return last && content ? { content, sourceEnd: last.sourceEnd, round: last.round } : null;
}

export function activeRecords(records) {
    return records.filter(record => !record.undone).sort((a, b) => a.round - b.round);
}

export function combineRecords(records) {
    let content = '';
    for (const record of activeRecords(records)) {
        const text = String(record.content ?? '').trim();
        if (record.mode === 'merged') content = text;
        else if (text) content = content ? `${content}\n\n${text}` : text;
    }
    return content;
}

export function branchRecords(records, chat) {
    const digest = createHistoryDigestReader(chat);
    let inherited = [];
    let missingEarlier = false;
    for (const record of activeRecords(records)) {
        const known = Number.isInteger(record.sourceEnd) && (record.sourceEnd >= 0 || (['carry', 'manual-edit'].includes(record.operation) && record.sourceEnd === -1)) && record.sourceDigest
            && digest(record.sourceEnd) === record.sourceDigest;
        if (!known) { missingEarlier = true; continue; }
        if (record.mode === 'merged') {
            if (missingEarlier) inherited = [];
            missingEarlier = false;
        }
        if (!missingEarlier) inherited.push(structuredClone(record));
    }
    return inherited;
}

// Skipped parent records never belong to the child. Only hidden text beyond
// the verified prefix needs a decision before a normal visible-only summary.
export function hasHiddenGap(chat, sourceEnd) {
    for (let i = Number.isInteger(sourceEnd) ? sourceEnd + 1 : 0; i < chat.length; i++) {
        if (chat[i]?.is_system && String(chat[i].mes ?? '').trim()) return true;
    }
    return false;
}

export function memoryReview(archive, hasMemory) {
    if (archive?.sourceChanged) return {
        title: '记忆待确认',
        reason: hasMemory ? '已有总结对应的原文已改变。可以按最新原文更新，或保留当前总结继续聊。' : '原文已改变，可以按最新原文更新。',
        action: '按最新原文更新', keep: hasMemory ? '保留当前总结' : '',
    };
    if (!archive?.branch?.needsRebuild) return null;
    return hasMemory ? {
        title: '分支有隐藏原文',
        reason: '已继承分叉前的总结，还有隐藏剧情未整理。可以补上这部分，或只保留已继承的总结。',
        action: '接着总结本分支', keep: '保留当前总结',
    } : {
        title: '分支有隐藏原文',
        reason: '本分支没有可继承的总结。可以连同隐藏楼层一起总结，或跳过这些楼层。',
        action: '总结本分支原文', keep: '跳过隐藏楼层',
    };
}

export function archiveTransition(archive, current, integrity) {
    if (!archive.archiveId || (archive.cardKey && archive.cardKey !== current.cardKey)) return 'new';
    if (archive.chatIntegrity && integrity && archive.chatIntegrity !== integrity) return 'branch';
    // ST keeps integrity across renames and mints it anew for branches.
    if (archive.chatIntegrity && archive.chatIntegrity === integrity) return 'same';
    if (archive.chatId && archive.chatId !== current.chatId) return 'branch';
    return 'same';
}

export function visibilityChanges(chat, end) {
    if (end < 0) return [];
    return chat.slice(0, end + 1).flatMap((message, index) => !message || message.is_system ? [] : [{
        index, fingerprint: messageFingerprint(message),
    }]);
}

// Automatic runs need older work. Manual runs can also save a short chat
// without hiding anything. Never offer the same short range twice.
export function summaryScope(chat, keep, cursor = -1, pendingHideEnd = -1, manualSourceEnd = null) {
    const { range, coveredTo, hideEnd, hiddenCount, pendingCount, keptCount, recentCount } =
        measureScope(chat, keep, cursor, pendingHideEnd, manualSourceEnd);
    return { range, coveredTo, hideEnd, hiddenCount, pendingCount, keptCount, recentCount };
}

function measureScope(chat, keep, cursor, pendingHideEnd, manualSourceEnd, since = null, through = chat.length - 1) {
    const keepRecent = Math.max(1, Math.floor(Number(keep) || 1));
    const coveredFrom = Math.max(0, cursor + 1);
    let coveredTo = -1;
    let messageCount = 0;
    let added = 0;
    let inRange = 0;
    let visibleTail = false;
    let eligible = false;
    let hiddenCount = 0;
    let pendingCount = 0;
    let candidateCount = 0;
    // Count actual messages from the tail while retaining host floor numbers.
    for (let index = chat.length - 1; index >= 0; index--) {
        const message = chat[index];
        if (message == null) continue;
        messageCount++;
        if (index <= through && ++inRange === keepRecent + 1) coveredTo = index;
        if (message.is_system) { hiddenCount++; continue; }
        if (index <= pendingHideEnd) pendingCount++;
        if (index <= coveredTo) candidateCount++;
        const countNew = since !== null && index > since;
        const checkOld = !eligible && index >= coveredFrom && index <= coveredTo;
        const checkTail = !visibleTail && cursor < 0 && Number.isInteger(manualSourceEnd) && index > manualSourceEnd;
        if ((countNew || checkOld || checkTail) && String(message.mes ?? '').trim()) {
            if (countNew) added++;
            if (checkOld) eligible = true;
            if (checkTail) visibleTail = true;
        }
    }
    // A copied chat may have only a visible tail after the user skips hidden
    // originals. It has the same manual option as an entirely short chat.
    visibleTail = visibleTail && !candidateCount;
    const range = eligible || visibleTail ? { coveredFrom, coveredTo: visibleTail ? -1 : coveredTo, keepRecent } : null;
    const hideEnd = Math.max(pendingHideEnd, range?.coveredTo ?? -1);
    if (hideEnd > pendingHideEnd) pendingCount = candidateCount;
    return { range, coveredTo, hideEnd, hiddenCount, pendingCount, keptCount: messageCount - hiddenCount - pendingCount,
        recentCount: Math.min(inRange, keepRecent), added, candidateCount, total: messageCount };
}

// sourceEnd is the last floor read. coveredTo is only the hide boundary.
// Older archives without provenance keep their previous cursor semantics.
export function planSummaryScope(chat, keep, archive, { manual = false, job, pendingHideEnd = -1, hideAfter = true, rebuild = false } = {}) {
    const resuming = Number.isInteger(job?.hideEnd);
    const cursor = archive?.lastSummarizedThrough ?? -1;
    const end = archive?.sourceDigest && Number.isInteger(archive.sourceEnd) ? archive.sourceEnd : null;
    const since = resuming ? null : end ?? (manual && !hideAfter ? cursor : null);
    const scope = measureScope(chat, keep, resuming ? Number.MAX_SAFE_INTEGER : cursor, pendingHideEnd,
        manual && !resuming ? end ?? -1 : null, since, resuming ? job.sourceEnd : undefined);
    const { added, total } = scope;
    if (resuming) {
        const canHide = hideAfter && !['compact', 'compress'].includes(job.operation);
        scope.hideEnd = canHide ? scope.coveredTo : -1;
        scope.pendingCount = canHide ? scope.candidateCount : 0;
    } else {
        if (rebuild && total) {
            scope.range = { coveredFrom: 0, coveredTo: scope.coveredTo, keepRecent: Math.max(1, Math.floor(Number(keep) || 1)) };
        } else if (end !== null && !added && !archive.sourceChanged) {
            scope.range = null;
        } else if (manual && added && !scope.range && (end !== null || !hideAfter)) {
            scope.range = { coveredFrom: (end ?? cursor) + 1, coveredTo: -1, keepRecent: Math.max(1, Math.floor(Number(keep) || 1)) };
        }
        scope.hideEnd = Math.max(pendingHideEnd, hideAfter ? scope.range?.coveredTo ?? -1 : -1);
        if (scope.hideEnd < 0) scope.pendingCount = 0;
        else if (rebuild) scope.pendingCount = scope.candidateCount;
    }
    scope.keptCount = total - scope.hiddenCount - scope.pendingCount;
    return { ...scope, sourceEnd: end };
}

export function summaryResultText(operation, tokens) {
    if (!operation) return '';
    if (operation.visibilityAccepted) return operation.phase === 'undone' ? '总结已撤销，原文保留手动调整后的显隐。' : '总结已保存，原文保留手动调整后的显隐。';
    if (operation.phase === 'undone') return operation.combinedRestorePending && !operation.messagesRestored
        ? '总结已撤销，原文恢复未完成；可继续恢复本次原文。'
        : operation.messagesRestored ? '本次整理已撤销，原文已恢复。' : '';
    if (operation.messagesRestored) return '本轮隐藏的消息已恢复。';
    if (operation.phase === 'saved') return '总结已保存，隐藏未完成；可在“恢复与撤销”中只重试隐藏。';
    const result = operation.result;
    const parts = operation.hideAfter === false ? ['总结已保存，原文显隐保持不变']
        : ['compact', 'compress'].includes(operation.operation) ? [`${operation.operation === 'compress' ? '压缩' : '仅合并'}已保存，消息可见状态保持原样`]
        : Number.isInteger(result?.newHidden) ? [`本次新隐藏 ${result.newHidden} 条`] : ['总结已保存，隐藏已完成'];
    if (Number.isInteger(result?.keptVisible)) parts.push(operation.hideAfter === false ? `当前可见 ${result.keptVisible} 条` : `保留原文 ${result.keptVisible} 条`);
    if (Number.isFinite(tokens)) parts.push(`当前上下文 ${tokens.toLocaleString()} token`);
    return parts.join('，') + '。';
}

// All entry points can evaluate this without scanning source text, reading a
// world book or resolving a provider. Re-evaluate after refreshing the book.
export function summaryPolicy({ settings, archive, journal, job, hasMemory, hasChat, chatLength,
    routeMissing = false, routeFailed = false, saveOnly = false, hasPrompt = true, scope }) {
    const review = memoryReview(archive, hasMemory);
    const lost = Boolean(archive?.memoryLost);
    const backup = lost && archive.memoryBackup?.archiveId === archive.archiveId;
    const restoring = journal?.combinedRestorePending && !journal.messagesRestored;
    const pendingHide = journal?.phase === 'saved' && !journal.messagesRestored && journal.hideEnd >= 0;
    const visibilityChanged = Boolean(journal && (journal.manualEpoch ?? '') !== (archive?.visibilityEpoch ?? ''));
    const canFinishVisibility = Boolean(settings?.enabled && hasChat && !lost && !job && !archive?.bookMovedFrom
        && !archive?.pendingContinuation && !archive?.pendingSummarySave && (restoring || pendingHide));
    const canRestore = Boolean(!hasMemory && scope?.hiddenCount && !job && !archive?.pendingContinuation && !archive?.pendingSummarySave);
    const unavailable = !settings?.enabled ? '请先启用插件。'
        : !hasChat ? '请先打开一个角色卡的单人聊天存档。'
        : lost ? '总结世界书丢失，请先在当前聊天选择恢复方式。'
        : archive?.bookMovedFrom ? '正在核对新世界书，请刷新世界书状态。'
        : archive?.pendingContinuation ? '接续记忆尚未写入，请刷新世界书状态。'
        : archive?.pendingSummarySave ? '上次写入结果尚未确认，请先核对保存结果。'
        : restoring && visibilityChanged ? '楼层显隐已手动调整，请确认按当前显隐结束。'
        : restoring ? '总结已撤销，请继续恢复本次原文。' : '';
    const connection = routeMissing ? '外部线路未就绪，请注册线路或更换总结连接。'
        : !hasPrompt ? '请填写总结提示词。' : '';
    const manualBlock = unavailable || (saveOnly ? '' : connection);
    const autoBlock = unavailable || (job ? '有未完成的任务，请继续或放弃进度。' : '')
        || review?.reason || (pendingHide ? '总结已保存，隐藏未完成。' : '')
        || connection || (routeFailed ? '外部线路未就绪，请手动重试。' : '')
        || (archive?.coverageBlocked ? '未能核实输入，请手动重试。' : '')
        || (archive?.summaryInputBlocked && settings.summaryStrategy === 'single' && settings.autoEnabled
            ? '一次总结超出输入上限。请调整上下文后手动重试，或在「设置 → Token 额度」选择「自动分段」。' : '');
    const afterUndo = Number.isInteger(archive?.undoAtLength) && chatLength <= archive.undoAtLength;
    const canCheck = Boolean(settings?.autoEnabled && !autoBlock && !afterUndo);
    const paused = Boolean(autoBlock || afterUndo || archive?.summaryStillOverThreshold || archive?.autoTriggerArmed === false);
    const toolBlock = manualBlock || (job ? '请先继续或放弃未完成的总结。' : '')
        || review?.reason || (pendingHide ? '请先重试隐藏或保留原文。' : '');
    const choose = (id, label, model = false, confirm = false) => ({ id, label, model, confirm });
    const primary = backup ? choose('restore-backup', '从聊天存档恢复总结')
        : lost && canRestore ? choose('restore-orphaned', '恢复隐藏的原文', false, true)
        : lost ? choose('accept-loss', '不恢复，继续聊天', false, true)
        : archive?.pendingContinuation ? choose('book-check', '重试导入总结')
        : archive?.pendingSummarySave || archive?.bookMovedFrom ? choose('book-check', '确认上次操作结果')
        : canFinishVisibility && visibilityChanged ? choose('finish-visibility', '按当前显隐结束', false, true)
        : restoring ? choose('undo-restore', '继续恢复本次原文')
        : job?.invalid ? choose('discard-progress', '放弃损坏的进度', false, true)
        : job ? choose('resume', saveOnly ? '重试保存（不重新生成）' : job.operation === 'compress' ? '继续压缩' : '继续总结', !saveOnly)
        : review ? choose('rebuild', review.action, true, true)
        : pendingHide ? choose('retry-hide', '只重试隐藏（不重新生成）')
        : canRestore && !scope.range ? choose('restore-orphaned', '恢复隐藏的原文', false, true)
        : scope && !scope.range && hasMemory ? choose('view-current', '查看完整记忆')
        : null;
    return { primary, review, lost, backup, canRestore, pendingHide, restoring, visibilityChanged, canFinishVisibility, unavailable, manualBlock,
        autoBlock, toolBlock, canCheck, paused, canReview: !unavailable && !job,
        canUseMemory: !toolBlock && hasMemory, canRun: Boolean(!toolBlock && scope?.range) };
}

export function automaticStatus(settings, archive, journal, { hasChat, busy, hasWork, chatLength, policy }) {
    if (!settings.enabled) return { label: '已停用', reason: '插件已关闭，不会自动总结。' };
    if (!hasChat) return { label: '等待聊天', reason: '请先打开单人聊天存档。' };
    if (busy) return { label: '处理中', reason: '当前操作结束后更新自动总结状态。' };
    if (archive?.pendingContinuation) return { label: '等待导入确认', reason: '接续总结尚未写入当前聊天的世界书条目，可重试导入。' };
    if (archive?.memoryLost || archive?.bookMovedFrom) return { label: '总结待恢复', reason: policy?.unavailable || '请先核对总结世界书。' };
    if (archive?.pendingSummarySave) return { label: '等待保存确认', reason: '请刷新世界书状态，确认上次总结是否已保存。' };
    if (policy?.primary?.id === 'finish-visibility') return { label: '显隐已手动调整', reason: '请确认是否按当前显隐结束上次操作。' };
    if (journal?.combinedRestorePending && !journal.messagesRestored) return { label: '等待恢复原文', reason: '总结已撤销，请继续完成本次原文恢复。' };
    if (policy?.primary?.id === 'resume' || policy?.primary?.id === 'discard-progress') return { label: '有未完成的任务', reason: policy.autoBlock };
    const review = policy?.review ?? memoryReview(archive, archive?.round > 0);
    if (review) return { label: review.title, reason: review.reason };
    if (journal?.phase === 'saved' && !journal.messagesRestored) return { label: '等待隐藏', reason: '总结已保存，可只重试隐藏或让原文保持可见。' };
    if (archive?.coverageBlocked) return { label: '输入检查未通过', reason: '自动总结已暂停。检查上下文和请求设置后可手动重试。' };
    if (policy?.autoBlock) return { label: '自动已暂停', reason: policy.autoBlock };
    if (!settings.autoEnabled) return { label: '手动模式', reason: '自动总结已关闭，可以按需手动整理。' };
    if (Number.isInteger(archive?.undoAtLength) && chatLength <= archive.undoAtLength) return { label: '等待新消息', reason: '刚撤销的总结不会立即重做，新增消息后再检查。' };
    if (archive?.summaryStillOverThreshold) return { label: '自动已暂停', reason: '总结后仍超阈值，已暂停连续自动总结；可调整设置或仅合并已有总结。' };
    if (!hasWork) return { label: '等待新消息', active: true, reason: '继续对话后再检查自动总结条件。' };
    const threshold = Number(settings.threshold);
    const count = archive?.lastPromptTokens;
    if (Number.isFinite(count) && count < threshold) {
        return { label: '自动模式', active: true, reason: `最近上下文${archive.liteEstimate ? '约' : '为'} ${count.toLocaleString()} token，尚未达到 ${threshold.toLocaleString()} token 的自动总结阈值。` };
    }
    if (archive?.autoTriggerArmed === false) {
        return { label: '等待重新触发', reason: '上次已触发总结。上下文降到阈值以下后会重新等待下次自动触发，也可以立即手动总结。' };
    }
    return { label: '自动模式', active: true, reason: `下次普通回复结束后检查上下文，达到 ${threshold.toLocaleString()} token 时自动总结。` };
}

export function tokenComparisonText(metrics, journal) {
    if (!journal || journal.phase !== 'complete' || journal.messagesRestored || metrics?.operationId !== journal.id
        || !Number.isFinite(metrics.after)) return '';
    if (!Number.isFinite(metrics.before)) return `整理后 ${metrics.after.toLocaleString()} token`;
    const difference = metrics.before - metrics.after;
    const change = difference > 0 ? `减少 ${difference.toLocaleString()}` : difference < 0 ? `增加 ${(-difference).toLocaleString()}` : '数量未变';
    return `整理前 ${metrics.before.toLocaleString()} → 整理后 ${metrics.after.toLocaleString()} token，${change}${difference ? ' token' : ''}。`;
}

export function recoveryMatches(chat, operation, epoch) {
    return operation && operation.manualEpoch === (epoch ?? '')
        && historyDigest(chat, operation.sourceEnd) === operation.sourceDigest;
}

export function consecutiveRanges(indices) {
    const ranges = [];
    for (const index of [...new Set(indices)].sort((a, b) => a - b)) {
        const last = ranges.at(-1);
        if (last && last[1] + 1 === index) last[1] = index;
        else ranges.push([index, index]);
    }
    return ranges;
}

export function entryRevision(entry, marker) {
    if (!entry) return null;
    return textDigest(JSON.stringify([entry.content, entry.extensions?.[marker]]));
}

export function sourceDescription(record) {
    if (!record) return '暂无总结记录';
    if (record.operation === 'manual-edit') return '世界书手改正文，沿用原记录的覆盖范围';
    if (record.operation === 'carry') return `接续自“${record.fromChat}”的已保存总结`;
    const source = Number.isInteger(record.sourceEnd) && record.sourceEnd >= 0
        ? `总结时到第 ${record.sourceEnd} 层（${record.sourceEnd + 1} 条消息）` : '旧记录未保存总结来源终点';
    const hidden = Number.isInteger(record.coveredTo) && record.coveredTo >= 0
        ? `隐藏计划到第 ${record.coveredTo} 层` : '没有隐藏计划';
    return `${record.undone ? '已撤销 · ' : ''}${source}；${record.operation === 'compact' ? '仅合并，未隐藏消息' : record.operation === 'compress' ? '压缩，未隐藏消息' : hidden}`;
}
