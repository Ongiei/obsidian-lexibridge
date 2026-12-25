import {isShardPath, SHARD_FOLDER, shardLink, wordKey} from './word-shard-format';
import {isShardContent, isShardFile, atomicDefinition, readWordProperties, scanShardWords, WordShardStore, type ShardEdit} from './word-shard-store';
import {App, Notice, TAbstractFile, TFile, TFolder} from 'obsidian';
import {EudicCategory, EudicService, EudicWord} from './eudic';
import {LexiBridgeSettings} from './settings';
import {DictEntry} from './types';
import {MarkdownGenerator} from './utils/markdown-generator';
import {getMarkdownFilesRecursively} from './utils/vault-files';
import {
	diffSyncSets,
	getSyncAlignmentReasons,
	getSyncOperationDeletionSafetyError,
	getValidFilename,
	parseEudicExpDefinitions,
	RemoteWriteResultUnknownError,
	SyncAlignmentReason,
	SyncOperationType,
	withRemoteWriteTimeout,
	withTimeout,
} from './utils/sync';

const MANIFEST_KEY = 'syncManifest';
const HISTORY_KEY = 'syncHistory';
const API_TIMEOUT_MS = 30000;
const FILE_TIMEOUT_MS = 10000;
const MAX_CLOUD_PAGES_PER_CATEGORY = 51;
const CLOUD_UPLOAD_BATCH_SIZE = 100;
const CLOUD_DELETE_BATCH_SIZE = 100;
const HISTORY_LIMIT = 200;
const FILE_CACHE_LIMIT = 1000;
const FILE_CACHE_BATCH_SIZE = 25;

export interface SyncCategoryState {
	name: string;
	folderName: string;
	previousFolders?: string[];
	syncedWords: string[];
}

export interface SyncManifest {
	version: 2;
	lastSyncTime: number;
	categories: Record<string, SyncCategoryState>;
	// Kept for readers migrating data written before 0.3.17.
	syncedWords?: string[];
	categoryIds?: string[];
}

export interface SyncOperation {
	type: SyncOperationType;
	categoryId: string;
	categoryName: string;
	folderName: string;
	word: string;
}

export interface SyncLocalPreparation {
	type: 'create_folder' | 'rename_folder' | 'move_file';
	sourcePath?: string;
	targetPath: string;
	categoryId?: string;
}

export type SyncDifferenceType = 'localAdded' | 'cloudAdded' | 'localDeleted' | 'cloudDeleted';
export type SyncAlignmentMode = 'preserve-both' | 'local-wins' | 'cloud-wins';

export interface SyncDifference {
	type: SyncDifferenceType;
	categoryId: string;
	categoryName: string;
	folderName: string;
	word: string;
	path: string;
}

export interface SyncDryRunResult {
	localAdded: string[];
	cloudAdded: string[];
	localDeleted: string[];
	cloudDeleted: string[];
	errors: string[];
	manifestMissing: boolean;
	resetManifest?: boolean;
	operations?: SyncOperation[];
	differences?: SyncDifference[];
	alignmentReasons?: SyncAlignmentReason[];
	lastSyncTime?: number;
	requiresAlignment?: boolean;
	localPreparations?: SyncLocalPreparation[];
	manifestNeedsRefresh?: boolean;
}

export interface SyncResult {
	success: boolean;
	aborted: boolean;
	stats: {
		uploaded: number;
		downloaded: number;
		deletedFromCloud: number;
		trashedLocally: number;
		failed: number;
	};
	errors: string[];
}

export interface SyncHistoryEntry {
	id: string;
	timestamp: number;
	type: 'local-add' | 'local-delete' | 'cloud-add' | 'cloud-delete' | 'restore';
	word: string;
	path: string;
	categoryId?: string;
	content?: string;
	sharded?: boolean;
	shardPath?: string;
	undone?: boolean;
}

interface CloudWordData {
	exp: string;
	categories: string[];
	originalWord: string;
}

interface CategoryContext {
	id: string;
	name: string;
	folderName: string;
	cloudWords: Map<string, EudicWord>;
	localFiles: Map<string, TFile>;
	manifestWords: Set<string>;
}

const ALIGNMENT_OPERATION_TYPES: Record<SyncAlignmentMode, Record<SyncDifferenceType, SyncOperationType>> = {
	'preserve-both': {
		localAdded: 'upload',
		cloudAdded: 'download',
		localDeleted: 'download',
		cloudDeleted: 'upload',
	},
	'local-wins': {
		localAdded: 'upload',
		cloudAdded: 'delete_cloud',
		localDeleted: 'delete_cloud',
		cloudDeleted: 'upload',
	},
	'cloud-wins': {
		localAdded: 'trash_local',
		cloudAdded: 'download',
		localDeleted: 'download',
		cloudDeleted: 'trash_local',
	},
};

export function buildSyncOperationsForAlignment(
	differences: SyncDifference[],
	mode: SyncAlignmentMode
): SyncOperation[] {
	const operationTypes = ALIGNMENT_OPERATION_TYPES[mode];
	return differences.map(difference => ({
		type: operationTypes[difference.type],
		categoryId: difference.categoryId,
		categoryName: difference.categoryName,
		folderName: difference.folderName,
		word: difference.word,
	}));
}

export class SyncService {
	private isSyncing = false;
	private internalMutation = false;
	private categoryIdToName = new Map<string, string>();
	private categoryContexts = new Map<string, CategoryContext>();
	private cloudWordsWithCategories = new Map<string, CloudWordData>();
	private shardRecords = new Map<string, Map<string, Awaited<ReturnType<typeof scanShardWords>>[number]>>();
	private fileContentCache = new Map<string, string>();
	private dataWriteQueue: Promise<void> = Promise.resolve();
	private pendingDeleteEntryIds: string[] = [];
	private deleteNoticeTimer: number | null = null;

