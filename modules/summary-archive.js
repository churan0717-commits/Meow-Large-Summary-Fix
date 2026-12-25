// Archive and world-book data only. The caller owns host access, saves, and
// rechecking the active chat after asynchronous operations.
import { activeRecords, branchRecords, combineRecords, hasHiddenGap } from './summary-model.js';

export const MODULE_NAME = 'auto_large_summary';
export const ENTRY_MARKER = MODULE_NAME;

// coveredTo describes the hide boundary. Never use it to infer sourceEnd.
function archiveCursor(record) {
    return {
        lastSummarizedThrough: record?.coveredTo ?? -1,
        round: record?.round ?? 0,
        sourceEnd: record?.sourceEnd ?? null,
        sourceDigest: record?.sourceDigest ?? null,
    };
}

// The host copies metadata verbatim when branching. Keep unrelated keys and
// only the parent's hide ownership that the caller has verified in this chat.
export function resetArchive(archive, archiveId, branchPoint) {
    const parentArchiveId = archive.archiveId;
    const parentChatId = archive.chatId;
    for (const key of ['branch', 'pendingContinuation', 'pendingSummarySave', 'memoryBackup', 'memoryLost', 'bookMovedFrom',
        'sourceChanged', 'sourceChangeAcknowledgement', 'coverageBlocked', 'summaryInputBlocked', 'undoAtLength', 'lastSummaryTokens',
        'lastPromptTokens', 'liteEstimate']) delete archive[key];
    if (Number.isInteger(branchPoint)) {
        archive.branch = { parentArchiveId, parentChatId, point: branchPoint, pending: true, needsRebuild: false };
    } else {
        delete archive.summaryHidden;
        delete archive.visibilityEpoch;
    }
    Object.assign(archive, archiveCursor(null), { archiveId, autoTriggerArmed: true, summaryStillOverThreshold: false });
}

export function bindArchiveIdentity(archive, current, integrity, worldBookName) {
    // Switching books must leave the cursor intact until the new book is
    // checked. If the entry is missing the user can still recover its backup.
    if (archive.worldBookName && archive.worldBookName !== worldBookName && archive.round > 0 && !archive.memoryLost) {
        archive.bookMovedFrom ??= archive.worldBookName;
    }
    const { cardKey, characterName, chatId, chatName } = current;
    const fields = { cardKey, characterName, chatId, chatName, chatIntegrity: integrity, worldBookName };
    if (!Number.isInteger(archive.lastSummarizedThrough)) fields.lastSummarizedThrough = -1;
    if (!Number.isInteger(archive.round)) fields.round = 0;
    if (typeof archive.autoTriggerArmed !== 'boolean') fields.autoTriggerArmed = true;
    if (Object.keys(fields).every(key => archive[key] === fields[key])) return false;
    Object.assign(archive, fields);
    return true;
}

export function isOwnedEntry(entry) {
    return entry?.extensions?.[ENTRY_MARKER]?.owner === MODULE_NAME;
}

export function listOwnedEntries(data) {
    if (!data?.entries) return [];
    return Object.values(data.entries).filter(isOwnedEntry);
}

export function entryMetadata(entry) {
    return entry?.extensions?.[ENTRY_MARKER] ?? null;
}

// Other world-book editors (酒馆助手-based managers, mobile lorebook tools)
// rebuild every entry from a fixed field list when they save. That drops
// `extensions`, and with it this plugin's marker on every entry of the book:
// the comment, uid and text survive, but the plugin no longer recognises any
// of them. Keep a light copy of each marker in the extension settings, put it
// back whenever the book is read, and let a chat adopt an unmarked entry that
// is named after it.
const ENTRY_COMMENT_PREFIX = '喵喵大总结 · ';
const INDEX_META_KEYS = ['owner', 'version', 'storageVersion', 'archiveId', 'cardKey', 'characterName', 'chatId', 'chatName',
    'chatIntegrity', 'round', 'coveredFrom', 'coveredTo', 'createdAt', 'updatedAt', 'mode', 'sourceEnd', 'sourceDigest',
    'parentArchiveId', 'branchPoint'];
// Book data → uids whose marker was put back in memory and still has to be written.
const repairedBooks = new WeakMap();

export function summaryComment(characterName, chatName) {
    return `${ENTRY_COMMENT_PREFIX}${characterName} · ${chatName}`.slice(0, 100);
}

export function isStrippedSummary(entry) {
    return Boolean(entry && !isOwnedEntry(entry) && String(entry.comment ?? '').startsWith(ENTRY_COMMENT_PREFIX));
}

