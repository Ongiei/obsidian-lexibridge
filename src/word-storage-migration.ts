import {App, TFile, TFolder, parseLinktext} from 'obsidian';
import {getMarkdownFilesRecursively} from './utils/vault-files';
import {isShardPath, serializeShard, SHARD_FOLDER, shardLink, wordKey} from './word-shard-format';
import {isShardContent, isShardFile, atomicDefinition, ensureWordFolder, originalWordPath, readShard, readWordProperties, WordShardStore, type ShardEdit} from './word-shard-store';

export type WordStorageMode = 'individual' | 'sharded';
export type WordMigrationMode = WordStorageMode | 'relocate';

interface Snapshot {
	file: TFile;
	markdown: string;
}

interface Route {
	from: string;
	word: string;
	target: () => string;
}

export class WordStorageMigration {
	constructor(private app: App, private folder: string, private mode: WordMigrationMode) {}

	listSources(): TFile[] {
		const root = this.app.vault.getAbstractFileByPath(this.folder);
		return root instanceof TFolder ? getMarkdownFilesRecursively(root).filter(file =>
			(this.mode === 'relocate' ? this.needsUpgrade(file) : isShardFile(this.app, file) === (this.mode === 'individual'))
			&& this.app.metadataCache.getFileCache(file)?.frontmatter?.['def-type'] !== (this.mode === 'sharded' ? 'consolidated' : 'atomic')
		) : [];
	}

	private needsUpgrade(file: TFile): boolean {
		const version: unknown = this.app.metadataCache.getFileCache(file)?.frontmatter?.['lexibridge-shard'];
		return isShardPath(file.path) || version === 1 || version === 2;
	}

	private async upgradeInPlace(snapshots: Snapshot[]): Promise<number> {
		const plans = snapshots.map(({file, markdown}) => {
			const words = readShard(markdown);
			const next = serializeShard(words);
			const restored = readShard(next);
			for (const [index, word] of words.entries()) {
				const copy = restored[index];
				if (!copy || copy.word !== word.word || copy.markdown !== word.markdown
					|| originalWordPath(file.path, copy) !== originalWordPath(file.path, word)
					|| JSON.stringify(copy.aliases) !== JSON.stringify(word.aliases)) {
					throw new Error('分片转换校验失败：' + word.word);
				}
			}
			return {file, markdown, next, count: words.length};
		});
		let count = 0;
		for (const {file, markdown, next, count: size} of plans) {
			await this.app.vault.process(file, current => {
				if (current !== markdown) throw new Error('分片已被修改，请重试：' + file.path);
				return next;
			});
			count += size;
		}
		return count;
	}