	constructor(
		private app: App,
		private settings: LexiBridgeSettings,
		private eudicService: EudicService,
		private loadData: () => Promise<unknown>,
		private saveData: (data: unknown) => Promise<void>,
		private apiTimeoutMs: number = API_TIMEOUT_MS
	) {
		void this.primeFileContentCache();
	}

	isSyncInProgress(): boolean {
		return this.isSyncing;
	}

	private getSyncCategoryIds(): string[] {
		return [...new Set(this.settings.syncCategoryIds.length > 0
			? this.settings.syncCategoryIds
			: [this.settings.defaultUploadCategoryId || '0'])].sort();
	}

	private async readData(): Promise<Record<string, unknown>> {
		const loaded = await this.loadData();
		return loaded && typeof loaded === 'object' ? loaded as Record<string, unknown> : {};
	}

	private async loadManifest(): Promise<SyncManifest | null> {
		const data = await this.readData();
		const raw = data[MANIFEST_KEY];
		if (!raw || typeof raw !== 'object') return null;
		const candidate = raw as Partial<SyncManifest>;
		if (candidate.version === 2 && candidate.categories && typeof candidate.categories === 'object') {
			const categories: Record<string, SyncCategoryState> = {};
			for (const [id, value] of Object.entries(candidate.categories)) {
				if (!value || typeof value !== 'object') continue;
				const state = value as Partial<SyncCategoryState>;
				if (typeof state.name !== 'string' || typeof state.folderName !== 'string') continue;
				categories[id] = {
					name: state.name,
					folderName: state.folderName,
					...(Array.isArray(state.previousFolders) ? {previousFolders: state.previousFolders.filter(folder => typeof folder === 'string')} : {}),
					syncedWords: normalizeWords(state.syncedWords),
				};
			}
			return {version: 2, lastSyncTime: candidate.lastSyncTime || 0, categories};
		}
		return null;
	}

	private previousShardFolders(state: SyncCategoryState | undefined, current: string): string[] {
		if (!state) return [];
		return [...new Set([state.folderName, ...(state.previousFolders ?? [])])].filter(name => name !== current);
	}

	private async writeManifest(manifest: SyncManifest): Promise<void> {
		await this.enqueueDataWrite(async () => {
			const data = await this.readData();
			await this.saveData({...data, [MANIFEST_KEY]: manifest});
		});
	}

	private async saveContextsAsManifest(base?: SyncManifest | null): Promise<void> {
		const categories: Record<string, SyncCategoryState> = {...(base?.categories || {})};
		for (const context of this.categoryContexts.values()) {
			const previous = this.previousShardFolders(categories[context.id], context.folderName);
			categories[context.id] = {
				...(previous.length ? {previousFolders: previous} : {}),
				name: context.name,
				folderName: context.folderName,
				syncedWords: [...context.manifestWords].sort(),
			};
		}
		await this.writeManifest({version: 2, lastSyncTime: Date.now(), categories});
	}

	private async loadSelectedCategories(): Promise<EudicCategory[]> {
		const selected = new Set(this.getSyncCategoryIds());
		const categories = await withTimeout(
			this.eudicService.getCategories('en'),
			this.apiTimeoutMs,
			'getCategories'
		);
		this.categoryIdToName = new Map(categories.map(category => [category.id, category.name]));
		const matched = categories.filter(category => selected.has(category.id));
		if (matched.length !== selected.size || new Set(matched.map(category => category.id)).size !== selected.size) {
			throw new Error('欧路未完整返回已选生词本，请重新加载并检查选择');
		}
		return matched;
	}

	private rootWordCategory(lists: unknown, categories: EudicCategory[]): string | undefined {
		const names = (Array.isArray(lists) ? lists : [lists]).filter((name): name is string => typeof name === 'string' && Boolean(name.trim()));
		if (!names.length) return this.settings.defaultUploadCategoryId || categories[0]?.id;
		for (const name of names) {
			const match = categories.find(category => category.name === name);
			if (match) return match.id;
		}
		return undefined;
	}

	private allocateFolderNames(categories: EudicCategory[]): Map<string, string> {
		const result = new Map<string, string>();
		const used = new Set<string>();
		for (const category of categories) {
			const base = getValidFolderName(category.name) || `生词本-${category.id}`;
			let name = base;
			let suffix = 2;
			while (used.has(name.toLowerCase())) name = `${base} (${suffix++})`;
			used.add(name.toLowerCase());
			result.set(category.id, name);
		}
		return result;
	}

	private planCategoryFolders(
		categories: EudicCategory[],
		manifest: SyncManifest | null
	): {
		folderNames: Map<string, string>;
		scanPaths: Map<string, string>;
		preparations: SyncLocalPreparation[];
		rootFiles: Map<string, Map<string, TFile>>;
	} {
		const allocated = this.allocateFolderNames(categories);
		const scanPaths = new Map<string, string>();
		const preparations: SyncLocalPreparation[] = [];
		const rootFiles = new Map<string, Map<string, TFile>>();
		if (!this.app.vault.getAbstractFileByPath(this.settings.folderPath)) {
			preparations.push({type: 'create_folder', targetPath: this.settings.folderPath});
		}
		for (const category of categories) {
			const desiredName = allocated.get(category.id)!;
			const previous = manifest?.categories[category.id];
			const previousPath = previous ? `${this.settings.folderPath}/${previous.folderName}` : '';
			const desiredPath = `${this.settings.folderPath}/${desiredName}`;
			if (desiredName === SHARD_FOLDER) throw new Error('欧路生词本名称与词库分片目录重名');
			let scanPath = desiredPath;
			if (previousPath && previousPath !== desiredPath) {
				const oldFolder = this.app.vault.getAbstractFileByPath(previousPath);
				if (oldFolder instanceof TFolder && !this.app.vault.getAbstractFileByPath(desiredPath)) {
					preparations.push({
						type: 'rename_folder',
						sourcePath: previousPath,
						targetPath: desiredPath,
						categoryId: category.id,
					});
					scanPath = previousPath;
				}
			}
			if (!this.app.vault.getAbstractFileByPath(desiredPath)
				&& !preparations.some(item => item.type === 'rename_folder' && item.targetPath === desiredPath)) {
				preparations.push({type: 'create_folder', targetPath: desiredPath, categoryId: category.id});
			}
			scanPaths.set(category.id, scanPath);
		}
		const root = this.app.vault.getAbstractFileByPath(this.settings.folderPath);
		if (root instanceof TFolder) {
			const fallback = this.settings.defaultUploadCategoryId || categories[0]?.id;
			if (fallback) {
				for (const child of [...root.children]) {
					if (!(child instanceof TFile) || child.extension !== 'md' || isShardFile(this.app, child)) continue;
					const frontmatter = toRecord(this.app.metadataCache.getFileCache(child)?.frontmatter);
					const lists = frontmatter?.eudic_lists;
					const categoryId = this.rootWordCategory(lists, categories);
					if (!categoryId) continue;
					const folderName = allocated.get(categoryId);
					if (!folderName) continue;
					const targetPath = `${this.settings.folderPath}/${folderName}/${child.name}`;
					if (!this.app.vault.getAbstractFileByPath(targetPath)) {
						preparations.push({
							type: 'move_file',
							sourcePath: child.path,
							targetPath,
							categoryId,
						});
						const categoryFiles = rootFiles.get(categoryId) ?? new Map<string, TFile>();
						categoryFiles.set(this.getLocalWord(child), child);
						rootFiles.set(categoryId, categoryFiles);
					}
				}
			}
		}
		return {folderNames: allocated, scanPaths, preparations, rootFiles};
	}

