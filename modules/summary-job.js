import { textDigest } from './summary-model.js';

// Only this pre-send error is safe to recover by changing the prompt. A
// provider error, interruption or failed coverage check must never retry.
export class SummaryInputOverflow extends Error {
    static single(tokens, limit) {
        return new SummaryInputOverflow(`一次总结预计需要 ${tokens.toLocaleString()} token，超过可用输入上限 ${limit.toLocaleString()} token，本次请求未发送。请精简输入、核对上下文容量，或在「设置 → Token 额度」选择「自动分段」。`);
    }
}

const JOB_STORAGE_PREFIX = 'meow-large-summary-job-v1:';

// A compression job also keeps intermediate results between rounds. Only a
// finished measurement means the final version is ready to write.
export function isSaveOnlyJob(job) {
    return Boolean(job?.version === 2 && job.result && (job.operation !== 'compress' || job.compression));
}

// Host prompt caches, UI preferences and object property order change on reload.
// Only stable generation choices belong in the resumable task's signature.
export function summaryConnectionSignature(context) {
    const pick = value => Object.entries(value ?? {}).filter(([key, item]) => item !== null
        && ['string', 'number', 'boolean'].includes(typeof item)
        && /model|source|url|^api_type$|max_context|max_tokens|prompt_post_processing|temperature|temp_openai|top_p|top_k|penalty|seed|min_p|typical_p|nsigma/i.test(key))
        .sort(([a], [b]) => a.localeCompare(b));
    return textDigest(JSON.stringify([context.mainApi, pick(context.chatCompletionSettings), pick(context.textCompletionSettings),
        context.name1, context.name2, context.powerUserSettings?.reasoning?.prefix, context.powerUserSettings?.reasoning?.suffix]));
}

const jobDigest = value => textDigest(JSON.stringify(value));
const SOURCE_GROUP_SIZE = 64;

// Completed jobs skip prompt generation, so guard their original operation
// and write mode independently of the user's current settings.
function summaryJobDigest(job) {
    return jobDigest([job.archiveId, job.sourceEnd, job.operation, job.mode, job.promptStyle, job.modeOverride,
        job.promptOverride, job.fromOriginals, job.compressTarget, job.compressRounds, job.inputs, job.generation]);
}

// Compare source and write destination even when no more model calls are
// necessary. Reuse the snapshot's fingerprints, keeping chat text out of storage.
export function verifySummaryInputs(job, snapshot, bookName, beforeRevision) {
    const book = jobDigest([bookName, beforeRevision]);
    const groups = [];
    const previous = job?.version === 2 ? job.inputs : null;
    if (previous && previous.book !== book) {
        throw new Error('世界书名称或这份总结已改变。请核对现有记忆，旧进度仍保留，不会覆盖当前正文。');
    }
    for (let start = 0; start < snapshot.length; start += SOURCE_GROUP_SIZE) {
        const group = snapshot.slice(start, start + SOURCE_GROUP_SIZE);
        const text = jobDigest(group.map(item => [item.empty, item.fingerprint]));
        const visibility = jobDigest(group.map(item => item.is_system));
        const saved = previous?.groups[groups.length];
        if (previous && (saved?.text !== text || saved.visibility !== visibility)) {
            const reason = saved?.text !== text ? '原文或候选回复' : '楼层显隐';
            throw new Error(`第 ${start}–${start + group.length - 1} 层的${reason}已改变。还原后可继续，也可导出草稿并放弃旧进度。`);
        }
        groups.push({ text, visibility });
    }
    if (previous && previous.groups.length !== groups.length) throw new Error('原文范围已改变，旧进度仍保留。');
    return { book, groups };
}

function externalGenerationFields(resolvedRoute) {
    if (!resolvedRoute) return [];
    const { route, fields } = resolvedRoute;
    return [route.id, fields.chat_completion_source, fields.model, fields.custom_url, fields.reverse_proxy,
        fields.vertexai_region, fields.zai_endpoint, fields.siliconflow_endpoint, fields.minimax_endpoint,
        fields.custom_prompt_post_processing, fields.max_tokens, fields.temperature];
}

