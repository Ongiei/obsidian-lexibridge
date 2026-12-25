import {Modal, Notice, Setting, sanitizeHTMLToDom} from 'obsidian';
import type LexiBridgePlugin from '../main';
import {AnkiCardMapper} from './card-mapper';
import {WordNoteRepository} from './word-note-repository';
import {DEFAULT_ANKI_BACK_TEMPLATE, DEFAULT_ANKI_CARD_CSS, DEFAULT_ANKI_FRONT_TEMPLATE} from './types';

function render(template: string, fields: Record<string, string>): string {
	return template.replace(/{{([#^])(\w+)}}([\s\S]*?){{\/\2}}/g,
		(_, mode: string, key: string, content: string) => Boolean(fields[key]) === (mode === '#') ? content : '')
		.replace(/{{(\w+)}}/g, (_, key: string) => Object.prototype.hasOwnProperty.call(fields, key) ? fields[key]! : '');
}

export async function openCardPreview(plugin: LexiBridgePlugin): Promise<void> {
	try {
		const notes = await new WordNoteRepository(plugin.app, () => plugin.settings).readAll();
		if (!notes.length) {
			new Notice('词库中还没有可预览的单词');
			return;
		}
		const settings = plugin.settings.anki;
		const mapper = new AnkiCardMapper(settings);
		const modal = new Modal(plugin.app);
		modal.setTitle('卡片预览');
		const controls = new Setting(modal.contentEl).setName('单词');
		const frame = modal.contentEl.createEl('iframe', {cls: 'lexibridge-card-preview', attr: {sandbox: '', title: '卡片预览'}});
		modal.contentEl.createEl('small', {text: '仅本地预览。脚本、外部资源和 Anki 特殊过滤器不可用。'});
		let index = 0;
		let back = false;
		const draw = () => {
			const fields = mapper.map(notes[index]!).fields;
			const front = render(settings.frontTemplate || DEFAULT_ANKI_FRONT_TEMPLATE, fields);
			const html = back ? render(settings.backTemplate || DEFAULT_ANKI_BACK_TEMPLATE, {...fields, FrontSide: front}) : front;
			const container = createDiv();
			container.append(sanitizeHTMLToDom(html));
			container.querySelectorAll('meta,base,link,iframe,object,embed,script,form,svg,math').forEach(el => el.remove());
			container.querySelectorAll('[href]').forEach(el => el.removeAttribute('href'));
			const css = (settings.cardCss || DEFAULT_ANKI_CARD_CSS).replace(/</g, '');
			frame.srcdoc = `<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'"><style>${css}</style><body class="card">${container.innerHTML}</body>`;
		};
		controls.addDropdown(list => {
			notes.forEach((note, i) => { list.addOption(String(i), note.word); });
			list.onChange(value => { index = Number(value); draw(); });
		}).addDropdown(list => list.addOption('front', '正面').addOption('back', '反面')
			.onChange(value => { back = value === 'back'; draw(); }));
		draw();
		modal.open();
	} catch (error) {
		new Notice('无法预览卡片：' + String(error));
	}
}