	private async fetchCategoryWords(category: EudicCategory): Promise<Map<string, EudicWord>> {
		const words = new Map<string, EudicWord>();
		let previousSignature = '';
		for (let page = 0; page < MAX_CLOUD_PAGES_PER_CATEGORY; page += 1) {
			const batch = await withTimeout(
				this.eudicService.getWords(category.id, 'en', page, 100),
				this.apiTimeoutMs,
				`getWords ${category.name} page ${page}`
			);
			if (batch.length === 0) return words;
			const signature = batch.map(item => wordKey(item.word || '')).join('\u0000');
			if (page > 0 && signature === previousSignature) throw new Error(`生词本“${category.name}”返回了重复分页`);
			previousSignature = signature;
			for (const item of batch) {
				const word = item.word?.trim();
				if (word) words.set(wordKey(word), {...item, word});
			}
			if (batch.length < 100) return words;
		}
		throw new Error(`生词本“${category.name}”分页超过安全上限`);
	}

	private scanLocalFolderPath(folderPath: string): Map<string, TFile> {
		const files = new Map<string, TFile>();
		const folder = this.app.vault.getAbstractFileByPath(folderPath);
		if (!(folder instanceof TFolder)) return files;
		for (const child of getMarkdownFilesRecursively(folder)) {
			if (isShardFile(this.app, child)) continue;
			const frontmatter = toRecord(this.app.metadataCache.getFileCache(child)?.frontmatter);
			const tags = frontmatter?.tags;
			if (Array.isArray(tags) && (tags.includes('lexibridge/cloud-deleted') || tags.includes('eudicbridge/cloud-deleted'))) continue;
			const word = this.getLocalWord(child);
			if (word) files.set(word, child);
		}
		return files;
	}

	private getLocalWord(file: TFile): string {
		const frontmatter = toRecord(this.app.metadataCache.getFileCache(file)?.frontmatter);
		return wordKey(typeof frontmatter?.word === 'string' ? frontmatter.word : file.basename);
	}

