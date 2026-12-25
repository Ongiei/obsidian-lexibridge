import {wordKey} from './word-shard-format';
import {isShardFile, scanShardWords, withWordStorage, WordShardStore, type ShardEdit} from './word-shard-store';
import { App, TFile, TFolder } from 'obsidian';
import { LexiBridgeSettings } from './settings';
import { DictEntry } from './types';
import { getLemma } from './lemmatizer';
import { MarkdownGenerator } from './utils/markdown-generator';
import { BatchUpdateModal, BatchUpdateStats, GenerationPreviewModal, ProgressNoticeWidget } from './modal';
import {getBatchFileStatus, getBatchWritePreview, getCandidateFilenames, parseFrontmatter} from './utils/batch-update';
import {getMarkdownFilesRecursively} from './utils/vault-files';
import {DictionaryProviderId, DictionaryService} from './dictionary-provider';

export interface BatchUpdateResult {
	total: number;
	updated: number;
	skipped: number;
	failed: number;
}

export class BatchUpdateService {
	private app: App;
	private settings: LexiBridgeSettings;
	private isRunning: boolean = false;
	private shouldStop: boolean = false;
	private progressNotice: ProgressNoticeWidget | null = null;

	constructor(app: App, settings: LexiBridgeSettings, private dictionaryService: DictionaryService) {
		this.app = app;
		this.settings = settings;
	}

	stop(): void {
		this.shouldStop = true;
	}

	isInProgress(): boolean {
		return this.isRunning;
	}

	async batchUpdateWithModal(): Promise<BatchUpdateResult> {
		if (this.isRunning) {
			return { total: 0, updated: 0, skipped: 0, failed: 0 };
		}

		this.isRunning = true;
		this.shouldStop = false;

		let stats: BatchUpdateStats;
		try {
			stats = await this.scanFiles();
		} catch (error) {
			this.isRunning = false;
			throw error;
		}

		return new Promise((resolve) => {
			const modal = new BatchUpdateModal(
				this.app,
				stats,
				getBatchWritePreview(this.settings),
				() => {
					void this.executeBatchUpdate(stats.pending, resolve).catch((error: unknown) => {
						this.isRunning = false;
						console.error('[LexiBridge] 批量更新失败', error);
						resolve({total: stats.total, updated: 0, skipped: 0, failed: stats.pending});
					});
				},
				() => {
					this.isRunning = false;
					resolve({ total: stats.total, updated: 0, skipped: 0, failed: 0 });
				}
			);
			modal.open();
		});
	}

	private async scanFiles(): Promise<BatchUpdateStats> {
		const folderPath = this.settings.folderPath;
		const folder = this.app.vault.getAbstractFileByPath(folderPath);

		const stats: BatchUpdateStats = { total: 0, updated: 0, pending: 0 };

		if (!(folder instanceof TFolder)) {
			console.debug(`[LexiBridge] Folder not found: ${folderPath}`);
			return stats;
		}

		for (const child of getMarkdownFilesRecursively(folder)) {
			if (isShardFile(this.app, child)) continue;
				try {
					const content = await this.app.vault.read(child);
					const fm = parseFrontmatter(content);

					stats.total++;

					const status = getBatchFileStatus(content, fm);
					if (status === 'updated') {
						stats.updated++;
					} else if (status === 'pending') {
						stats.pending++;
					}
				} catch (readErr) {
					console.warn(`[LexiBridge] Could not read ${child.path}:`, readErr);
				}
		}

		for (const {entry} of await scanShardWords(this.app, folderPath)) {
			stats.total++;
			const status = getBatchFileStatus(entry.markdown, parseFrontmatter(entry.markdown));
			if (status === 'updated') stats.updated++;
			else if (status === 'pending') stats.pending++;
		}
		return stats;
	}