function restoreMarker(book, entry, meta) {
    const extensions = entry.extensions && typeof entry.extensions === 'object' && !Array.isArray(entry.extensions) ? entry.extensions : {};
    entry.extensions = { ...extensions, [ENTRY_MARKER]: meta };
    if (!repairedBooks.has(book)) repairedBooks.set(book, new Set());
    repairedBooks.get(book).add(String(entry.uid));
}

export function repairedEntryIds(book) {
    return [...(repairedBooks.get(book) ?? [])];
}

export function buildEntryIndex(book, previous) {
    const next = {};
    for (const entry of Object.values(book.entries)) {
        const meta = entryMetadata(entry);
        if (isOwnedEntry(entry) && meta.archiveId && !meta.orphan) {
            next[entry.uid] = { comment: String(entry.comment ?? ''),
                meta: Object.fromEntries(INDEX_META_KEYS.filter(key => meta[key] !== undefined).map(key => [key, meta[key]])) };
        } else if (isStrippedSummary(entry) && previous[entry.uid]) {
            // Not matched this time (renamed by hand?): keep it for a later read.
            next[entry.uid] = previous[entry.uid];
        }
    }
    return next;
}

export function repairEntryMarkers(book, index) {
    if (!index) return;
    const stripped = Object.values(book.entries).filter(isStrippedSummary);
    if (stripped.length) {
        const claimed = new Set(listOwnedEntries(book).map(entry => entryMetadata(entry).archiveId));
        for (const entry of stripped) {
            let saved = index[entry.uid]?.comment === entry.comment ? index[entry.uid] : null;
            if (!saved) {
                const byComment = Object.values(index).filter(item => item.comment === entry.comment);
                saved = byComment.length === 1 ? byComment[0] : null;
            }
            if (!saved?.meta?.archiveId || claimed.has(saved.meta.archiveId)) continue;
            claimed.add(saved.meta.archiveId);
            restoreMarker(book, entry, { ...saved.meta, owner: MODULE_NAME });
        }
    }
}

// For a chat whose entry lost its marker before the index existed: take the
// unmarked entry named after this chat (or holding its backed-up text) and
// rebuild the marker from what the chat file remembers.
export function adoptChatEntry(book, info, archive) {
    if (!book?.entries || !archive?.archiveId || !info?.characterName || !info.chatName) return null;
    if (listOwnedEntries(book).some(entry => entryMetadata(entry)?.archiveId === archive.archiveId)) return null;
    const stripped = Object.values(book.entries).filter(entry => isStrippedSummary(entry) && String(entry.content ?? '').trim());
    const backup = archive.memoryBackup?.archiveId === archive.archiveId ? archive.memoryBackup : null;
    const comment = summaryComment(info.characterName, info.chatName);
    // Long titles can truncate to the same comment. A new branch must not
    // claim an unmarked parent entry without proof of a summary of its own.
    if (archive.branch && !archive.round && !backup) return null;
    let matches = stripped.filter(entry => entry.comment === comment);
    if (matches.length !== 1 && backup) matches = stripped.filter(entry => String(entry.content).trim() === backup.content);
    if (matches.length !== 1) return null;
    const [entry] = matches;
    const known = archive.round > 0 ? archive : null;
    const hidden = (archive.summaryHidden?.changes ?? []).map(change => change.index).filter(Number.isInteger);
    const now = new Date().toISOString();
    restoreMarker(book, entry, {
        owner: MODULE_NAME, version: 1, storageVersion: 3, archiveId: archive.archiveId,
        cardKey: info.cardKey, characterName: info.characterName, chatId: info.chatId, chatName: info.chatName,
        chatIntegrity: archive.chatIntegrity,
        round: known?.round ?? backup?.round ?? 1,
        coveredFrom: backup?.coveredFrom ?? 0,
        coveredTo: known ? known.lastSummarizedThrough : backup?.coveredTo ?? (hidden.length ? Math.max(...hidden) : -1),
        sourceEnd: (known ?? backup)?.sourceEnd ?? null, sourceDigest: (known ?? backup)?.sourceDigest ?? null,
        mode: backup?.mode ?? 'incremental', createdAt: backup?.createdAt ?? now, updatedAt: now, recoveredAt: now,
    });
    return entry;
}