	async dryRun(): Promise<SyncDryRunResult> {
		const result: SyncDryRunResult = {
			localAdded: [], cloudAdded: [], localDeleted: [], cloudDeleted: [],
			errors: [], manifestMissing: false, resetManifest: false, operations: [],
			differences: [], alignmentReasons: [], lastSyncTime: 0, requiresAlignment: false,
			localPreparations: [], manifestNeedsRefresh: false,
		};
		try {
			const manifest = await this.loadManifest();
			result.lastSyncTime = manifest?.lastSyncTime || 0;
			const categories = await this.loadSelectedCategories();
			if (categories.length === 0) throw new Error('未找到设置中选择的欧路生词本，请重新加载生词本列表');
			result.manifestMissing = !manifest;
			result.resetManifest = !manifest;
			const records = await scanShardWords(this.app, this.settings.folderPath);
			const folderPlan = this.planCategoryFolders(categories, manifest);
			result.localPreparations = folderPlan.preparations;
			const cloudMaps = await Promise.all(categories.map(category => this.fetchCategoryWords(category)));
			this.categoryContexts.clear();
			this.cloudWordsWithCategories.clear();
			this.shardRecords.clear();

			for (let index = 0; index < categories.length; index += 1) {
				const category = categories[index]!;
				const folderName = folderPlan.folderNames.get(category.id)!;
				const cloudWords = cloudMaps[index]!;
				const localFiles = this.scanLocalFolderPath(folderPlan.scanPaths.get(category.id)!);
				for (const [word, file] of folderPlan.rootFiles.get(category.id) ?? []) {
					if (word) localFiles.set(word, file);
				}
				const scanPath = folderPlan.scanPaths.get(category.id)!;
				const previousFolders = this.previousShardFolders(manifest?.categories[category.id], folderName)
					.filter(name => ![...folderPlan.folderNames].some(([id, folder]) => id !== category.id && folder === name));
				const shardWords = new Map<string, typeof records[number]>();
				this.shardRecords.set(category.id, shardWords);
				for (const record of records) {
					const key = wordKey(record.entry.word);
					const parent = record.path.slice(0, record.path.lastIndexOf('/'));
					const properties = readWordProperties(record.entry.markdown);
					const lists: unknown = properties.eudic_lists;
					const preferred = this.rootWordCategory(lists, categories);
					if (!previousFolders.includes(parent.slice(this.settings.folderPath.length + 1)) && !record.path.startsWith(`${scanPath}/`)
						&& !(parent === this.settings.folderPath && preferred === category.id)) continue;
					const tags: unknown = properties.tags;
					if (Array.isArray(tags) && (tags.includes('lexibridge/cloud-deleted') || tags.includes('eudicbridge/cloud-deleted'))) continue;
					if (localFiles.has(key)) throw new Error(`词条“${record.entry.word}”存在多个来源，请完成词库迁移后再同步`);
					localFiles.set(key, record.file);
					shardWords.set(key, record);
				}
				const storedBaseline = manifest?.categories[category.id]?.syncedWords;
				const baseline = storedBaseline || [...localFiles.keys()].filter(word => cloudWords.has(word));
				const manifestWords = new Set(baseline);
				for (const word of localFiles.keys()) {
					if (cloudWords.has(word)) manifestWords.add(word);
				}
				for (const word of baseline) {
					if (!localFiles.has(word) && !cloudWords.has(word)) manifestWords.delete(word);
				}
				if (!storedBaseline || !areSameWords(manifestWords, storedBaseline)
					|| manifest?.categories[category.id]?.name !== category.name
					|| manifest?.categories[category.id]?.folderName !== folderName) {
					result.manifestNeedsRefresh = true;
				}
				const context: CategoryContext = {
					id: category.id, name: category.name, folderName, cloudWords, localFiles,
					manifestWords,
				};
				this.categoryContexts.set(category.id, context);
				for (const [word, item] of cloudWords) {
					const existing = this.cloudWordsWithCategories.get(word);
					if (existing) existing.categories.push(category.name);
					else this.cloudWordsWithCategories.set(word, {exp: item.exp || '', categories: [category.name], originalWord: item.word});
				}
				const diff = diffSyncSets(baseline, new Set(localFiles.keys()), new Set(cloudWords.keys()));
				for (const type of ['localAdded', 'cloudAdded', 'localDeleted', 'cloudDeleted'] as const) {
					result[type].push(...diff[type]);
				}
				const differences = this.createDifferences(context, diff);
				result.differences!.push(...differences);
				result.operations!.push(...buildSyncOperationsForAlignment(differences, 'preserve-both'));
			}
			result.alignmentReasons = getSyncAlignmentReasons(result, result.manifestMissing, result.lastSyncTime);
			result.requiresAlignment = result.alignmentReasons.length > 0
				|| result.localPreparations.length > 0
				|| Boolean(result.manifestNeedsRefresh);
		} catch (error) {
			result.errors.push(error instanceof Error ? error.message : String(error));
		}
		return result;
	}

	private makeOperation(type: SyncOperationType, context: CategoryContext, word: string): SyncOperation {
		return {type, categoryId: context.id, categoryName: context.name, folderName: context.folderName, word};
	}

	private createDifferences(context: CategoryContext, diff: {
		localAdded: string[];
		cloudAdded: string[];
		localDeleted: string[];
		cloudDeleted: string[];
	}): SyncDifference[] {
		const expectedPath = (word: string) => `${this.settings.folderPath}/${context.folderName}/${getValidFilename(word)}.md`;
		const makeDifference = (type: SyncDifferenceType, word: string): SyncDifference => ({
			type,
			categoryId: context.id,
			categoryName: context.name,
			folderName: context.folderName,
			word,
			path: this.shardRecords.get(context.id)?.get(word)
				? shardLink(context.localFiles.get(word)!.path, this.shardRecords.get(context.id)!.get(word)!.entry.word)
				: context.localFiles.get(word)?.path || expectedPath(word),
		});
		return [
			...diff.localAdded.map(word => makeDifference('localAdded', word)),
			...diff.cloudAdded.map(word => makeDifference('cloudAdded', word)),
			...diff.localDeleted.map(word => makeDifference('localDeleted', word)),
			...diff.cloudDeleted.map(word => makeDifference('cloudDeleted', word)),
		];
	}

	createAlignmentPlan(result: SyncDryRunResult, mode: SyncAlignmentMode): SyncDryRunResult {
		const operations = result.differences?.length
			? buildSyncOperationsForAlignment(result.differences, mode)
			: this.createLegacyOperations(result);
		const errors = [...result.errors];
		const safetyError = getSyncOperationDeletionSafetyError(
			operations,
			this.settings.syncDeletionProtection,
			this.settings.syncMaxDeletionCount
		);
		if (safetyError) errors.push(safetyError);
		return {...result, operations, errors};
	}