	private async executeBatchUpdate(
		totalPending: number,
		onComplete: (result: BatchUpdateResult) => void
	): Promise<void> {
		const filesNeedingUpdate = await this.findFilesNeedingUpdate();
		const shardRecords = (await scanShardWords(this.app, this.settings.folderPath)).filter(({entry}) =>
			getBatchFileStatus(entry.markdown, parseFrontmatter(entry.markdown)) === 'pending');
		const total = filesNeedingUpdate.length + shardRecords.length;
		const result: BatchUpdateResult = { total, updated: 0, skipped: 0, failed: 0 };

		this.progressNotice = new ProgressNoticeWidget(
			'update',
			total,
			() => {
				this.shouldStop = true;
			}
		);

		try {
			let current = 0;
			for (const file of filesNeedingUpdate) {
				if (this.shouldStop || this.progressNotice?.isAbortedByUser()) {
					this.progressNotice?.setAborted(result.updated);
					console.debug(`[LexiBridge] Aborted. Updated: ${result.updated}`);
					this.isRunning = false;
					this.progressNotice = null;
					onComplete(result);
					return;
				}

				current++;
				const cache = this.app.metadataCache.getFileCache(file);
				const word = (cache?.frontmatter?.word as string | undefined) || file.basename;
				this.progressNotice?.update(current, total, word);

				try {
					const didUpdate = await this.updateFileSafely(file, false, 'ecdict', true);
					if (didUpdate) {
						result.updated++;
						console.debug(`[LexiBridge] Updated "${word}" (${current}/${totalPending})`);
					} else {
						result.skipped++;
					}
				} catch (err) {
					const errMsg = err instanceof Error ? err.message : String(err);
					console.error(`[LexiBridge] Failed "${word}":`, errMsg);
					result.failed++;
				}

			}

			const edits: ShardEdit[] = [];
			for (const record of shardRecords) {
				if (this.shouldStop || this.progressNotice?.isAbortedByUser()) break;
				const word = record.entry.word;
				this.progressNotice?.update(++current, total, word);
				try {
					const generated = await this.generateUpdate(word, 'ecdict', false);
					if (generated === null) result.skipped++;
					else edits.push(this.createShardEdit(record, generated));
				} catch (error) {
					console.error(`[LexiBridge] Failed "${word}":`, error);
					result.failed++;
				}
			}
			if (edits.length) {
				try {
					await new WordShardStore(this.app, this.settings.folderPath).edit(edits);
					result.updated += edits.length;
				} catch (error) {
					console.error('[LexiBridge] 批量写入分片失败', error);
					result.failed += edits.length;
				}
			}
			if (this.shouldStop || this.progressNotice?.isAbortedByUser()) {
				this.progressNotice?.setAborted(result.updated);
				onComplete(result);
				return;
			}

			this.progressNotice?.setComplete({ uploaded: result.updated, downloaded: 0, deletedFromCloud: 0, trashedLocally: 0, failed: result.failed, skipped: result.skipped });
			console.debug(`[LexiBridge] Complete. Updated: ${result.updated}, Failed: ${result.failed}`);
		} catch (error) {
			const errMsg = error instanceof Error ? error.message : String(error);
			console.error('[LexiBridge] Fatal error:', errMsg);
			this.progressNotice?.setComplete({ uploaded: result.updated, downloaded: 0, deletedFromCloud: 0, trashedLocally: 0, failed: result.failed, skipped: result.skipped });
		} finally {
			this.isRunning = false;
			this.progressNotice = null;
		}

		onComplete(result);
	}

	async batchUpdate(): Promise<BatchUpdateResult> {
		return this.batchUpdateWithModal();
	}

	private async updateFileSafely(
		file: TFile,
		showPreview: boolean = true,
		source: DictionaryProviderId = 'ecdict',
		skipIfAlreadyUpdated: boolean = false
	): Promise<boolean> {
		const cache = this.app.metadataCache.getFileCache(file);
		const fm = cache?.frontmatter;

		const word = (fm?.word as string | undefined) || file.basename;

		const content = await this.app.vault.read(file);
		const parsedFm = parseFrontmatter(content);

		if (skipIfAlreadyUpdated && getBatchFileStatus(content, parsedFm) === 'updated') {
			return false;
		}

		const generated = await this.generateUpdate(word, source, showPreview);
		if (generated === null) return false;
		await withWordStorage(this.app, () => this.app.vault.process(file, currentContent =>
			MarkdownGenerator.mergeWithExisting(currentContent, generated, this.settings.protectedHeadings)));
		return true;
	}

