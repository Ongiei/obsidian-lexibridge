// Integration regression test against the running Obsidian API and stylesheet.
// First build/install the plugin, then open its settings in the target vault.
// All writes and remote services are stubbed; real plugin data stays untouched.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';

const vault = process.argv[2];
const args = vault ? [`vault=${vault}`] : [];
const output = execFileSync('obsidian', [...args, 'eval', `code=(${run.toString()})()`], {encoding: 'utf8'});
assert.match(output, /Settings UI regression checks passed/, output);
console.log(output.trim());

async function run() {
	const check = (condition, message) => { if (!condition) throw new Error(message); };
	const live = app.setting.pluginTabs.find(tab => tab.id === 'lexibridge');
	check(live?.containerEl?.isConnected, 'Open LexiBridge settings before running this test');
	const fixture = live.containerEl.createDiv();
	let resolveStatus;
	let saveCount = 0;
	const fake = {
		manifest: app.plugins.plugins.lexibridge.manifest,
		settings: structuredClone(app.plugins.plugins.lexibridge.settings),
		getEcdictStatus: () => new Promise(resolve => { resolveStatus = resolve; }),
		saveSettings: async () => { saveCount++; },
		reconfigureServices: () => {},
		requestStorageMigration: () => {},
		refreshVirtualLinks: () => {},
		updateRibbonIcons: () => {},
	};
	fake.settings.eudicToken = '';
	fake.settings.enableSync = false;
	const tab = new live.constructor(app, fake);
	tab.containerEl = fixture;
	const selectTab = name => {
		const button = Array.from(fixture.querySelectorAll('[role="tab"]')).find(el => el.textContent === name);
		check(button, `Missing tab: ${name}`);
		button.click();
	};
	const settle = async () => { await Promise.resolve(); await Promise.resolve(); };
	try {
		const host = fixture.createDiv({cls: 'setting-item'});
		const row = {settingEl: host, infoEl: host.createDiv(), controlEl: host.createDiv()};
		const dispose = tab.getSettingDefinitions()[0].render(row);
		check(host.ownerDocument.defaultView.getComputedStyle(host).display === 'block', 'Declarative host still uses flex-row layout');
		const firstTab = fixture.querySelector('[role="tab"][aria-selected="true"]');
		firstTab.dispatchEvent(new firstTab.ownerDocument.defaultView.KeyboardEvent('keydown', {key: 'ArrowRight', bubbles: true}));
		check(fixture.querySelector('[role="tab"][aria-selected="true"]').textContent === '单词笔记', 'Arrow key navigation failed');
		check(fixture.ownerDocument.activeElement.getAttribute('aria-selected') === 'true', 'Keyboard tab switch lost focus');
		const panel = fixture.querySelector('[role="tabpanel"]');
		check(panel.getAttribute('aria-labelledby') === fixture.querySelector('[aria-selected="true"]').id, 'Tab panel label is disconnected');
		const textarea = fixture.querySelector('textarea');
		textarea.focus();
		textarea.setSelectionRange(1, 2);
		resolveStatus({installed: false, valid: false, installation: null});
		await settle();
		check(fixture.querySelector('textarea') === textarea, 'Background dictionary query rebuilt a different tab');
		check(textarea.ownerDocument.activeElement === textarea, 'Background query stole input focus');
		for (const width of [560, 340]) {
			fixture.style.width = `${width}px`;
			for (const name of ['词典', '单词笔记', '阅读', 'Anki', '生词本同步', '高级']) {
				selectTab(name);
				const root = fixture.querySelector('.lexibridge-settings');
				check(root.firstElementChild.clientWidth > 0, `${name}: tab navigation collapsed at ${width}px`);
				const heading = root.querySelector('.setting-item-heading .setting-item-info');
				const label = root.querySelector('.setting-item:not(.setting-item-heading) .setting-item-info');
				check(Math.abs(heading.getBoundingClientRect().left - label.getBoundingClientRect().left) <= 1, `${name}: native row padding broke label alignment`);
				check(root.scrollWidth <= root.clientWidth + 1, `${name}: horizontal overflow at ${width}px`);
				for (const control of root.querySelectorAll('input, textarea, select, button')) {
					if (control.closest('[role="tablist"]')) continue; // intentionally scrollable navigation
					const rect = control.getBoundingClientRect();
					const bounds = root.getBoundingClientRect();
					check(rect.right <= bounds.right + 1, `${name}: control clipped at ${width}px`);
				}
			}
		}
		selectTab('单词笔记');
		const storageRow = [...fixture.querySelectorAll('.setting-item')].find(el => el.querySelector('.setting-item-name')?.textContent === '词条存储方式');
		check(!!storageRow?.querySelector('option[value="sharded"]'), 'Sharded storage is unavailable');
		selectTab('阅读');
		const selectProvider = value => {
			const provider = fixture.querySelector('select:has(option[value="note-definitions"])');
			check(provider, 'Reading provider selector is missing');
			provider.value = value;
			provider.dispatchEvent(new provider.ownerDocument.defaultView.Event('change', {bubbles: true}));
		};
		selectProvider('note-definitions');
		await settle();
		check(fake.settings.readingProvider === 'note-definitions', 'Reading provider was not saved');
		check(!fixture.querySelector('option[value="convert-link"]'), 'Built-in link actions remain visible in Note Definitions mode');
		selectProvider('lexibridge');
		await settle();
		check(!!fixture.querySelector('option[value="convert-link"]'), 'Built-in link actions did not return');
		check(saveCount === 2, 'Reading provider changes were not persisted');
		const savesBeforeTokenEdit = saveCount;
		fake.settings.eudicToken = 'saved-test-token';
		tab.categoriesLoaded = true; // Render the privacy notice without a network request.
		selectTab('生词本同步');
		const warning = fixture.querySelector('.lexibridge-warning-text');
		check(warning?.textContent.includes('Token 以明文存储'), 'Token privacy disclosure is missing');
		const warningStyle = warning.ownerDocument.defaultView.getComputedStyle(warning);
		check(warningStyle.color !== warningStyle.backgroundColor, 'Token privacy notice has invisible text');
		check(warning.getBoundingClientRect().height > 0, 'Token privacy notice is hidden');
		const body = fixture.ownerDocument.body;
		const originalTheme = body.className;
		try {
			for (const theme of ['theme-light', 'theme-dark']) {
				body.removeClass('theme-light', 'theme-dark');
				body.addClass(theme);
				const colors = warning.ownerDocument.defaultView.getComputedStyle(warning);
				check(colors.color !== colors.backgroundColor, `${theme}: invisible privacy disclosure`);
			}
		} finally { body.className = originalTheme; }
		fake.settings.eudicToken = '';
		selectTab('生词本同步');
		const password = fixture.querySelector('input[type="password"]');
		password.value = 'unsaved-test-token';
		password.dispatchEvent(new password.ownerDocument.defaultView.Event('input', {bubbles: true}));
		password.focus();
		password.setSelectionRange(3, 7);
		tab.refresh('sync');
		const refreshed = fixture.querySelector('input[type="password"]');
		check(refreshed.value === 'unsaved-test-token', 'Category refresh discarded an unverified token');
		check(refreshed.ownerDocument.activeElement === refreshed && refreshed.selectionStart === 3 && refreshed.selectionEnd === 7, 'Refresh lost token focus or selection');
		check(fake.settings.eudicToken === '' && saveCount === savesBeforeTokenEdit, 'Unverified token was persisted');
		selectTab('阅读');
		const toggle = fixture.querySelector('.checkbox-container');
		const oldValue = fake.settings.autoLinkFirstOnly;
		toggle.click();
		await settle();
		check(fake.settings.autoLinkFirstOnly !== oldValue && saveCount === savesBeforeTokenEdit + 1, 'Setting change did not reach persistence callback');
		tab.hide();
		const hidden = fixture.innerHTML;
		tab.refresh();
		check(fixture.innerHTML === hidden, 'Hidden settings were rebuilt');
		dispose();
		check(!host.querySelector('.lexibridge-settings'), 'Declarative cleanup left the custom page mounted');
		const legacy = new live.constructor(app, fake);
		legacy.containerEl = fixture;
		legacy.display();
		selectTab('单词笔记');
		check(fixture.querySelectorAll('[role="tab"]').length === 6 && fixture.querySelector('textarea'), 'Legacy display fallback is broken');
		legacy.hide();
		resolveStatus({installed: false, valid: false, installation: null});
		await settle();
		return 'Settings UI regression checks passed: 6 panels, 560/340px, async loading, token draft/focus, persistence callback, cleanup, legacy fallback';
	} finally {
		tab.hide();
		fixture.remove();
	}
}