	async executeSync(
		dryRunResult: SyncDryRunResult,
		progressCallback?: (current: number, total: number, word: string) => void,
		abortSignal?: {aborted: boolean}
	): Promise<SyncResult> {
		const stats = {uploaded: 0, downloaded: 0, deletedFromCloud: 0, trashedLocally: 0, failed: 0};
		if (dryRunResult.errors.length > 0 || this.isSyncing) {
			return {success: false, aborted: false, stats, errors: dryRunResult.errors.length ? [...dryRunResult.errors] : ['同步正在进行中']};
		}
		this.isSyncing = true;
		const errors: string[] = [];
		const operations = dryRunResult.operations?.length
			? dryRunResult.operations
			: this.createLegacyOperations(dryRunResult);
		let current = 0;
		let successfulSinceCheckpoint = 0;
		let localPreparationsCompleted = false;
		let unresolvedRemoteResult = false;
		const pendingHistory: Array<Omit<SyncHistoryEntry, 'id' | 'timestamp'>> = [];
		const shardEdits: Array<{operation: SyncOperation; edit: ShardEdit; history?: Omit<SyncHistoryEntry, 'id' | 'timestamp'>}> = [];
		try {
			for (const preparation of dryRunResult.localPreparations ?? []) {
				if (abortSignal?.aborted) break;
				await this.executeLocalPreparation(preparation);
			}
			localPreparationsCompleted = !abortSignal?.aborted;
			remoteWrites: for (const type of ['delete_cloud', 'upload'] as const) {
				const batchSize = type === 'upload' ? CLOUD_UPLOAD_BATCH_SIZE : CLOUD_DELETE_BATCH_SIZE;
				const grouped = groupOperations(operations.filter(operation => operation.type === type));
				for (const group of grouped) {
					for (let offset = 0; offset < group.operations.length; offset += batchSize) {
						if (abortSignal?.aborted) break;
						const batch = group.operations.slice(offset, offset + batchSize);
						progressCallback?.(current + 1, operations.length, batch[0]?.word || '');
						try {
							const words = batch.map(operation => operation.word);
							if (type === 'upload') {
								await withRemoteWriteTimeout(
									this.eudicService.addWords(group.categoryId, words),
									this.apiTimeoutMs,
									`addWords ${group.categoryId}`
								);
							} else {
								await withRemoteWriteTimeout(
									this.eudicService.deleteWords(group.categoryId, words),
									this.apiTimeoutMs,
									`deleteWords ${group.categoryId}`
								);
							}
							for (const operation of batch) this.applySuccessfulOperation(operation);
							successfulSinceCheckpoint += batch.length;
							if (type === 'upload') stats.uploaded += batch.length;
							else stats.deletedFromCloud += batch.length;
							current += batch.length;
							progressCallback?.(current, operations.length, batch[batch.length - 1]?.word || '');
							if (successfulSinceCheckpoint >= 100) {
								await this.saveContextsAsManifest(await this.loadManifest());
								successfulSinceCheckpoint = 0;
							}
						} catch (error) {
							const reconciled = error instanceof RemoteWriteResultUnknownError
								? await this.reconcileUnknownRemoteBatch(type, batch)
								: false;
							if (reconciled) {
								for (const operation of batch) this.applySuccessfulOperation(operation);
								successfulSinceCheckpoint += batch.length;
								if (type === 'upload') stats.uploaded += batch.length;
								else stats.deletedFromCloud += batch.length;
							} else {
								stats.failed += batch.length;
								errors.push(`${type} ${batch[0]?.categoryName}: ${error instanceof Error ? error.message : String(error)}`);
								if (error instanceof RemoteWriteResultUnknownError) {
									unresolvedRemoteResult = true;
									current += batch.length;
									break remoteWrites;
								}
							}
							current += batch.length;
						}
					}
				}
			}

			for (const operation of unresolvedRemoteResult
				? []
				: operations.filter(item => item.type === 'download' || item.type === 'trash_local')) {
				if (abortSignal?.aborted) break;
				progressCallback?.(++current, operations.length, operation.word);
				try {
					const pending = this.planShardEdit(operation);
					if (pending) {
						shardEdits.push({operation, ...pending});
						continue;
					}
					if (operation.type === 'download') {
						await this.downloadWord(operation);
						stats.downloaded += 1;
					} else {
						pendingHistory.push(await this.trashLocalFile(operation));
						stats.trashedLocally += 1;
					}
					this.applySuccessfulOperation(operation);
					successfulSinceCheckpoint += 1;
					if (successfulSinceCheckpoint >= 100) {
						await this.saveContextsAsManifest(await this.loadManifest());
						successfulSinceCheckpoint = 0;
					}
				} catch (error) {
					stats.failed += 1;
					errors.push(`${operation.type} “${operation.word}”: ${error instanceof Error ? error.message : String(error)}`);
				}
			}
			if (shardEdits.length && !abortSignal?.aborted) {
				const pending = new Map(shardEdits.map(item => [item.edit, item]));
				try {
					await new WordShardStore(this.app, this.settings.folderPath).edit([...pending.keys()], edit => {
						const item = pending.get(edit);
						if (!item) return;
						pending.delete(edit);
						this.applySuccessfulOperation(item.operation);
						if (item.history) {
							pendingHistory.push(item.history);
							stats.trashedLocally++;
						} else stats.downloaded++;
					});
				} catch (error) {
					stats.failed += pending.size;
					errors.push(error instanceof Error ? error.message : String(error));
				}
			}
			if (pendingHistory.length > 0) await this.appendHistoryBatch(pendingHistory);
			if (localPreparationsCompleted) {
				await this.saveContextsAsManifest(await this.loadManifest());
			}
		} catch (error) {
			errors.push(error instanceof Error ? error.message : String(error));
		} finally {
			this.isSyncing = false;
		}
		return {success: !abortSignal?.aborted && errors.length === 0, aborted: abortSignal?.aborted || false, stats, errors};
	}

	private createLegacyOperations(result: SyncDryRunResult): SyncOperation[] {
		const categoryId = this.getSyncCategoryIds()[0] || '0';
		const categoryName = this.categoryIdToName.get(categoryId) || categoryId;
		const folderName = getValidFolderName(categoryName);
		return [
			...result.cloudAdded.map(word => ({type: 'download' as const, categoryId, categoryName, folderName, word})),
			...result.localAdded.map(word => ({type: 'upload' as const, categoryId, categoryName, folderName, word})),
			...result.localDeleted.map(word => ({type: 'download' as const, categoryId, categoryName, folderName, word})),
			...result.cloudDeleted.map(word => ({type: 'upload' as const, categoryId, categoryName, folderName, word})),
		];
	}

	private async executeLocalPreparation(preparation: SyncLocalPreparation): Promise<void> {
		if (preparation.type === 'create_folder') {
			await this.ensureFolder(preparation.targetPath);
			return;
		}
		const source = preparation.sourcePath
			? this.app.vault.getAbstractFileByPath(preparation.sourcePath)
			: null;
		if (!source || this.app.vault.getAbstractFileByPath(preparation.targetPath)) return;
		await this.withInternalMutation(() => this.app.fileManager.renameFile(source, preparation.targetPath));
	}