// v1 stored just one digest. Reproduce the original field order, including
// keepRecent and otherwise unused connection settings, for existing jobs only.
export function verifyLegacyJob(job, context, settings, { sourceDigest, snapshot, beforeRevision, operation,
    mode, prompt, keepRecent, compressTarget, capMode, capTokens, budgetMatches, resolvedRoute }) {
    const signature = jobDigest([sourceDigest, snapshot.map(item => item.is_system), beforeRevision, operation,
        mode, prompt, keepRecent, compressTarget, capMode, capTokens, settings.apiMode, settings.secondaryUrl,
        settings.secondaryModel, settings.instructionPosition, settings.instructionDepth, settings.instructionRole,
        settings.worldBookName, summaryConnectionSignature(context), ...externalGenerationFields(resolvedRoute)]);
    if (!budgetMatches || job.signature !== signature) {
        throw new Error('旧版进度与当前原文、世界书或运行设置不符。请还原当时的设置（含保留条数），或导出草稿并放弃旧进度。');
    }
}

// Keep display preferences and post-save hiding out of the generation key.
// Connection URLs and model settings are transient inputs to a digest only.
export function prepareSummaryJob(job, context, settings, { id, archiveId, inputs, sourceEnd, operation, mode,
    modeOverride, prompt, promptOverride, combineNewSegments, compressTarget, compressRounds, resolvedRoute, fromOriginals }) {
    const secondary = settings.apiMode === 'secondary';
    const generation = {
        // Persist the choice inside the signed generation data. Existing v2
        // tasks have no strategy and keep their original batching behavior.
        strategy: settings.summaryStrategy,
        template: jobDigest([operation, mode, settings.promptStyle, prompt, combineNewSegments, fromOriginals,
            settings.instructionPosition, settings.instructionDepth, settings.instructionRole]),
        connection: jobDigest([settings.apiMode, summaryConnectionSignature(context),
            secondary && settings.secondaryUrl, secondary && settings.secondaryModel,
            settings.geminiShieldInput, settings.geminiShieldOutput, ...externalGenerationFields(resolvedRoute)]),
        budget: jobDigest([settings.batchInputTokens, settings.batchBudgetMode, resolvedRoute?.maxInputTokens,
            secondary && settings.secondaryMaxTokens, compressTarget, compressRounds]),
    };
    if (job) {
        const changed = [
            ['template', '总结方式、模板或展开后的提示词'],
            ['connection', '模型、线路或生成参数'],
            ['budget', '输入预算、输出上限或压缩参数'],
        ].filter(([key]) => generation[key] !== job.generation[key]).map(([, label]) => label);
        if (changed.length) throw new Error(`${changed.join('，以及')}已改变。还原后可继续，也可导出草稿并放弃旧进度。`);
        return job;
    }
    const prepared = { version: 2, id, archiveId, inputs, generation, sourceEnd,
        operation, mode, promptStyle: settings.promptStyle, modeOverride, promptOverride, compressTarget, compressRounds,
        fromOriginals, steps: [], result: null };
    prepared.signature = summaryJobDigest(prepared);
    return prepared;
}

export function createSummaryJobStore(storage = () => globalThis.localStorage) {
    const key = id => JOB_STORAGE_PREFIX + encodeURIComponent(id);
    return {
        read(id) {
            const raw = storage().getItem(key(id));
            if (raw === null) return null;
            const job = JSON.parse(raw);
            if (![1, 2].includes(job?.version) || job.archiveId !== id || typeof job.id !== 'string'
                || typeof job.signature !== 'string' || !Number.isInteger(job.sourceEnd) || job.sourceEnd < -1
                || !['summary', 'compact', 'compress', 'rebuild'].includes(job.operation)
                || ![null, 'incremental', 'merged'].includes(job.modeOverride)
                || !Array.isArray(job.steps) || job.steps.some(step => typeof step?.key !== 'string' || typeof step?.text !== 'string')
                || (job.result !== null && typeof job.result !== 'string')
                || (job.version === 2 && (!Array.isArray(job.inputs?.groups)
                    || typeof job.inputs?.book !== 'string' || !job.generation
                    || job.signature !== summaryJobDigest(job)
                    || !['incremental', 'merged'].includes(job.mode) || typeof job.promptStyle !== 'string'
                    || typeof job.hideAfter !== 'boolean'))) throw new Error('总结进度无法读取，请放弃此进度后重试。');
            return job;
        },
        hasPending() {
            const target = storage();
            for (let i = 0; i < target.length; i++) {
                if (target.key(i)?.startsWith(JOB_STORAGE_PREFIX)) return true;
            }
            return false;
        },
        write(job) { storage().setItem(key(job.archiveId), JSON.stringify(job)); },
        remove(id) {
            const target = storage();
            target.removeItem(key(id));
            if (target.getItem(key(id)) !== null) throw new Error('浏览器仍保留这次总结的进度。');
        },
    };
}

