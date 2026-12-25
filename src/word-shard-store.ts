import {App, TFile, TFolder, parseYaml, stringifyYaml} from 'obsidian';
import {getValidFilename} from './utils/sync';
import {getMarkdownFilesRecursively} from './utils/vault-files';
import {
	isShardPath, parseShard, serializeShard, shardLetter, shardLink, SHARD_FOLDER, SHARD_MARKER, SHARD_MAX_BYTES, SHARD_MAX_WORDS, wordKey,
	type ShardWord,
} from './word-shard-format';

interface Shard {
	path: string;
	file: TFile | null;
	before: string;
	words: ShardWord[];
	dirty: boolean;
	edits: ShardEdit[];
}

export interface ShardEdit {
	path: string;
	word: string;
	preferredShardPath?: string;
	aliases?: string[];
	update: (previous: string | undefined) => string | undefined;
}

const encoder = new TextEncoder();
const queues = new WeakMap<App, Promise<unknown>>();

export function withWordStorage<T>(app: App, operation: () => Promise<T>): Promise<T> {
	const result = (queues.get(app) ?? Promise.resolve()).catch(() => undefined).then(operation);
	queues.set(app, result);
	return result;
}

const knownShards = new WeakSet<TFile>();

export function isShardFile(app: App, file: TFile): boolean {
	const marker: unknown = app.metadataCache.getFileCache(file)?.frontmatter?.['lexibridge-shard'];
	return isShardPath(file.path) || knownShards.has(file) || marker === 3 || marker === 2 || marker === 1;
}

export function isShardContent(markdown: string): boolean {
	const header = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(markdown)?.[1];
	return Boolean(header && SHARD_MARKER.test(header));
}

async function findShardFiles(app: App, root: TFolder): Promise<TFile[]> {
	const files: TFile[] = [];
	for (const file of getMarkdownFilesRecursively(root)) {
		const candidate = file.path.slice(0, file.path.lastIndexOf('/')) === root.path;
		if (isShardFile(app, file) || (candidate && /^(?:[a-z]|other)(?:-\d+)?\.md$/i.test(file.name)
			&& isShardContent(await app.vault.cachedRead(file)))) {
			knownShards.add(file);
			files.push(file);
		}
	}
	return files;
}