	private async reconcileUnknownRemoteBatch(
		type: 'delete_cloud' | 'upload',
		batch: SyncOperation[]
	): Promise<boolean> {
		const first = batch[0];
		if (!first) return false;
		try {
			const remoteWords = await this.fetchCategoryWords({
				id: first.categoryId,
				name: first.categoryName,
				language: 'en',
			});
			return batch.every(operation => type === 'upload'
				? remoteWords.has(operation.word.toLowerCase())
				: !remoteWords.has(operation.word.toLowerCase()));
		} catch {
			return false;
		}
	}

	private applySuccessfulOperation(operation: SyncOperation): void {
		const context = this.categoryContexts.get(operation.categoryId);
		if (!context) return;
		if (operation.type === 'upload') context.cloudWords.set(operation.word, {word: operation.word, exp: ''});
		else if (operation.type === 'delete_cloud') context.cloudWords.delete(operation.word);
		else if (operation.type === 'trash_local') context.localFiles.delete(operation.word);
		if (operation.type === 'download' || operation.type === 'upload') context.manifestWords.add(operation.word);
		else context.manifestWords.delete(operation.word);
	}

	private planShardEdit(operation: SyncOperation): {edit: ShardEdit; history?: Omit<SyncHistoryEntry, 'id' | 'timestamp'>} | null {
		const record = this.shardRecords.get(operation.categoryId)?.get(wordKey(operation.word));
		const categoryPath = `${this.settings.folderPath}/${operation.folderName}`;
		const relativePath = record?.path.slice(this.settings.folderPath.length + 1) ?? '';
		const categorySeparator = relativePath.indexOf('/');
		const recordPath = record && isShardPath(record.file.path) && categorySeparator >= 0
			? categoryPath + relativePath.slice(categorySeparator)
			: record?.path;
		if (operation.type === 'trash_local' && record && recordPath) {
			const content = record.entry.markdown;
			return {
				edit: {path: recordPath, word: record.entry.word, update: current => {
					if (current !== content) throw new Error(`词条已发生变化：${record.entry.word}`);
					return undefined;
				}},
				history: {type: 'cloud-delete', word: record.entry.word, path: recordPath, categoryId: operation.categoryId, content, sharded: true, shardPath: record.file.path},
			};
		}
		if (operation.type !== 'download') return null;
		const item = this.categoryContexts.get(operation.categoryId)?.cloudWords.get(operation.word);
		const word = item?.word || operation.word;
		const path = recordPath || `${categoryPath}/${getValidFilename(word)}.md`;
		if (!record && (this.settings.wordStorageMode !== 'sharded' || this.app.vault.getAbstractFileByPath(path))) return null;
		const content = this.generateMarkdown(word, item?.exp || '', [operation.categoryName]);
		return {edit: {path, word, update: current => current === undefined
			? content
			: MarkdownGenerator.mergeWithExisting(current, content, this.settings.protectedHeadings)}};
	}

	private async downloadWord(operation: SyncOperation): Promise<void> {
		const context = this.categoryContexts.get(operation.categoryId);
		const item = context?.cloudWords.get(operation.word);
		const originalWord = item?.word || operation.word;
		const path = `${this.settings.folderPath}/${operation.folderName}/${getValidFilename(originalWord)}.md`;
		const content = this.generateMarkdown(originalWord, item?.exp || '', [operation.categoryName]);
		const existing = this.app.vault.getAbstractFileByPath(path);
		if (existing instanceof TFile) {
			await this.withInternalMutation(() => this.app.vault.process(existing, current =>
				this.settings.readingProvider === 'note-definitions'
					? atomicDefinition(MarkdownGenerator.mergeWithExisting(current, content, this.settings.protectedHeadings))
					: MarkdownGenerator.mergeWithExisting(current, content, this.settings.protectedHeadings)));
			context?.localFiles.set(operation.word, existing);
			return;
		}
		await this.ensureFolder(`${this.settings.folderPath}/${operation.folderName}`);
		const created = await withTimeout(
			this.withInternalMutation(() => this.app.vault.create(path, this.settings.readingProvider === 'note-definitions' ? atomicDefinition(content) : content)),
			FILE_TIMEOUT_MS,
			`create ${operation.word}`
		);
		context?.localFiles.set(operation.word, created);
	}

	private async trashLocalFile(operation: SyncOperation): Promise<Omit<SyncHistoryEntry, 'id' | 'timestamp'>> {
		const context = this.categoryContexts.get(operation.categoryId);
		const file = context?.localFiles.get(operation.word)
			|| this.app.vault.getAbstractFileByPath(`${this.settings.folderPath}/${operation.folderName}/${getValidFilename(operation.word)}.md`);
		if (!(file instanceof TFile)) throw new Error('找不到本地词条');
		const content = await this.app.vault.read(file);
		await this.withInternalMutation(() => this.app.fileManager.trashFile(file));
		return {type: 'cloud-delete', word: operation.word, path: file.path, categoryId: operation.categoryId, content};
	}

	private generateMarkdown(word: string, exp: string, categories: string[]): string {
		const entry: DictEntry = {
			word, ph_uk: '', ph_us: '', audio_uk: '', audio_us: '',
			definitions: parseEudicExpDefinitions(exp), tags: categories, exchange: [],
		};
		const content = MarkdownGenerator.generate(word, entry, {
			dictSource: 'eudic',
			frontmatterTemplate: this.settings.frontmatterTemplate,
			bodyTemplate: this.settings.bodyTemplate,
			includeExamProperties: this.settings.includeExamProperties,
			includePosProperties: this.settings.includePosProperties,
			eudicLists: categories,
		});
		return content;
	}

	private async ensureFolder(path: string): Promise<void> {
		const existing = this.app.vault.getAbstractFileByPath(path);
		if (!existing) {
			await this.withInternalMutation(() => this.app.vault.createFolder(path));
		} else if (!(existing instanceof TFolder)) {
			throw new Error(`同步文件夹路径已被文件占用：${path}`);
		}
	}

	private async withInternalMutation<T>(operation: () => Promise<T>): Promise<T> {
		this.internalMutation = true;
		try {
			return await operation();
		} finally {
			this.internalMutation = false;
		}
	}