	async migrate(files: TFile[]): Promise<number> {
		let snapshots: Snapshot[] = [];
		for (let offset = 0; offset < files.length; offset += 32) {
			snapshots.push(...await Promise.all(files.slice(offset, offset + 32).map(async file =>
				({file, markdown: await this.app.vault.read(file)}))));
		}
		let upgraded = 0;
		if (this.mode === 'relocate') {
			const flat = snapshots.filter(item => !isShardPath(item.file.path));
			upgraded = await this.upgradeInPlace(flat);
			snapshots = snapshots.filter(item => isShardPath(item.file.path));
			if (!snapshots.length) return upgraded;
		}
		const routes: Route[] = [];
		const edits: ShardEdit[] = [];
		const outputs = new Map<string, string>();
		let links = new Map<ShardEdit, string>();
		for (const {file, markdown} of snapshots) {
			if (this.mode === 'relocate') {
				for (const entry of readShard(markdown)) {
					const edit: ShardEdit = {path: originalWordPath(file.path, entry), word: entry.word, aliases: entry.aliases, update: existing => {
						if (existing !== undefined && existing !== entry.markdown) throw new Error('目标词条有不同内容：' + entry.word);
						return entry.markdown;
					}};
					edits.push(edit);
					routes.push({from: shardLink(file.path, entry.word), word: entry.word, target: () => links.get(edit) ?? ''});
				}
			} else if (this.mode === 'sharded') {
				if (isShardContent(markdown)) throw new Error('检测到未完成索引的分片，请稍后重试：' + file.path);
				const properties = readWordProperties(markdown);
				const word = typeof properties.word === 'string' ? properties.word.trim() : file.basename;
				const edit: ShardEdit = {path: file.path, word, update: existing => {
					if (existing !== undefined && existing !== markdown) throw new Error(`目标已经存在不同内容：${word}`);
					return markdown;
				}};
				edits.push(edit);
				routes.push({from: file.path, word, target: () => links.get(edit) ?? ''});
			} else {
				for (const entry of readShard(markdown)) {
					const path = originalWordPath(file.path, entry);
					const content = atomicDefinition(entry.markdown, entry.aliases);
					if (outputs.has(path.toLowerCase())) throw new Error(`多个词条使用了同一个目标文件：${path}`);
					outputs.set(path.toLowerCase(), path);
					routes.push({from: shardLink(file.path, entry.word), word: entry.word, target: () => path.replace(/\.md$/i, '')});
					const existing = this.app.vault.getAbstractFileByPath(path);
					if (existing && (!(existing instanceof TFile) || await this.app.vault.read(existing) !== content)) {
						throw new Error(`目标文件已有不同内容：${path}`);
					}
				}
			}
		}

		const rewrites = this.planLinks(routes, snapshots);
		if (this.mode !== 'individual') {
			const excluded = new Set(this.mode === 'relocate' ? snapshots.map(item => item.file.path) : []);
			links = await new WordShardStore(this.app, this.folder, excluded).apply(edits, undefined, true);
		} else {
			for (const {file, markdown} of snapshots) {
				for (const entry of readShard(markdown)) {
					const path = originalWordPath(file.path, entry);
					const expected = atomicDefinition(entry.markdown, entry.aliases);
					let target = this.app.vault.getAbstractFileByPath(path);
					if (!target) {
						await ensureWordFolder(this.app, path.slice(0, path.lastIndexOf('/')));
						target = await this.app.vault.create(path, expected);
					}
					if (!(target instanceof TFile) || await this.app.vault.read(target) !== expected) {
						throw new Error('单词笔记回读失败，已保留分片：' + path);
					}
				}
			}
		}

		for (const [file, changes] of rewrites) {
			await this.app.vault.process(file, current => {
				for (const change of [...changes].sort((first, second) => second.start - first.start)) {
					if (current.slice(change.start, change.end) !== change.original) throw new Error(`链接所在笔记已修改：${file.path}`);
					const target = change.route.target();
					const display = change.display;
					const replacement = change.original.startsWith('!')
						? `![[${target}]]`
						: `[[${target}|${display}]]`;
					current = current.slice(0, change.start) + replacement + current.slice(change.end);
				}
				return current;
			});
		}

		for (const {file, markdown} of snapshots) {
			if (await this.app.vault.read(file) !== markdown) throw new Error(`同步或编辑修改了迁移来源：${file.path}`);
		}
		const legacyFolders = new Set(snapshots.map(({file}) => file.parent).filter(folder => folder?.name === SHARD_FOLDER));
		for (const {file} of snapshots) await this.app.fileManager.trashFile(file);
		for (const folder of legacyFolders) {
			if (folder?.children.length === 0) await this.app.fileManager.trashFile(folder);
		}
		return upgraded + routes.length;
	}

	private planLinks(routes: Route[], snapshots: Snapshot[]) {
		const sources = new Set(snapshots.map(item => item.file.path));
		const routeMap = new Map(routes.map(route => [wordKey(route.from), route]));
		const changes = new Map<TFile, Array<{
			start: number; end: number; original: string; display: string; route: Route;
		}>>();
		for (const file of this.app.vault.getMarkdownFiles()) {
			const cache = this.app.metadataCache.getFileCache(file);
			for (const link of [...(cache?.links ?? []), ...(cache?.embeds ?? [])]) {
				const {path, subpath} = parseLinktext(link.link);
				const resolved = path ? this.app.metadataCache.getFirstLinkpathDest(path, file.path) : file;
				if (sources.has(file.path) && (path.startsWith('./') || path.startsWith('../')
					|| (path && !/^(?:!?\[\[|[a-z][a-z0-9+.-]*:)/i.test(link.original) && resolved))) {
					throw new Error(`请先处理 ${file.path} 中的相对链接 ${link.original}`);
				}
				if (!resolved || !sources.has(resolved.path)) continue;
				const route = this.mode === 'sharded'
					? routeMap.get(wordKey(resolved.path))
					: routeMap.get(wordKey(resolved.path.replace(/\.md$/i, '') + subpath));
				if (!route || (this.mode === 'sharded' && subpath && wordKey(subpath) !== wordKey(`#${route.word}`))
					|| sources.has(file.path) || (link.original.startsWith('!') && subpath === '')) {
					throw new Error(`请先处理 ${file.path} 中的链接 ${link.original}，当前格式不能安全地迁移此引用`);
				}
				const list = changes.get(file) ?? [];
				list.push({
					start: link.position.start.offset, end: link.position.end.offset, original: link.original,
					display: (link.displayText || route.word).replace(/[|\]\r\n]/g, ''), route,
				});
				changes.set(file, list);
			}
			for (const link of cache?.frontmatterLinks ?? []) {
				const {path} = parseLinktext(link.link);
				const resolved = this.app.metadataCache.getFirstLinkpathDest(path, file.path);
				if (resolved && sources.has(resolved.path)) throw new Error(`请先处理 ${file.path} 的属性链接 ${link.original}`);
			}
		}
		return changes;
	}
}