// Unmarked summaries no chat has adopted yet still show in the records, read-only.
export function labelOrphanEntries(book, characters) {
    for (const entry of Object.values(book?.entries ?? {})) {
        if (!isStrippedSummary(entry)) continue;
        const [characterName = '未命名角色', ...rest] = String(entry.comment).slice(ENTRY_COMMENT_PREFIX.length).split(' · ');
        const owners = characters.filter(character => String(character?.name ?? '') === characterName);
        const cardKey = owners.length === 1 ? String(owners[0].avatar ?? characterName) : `name:${characterName}`;
        entry.extensions = { ...(entry.extensions && typeof entry.extensions === 'object' ? entry.extensions : {}),
            [ENTRY_MARKER]: { owner: MODULE_NAME, orphan: true, archiveId: `orphan:${entry.uid}`, cardKey, characterName,
                chatName: rest.join(' · ') || '未知聊天', round: 1 } };
    }
    return book;
}

const worldBookRecordCache = new WeakMap();

export function archiveRecords(entry) {
    const meta = entryMetadata(entry);
    if (Array.isArray(meta?.records)) {
        // A saved world-book edit replaces the entire injected memory. Keep the
        // original generation history, and persist the edit with the next write.
        const records = meta.records;
        const cached = worldBookRecordCache.get(entry);
        if (cached?.stored === records && cached.content === entry.content && cached.round === meta.round) return cached.effective;
        const content = String(entry.content ?? '').trim();
        const effective = combineRecords(records) === content ? records : [...records, {
            round: records.reduce((max, record) => Math.max(max, record.round ?? 0), meta.round ?? 0) + 1,
            mode: 'merged', operation: 'manual-edit', content,
            coveredFrom: meta.coveredFrom, coveredTo: meta.coveredTo,
            sourceEnd: meta.sourceEnd, sourceDigest: meta.sourceDigest,
        }];
        worldBookRecordCache.set(entry, { stored: records, content: entry.content, round: meta.round, effective });
        return effective;
    }
    return [{
        round: meta?.round ?? 1, mode: meta?.mode ?? 'incremental',
        content: String(entry.content ?? ''), createdAt: meta?.createdAt,
        coveredFrom: meta?.coveredFrom ?? 0, coveredTo: meta?.coveredTo ?? -1,
        sourceEnd: meta?.sourceEnd, sourceDigest: meta?.sourceDigest,
    }];
}

export function hasWorldBookEdit(entry) {
    const records = entryMetadata(entry)?.records;
    return Array.isArray(records) && archiveRecords(entry) !== records;
}

export function consolidateArchive(data, archiveId, candidates = listOwnedEntries(data)) {
    const entries = candidates
        .filter(entry => entryMetadata(entry)?.archiveId === archiveId)
        .sort((a, b) => (entryMetadata(a)?.round ?? 0) - (entryMetadata(b)?.round ?? 0));
    if (!entries.length) return { entry: null, changed: false };
    const entry = entries[0];
    if (entries.length === 1 && entryMetadata(entry)?.storageVersion >= 2) return { entry, changed: false };
    const records = entries.flatMap(archiveRecords).sort((a, b) => a.round - b.round);
    const first = entryMetadata(entry);
    const last = entryMetadata(entries.at(-1));
    entry.content = combineRecords(records);
    entry.extensions[ENTRY_MARKER] = {
        ...first, ...last, storageVersion: 2, records,
        coveredFrom: records[0]?.coveredFrom ?? 0,
        createdAt: first.createdAt, updatedAt: last.updatedAt ?? last.createdAt,
        mode: records.at(-1)?.mode ?? 'incremental',
    };
    entry.comment = summaryComment(last.characterName, last.chatName);
    // All earlier AI replies remain in records, within the original entry.
    for (const old of entries.slice(1)) delete data.entries[old.uid];
    return { entry, changed: true };
}

// ST backs up chats but not world books, so the chat keeps a copy of its
// current memory. A deleted book can then be rebuilt without the model.
export function backupMemory(archive, entry) {
    const meta = entryMetadata(entry);
    const content = String(entry?.content ?? '').trim();
    if (!content || !archive?.archiveId || meta?.archiveId !== archive.archiveId) return false;
    const backup = { archiveId: meta.archiveId, content, round: meta.round ?? 1, mode: meta.mode ?? 'incremental',
        coveredFrom: meta.coveredFrom ?? 0, coveredTo: meta.coveredTo ?? -1,
        sourceEnd: meta.sourceEnd ?? null, sourceDigest: meta.sourceDigest ?? null, createdAt: meta.createdAt ?? null };
    if (Object.keys(backup).every(key => archive.memoryBackup?.[key] === backup[key])) return false;
    archive.memoryBackup = backup;
    return true;
}