	async handleFileCreated(file: TFile): Promise<void> {
		if (this.internalMutation || this.isSyncing || isShardFile(this.app, file) || !this.isWordFile(file.path)) return;
		const content = await this.app.vault.read(file).catch(() => '');
		if (isShardContent(content)) return;
		this.fileContentCache.set(file.path, content);
		await this.appendHistory({type: 'local-add', word: file.basename, path: file.path});
	}

	async handleFileModified(file: TFile): Promise<void> {
		if (isShardFile(this.app, file) || !this.isWordFile(file.path)) return;
		const content = await this.app.vault.read(file).catch(() => '');
		if (content && !isShardContent(content)) this.fileContentCache.set(file.path, content);
	}

	async handleFileDeleted(file: TFile): Promise<void> {
		if (this.internalMutation || this.isSyncing || isShardFile(this.app, file) || !this.isWordFile(file.path)) return;
		const manifest = await this.loadManifest();
		const category = this.findCategoryForPath(file.path, manifest);
		const entry = await this.appendHistory({
			type: 'local-delete', word: file.basename, path: file.path,
			categoryId: category?.id, content: this.fileContentCache.get(file.path),
		});
		this.fileContentCache.delete(file.path);
		this.pendingDeleteEntryIds.push(entry.id);
		if (this.deleteNoticeTimer !== null) window.clearTimeout(this.deleteNoticeTimer);
		this.deleteNoticeTimer = window.setTimeout(() => this.showDeleteNotice(), 350);
	}

	private showDeleteNotice(): void {
		this.deleteNoticeTimer = null;
		const ids = this.pendingDeleteEntryIds.splice(0);
		if (ids.length === 0) return;
		const notice = new Notice('', 12000);
		notice.messageEl.empty();
		notice.messageEl.createSpan({text: `已记录 ${ids.length} 个本地单词文件删除。自动同步不会删除云端数据；下次手动同步会展示完整清单和对齐方式。`});
		const button = notice.messageEl.createEl('button', {text: '撤销'});
		button.addEventListener('click', () => {
			void (async () => {
				let restored = 0;
				for (const id of [...ids].reverse()) {
					if (await this.undoHistoryEntry(id)) restored += 1;
				}
				notice.hide();
				new Notice(restored > 0 ? `已恢复 ${restored} 个单词文件` : '无法恢复：没有可用的文件快照');
			})();
		});
	}

	async handleFileRenamed(file: TAbstractFile, oldPath: string): Promise<void> {
		if (this.internalMutation || this.isSyncing || !(file instanceof TFolder)) return;
		const root = this.settings.folderPath.replace(/\/$/, '');
		if (!oldPath.startsWith(`${root}/`) || oldPath.slice(root.length + 1).includes('/')) return;
		if (!file.path.startsWith(`${root}/`) || file.path.slice(root.length + 1).includes('/')) return;
		const manifest = await this.loadManifest();
		const oldName = oldPath.slice(root.length + 1);
		const state = Object.entries(manifest?.categories || {}).find(([, value]) => value.folderName === oldName);
		if (!state) return;
		const [categoryId] = state;
		const newName = file.name.trim();
		if (!newName) return;
		try {
			await withRemoteWriteTimeout(
				this.eudicService.renameCategory(categoryId, newName, 'en'),
				this.apiTimeoutMs,
				`renameCategory ${categoryId}`
			);
		} catch (error) {
			if (!(error instanceof RemoteWriteResultUnknownError)
				|| !await this.isRemoteCategoryName(categoryId, newName)) {
				const prefix = error instanceof RemoteWriteResultUnknownError
					? '欧路生词本重命名结果未知，请刷新生词本状态后再操作'
					: '欧路生词本重命名失败';
				new Notice(`${prefix}：${error instanceof Error ? error.message : String(error)}`);
				return;
			}
		}
		try {
			if (manifest) {
				const previous = manifest.categories[categoryId]!;
				manifest.categories[categoryId] = {...previous, name: newName, folderName: newName,
					previousFolders: this.previousShardFolders(previous, newName)};
				await this.writeManifest(manifest);
			}
			new Notice(`已将欧路生词本重命名为“${newName}”`);
		} catch (error) {
			new Notice(`欧路生词本已重命名，但本地同步记录更新失败：${error instanceof Error ? error.message : String(error)}`);
		}
	}

	private async isRemoteCategoryName(categoryId: string, expectedName: string): Promise<boolean> {
		try {
			const categories = await withTimeout(
				this.eudicService.getCategories('en'),
				this.apiTimeoutMs,
				`reconcileCategory ${categoryId}`
			);
			return categories.some(category => category.id === categoryId && category.name === expectedName);
		} catch {
			return false;
		}
	}

	async getHistory(): Promise<SyncHistoryEntry[]> {
		const data = await this.readData();
		return Array.isArray(data[HISTORY_KEY]) ? data[HISTORY_KEY] as SyncHistoryEntry[] : [];
	}

	async undoLastDeletion(): Promise<boolean> {
		const history = await this.getHistory();
		const entry = [...history].reverse().find(item =>
			(item.type === 'local-delete' || item.type === 'cloud-delete') && !item.undone);
		return entry ? this.undoHistoryEntry(entry.id) : false;
	}

	async undoDeletion(id: string): Promise<boolean> {
		return this.undoHistoryEntry(id);
	}