// Keep real floor labels; a single oversized message is split without discarding
// text, preferably at a paragraph boundary. Never modify the host chat to batch.
async function splitBalancedSources(sources, fits, check = () => {}) {
    const chunks = [];
    const visit = async group => {
        check();
        if (!group.length) return;
        const full = group.map(source => `【${source.label}】\n${source.text}`).join('\n\n');
        if (await fits(full)) { chunks.push(full); return; }
        if (group.length > 1) {
            // Split groups by text size, avoiding one tokenizer request per
            // floor in a chat with thousands of short messages.
            const target = full.length / 2;
            let size = 0, end = 0;
            while (end < group.length - 1 && size < target) {
                size += group[end].text.length + group[end].label.length + 5;
                end++;
            }
            await visit(group.slice(0, end));
            await visit(group.slice(end));
            return;
        }
        const source = group[0];
        let remaining = source.text;
        let part = 1;
        while (remaining) {
            check();
            const header = `【${source.label}${part > 1 ? ` · 续 ${part}` : ''}】\n`;
            if (await fits(header + remaining)) { chunks.push(header + remaining); break; }
            check();
            let low = 0, high = remaining.length;
            while (low < high) {
                check();
                const mid = Math.ceil((low + high) / 2);
                if (await fits(header + remaining.slice(0, mid))) low = mid;
                else high = mid - 1;
            }
            if (!low) throw new Error('总结模板已占满可用输入空间，请缩短模板或增大上下文。');
            let end = low;
            const paragraph = remaining.lastIndexOf('\n', low - 1);
            if (paragraph > low / 2) end = paragraph + 1;
            // Do not bisect a UTF-16 surrogate pair.
            if (end < remaining.length && /[\uD800-\uDBFF]/.test(remaining[end - 1])) end--;
            if (!end) throw new Error('可用输入空间不足以容纳原文，请增大上下文。');
            chunks.push(header + remaining.slice(0, end));
            remaining = remaining.slice(end);
            part++;
        }
    };
    await visit(sources.filter(source => source.text.trim()));
    return chunks;
}

// Start at the previous batch size. Uniform inputs usually need just two
// checks, while exponential growth and bisection handle a change in density.
async function fittingPrefix(length, guess, candidate, fits, check) {
    let low = 0, high = length + 1;
    let probe = Math.min(guess, length);
    while (low + 1 < high) {
        check();
        if (await fits(candidate(probe))) low = probe;
        else high = probe;
        if (low === guess && high === length + 1) probe = low + 1;
        else if (high === length + 1) probe = Math.min(length, low * 2);
        else probe = Math.floor((low + high) / 2);
    }
    return low;
}

// Fill each request with consecutive whole floors, including during merge rounds.
export async function splitSummarySources(sources, fits, check = () => {}) {
    const floors = sources.filter(source => source.text.trim());
    const blocks = floors.map(source => `【${source.label}】\n${source.text}`);
    const chunks = [];
    let width = 1;
    for (let start = 0; start < blocks.length;) {
        const remaining = blocks.length - start;
        const batch = size => blocks.slice(start, start + size).join('\n\n');
        const size = await fittingPrefix(remaining, width, batch, fits, check);
        if (size) {
            chunks.push(batch(size));
            start += size;
            width = size;
            continue;
        }
        const { label, text } = floors[start];
        let offset = 0, guess = 4096;
        for (let part = 1; offset < text.length; part++) {
            const header = `【${label}${part > 1 ? ` · 续 ${part}` : ''}】\n`;
            const fragment = length => header + text.slice(offset, offset + length);
            let length = await fittingPrefix(text.length - offset, guess, fragment, fits, check);
            if (offset + length === text.length) {
                // Pack the final fragment together with subsequent whole floors.
                blocks[start] = fragment(length);
                break;
            }
            guess = Math.max(1, length);
            if (/[\uD800-\uDBFF]/.test(text.charAt(offset + length - 1))) {
                length--;
                if (length > 0 && !await fits(fragment(length))) length = 0;
            }
            if (length <= 0) throw new Error('总结模板或单个字符已超出可用输入空间，请增大上下文。');
            const tail = Math.floor(length * 0.9);
            const newline = text.slice(offset + tail, offset + length).lastIndexOf('\n');
            if (newline >= 0 && await fits(fragment(tail + newline + 1))) length = tail + newline + 1;
            chunks.push(fragment(length));
            offset += length;
        }
        width = 1;
    }
    return chunks;
}

