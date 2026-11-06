/** Keep native Setting controls while giving dense forms a consistent structure. */
export function arrangeSettings(containerEl: HTMLElement): void {
	let section: HTMLElement | null = null;
	for (const child of Array.from(containerEl.children)) {
		if (child.hasClass('setting-item-heading') || !section) {
			section = containerEl.createDiv({cls: 'lexibridge-settings-section'});
		}
		section.appendChild(child);
	}
	for (const row of Array.from(containerEl.querySelectorAll<HTMLElement>('.setting-item'))) {
		const textarea = row.querySelector('textarea');
		const controls = row.querySelector('.setting-item-control');
		if (textarea || (controls && controls.children.length > 1)) row.addClass('lexibridge-setting-wide');
		if (textarea && textarea.rows >= 8) textarea.addClass('lexibridge-settings-code');
	}
}