	private async undoHistoryEntry(id: string): Promise<boolean> {
		await this.dataWriteQueue.catch(() => undefined);
		const data = await this.readData();
		const history = Array.isArray(data[HISTORY_KEY]) ? data[HISTORY_KEY] as SyncHistoryEntry[] : [];
		const entry = history.find(item => item.id === id);
		if (!entry || entry.undone) return false;
		const content = typeof entry.content === 'string'
			? entry.content
			: await this.rebuildDeletedWord(entry);
		if (!content) return false;
		await this.ensureFolder(entry.path.split('/').slice(0, -1).join('/'));
		if (entry.sharded && this.settings.wordStorageMode === 'sharded') {
			await new WordShardStore(this.app, this.settings.folderPath).edit([{path: entry.path, word: entry.word, preferredShardPath: entry.shardPath, update: current => current ?? content}]);
		} else if (!this.app.vault.getAbstractFileByPath(entry.path)) {
			await this.withInternalMutation(() => this.app.vault.create(entry.path, content));
		}
		await this.enqueueDataWrite(async () => {
			const latestData = await this.readData();
			const latestHistory = Array.isArray(latestData[HISTORY_KEY]) ? latestData[HISTORY_KEY] as SyncHistoryEntry[] : [];
			const latestEntry = latestHistory.find(item => item.id === id);
			if (latestEntry) latestEntry.undone = true;
			latestHistory.push({id: createId(), timestamp: Date.now(), type: 'restore', word: entry.word, path: entry.path, categoryId: entry.categoryId});
			await this.saveData({...latestData, [HISTORY_KEY]: latestHistory.slice(-HISTORY_LIMIT)});
		});
		return true;
	}

	private async rebuildDeletedWord(entry: SyncHistoryEntry): Promise<string | null> {
		if (!entry.categoryId) return null;
		const manifest = await this.loadManifest();
		const state = manifest?.categories[entry.categoryId];
		if (!state) return null;
		const cloudWords = await this.fetchCategoryWords({id: entry.categoryId, name: state.name, language: 'en'});
		const cloudWord = cloudWords.get(entry.word.toLowerCase());
		return cloudWord ? this.generateMarkdown(cloudWord.word, cloudWord.exp || '', [state.name]) : null;
	}

	private async appendHistory(entry: Omit<SyncHistoryEntry, 'id' | 'timestamp'>): Promise<SyncHistoryEntry> {
		const complete = {id: createId(), timestamp: Date.now(), ...entry};
		await this.enqueueDataWrite(async () => {
			const data = await this.readData();
			const history = Array.isArray(data[HISTORY_KEY]) ? data[HISTORY_KEY] as SyncHistoryEntry[] : [];
			await this.saveData({...data, [HISTORY_KEY]: [...history, complete].slice(-HISTORY_LIMIT)});
		});
		return complete;
	}

	private async appendHistoryBatch(entries: Array<Omit<SyncHistoryEntry, 'id' | 'timestamp'>>): Promise<void> {
		if (entries.length === 0) return;
		await this.enqueueDataWrite(async () => {
			const data = await this.readData();
			const history = Array.isArray(data[HISTORY_KEY]) ? data[HISTORY_KEY] as SyncHistoryEntry[] : [];
			const timestamp = Date.now();
			const complete = entries.map((entry, index) => ({id: createId(), timestamp: timestamp + index, ...entry}));
			await this.saveData({...data, [HISTORY_KEY]: [...history, ...complete].slice(-HISTORY_LIMIT)});
		});
	}

	private async enqueueDataWrite(operation: () => Promise<void>): Promise<void> {
		const next = this.dataWriteQueue.catch(() => undefined).then(operation);
		this.dataWriteQueue = next;
		await next;
	}

	private async primeFileContentCache(): Promise<void> {
		const root = this.app.vault.getAbstractFileByPath(this.settings.folderPath);
		if (!(root instanceof TFolder)) return;
		const pending: TAbstractFile[] = [...root.children];
		const files: TFile[] = [];
		while (pending.length > 0) {
			const item = pending.pop();
			if (item instanceof TFolder) pending.push(...item.children);
			else if (item instanceof TFile && item.extension === 'md' && !isShardFile(this.app, item)) files.push(item);
		}
		files.sort((left, right) => right.stat.mtime - left.stat.mtime);
		const selected = files.slice(0, FILE_CACHE_LIMIT);
		for (let offset = 0; offset < selected.length; offset += FILE_CACHE_BATCH_SIZE) {
			const batch = selected.slice(offset, offset + FILE_CACHE_BATCH_SIZE);
			const contents = await Promise.all(batch.map(file => this.app.vault.read(file).catch(() => '')));
			batch.forEach((file, index) => {
				const content = contents[index];
				if (content && !isShardContent(content)) this.fileContentCache.set(file.path, content);
			});
			await new Promise<void>(resolve => window.setTimeout(resolve, 0));
		}
	}

	private findCategoryForPath(path: string, manifest: SyncManifest | null): {id: string; state: SyncCategoryState} | null {
		for (const [id, state] of Object.entries(manifest?.categories || {})) {
			if (path.startsWith(`${this.settings.folderPath}/${state.folderName}/`)) return {id, state};
		}
		return null;
	}

	private isWordFile(path: string): boolean {
		return !isShardPath(path) && path.endsWith('.md') && path.startsWith(`${this.settings.folderPath.replace(/\/$/, '')}/`);
	}
}

function normalizeWords(value: unknown): string[] {
	return Array.isArray(value)
		? [...new Set(value.filter((item): item is string => typeof item === 'string').map(item => item.trim().toLowerCase()).filter(Boolean))].sort()
		: [];
}

function toRecord(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === 'object' && !Array.isArray(value)
		? value as Record<string, unknown>
		: undefined;
}

function getValidFolderName(name: string): string {
	return name.trim().replace(/[\\/:*?"<>|]/g, '_').replace(/^\.+|\.+$/g, '').trim() || '未命名生词本';
}

function groupOperations(operations: SyncOperation[]): Array<{categoryId: string; operations: SyncOperation[]}> {
	const groups = new Map<string, SyncOperation[]>();
	for (const operation of operations) {
		const group = groups.get(operation.categoryId) || [];
		group.push(operation);
		groups.set(operation.categoryId, group);
	}
	return [...groups].map(([categoryId, items]) => ({categoryId, operations: items}));
}

function createId(): string {
	return window.crypto?.randomUUID?.() || `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

function areSameWords(words: Set<string>, values: string[]): boolean {
	if (words.size !== values.length) return false;
	return values.every(value => words.has(value));
}
