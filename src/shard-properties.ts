import {parseYaml, stringifyYaml} from 'obsidian';
import type {ShardWord} from './word-shard-format';

interface Source {
	prefix: string;
	folder?: string;
	filename?: string;
	aliases?: string[];
}

const token = '{{lexibridge-word}}';

export function sourceOf(entry: ShardWord, prefix: string): Source {
	if (prefix.includes(token)) throw new Error('原始属性含有保留占位符：' + entry.word);
	const template = prefix.replace(/^(word: |# )([^\r\n]+)$/gm, (line: string, label: string, value: string) =>
		value === entry.word ? label + token : line);
	const aliases = entry.aliases.filter(alias => /[,|\r\n*]/.test(alias));
	return {
		prefix: template,
		...(entry.folder !== undefined ? {folder: entry.folder} : {}),
		...(entry.filename !== entry.word + '.md' ? {filename: entry.filename} : {}),
		...(aliases.length ? {aliases} : {}),
	};
}

function commonValue(values: string[]): string | undefined {
	const counts = new Map<string, number>();
	for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
	return [...counts].sort((a, b) => b[1] - a[1])[0]?.[0];
}

export function renderProperties(entries: Array<{word: string; source: Source}>): string {
	const prefix = commonValue(entries.map(item => item.source.prefix)) ?? '';
	const folder = commonValue(entries.map(item => item.source.folder ?? '')) ?? '';
	const overrides: Record<string, Partial<Source>> = Object.create(null) as Record<string, Partial<Source>>;
	for (const {word, source} of entries) {
		const changes: Partial<Source> = {...source};
		if (source.prefix === prefix) delete changes.prefix;
		if ((source.folder ?? '') === folder) delete changes.folder;
		else changes.folder = source.folder ?? '';
		if (Object.keys(changes).length) overrides[word] = changes;
	}
	const data = {prefix, ...(folder ? {folder} : {}), ...(Object.keys(overrides).length ? {entries: overrides} : {})};
	const yaml: unknown = stringifyYaml({'lexibridge-source': data});
	if (typeof yaml !== 'string') throw new Error('无法保存词库来源属性');
	return yaml.replace(/\n$/, '');
}

function record(value: unknown): Record<string, unknown> {
	if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('分片来源属性损坏');
	return value as Record<string, unknown>;
}

export function readProperties(header: string): (word: string) => Source {
	const raw: unknown = parseYaml(header.slice(4).replace(/^---\s*$/m, ''));
	const defaults = record(record(raw)['lexibridge-source']);
	const entries = record(defaults.entries ?? {});
	return word => {
		const override = Object.prototype.hasOwnProperty.call(entries, word) ? record(entries[word]) : {};
		const {prefix, folder, filename, aliases} = {...defaults, ...override};
		if (typeof prefix !== 'string' || (folder !== undefined && (typeof folder !== 'string'
			|| (folder && folder.split('/').some(part => !part || part === '.' || part === '..' || part.includes('\\')))))
			|| (filename !== undefined && (typeof filename !== 'string' || !/^[^/\\]+\.md$/i.test(filename)))
			|| (aliases !== undefined && (!Array.isArray(aliases) || aliases.some(alias => typeof alias !== 'string')))) {
			throw new Error('分片词条属性无效：' + word);
		}
		return {prefix: prefix.split(token).join(word), folder: folder || undefined, filename, aliases: aliases as string[] | undefined};
	};
}