export function backupMetadata(info, backup, recordId, updatedAt) {
    const { archiveId, content, ...range } = backup;
    const record = { ...range, content, id: recordId, operation: 'backup-restore' };
    return { owner: MODULE_NAME, version: 1, storageVersion: 3, archiveId, cardKey: info.cardKey,
        characterName: info.characterName, chatId: info.chatId, chatName: info.chatName,
        chatIntegrity: info.archive.chatIntegrity, ...range, updatedAt, records: [record] };
}

// Return a proposed child entry and cursor. Do not mutate the parent, the
// chat header or the book until the caller can verify the write.
export function planBranchInheritance(info, book, chat) {
    const { archive, cardKey } = info;
    const { branch } = archive;
    const entries = listOwnedEntries(book).filter(item => entryMetadata(item).cardKey === cardKey);
    const parent = entries.find(item => entryMetadata(item).archiveId === branch.parentArchiveId);
    const existing = entries.find(item => entryMetadata(item).archiveId === archive.archiveId);
    const parentRecords = parent ? archiveRecords(parent) : [];
    // A retry may see messages appended after the fork. The original fork
    // point remains the limit even if the new messages match the parent.
    const prefix = Number.isInteger(branch.point) && branch.point < chat.length - 1 ? chat.slice(0, branch.point + 1) : chat;
    const records = existing ? archiveRecords(existing) : branchRecords(parentRecords, prefix);
    const last = activeRecords(records).at(-1);
    const parentLast = activeRecords(parentRecords).at(-1);
    const cursor = archiveCursor(last);
    // An editor may have removed the parent or its marker. A verified hide
    // log still lets us offer the same recovery choice for the branch.
    const missing = parentLast ? parentLast.round !== last?.round : !last && archive.summaryHidden?.changes?.length;
    const needsRebuild = Boolean(missing && hasHiddenGap(chat, cursor.sourceEnd));
    const content = existing ? '' : combineRecords(records);
    if (!content) return { cursor, needsRebuild };

    let uid = 0;
    while (Object.hasOwn(book.entries, uid)) uid++;
    const entry = structuredClone(parent);
    Object.assign(entry, { uid, content, constant: false, disable: true,
        comment: summaryComment(info.characterName, info.chatName) });
    const meta = entryMetadata(entry);
    Object.assign(meta, { archiveId: archive.archiveId, chatId: info.chatId, chatName: info.chatName,
        characterName: info.characterName, chatIntegrity: archive.chatIntegrity,
        storageVersion: 3, parentArchiveId: branch.parentArchiveId, branchPoint: branch.point,
        records, round: cursor.round, mode: last.mode ?? meta.mode, coveredTo: cursor.lastSummarizedThrough,
        sourceEnd: cursor.sourceEnd, sourceDigest: cursor.sourceDigest });
    delete meta.lastOperation;
    return { entry, cursor, needsRebuild };
}

// Older versions marked every truncated copy as blocked, even if all
// remaining messages were already visible. Retire that flag on open too.
export function releaseVisibleBranch(archive, chat) {
    if (!archive?.branch?.needsRebuild || archive.branch.pending || !chat || hasHiddenGap(chat, archive.sourceEnd)) return false;
    archive.branch.needsRebuild = false;
    return true;
}

// Avoid serializing the backed-up summary and hide log on every chat switch.
// Only the branch flag is changed in place below.
export function applyArchiveSnapshot(archive, meta, chat, { reviewSource = false } = {}) {
    const before = { ...archive };
    const needsRebuild = archive.branch?.needsRebuild;
    delete archive.pendingSummarySave;
    const cursor = archiveCursor(meta);
    const sameSource = archive.sourceEnd === cursor.sourceEnd && archive.sourceDigest === cursor.sourceDigest;
    Object.assign(archive, cursor);
    if (!reviewSource && (!archive.sourceDigest || !sameSource)) {
        delete archive.sourceChanged;
        delete archive.sourceChangeAcknowledgement;
    }
    const operation = meta?.lastOperation;
    if (operation?.phase === 'undone') {
        archive.undoAtLength = operation.undoAtLength;
        archive.autoTriggerArmed = false;
        if (archive.branch && archive.branch.dismissedUndo !== operation.id) archive.branch.needsRebuild = operation.previous?.branchNeedsRebuild ?? false;
    } else if (operation) {
        delete archive.undoAtLength;
        if (operation.operation === 'rebuild' && archive.branch) archive.branch.needsRebuild = false;
    }
    releaseVisibleBranch(archive, chat);
    return needsRebuild !== archive.branch?.needsRebuild
        || Object.keys(before).length !== Object.keys(archive).length
        || Object.keys(archive).some(key => archive[key] !== before[key]);
}
