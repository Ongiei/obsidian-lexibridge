import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {build} from 'esbuild';

globalThis.window = globalThis;
const temp = mkdtempSync(join(tmpdir(), 'lexibridge-settings-async-'));
try {
	const outfile = join(temp, 'settings.mjs');
	await build({
		stdin: {contents: 'export {LexiBridgeSettingTab} from "./src/settings"; export {EudicService} from "./src/eudic";', resolveDir: process.cwd()},
		bundle: true, format: 'esm', platform: 'node', outfile,
		plugins: [{name: 'obsidian-shim', setup(builder) {
			builder.onResolve({filter: /^obsidian$/}, () => ({path: 'shim', namespace: 'shim'}));
			builder.onLoad({filter: /.*/, namespace: 'shim'}, () => ({loader: 'js', contents: `
				export class Modal {}
				export class Notice {}
				export class PluginSettingTab {}
				export class Setting {}
				export const Platform = {isDesktopApp: true, isMobileApp: false};
				export function requestUrl() { throw new Error('Unexpected network access'); }
				export function normalizePath(value) { return value; }
				export function parseYaml() { return {}; }
				export function stringifyYaml() { return ''; }
			`}));
		}}],
	});
	const {LexiBridgeSettingTab, EudicService} = await import(pathToFileURL(outfile).href);
	const pending = [];
	EudicService.prototype.getCategories = function () {
		return new Promise((resolve, reject) => { pending.push({resolve, reject}); });
	};
	const plugin = {settings: {eudicToken: 'old-token'}};
	const tab = new LexiBridgeSettingTab({}, plugin);
	let refreshes = 0;
	tab.refresh = () => { refreshes++; };
	const oldRequest = tab.loadCategories();
	plugin.settings.eudicToken = 'new-token';
	const newRequest = tab.loadCategories();
	pending[1].resolve([{id: 'new', name: 'New wordbook'}]);
	await newRequest;
	pending[0].resolve([{id: 'old', name: 'Old wordbook'}]);
	await oldRequest;
	assert.deepEqual(tab.categories, [{id: 'new', name: 'New wordbook'}]);
	assert.equal(refreshes, 1, 'An obsolete response must not redraw settings');

	const clearedRequest = tab.loadCategories();
	plugin.settings.eudicToken = '';
	tab.resetCategoryState();
	pending[2].reject(new Error('Obsolete authentication error'));
	await clearedRequest;
	assert.deepEqual(tab.categories, []);
	assert.equal(tab.categoriesError, null, 'An obsolete failure must not poison the new token state');
	assert.equal(tab.categoriesLoading, false);

	plugin.settings.eudicToken = 'new-token';
	const hiddenRequest = tab.loadCategories();
	tab.hide();
	pending[3].resolve([{id: 'late', name: 'Late wordbook'}]);
	await hiddenRequest;
	assert.deepEqual(tab.categories, [], 'A closed tab must ignore its pending request');
	assert.equal(tab.categoriesLoading, false);
	assert.equal(refreshes, 1);
	console.log('Settings async race tests passed');
} finally {
	rmSync(temp, {recursive: true, force: true});
}
