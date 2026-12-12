'use strict';
// Template Guard — keeps the structure of journal notes: protects the template parts in the editor (headings, field
// labels, table pipes, button blocks), checks notes for missing parts and restores them, and adds parts that are new in
// a project template to the existing notes of that project.

const { Plugin, Notice, Modal, Setting, PluginSettingTab, TFile, editorInfoField } = require('obsidian');
const { EditorState } = require('@codemirror/state');
const S = require('./skeleton.js');

const DEFAULTS = {
  journalFolder: 'Journal',
  templatesFolder: 'Templates',
  lock: true,
  checkOnOpen: true,
  allFields: false, // also protect the labels of Dataview fields that are not in the template
  projects: {}, // project -> { reference?: { path, code, at }, skeleton: [...], templateSkeleton: [...] }
};

module.exports = class TemplateGuardPlugin extends Plugin {
  async onload() {
    this.settings = Object.assign({}, DEFAULTS, await this.loadData());
    this.settings.projects = this.settings.projects || {};
    this.unlocked = new Set();
    this.checked = new Set();
    this.rangeCache = new WeakMap();
    this.addSettingTab(new GuardSettings(this.app, this));
    this.status = this.addStatusBarItem();
    this.status.addClass('mod-clickable');
    this.status.addEventListener('click', () => this.toggleLock());

    this.addCommand({ id: 'check-note', name: 'Check this note against the template', callback: () => this.checkActive(true) });
    this.addCommand({ id: 'add-to-project', name: 'Add missing template parts to all notes of this project', callback: () => this.addToProject() });
    this.addCommand({ id: 'toggle-lock', name: 'Lock / unlock the template in this note', callback: () => this.toggleLock() });

    this.registerEditorExtension(this.lockExtension());
    this.registerEvent(this.app.workspace.on('file-open', (f) => { this.updateStatus(); if (f && this.settings.checkOnOpen) this.checkFile(f, false); }));
    this.registerEvent(this.app.vault.on('modify', (f) => this.onTemplateChanged(f)));
    this.registerEvent(this.app.vault.on('create', (f) => this.onTemplateChanged(f)));
    this.app.workspace.onLayoutReady(() => { this.updateStatus(); this.rememberTemplates(); });
  }

  async save() { await this.saveData(this.settings); }

  // ------------------------------------------------------------ projects
  inJournal(file) {
    const root = String(this.settings.journalFolder || '').replace(/^\/+|\/+$/g, '');
    return file instanceof TFile && file.extension === 'md' && (!root || file.path.startsWith(`${root}/`));
  }

  /** { project, code, skeleton } for a guarded journal note, else null */
  guardFor(file) {
    if (!this.inJournal(file)) return null;
    const c = S.codeOf(file.basename);
    const p = c && this.settings.projects[c.project];
    if (!p || p.off || !p.skeleton || !p.skeleton.length) return null;
    return { project: c.project, code: c.code, skeleton: p.skeleton };
  }

  notesOf(project) {
    return this.app.vault.getMarkdownFiles().filter((f) => this.inJournal(f) && (S.codeOf(f.basename) || {}).project === project);
  }

  templateFile(project) {
    const dir = String(this.settings.templatesFolder || '').replace(/^\/+|\/+$/g, '');
    const f = this.app.vault.getAbstractFileByPath(`${dir ? `${dir}/` : ''}${project}_.md`);
    return f instanceof TFile ? f : null;
  }

  async readTemplateSkeleton(project) {
    const f = this.templateFile(project);
    return f ? S.templateSkeleton(await this.app.vault.read(f), project) : [];
  }

  // ------------------------------------------------------------ template changes
  /** Project templates in the templates folder: Templates/Exp_.md -> 'Exp' */
  templateProjects() {
    const dir = String(this.settings.templatesFolder || '').replace(/^\/+|\/+$/g, '');
    return this.app.vault.getMarkdownFiles()
      .filter((f) => (dir ? f.path === `${dir}/${f.name}` : !f.path.includes('/')) && /^[A-Za-z]+_\.md$/.test(f.name))
      .map((f) => f.name.slice(0, -4));
  }

  /**
   * At start: every project template is guarded (its rules are read from the template itself); for projects already
   * guarded, a template changed while Obsidian was closed is compared like a saved one.
   */
  async rememberTemplates() {
    for (const project of this.templateProjects()) {
      if (!this.settings.projects[project]) await this.compareTemplate(project);
    }
    for (const [project, p] of Object.entries(this.settings.projects)) {
      if (p.off) continue;
      if (!p.templateSkeleton || !p.templateSkeleton.length) p.templateSkeleton = await this.readTemplateSkeleton(project);
      else await this.compareTemplate(project);
    }
    await this.save();
    this.updateStatus();
  }

  onTemplateChanged(file) {
    if (!(file instanceof TFile)) return;
    const dir = String(this.settings.templatesFolder || '').replace(/^\/+|\/+$/g, '');
    if (dir && !file.path.startsWith(`${dir}/`)) return;
    const m = file.name.match(/^([A-Za-z]+)_\.md$/);
    if (!m) return;
    clearTimeout(this.templateTimer);
    this.templateTimer = setTimeout(() => this.compareTemplate(m[1]), 3000);
  }

  /**
   * A saved template: its new parts are protected from now on and offered for the existing notes; parts removed from
   * the template are no longer protected or restored (the notes keep them).
   */
  async compareTemplate(project) {
    const now = await this.readTemplateSkeleton(project);
    if (!now.length) return; // template missing or unreadable: keep what we have
    const p = this.settings.projects[project];
    if (p && p.off) return; // switched off in the settings
    if (!p) { // a new project template: its parts are the rules, nothing is added to notes
      this.settings.projects[project] = { skeleton: now, templateSkeleton: now };
      await this.save(); this.rangeCache = new WeakMap(); this.updateStatus();
      return;
    }
    const before = p.templateSkeleton || [];
    const fresh = S.newElements(before, now);
    const gone = S.removedElements(before, now);
    p.templateSkeleton = now;
    if (gone.length) { const g = new Set(gone.map((e) => e.key)); p.skeleton = p.skeleton.filter((e) => !g.has(e.key)); }
    p.skeleton = S.mergeSkeleton(p.skeleton, now);
    await this.save();
    this.rangeCache = new WeakMap();
    if (gone.length) new Notice(`Template Guard: no longer in the ${project} template: ${gone.map(S.describe).join(', ')}. Existing notes keep it; it is not protected or restored any more.`, 8000);
    if (fresh.length) this.offerAdd(project, fresh);
  }

  /** Asks, then adds `elements` to every note of the project that lacks them */
  offerAdd(project, elements) {
    const keys = elements.map((e) => e.key);
    const skeleton = this.settings.projects[project].skeleton;
    const targets = this.notesOf(project);
    new ConfirmModal(this.app, `New in the ${project} template`,
      [`${elements.map(S.describe).join(', ')}`, `Add to the notes of ${project} (${targets.length}) that do not have it? Existing text is not changed.`],
      'Add to notes', async () => {
        let n = 0;
        for (const f of targets) {
          const code = S.codeOf(f.basename).code;
          await this.app.vault.process(f, (text) => { const r = S.restore(text, skeleton, code, keys); if (r.added.length) n++; return r.added.length ? r.text : text; });
        }
        new Notice(`Template Guard: added to ${n} note(s) of ${project}.`);
      }).open();
  }

  /** Command: every missing template part in every note of the active note's project */
  async addToProject() {
    const file = this.app.workspace.getActiveFile();
    const c = file && S.codeOf(file.basename);
    const p = c && this.settings.projects[c.project];
    if (!p) { new Notice('Template Guard: this project is not guarded (no project template Templates/<code>_.md found).'); return; }
    p.skeleton = S.mergeSkeleton(p.skeleton, await this.readTemplateSkeleton(c.project));
    await this.save();
    const targets = [];
    for (const f of this.notesOf(c.project)) {
      const miss = S.missing(await this.app.vault.read(f), p.skeleton, S.codeOf(f.basename).code);
      if (miss.length) targets.push({ f, miss });
    }
    if (!targets.length) { new Notice(`Template Guard: all notes of ${c.project} have every template part.`); return; }
    new ConfirmModal(this.app, `Missing template parts in ${c.project}`,
      targets.slice(0, 12).map(({ f, miss }) => `${f.basename}: ${miss.map(S.describe).join(', ')}`).concat(targets.length > 12 ? [`… and ${targets.length - 12} more note(s)`] : []),
      `Add to ${targets.length} note(s)`, async () => {
        for (const { f } of targets) {
          const code = S.codeOf(f.basename).code;
          await this.app.vault.process(f, (text) => S.restore(text, p.skeleton, code).text);
        }
        new Notice(`Template Guard: ${targets.length} note(s) completed.`);
      }).open();
  }

  // ------------------------------------------------------------ check and restore
  async checkActive(always) { const f = this.app.workspace.getActiveFile(); if (f) await this.checkFile(f, always); }

  async checkFile(file, always) {
    const g = this.guardFor(file);
    if (!g) { if (always) new Notice('Template Guard: this note is not guarded (no project template Templates/<code>_.md found).'); return; }
    if (!always && this.checked.has(file.path)) return;
    this.checked.add(file.path);
    const text = await this.app.vault.read(file);
    const miss = S.missing(text, g.skeleton, g.code);
    const broken = S.brokenRows(text, g.skeleton, g.code);
    if (!miss.length && !broken.length) { if (always) new Notice('Template Guard: the note matches the template.'); return; }
    const lines = [];
    if (miss.length) lines.push(`Missing: ${miss.map(S.describe).join(', ')}`);
    if (broken.length) lines.push(`Table rows with a wrong number of cells: ${broken.map((b) => `line ${b.line + 1}`).join(', ')}`);
    new ConfirmModal(this.app, `${file.basename} differs from the template`, lines, 'Restore', async () => {
      let res = null;
      await this.app.vault.process(file, (t) => { res = S.restore(t, g.skeleton, g.code); return res.text; });
      new Notice(`Template Guard: ${res.added.length} part(s) restored${res.fixedRows ? `, ${res.fixedRows} table row(s) completed` : ''}.`);
    }).open();
  }

  // ------------------------------------------------------------ editor lock
  lockExtension() {
    const plugin = this;
    return EditorState.changeFilter.of((tr) => {
      if (!plugin.settings.lock) return true;
      if (!(tr.isUserEvent('input') || tr.isUserEvent('delete') || tr.isUserEvent('move'))) return true; // only typing, deleting, pasting, dragging
      const info = tr.startState.field(editorInfoField, false);
      const file = info && info.file;
      if (!file || plugin.unlocked.has(file.path)) return true;
      const g = plugin.guardFor(file); if (!g) return true;
      let ranges = plugin.rangeCache.get(tr.startState.doc);
      if (!ranges) {
        const text = tr.startState.doc.toString();
        ranges = S.protectedRanges(text, g.skeleton, g.code);
        if (plugin.settings.allFields) ranges = ranges.concat(S.fieldRanges(text)).sort((a, b) => a.from - b.from);
        plugin.rangeCache.set(tr.startState.doc, ranges);
      }
      let ok = true;
      const doc = tr.startState.doc;
      const tables = new Set();
      tr.changes.iterChanges((fromA, toA, _fb, _tb, inserted) => {
        if (!ok) return;
        // Obsidian's table editor rewrites a whole row or table: only the part that really differs is checked
        const c = S.trimChange(doc.sliceString(fromA, toA), { from: fromA, to: toA, insert: inserted.toString() });
        c.before = doc.sliceString(Math.max(0, c.from - 1), c.from); c.after = doc.sliceString(c.to, c.to + 1);
        if (!S.changeAllowed(ranges, c, tables)) ok = false;
      });
      // a change touching table pipes or the separator: allowed when every table keeps its structure
      if (ok && tables.size) ok = S.tablesKept(doc.toString(), tr.newDoc.toString(), g.skeleton, g.code, tables);
      if (!ok) plugin.blocked();
      return ok;
    });
  }

  blocked() {
    const now = Date.now();
    if (now - (this.lastBlocked || 0) < 4000) return;
    this.lastBlocked = now;
    new Notice('Template Guard: this part of the template is protected. Click 🔒 in the status bar to unlock this note.', 4000);
  }

  /** Settings → Hotkeys, filtered to this plugin's commands */
  openHotkeys() {
    try {
      const st = this.app.setting; st.open(); st.openTabById('hotkeys');
      const tab = st.activeTab;
      if (tab && tab.searchComponent) { tab.searchComponent.setValue('Template Guard'); if (tab.updateHotkeyVisibility) tab.updateHotkeyVisibility(); }
    } catch (e) { new Notice('Open Settings → Hotkeys and search for “Template Guard”.'); }
  }

  toggleLock() {
    const f = this.app.workspace.getActiveFile();
    if (!f || !this.guardFor(f)) { new Notice('Template Guard: this note is not guarded.'); return; }
    if (this.unlocked.has(f.path)) this.unlocked.delete(f.path); else this.unlocked.add(f.path);
    this.updateStatus();
  }

  updateStatus() {
    if (!this.status) return;
    const f = this.app.workspace.getActiveFile();
    if (!f || !this.guardFor(f) || !this.settings.lock) { this.status.setText(''); return; }
    const open = this.unlocked.has(f.path);
    this.status.setText(open ? '🔓 Template unlocked' : '🔒 Template');
    this.status.setAttr('aria-label', open ? 'Template Guard: click to protect the template parts again' : 'Template Guard: click to unlock the template parts of this note');
  }
};

