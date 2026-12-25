import {wordKey} from './word-shard-format';
import {atomicDefinition, isShardFile, scanShardWords, withWordStorage, WordShardStore} from './word-shard-store';
import {App, Editor, Notice, TFile, TFolder} from 'obsidian';
import {LexiBridgeSettings} from './settings';
import {DictEntry} from './types';
import {getLemma} from './lemmatizer';
import {resolveDictionaryWordName, sanitizeWord} from './utils/word';
import {GenerationPreviewModal} from './modal';
import {MarkdownGenerator} from './utils/markdown-generator';
import {DictionaryLookupResult, DictionaryProviderId, DictionaryService} from './dictionary-provider';

export class WordNoteService {
	constructor(
		private app: App,
		private getSettings: () => LexiBridgeSettings,
		private dictionaryService: DictionaryService
	) {}

	async findEntry(word: string, useLemmatizerFlag: boolean = true): Promise<(DictionaryLookupResult & { word: string }) | null> {
		const searchWord = sanitizeWord(word).toLowerCase();

		if (!searchWord) {
			return null;
		}

		const lookupWord = useLemmatizerFlag ? getLemma(searchWord) : searchWord;
		const result = await this.dictionaryService.lookup(lookupWord);

		if (!result) {
			return null;
		}

		return { ...result, word: resolveDictionaryWordName(word, result.entry.word) };
	}

	async findEntryFromSource(word: string, source: DictionaryProviderId): Promise<(DictionaryLookupResult & { word: string }) | null> {
		const lookupWord = sanitizeWord(word).toLowerCase();
		if (!lookupWord) return null;
		const result = source === 'ecdict'
			? await this.dictionaryService.lookupLocal(lookupWord)
			: await this.dictionaryService.lookupOnline(lookupWord);
		return result ? { ...result, word: resolveDictionaryWordName(word, result.entry.word) } : null;
	}

	async searchAndGenerateNote(searchWord: string, editor?: Editor): Promise<void> {
		let result: (DictionaryLookupResult & { word: string }) | null;
		try {
			result = await this.findEntry(searchWord, true);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			new Notice(`查询失败：${message}`);
			console.error('[LexiBridge] Dictionary lookup failed:', error);
			return;
		}

		if (!result) {
			new Notice(`词典中未找到单词 "${searchWord}"`);
			return;
		}

		const { entry, source } = result;
		const noteWord = resolveDictionaryWordName(searchWord, entry.word, {
			preserveTitleCase: editor ? !this.isSentenceInitial(editor) : false,
		});

		const target = await this.writeWordFile(noteWord, entry, searchWord, source);
		if (target && this.getSettings().readingProvider !== 'note-definitions') {
			this.replaceSelectedTextWithLink(editor, target);
		}
	}

	generateMarkdown(
		word: string,
		entry: DictEntry,
		originalWord?: string,
		source: DictionaryProviderId = 'ecdict'
	): string {
		const settings = this.getSettings();
		return MarkdownGenerator.generate(word, entry, {
			originalWord,
			dictSource: source,
			frontmatterTemplate: settings.frontmatterTemplate,
			bodyTemplate: settings.bodyTemplate,
			includeExamProperties: settings.includeExamProperties,
			includePosProperties: settings.includePosProperties,
		});
	}

	async createWordFile(
		word: string,
		entry: DictEntry,
		originalWord?: string,
		source: DictionaryProviderId = 'ecdict'
	): Promise<void> {
		const noteWord = resolveDictionaryWordName(word, entry.word);
		await this.writeWordFile(noteWord, entry, originalWord, source);
	}

