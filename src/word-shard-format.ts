import {readProperties, renderProperties, sourceOf} from './shard-properties';
export const SHARD_FOLDER = '_LexiBridge 分片';
const SHARD_HEADER = '---\ndef-type: consolidated\nlexibridge-shard: 3\n';
export const SHARD_MAX_WORDS = 200;
export const SHARD_MAX_BYTES = 256 * 1024;

export interface ShardWord {
	word: string;
	aliases: string[];
	filename: string;
	folder?: string;
	markdown: string;
}

const NOTE_START = /^(---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$))?([\r\n]*)/;
export const SHARD_MARKER = /^lexibridge-shard: [123][ \t]*\r?$/m;
const BODY_START = '<!-- lexibridge-definition -->\n';
const MARKER = /^<!-- lexibridge-word: (\S+) -->$/m;

export function isShardPath(path: string): boolean {
	return path.split('/').slice(0, -1).includes(SHARD_FOLDER);
}

export function wordKey(word: string): string {
	return word.normalize('NFC').trim().toLowerCase();
}

export function shardLetter(word: string): string {
	return /^[a-z]/.exec(wordKey(word))?.[0] ?? 'other';
}

export function shardLink(path: string, word: string): string {
	return `${path.replace(/\.md$/i, '')}#${word}`;
}

/** Keep literal dividers and end markers reversible, even inside code examples. */
function escapeBody(body: string, reverse = false): string {
	return reverse
		? body.replace(/^\\(?=\\*[ \t]*(?:---|___|%%END%%)[ \t]*\r?$)/gm, '')
		: body.replace(/^(?=\\*[ \t]*(?:---|___|%%END%%)[ \t]*\r?$)/gm, '\\');
}

function splitEntry(entry: ShardWord) {
	if (!entry.word || /[\r\n#|[\]^]/.test(entry.word)) {
		throw new Error(`词名无法用作 Markdown 小节：${entry.word}`);
	}
	const start = NOTE_START.exec(entry.markdown)?.[0] ?? '';
	let body = entry.markdown.slice(start.length);
	const title = /^# [^\r\n]+(?:\r?\n)+/.exec(body)?.[0] ?? '';
	if (title && wordKey(title.trim().slice(2)) === wordKey(entry.word)) body = body.slice(title.length);
	const prefix = start + (body.length !== entry.markdown.length - start.length ? title : '');
	const aliases = entry.aliases.filter(alias => !/[,|\r\n*]/.test(alias));
	const text = escapeBody(body);
	const aliasLine = aliases.length ? '*' + aliases.join(', ') + '*\n' : '';
	const visible = '# ' + entry.word + '\n' + aliasLine + '\n' + text + '\n';
	return {word: entry.word, source: sourceOf(entry, prefix), visible};
}

export function parseShard(markdown: string, filenameForWord: (word: string) => string): ShardWord[] {
	const header = NOTE_START.exec(markdown)?.[1] ?? '';
	if (!SHARD_MARKER.test(header)) throw new Error('无法识别词库分片或分片存在同步冲突');
	const sourceFor = /^lexibridge-shard: 3/m.test(header) ? readProperties(header.replace(/\r\n/g, '\n')) : null;
	const seen = new Set<string>();
	const content = markdown.slice(NOTE_START.exec(markdown)?.[0].length ?? 0);
	return content.split(/^[ \t]*(?:---|___)[ \t]*\r?\n/gm).filter(block => block.trim()).map((block, index, blocks) => {
		if (/^lexibridge-shard: [23]/m.test(header) && index < blocks.length - 1) block = block.replace(/\r?\n$/, '');
		const heading = /^# ([^\r\n]+)\r?\n/.exec(block.trimStart());
		if (!heading?.[1]) throw new Error('词库分片存在无法识别的文本，请检查同步冲突');
		const word = heading[1].trim();
		const key = wordKey(word);
		if (/^(?:<{7}|={7}|>{7})(?: |$)/m.test(block)) throw new Error(`词条含有冲突标记：${word}`);
		if (seen.has(key)) throw new Error(`分片中存在重复词条：${word}`);
		seen.add(key);
		let body = block.trimStart().slice(heading[0].length);
		const aliasLine = /^\*([^*\r\n]+)\*\r?\n/.exec(body);
		const aliases = aliasLine?.[1]?.split(/[,|]/).map(alias => alias.trim()).filter(Boolean) ?? [];
		if (aliasLine) body = body.slice(aliasLine[0].length);
		body = body.replace(/^\r?\n/, '');
		if (sourceFor) {
			const source = sourceFor(word);
			if (/[\r\n#|[\]^]/.test(word) || /[/\\]/.test(word) && !source.filename) throw new Error('无效词条标题：' + word);
			return {
				word, filename: source.filename ?? word + '.md', folder: source.folder,
				aliases: [...aliases, ...(source.aliases ?? [])],
				markdown: source.prefix + escapeBody(body.replace(/\n$/, ''), true),
			};
		}
		if (body.startsWith(BODY_START)) body = body.slice(BODY_START.length);
		const end = /^[ \t]*%%END%%[ \t]*\r?\n/m.exec(body);
		const trailing = end ? body.slice(end.index + end[0].length) : '';
		const leading = MARKER.exec(body);
		const leadingMarker = leading?.index === 0 ? leading : null;
		const marker = leadingMarker ?? MARKER.exec(trailing);
		if (!marker?.[1]) {
			if (body.includes('<!-- lexibridge-word:')) throw new Error(`词条迁移标记不完整：${word}`);
			return {word, aliases, filename: filenameForWord(word), markdown: `# ${word}\n\n${body.trimEnd()}\n`};
		}
		const metadata: unknown = JSON.parse(decodeURIComponent(marker[1]));
		if (!metadata || typeof metadata !== 'object' || !('filename' in metadata)
			|| typeof metadata.filename !== 'string' || !/^[^/\\]+\.md$/i.test(metadata.filename)
			|| !('prefix' in metadata) || typeof metadata.prefix !== 'string' || (!leadingMarker && !end)) {
			throw new Error(`词条迁移信息无效：${word}`);
		}
		const storedAliases: unknown = 'aliases' in metadata ? metadata.aliases : undefined;
		const extraAliases = Array.isArray(storedAliases)
			? storedAliases.filter((alias): alias is string => typeof alias === 'string' && /[,|\r\n*]/.test(alias))
			: [];
		const folder: unknown = 'folder' in metadata ? metadata.folder : undefined;
		if (folder !== undefined && (typeof folder !== 'string' || (folder !== ''
			&& folder.split('/').some(segment => !segment || segment === '.' || segment === '..' || segment.includes('\\'))))) {
			throw new Error('词条原始目录无效');
		}
		const text = escapeBody((leadingMarker
			? body.slice(leadingMarker[0].length).replace(/^\r?\n\r?\n/, '')
			: body.slice(0, end?.index)).replace(/\r?\n$/, ''), true);
		const personalNotes = leadingMarker ? '' : trailing.replace(MARKER, '').trim();
		return {
			word, aliases: [...aliases, ...extraAliases], filename: metadata.filename, folder,
			markdown: metadata.prefix + text + (personalNotes ? `\n\n${personalNotes}\n` : ''),
		};
	});
}

export function serializeShard(words: ShardWord[]): string {
	const entries = words.map(splitEntry);
	return SHARD_HEADER + renderProperties(entries) + '\n---\n\n' + entries.map(item => item.visible).join('\n---\n\n');
}