export function readWordProperties(markdown: string): Record<string, unknown> {
	const yaml = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(markdown)?.[1];
	const value: unknown = yaml ? parseYaml(yaml) : undefined;
	return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

export function atomicDefinition(markdown: string, aliases?: string[]): string {
	const frontmatter = /^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/.exec(markdown)?.[0] ?? '';
	const properties = readWordProperties(markdown);
	const oldAliases: unknown = properties.aliases;
	const sameAliases = aliases === undefined || (typeof oldAliases === 'string' && aliases.length === 1 && aliases[0] === oldAliases) || JSON.stringify(aliases) === JSON.stringify(oldAliases ?? []);
	if (sameAliases) {
		if (properties['def-type'] === 'atomic') return markdown;
		if (frontmatter && properties['def-type'] === undefined) {
			return markdown.replace(/^(---)(\r?\n)/, '$1$2def-type: atomic$2');
		}
	}
	const yaml: unknown = stringifyYaml({...properties, 'def-type': 'atomic', ...(!sameAliases ? {aliases} : {})});
	if (typeof yaml !== 'string') throw new Error('无法生成单词笔记属性');
	return `---\n${yaml.trimEnd()}\n---\n${markdown.slice(frontmatter.length)}`;
}

export function shardWord(filename: string, word: string, markdown: string): ShardWord {
	const aliases = readWordProperties(markdown).aliases;
	return {filename, word, markdown, aliases: typeof aliases === 'string' && aliases.trim() ? [aliases] : Array.isArray(aliases) ? aliases.filter((item): item is string => typeof item === 'string') : []};
}

export function readShard(markdown: string): ShardWord[] {
	return parseShard(markdown, word => `${getValidFilename(word)}.md`);
}

export async function ensureWordFolder(app: App, path: string): Promise<void> {
	const existing = app.vault.getAbstractFileByPath(path);
	if (!existing) await app.vault.createFolder(path);
	else if (!(existing instanceof TFolder)) throw new Error(`词库文件夹路径已被占用：${path}`);
}

export async function scanShardWords(app: App, rootPath: string): Promise<Array<{file: TFile; entry: ShardWord; path: string}>> {
	const root = app.vault.getAbstractFileByPath(rootPath);
	if (!(root instanceof TFolder)) return [];
	const records = [];
	const paths = new Set<string>();
	for (const file of await findShardFiles(app, root)) {
		for (const entry of readShard(await app.vault.cachedRead(file))) {
			const path = originalWordPath(file.path, entry);
			const key = path.toLowerCase();
			if (paths.has(key)) throw new Error(`多个分片包含同一词条来源：${path}`);
			paths.add(key);
			records.push({file, entry, path});
		}
	}
	return records;
}

export function originalWordPath(shardPath: string, entry: ShardWord): string {
	const legacy = shardPath.lastIndexOf('/' + SHARD_FOLDER + '/');
	const root = legacy >= 0 ? shardPath.slice(0, legacy) : shardPath.slice(0, shardPath.lastIndexOf('/'));
	return [root, entry.folder, entry.filename].filter(Boolean).join('/');
}

export class WordShardStore {
	constructor(private app: App, private root: string, private excludedPaths = new Set<string>()) {}

	edit(edits: ShardEdit[], onCommit?: (edit: ShardEdit) => void): Promise<Map<ShardEdit, string>> {
		return withWordStorage(this.app, () => this.apply(edits, onCommit));
	}

	/** Call under withWordStorage when coordinating migration with regular writes. */
	async apply(edits: ShardEdit[], onCommit?: (edit: ShardEdit) => void, verify = false): Promise<Map<ShardEdit, string>> {
		const directory = this.root;
		const reserved = new Set(edits.map(edit => edit.path.toLowerCase()));
		const shards = await this.load();
		const links = new Map<ShardEdit, string>();
		for (const edit of edits) {
			const split = edit.path.lastIndexOf('/');
			const filename = edit.path.slice(split + 1);
			const folder = edit.path.slice(directory.length + 1, split + 1).replace(/\/$/, '');
			const key = wordKey(edit.word);
			const matches = (shard: Shard, entry: ShardWord) => wordKey(entry.word) === key
				&& originalWordPath(shard.path, entry).toLowerCase() === edit.path.toLowerCase();
			const containing = shards.filter(shard => shard.words.some(entry => matches(shard, entry)));
			if (containing.length > 1) throw new Error('多个分片含有同一词条来源：' + edit.path);
			const previous = containing[0]?.words.find(entry => matches(containing[0]!, entry));
			const markdown = edit.update(previous?.markdown);
			if (previous && markdown === undefined) {
				const shard = containing[0]!;
				shard.words.splice(shard.words.indexOf(previous), 1);
				shard.dirty = true;
				shard.edits.push(edit);
			}
			if (markdown === undefined) continue;
			const entry = {
				...shardWord(previous?.filename ?? filename, previous?.word ?? edit.word, markdown),
				folder: containing[0] && isShardPath(containing[0].path) ? previous?.folder : folder,
			};
			if (edit.aliases) entry.aliases = edit.aliases;
			const preferred = shards.find(item => item.path === edit.preferredShardPath
				&& !item.words.some(existing => wordKey(existing.word) === key));
			const shard = containing[0] ?? preferred ?? this.allocate(shards, directory, entry, reserved);
			shard.edits.push(edit);
			if (previous) {
				if (previous.markdown !== markdown) {
					const savedAliases = new Set(shardWord(previous.filename, previous.word, previous.markdown).aliases);
					const aliases = [...new Set([...previous.aliases, ...entry.aliases.filter(alias => !savedAliases.has(alias))])];
					const updated = {...entry, aliases};
					shard.words[shard.words.indexOf(previous)] = updated;
					shard.dirty = true;
				}
			} else {
				shard.words.push(entry);
				shard.dirty = true;
			}
			links.set(edit, shardLink(shard.path, entry.word));
		}
		const dirty = shards.filter(shard => shard.edits.length);
		if (!dirty.length) return links;
		await ensureWordFolder(this.app, directory);
		for (const shard of dirty) {
			const next = serializeShard(shard.words);
			if (verify) {
				const restored = readShard(next);
				if (restored.length !== shard.words.length || shard.words.some((entry, index) => {
					const copy = restored[index];
					return !copy || copy.word !== entry.word || copy.markdown !== entry.markdown
						|| originalWordPath(shard.path, copy) !== originalWordPath(shard.path, entry)
						|| JSON.stringify([...copy.aliases].sort()) !== JSON.stringify([...entry.aliases].sort());
				})) throw new Error('分片内容无法完整还原：' + shard.path);
			}
			if (!shard.dirty && !verify) {
				for (const edit of shard.edits) onCommit?.(edit);
				continue;
			}
			if (!shard.file) {
				knownShards.add(await this.app.vault.create(shard.path, next));
			} else if (shard.dirty && next !== shard.before) {
				await this.app.vault.process(shard.file, current => {
					if (current !== shard.before) throw new Error(`同步或其他编辑修改了 ${shard.path}，请重新执行`);
					return next;
				});
			}
			if (verify) {
				const target = this.app.vault.getAbstractFileByPath(shard.path);
				if (!(target instanceof TFile) || await this.app.vault.read(target) !== (shard.dirty ? next : shard.before)) {
					throw new Error('分片回读失败，已保留源文件：' + shard.path);
				}
			}
			for (const edit of shard.edits) onCommit?.(edit);
		}
		return links;
	}

	private async load(): Promise<Shard[]> {
		const folder = this.app.vault.getAbstractFileByPath(this.root);
		if (!(folder instanceof TFolder)) return [];
		return Promise.all((await findShardFiles(this.app, folder)).filter(file => !this.excludedPaths.has(file.path)).map(async file => {
			const before = await this.app.vault.read(file);
			return {path: file.path, file, before, words: readShard(before), dirty: false, edits: []};
		}));
	}

	private allocate(shards: Shard[], directory: string, word: ShardWord, reserved: Set<string>): Shard {
		const letter = shardLetter(word.word);
		let latest = 0;
		let current: Shard | undefined;
		for (const shard of shards) {
			if (shard.path.slice(0, shard.path.lastIndexOf('/')) !== directory) continue;
			const filename = shard.path.slice(directory.length + 1);
			const match = new RegExp(`^${letter}(?:-(\\d+))?\\.md$`).exec(filename);
			const number = match ? Number(match[1] ?? '1') : 0;
			if (number > latest) {
				latest = number;
				current = shard;
			}
		}
		if (current && !current.words.some(entry => wordKey(entry.word) === wordKey(word.word)) && current.words.length < SHARD_MAX_WORDS
			&& encoder.encode(serializeShard([...current.words, word])).length <= SHARD_MAX_BYTES) return current;
		let number = latest + 1;
		let filename = number === 1 ? letter + '.md' : letter + '-' + number + '.md';
		while (this.app.vault.getAbstractFileByPath(directory + '/' + filename) || reserved.has((directory + '/' + filename).toLowerCase())) {
			filename = letter + '-' + ++number + '.md';
		}
		const shard = {path: `${directory}/${filename}`, file: null, before: '', words: [], dirty: false, edits: []};
		shards.push(shard);
		return shard;
	}
}