	private async writeWordFile(
		word: string,
		entry: DictEntry,
		originalWord?: string,
		source: DictionaryProviderId = 'ecdict'
	): Promise<string | undefined> {
		const noteWord = sanitizeWord(word);
		if (!noteWord) {
			new Notice('无法创建空白单词文件。');
			return;
		}
		const settings = this.getSettings();
		const folderPath = settings.folderPath;
		const fileName = `${noteWord}.md`;
		const filePath = `${folderPath}/${fileName}`;

		try {
			if (!await this.confirmGeneratedContent(noteWord, entry, originalWord, source)) return;
			const target = await withWordStorage(this.app, async () => {
				const folder = this.app.vault.getAbstractFileByPath(folderPath);
				if (!folder) await this.app.vault.createFolder(folderPath);
				else if (!(folder instanceof TFolder)) throw new Error(`词库路径已被占用：${folderPath}`);
				const markdown = this.generateMarkdown(noteWord, entry, originalWord, source);
				const merge = (current: string | undefined): string => current === undefined
					? markdown
					: MarkdownGenerator.mergeWithExisting(current, markdown, settings.protectedHeadings);
				const existingFile = this.app.vault.getAbstractFileByPath(filePath);
				if (existingFile instanceof TFile && !isShardFile(this.app, existingFile)) {
					await this.app.vault.process(existingFile, current => {
						const content = merge(current);
						return settings.readingProvider === 'note-definitions' ? atomicDefinition(content) : content;
					});
					return noteWord;
				}
				if (existingFile && !(existingFile instanceof TFile)) throw new Error(`单词笔记路径已被占用：${filePath}`);
				const matches = (await scanShardWords(this.app, folderPath)).filter(record => wordKey(record.entry.word) === wordKey(noteWord));
				const previous = matches.find(record => record.path === filePath) ?? matches[0];
				if (settings.wordStorageMode === 'sharded' || previous) {
					const edit = {path: previous?.path ?? filePath, word: previous?.entry.word ?? noteWord, update: merge};
					return (await new WordShardStore(this.app, folderPath).apply([edit])).get(edit);
				}
				await this.app.vault.create(filePath, settings.readingProvider === 'note-definitions' ? atomicDefinition(markdown) : markdown);
				return noteWord;
			});
			if (target) {
				await this.app.workspace.openLinkText(target === noteWord ? filePath : target, '', true);
				new Notice(`已保存词条：${noteWord}`);
			}
			return target;
		} catch (error) {
			new Notice(`保存词条失败：${error instanceof Error ? error.message : fileName}`);
			console.error('Error creating word file:', error);
			return undefined;
		}
	}

	private isSentenceInitial(editor: Editor): boolean {
		const from = editor.getCursor('from');
		const prefix = editor.getLine(from.line).slice(0, from.ch);
		if (/^[\s>"'“‘([{]*(?:[-*+]\s+|\d+[.)]\s+|#{1,6}\s+)?$/.test(prefix)) return true;

		const before = editor.getRange({line: 0, ch: 0}, from).replace(/\s+$/, '');
		return !before || /[.!?。！？]["'”’)}\]]*$/.test(before);
	}

	private async confirmGeneratedContent(
		word: string,
		entry: DictEntry,
		originalWord: string | undefined,
		source: DictionaryProviderId
	): Promise<boolean> {
		const settings = this.getSettings();
		if (!settings.previewBeforeWrite) {
			return true;
		}

		const preview = MarkdownGenerator.preview(word, entry, {
			originalWord,
			dictSource: source,
			frontmatterTemplate: settings.frontmatterTemplate,
			bodyTemplate: settings.bodyTemplate,
			includeExamProperties: settings.includeExamProperties,
			includePosProperties: settings.includePosProperties,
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

	private replaceSelectedTextWithLink(editor: Editor | undefined, target: string): void {
		if (!editor) {
			return;
		}

		const selectedText = editor.getSelection();
		if (!selectedText || selectedText.trim() === '') {
			return;
		}

		const originalText = selectedText.trim();
		if (target === originalText) {
			editor.replaceSelection(`[[${target}]]`);
		} else {
			editor.replaceSelection(`[[${target}|${originalText}]]`);
		}
	}
}