class ConfirmModal extends Modal {
  constructor(app, title, lines, button, onOk) { super(app); this.title = title; this.lines = lines; this.button = button; this.onOk = onOk; }
  onOpen() {
    const { contentEl } = this;
    contentEl.createEl('h3', { text: this.title });
    for (const l of this.lines) contentEl.createEl('p', { text: l });
    new Setting(contentEl)
      .addButton((b) => b.setButtonText(this.button).setCta().onClick(async () => { this.close(); await this.onOk(); }))
      .addButton((b) => b.setButtonText('Not now').onClick(() => this.close()));
  }
  onClose() { this.contentEl.empty(); }
}

class GuardSettings extends PluginSettingTab {
  constructor(app, plugin) { super(app, plugin); this.plugin = plugin; }
  display() {
    const el = this.containerEl; el.empty();
    const s = this.plugin.settings;
    el.createEl('p', { cls: 'setting-item-description', text: 'Every project template in the templates folder (Exp_.md, PAS_.md, …) is guarded automatically: the notes of the project (notes in the journal folder whose name starts with its code, e.g. Exp_12) keep the template parts — headings, field labels, table structure (with the first word of the header, e.g. TLC) and buttons are protected while editing; values, cell text and the procedure stay editable.' });
    new Setting(el).setName('Protect template parts while editing').addToggle((t) => t.setValue(s.lock).onChange(async (v) => { s.lock = v; await this.plugin.save(); this.plugin.updateStatus(); }));
    new Setting(el).setName('Protect all Dataview fields').setDesc('Also protect the labels of fields that are not in the template (any "key::", "**key**::", "[key:: …]" in a guarded note); their values stay editable.').addToggle((t) => t.setValue(s.allFields).onChange(async (v) => { s.allFields = v; this.plugin.rangeCache = new WeakMap(); await this.plugin.save(); }));
    new Setting(el).setName('Hotkey to lock / unlock a note').setDesc('Assign keys to “Template Guard: Lock / unlock the template in this note” in Settings → Hotkeys.').addButton((b) => b.setButtonText('Set hotkey').onClick(() => this.plugin.openHotkeys()));
    new Setting(el).setName('Check notes when they are opened').setDesc('Offers to restore missing template parts (asked once per note and session).').addToggle((t) => t.setValue(s.checkOnOpen).onChange(async (v) => { s.checkOnOpen = v; await this.plugin.save(); }));
    new Setting(el).setName('Journal folder').addText((t) => t.setValue(s.journalFolder).onChange(async (v) => { s.journalFolder = v.trim(); await this.plugin.save(); }));
    new Setting(el).setName('Templates folder').setDesc('Project templates are named after the code, e.g. Exp_.md; each one is guarded. When one is saved with new parts, Template Guard offers to add them to the notes of the project.').addText((t) => t.setValue(s.templatesFolder).onChange(async (v) => { s.templatesFolder = v.trim(); await this.plugin.save(); }));
    new Setting(el).setName('Guarded projects').setHeading();
    const projects = Object.entries(s.projects);
    if (!projects.length) el.createEl('p', { cls: 'setting-item-description', text: 'None yet.' });
    for (const [name, p] of projects) {
      const set = new Setting(el).setName(name);
      if (p.off) {
        set.setDesc('Not guarded.').addButton((b) => b.setButtonText('Guard').onClick(async () => { delete s.projects[name]; await this.plugin.compareTemplate(name); this.display(); }));
        continue;
      }
      set.setDesc(`${p.skeleton.length} protected parts, from the template.`)
        .addButton((b) => b.setButtonText('Stop guarding').onClick(async () => { s.projects[name] = { off: true }; await this.plugin.save(); this.display(); this.plugin.updateStatus(); }));
    }
  }
}