// Cache only complete, validated responses. Partial streams stay in the existing
// draft store. Retrying save or a later segment never regenerates earlier steps.
export async function generateSummaryJob({ job, sources, background = '', merge, combineNewSegments = false, promptFor, count,
    budget, nativeBudget = budget, nativePrompt = null, generate, nativeGenerate, save, check = () => {}, progress = () => {} }) {
    if (job.result) return job.result;
    const counts = new Map();
    const countPrompt = async prompt => {
        check();
        const key = job.generation?.strategy === 'single' ? job.signature : textDigest(prompt);
        const tokens = counts.has(key) ? counts.get(key) : await count(prompt);
        counts.set(key, tokens);
        check();
        if (!Number.isFinite(tokens) || tokens < 0) throw new Error('无法计算总结输入长度，请检查 tokenizer。');
        return tokens;
    };
    const fitsPrompt = async (prompt, limit) => await countPrompt(prompt) <= limit;
    const fits = (text, merging = false) => fitsPrompt(promptFor(text, merging), budget);
    const complete = async (prompt, label, native = false) => {
        check();
        const key = textDigest(`${native ? 'native' : 'source'}\n${prompt}`);
        const saved = job.steps.find(step => step.key === key);
        if (saved) return saved.text;
        progress(label);
        const text = String(await (native ? nativeGenerate() : generate(prompt))).trim();
        check();
        if (!text) throw new Error('模型没有返回完整总结，已保留此前进度。');
        job.steps.push({ key, text });
        save(job);
        return text;
    };
    // Keep single requests outside both fallback paths, including a rejection
    // of the host's final assembled prompt just before fetch.
    if (job.generation?.strategy === 'single') {
        const tokens = await countPrompt(nativePrompt);
        if (tokens > nativeBudget) throw SummaryInputOverflow.single(tokens, nativeBudget);
        job.result = await complete(job.signature, '生成总结', true);
        save(job);
        return job.result;
    }
    // Avoid tokenizer calls on small ordinary summaries. UTF-8 byte length is
    // bounded by three bytes per UTF-16 code unit (including surrogate pairs).
    let useNative = false;
    if (nativeGenerate && nativePrompt !== null) {
        // Dedicated source requests already know the exact prompt, including
        // any checkpoint or compression instructions.
        useNative = nativePrompt.length * 3 <= nativeBudget || await fitsPrompt(nativePrompt, nativeBudget);
    } else if (nativeGenerate) {
        const all = sources.map(source => `【${source.label}】\n${source.text}`).join('\n\n');
        useNative = (all.length + background.length + promptFor('').length) * 3 <= nativeBudget
            || await fitsPrompt(promptFor(background + '\n\n' + all), nativeBudget);
    }
    if (useNative) {
        try {
            job.result = await complete(job.signature, '生成总结', true);
        } catch (error) {
            if (!(error instanceof SummaryInputOverflow) || nativePrompt !== null) throw error;
            // Host presets and world info were larger than the source estimate.
            // No request left the client. Switch once to the normal source path.
            check();
            useNative = false;
        }
    }
    if (!useNative) {
        // Jobs saved before packed batching must reproduce their original
        // prompts so completed source and merge steps can still be reused.
        if (!job.segmented) {
            job.segmented = true;
            job.batching = 'packed';
            save(job);
        }
        const split = job.batching === 'packed' ? splitSummarySources : splitBalancedSources;
        const chunks = await split(sources, fits, check);
        if (job.total !== chunks.length) {
            job.total = chunks.length;
            save(job);
        }
        let results = [];
        for (const [index, chunk] of chunks.entries()) {
            results.push(await complete(promptFor(chunk), `第 ${index + 1}/${chunks.length} 段`));
        }
        if (merge && background.trim()) results.unshift(background);
        if (!results.length) throw new Error('没有可用于分段总结的原文。');
        if (merge || (combineNewSegments && results.length > 1)) {
            // Reduce in bounded groups; never put an unbounded collection back
            // into one request. Refuse non-converging model output, retaining it.
            for (let round = 0; results.length > 1 || !await fits(results[0], true); round++) {
                if (round >= 6) throw new Error('分段结果仍过长，请精简总结模板后重新开始；已完成正文保留。');
                const label = merge ? '已有总结' : '本轮笔记';
                const groups = await split(results.map((text, index) => ({ label: `${label} ${index + 1}`, text })), text => fits(text, true), check);
                const next = [];
                for (const [index, group] of groups.entries()) {
                    next.push(await complete(promptFor(group, true), `合并结果 ${index + 1}/${groups.length}`));
                }
                results = next;
            }
        }
        job.result = results.join('\n\n');
    }
    check();
    save(job);
    return job.result;
}
