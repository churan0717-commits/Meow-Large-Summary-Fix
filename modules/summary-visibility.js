import { messageFingerprint } from './summary-model.js';

// The source digest covers hidden text too. Only the visible ranges from
// that same source revision prove which floors an earlier summary could read.
// Compaction and branching keep the records but may replace the journal.
export function previouslyReadFloors(meta, sourceEnd, sourceDigest) {
    const floors = new Set();
    if (!Number.isInteger(sourceEnd) || sourceEnd < 0 || !sourceDigest) return floors;
    const matches = record => record && !record.undone && record.phase !== 'undone'
        && ['summary', 'rebuild'].includes(record.operation)
        && record.sourceEnd === sourceEnd && record.sourceDigest === sourceDigest && Array.isArray(record.visibleRanges);
    const record = matches(meta?.lastOperation) ? meta.lastOperation
        : Array.isArray(meta?.records) ? meta.records.findLast(matches) : null;
    let previous = -1;
    for (const range of record?.visibleRanges ?? []) {
        if (!Array.isArray(range) || range.length !== 2) return new Set();
        const [first, last] = range;
        if (!Number.isInteger(first) || !Number.isInteger(last) || first <= previous || last < first || last > sourceEnd) return new Set();
        for (let i = first; i <= last; i++) floors.add(i);
        previous = last;
    }
    return floors;
}

// Rendering can count available floors without hashing the chat. Execution
// separately verifies the source digest, entry revision and visibility epoch.
export function coveredCandidates(chat, boundary, archive, meta) {
    const op = meta?.lastOperation;
    if (op?.phase !== 'complete' || !['summary', 'rebuild'].includes(op.operation)
        || !Number.isInteger(op.sourceEnd) || op.sourceEnd >= chat.length || !op.sourceDigest
        || meta.sourceEnd !== op.sourceEnd || meta.sourceDigest !== op.sourceDigest
        || op.manualEpoch !== (archive?.visibilityEpoch ?? '') || !Array.isArray(op.visibleRanges)) return [];
    const end = Math.min(boundary, op.sourceEnd);
    const indices = [];
    let previous = -1;
    for (const range of op.visibleRanges) {
        if (!Array.isArray(range)) return [];
        const [first, last] = range;
        if (!Number.isInteger(first) || !Number.isInteger(last) || first <= previous || last < first || last > op.sourceEnd) return [];
        previous = last;
        if (first > end) break;
        for (let i = first; i <= last && i <= end; i++) {
            if (chat[i] && !chat[i].is_system) indices.push(i);
        }
    }
    return indices;
}

function setBoundary(meta, end) {
    const record = meta.records?.find(item => item.id === meta.lastOperation.id);
    if (!record || record.undone) throw new Error('本轮记录已变化，请重新核对世界书。');
    record.coveredTo = meta.coveredTo = end;
}

// Commit the intent before the first /hide so a partial failure is resumable.
// Keep the old changes separate when extending a previous hide boundary.
export function stageCoveredHide(meta, chat, indices) {
    const op = meta.lastOperation;
    const prior = op.messagesRestored ? [] : op.changes;
    const additions = indices.map(index => ({ index, fingerprint: messageFingerprint(chat[index]) }));
    op.extension = { priorCount: prior.length, previousEnd: op.messagesRestored ? -1 : op.hideEnd };
    op.changes = [...prior, ...additions];
    op.hideEnd = Math.max(op.extension.previousEnd, indices.at(-1));
    op.phase = 'saved';
    delete op.hideAfter;
    delete op.messagesRestored;
    delete op.result;
    setBoundary(meta, op.hideEnd);
}

export function finishVisibility(meta, chat, keepVisible) {
    const op = meta.lastOperation;
    if (keepVisible) {
        op.changes = op.changes.slice(0, op.extension?.priorCount ?? 0);
        op.hideEnd = op.extension?.previousEnd ?? -1;
        if (!op.changes.length) op.hideAfter = false;
        setBoundary(meta, op.extension?.previousEnd ?? op.previous.coveredTo ?? -1);
    }
    op.phase = 'complete';
    op.result = { newHidden: op.changes.length, keptVisible: chat.filter(message => message && !message.is_system).length };
    delete op.messagesRestored;
    delete op.extension;
}

// A user can finish an interrupted operation after changing message visibility
// manually. Relinquish ownership of this operation's ranges without guessing
// which messages were actually changed by the host.
export function acceptCurrentVisibility(meta) {
    const op = meta.lastOperation;
    if (op.phase === 'saved') {
        setBoundary(meta, op.extension?.previousEnd ?? op.previous.coveredTo ?? -1);
        op.phase = 'complete';
    } else if (op.phase !== 'undone' || !op.combinedRestorePending) {
        throw new Error('本次显隐操作已经结束。');
    }
    op.visibilityAccepted = true;
    op.changes = [];
    op.hideEnd = -1;
    delete op.combinedRestorePending;
    delete op.visibleRanges;
    delete op.extension;
    delete op.result;
}