	private async generateUpdate(word: string, source: DictionaryProviderId, showPreview: boolean): Promise<string | null> {
		const lemma = getLemma(word.toLowerCase().trim());
		const lookup = source === 'ecdict'
			? await this.dictionaryService.lookupLocal(lemma)
			: await this.dictionaryService.lookupOnline(lemma);
		if (!lookup || (showPreview && !await this.confirmGeneratedContent(word, lookup.entry, lookup.source))) return null;
		return MarkdownGenerator.generate(word, lookup.entry, {
			dictSource: lookup.source,
			frontmatterTemplate: this.settings.frontmatterTemplate,
			bodyTemplate: this.settings.bodyTemplate,
			includeExamProperties: this.settings.includeExamProperties,
			includePosProperties: this.settings.includePosProperties,
		});
	}

	private createShardEdit(record: Awaited<ReturnType<typeof scanShardWords>>[number], generated: string): ShardEdit {
		return {path: record.path, word: record.entry.word, update: current => {
			if (current === undefined) throw new Error(`词条已移除：${record.entry.word}`);
			return MarkdownGenerator.mergeWithExisting(current, generated, this.settings.protectedHeadings);
		}};
	}

	private async confirmGeneratedContent(word: string, entry: DictEntry, source: DictionaryProviderId): Promise<boolean> {
		if (!this.settings.previewBeforeWrite) {
			return true;
		}

		const preview = MarkdownGenerator.preview(word, entry, {
			dictSource: source,
			frontmatterTemplate: this.settings.frontmatterTemplate,
			bodyTemplate: this.settings.bodyTemplate,
			includeExamProperties: this.settings.includeExamProperties,
			includePosProperties: this.settings.includePosProperties,
		});

		return new Promise((resolve) => {
			new GenerationPreviewModal(
				this.app,
				preview,
				() => resolve(true),
				() => resolve(false)
			).open();
		});
	}

	private async findFilesNeedingUpdate(): Promise<TFile[]> {
		const folderPath = this.settings.folderPath;
		const folder = this.app.vault.getAbstractFileByPath(folderPath);

		if (!(folder instanceof TFolder)) {
			console.debug(`[LexiBridge] Folder not found: ${folderPath}`);
			return [];
		}

		const files: TFile[] = [];

		for (const child of getMarkdownFilesRecursively(folder)) {
			if (isShardFile(this.app, child)) continue;
				try {
					const content = await this.app.vault.read(child);
					const fm = parseFrontmatter(content);

					if (getBatchFileStatus(content, fm) === 'pending') {
						files.push(child);
					}
				} catch (readErr) {
					console.warn(`[LexiBridge] Could not read ${child.path}:`, readErr);
				}
		}

		return files;
	}

	async updateSingleWord(word: string, source: DictionaryProviderId = 'ecdict'): Promise<boolean> {
		try {
			const folderPath = this.settings.folderPath;
			
			let file: TFile | null = null;
			for (const filename of getCandidateFilenames(word)) {
				const filePath = `${folderPath}/${filename}`;
				const found = this.app.vault.getAbstractFileByPath(filePath);
				if (found instanceof TFile) {
					file = found;
					break;
				}
			}

			if (!file) {
				const folder = this.app.vault.getAbstractFileByPath(folderPath);
				if (folder instanceof TFolder) {
					for (const child of getMarkdownFilesRecursively(folder)) {
			if (isShardFile(this.app, child)) continue;
							const cache = this.app.metadataCache.getFileCache(child);
							const fmWord = cache?.frontmatter?.word as string | undefined;
							if (fmWord && fmWord.toLowerCase() === word.toLowerCase()) {
								file = child;
								break;
							}
					}
				}
			}

			if (!file) {
				const record = (await scanShardWords(this.app, folderPath)).find(item => wordKey(item.entry.word) === wordKey(word));
				if (!record) return false;
				const generated = await this.generateUpdate(record.entry.word, source, true);
				if (generated === null) return false;
				await new WordShardStore(this.app, this.settings.folderPath).edit([this.createShardEdit(record, generated)]);
				return true;
			}

			return await this.updateFileSafely(file, true, source);
		} catch (error) {
			const errMsg = error instanceof Error ? error.message : String(error);
			console.error(`[LexiBridge] Failed to update ${word}:`, errMsg);
			return false;
		}
	}

}
