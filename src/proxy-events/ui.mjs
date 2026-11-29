import {BoxRenderable, TextRenderable, ScrollBoxRenderable, TextareaRenderable} from '@opentui/core';
import {blankRule, preview} from './model.mjs';

const bg = '#121820', panel = '#1b2531', active = '#204442', mint = '#8be2ca', ink = '#e4ecf2', dim = '#a5b5c5';
const fields = {name: 'Rule name', when: 'When · jq', target: 'Target node', method: 'Method', data: 'Payload · jq'};
const clean = value => String(value).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '�');

export function show(renderer, api) {
  const {rules} = api;
  let sample = '{"from":"mailbox","event":"mail.received","data":{"text":"Hello"}}';
  let selected = 0, focus = 0, actions = [], drag, screen = 'rules', root, editor;
  let editing, picker, pending, output = '', status = '';
  const box = (parent, opts) => { const b = new BoxRenderable(renderer, opts); parent.add(b); return b; };
  const scroll = (parent, opts) => { const b = new ScrollBoxRenderable(renderer, opts); parent.add(b); return b; };
  const label = (parent, content, opts = {}) => {
    const t = new TextRenderable(renderer, {content: clean(content), fg: ink, selectable: false, ...opts});
    parent.add(t);
    return t;
  };
  function button(parent, name, invoke, opts = {}) {
    const index = actions.length;
    const t = label(parent, name, {height: 1, truncate: true, wrapMode: 'none', ...opts,
      fg: index === focus ? mint : opts.fg ?? ink, backgroundColor: index === focus ? active : opts.backgroundColor ?? panel});
    const action = () => {
      try { invoke(); } catch (e) { status = e.message; draw(); }
    };
    actions.push({action, t});
    t.onMouseUp = e => { if (e.button === 0 && drag === undefined) { focus = index; action(); } };
    return t;
  }
  function open(page) { screen = page; focus = 0; draw(); }
  function change() { output = ''; status = ''; }
  function move(from, to) {
    if (to < 0 || to >= rules.length || from === to) return;
    const current = rules[selected];
    rules.splice(to, 0, rules.splice(from, 1)[0]);
    selected = rules.indexOf(current); change(); draw();
  }
  function edit(title, initial, save, back = 'detail') {
    editing = {title, initial, save, back};
    open('edit'); editor.focus();
  }
  function finishEdit() { editing.save(editor.plainText); open(editing.back); }
  function pick(title, choices, save) {
    picker = {title, choices, save, search: '', page: 0};
    open('pick');
  }
  function draw() {
    root?.destroyRecursively(); actions = [];
    root = box(renderer.root, {width: '100%', height: '100%', paddingX: 1, backgroundColor: bg});
    label(root, 'Proxy events · process', {fg: mint, height: 1});
    if (screen === 'edit') {
      label(root, editing.title, {fg: dim});
      editor = new TextareaRenderable(renderer, {initialValue: editing.initial, flexGrow: 1,
        backgroundColor: panel, focusedBackgroundColor: panel, textColor: ink});
      root.add(editor);
      button(root, ' Done · Ctrl+S ', finishEdit);
      return;
    }
    if (screen === 'pick') {
      label(root, picker.title, {fg: dim});
      button(root, ' Search: ' + (picker.search || 'all'), () =>
        edit('Search', picker.search, v => { picker.search = v; picker.page = 0; }, 'pick'));
      const body = scroll(root, {flexGrow: 1});
      const hits = picker.choices.filter(c => c.label.toLowerCase().includes(picker.search.toLowerCase()));
      if (!hits.length) label(body, 'No suggestions. You can enter a value in the editor.');
      for (const c of hits.slice(picker.page * 12, picker.page * 12 + 12)) {
        if (c.value == null) label(body, c.label, {fg: dim});
        else button(body, c.label, () => { picker.save(c.value); change(); open('detail'); });
      }
      if (picker.page) button(root, ' ‹ Previous ', () => { picker.page--; focus = 0; draw(); });
      if ((picker.page + 1) * 12 < hits.length) button(root, ' Next › ', () => { picker.page++; focus = 0; draw(); });
      button(root, ' Back ', () => open('detail'));
      return;
    }
    if (screen === 'confirm') {
      const body = scroll(root, {flexGrow: 1});
      label(body, 'Replace this APP’s complete manifest?', {fg: mint});
      for (const note of [...api.warnings, pending.warning].filter(Boolean)) label(body, note, {fg: '#e6be83'});
      label(body, JSON.stringify(pending.manifest, null, 2));
      button(root, ' Cancel ', () => open('rules'));
      button(root, ' Apply manifest ', () => { status = api.apply(pending.manifest); open('rules'); });
      if (status) label(root, status, {fg: '#e6be83'});
      return;
    }
    label(root, 'Configure personal subscriptions separately on the APP. The first matching rule forwards the event.',
      {fg: dim, wrapMode: 'word', flexShrink: 0});
    for (const note of api.warnings) label(root, note, {fg: '#e6be83', wrapMode: 'word'});
    const narrow = renderer.width < 75;
    const main = box(root, {flexGrow: 1, minHeight: 0, flexDirection: 'row', gap: 1});
    if (!narrow || screen === 'rules') {
      const left = scroll(main, {width: narrow ? '100%' : 32, backgroundColor: panel, padding: 1});
      label(left, 'Routing order', {fg: dim});
      rules.forEach((rule, i) => {
        const row = box(left, {height: 1, flexDirection: 'row', backgroundColor: selected === i ? active : panel});
        const grip = label(row, ' ⠿ ', {fg: dim});
        grip.onMouseDrag = () => { drag = i; };
        grip.onMouseDragEnd = () => { setImmediate(() => { drag = undefined; }); };
        row.onMouseDrop = () => { if (drag !== undefined) { const from = drag; drag = undefined; move(from, i); } };
        button(row, rule.name || 'Untitled', () => { selected = i; open('detail'); }, {flexGrow: 1, minWidth: 1,
          backgroundColor: selected === i ? active : panel});
        button(row, ' ↑ ', () => move(i, i - 1)); button(row, ' ↓ ', () => move(i, i + 1));
        button(row, ' × ', () => {
          const current = rules[selected]; rules.splice(i, 1);
          selected = rules.includes(current) ? rules.indexOf(current) : Math.max(0, Math.min(i, rules.length - 1));
          change(); open('rules');
        });
      });
      button(left, ' + Add rule ', () => { rules.push(blankRule()); selected = rules.length - 1; change(); open('detail'); });
    }
    if (!narrow || screen === 'detail') {
      const right = scroll(main, {flexGrow: 1, minWidth: 0, padding: 1, backgroundColor: panel});
      if (narrow) button(right, ' ‹ Routing order ', () => open('rules'));
      const rule = rules[selected];
      if (rule) for (const [key, title] of Object.entries(fields)) {
        label(right, title, {fg: dim});
        const row = box(right, {flexDirection: 'row', height: 1});
        const save = v => { rule[key] = v; change(); };
        button(row, rule[key] || 'Enter value…', () => edit(title, rule[key], save), {flexGrow: 1, minWidth: 1});
        if (key === 'target') button(row, ' Browse ', () => pick('Target node', api.nodes(), save));
        if (key === 'method' && rule.target) button(row, ' Browse ', () => pick('Method on ' + rule.target, api.methods(rule.target), save));
        if (key === 'when') button(row, ' Suggestions ', () => pick('Personal subscription conditions',
          api.choices.map(c => ({label: c.label, value: c.filter})), save));
      }
      label(right, 'Sample event', {fg: dim});
      button(right, sample, () => edit('Sample event', sample, v => { sample = v; change(); }));
      button(right, ' Preview routing ', () => {
        output = ''; status = '';
        const match = preview(rules, sample);
        output = match ? JSON.stringify(match, null, 2) : 'No matching rule'; draw();
      });
      if (output) label(right, output);
    }
    const footer = box(root, {flexDirection: 'row', gap: 1});
    button(footer, ' Review and apply ', () => {
      pending = {manifest: api.generate(), warning: api.applyWarning()}; status = ''; open('confirm');
    });
    label(footer, 'Tab · focus   Ctrl+Shift+↑↓ · move   Esc · close', {fg: dim, flexShrink: 1});
    if (status) label(root, status, {fg: '#e6be83', wrapMode: 'word'});
  }
  renderer.keyInput.on('keypress', key => {
    if (screen === 'edit') {
      if (key.ctrl && key.name === 's') { key.preventDefault(); finishEdit(); }
      else if (key.name === 'escape') open(editing.back);
      return;
    }
    if (key.name === 'escape') {
      if (screen === 'pick') open('detail');
      else if (screen === 'confirm' || (screen === 'detail' && renderer.width < 75)) open('rules');
      else renderer.destroy();
    } else if (key.name === 'tab') {
      focus = (focus + (key.shift ? -1 : 1) + actions.length) % actions.length; draw();
      const target = actions[focus]?.t;
      for (let p = target?.parent; p; p = p.parent) if (p instanceof ScrollBoxRenderable) { p.scrollChildIntoView(target); break; }
    } else if (key.name === 'return') actions[focus]?.action();
    else if (['rules', 'detail'].includes(screen) && key.ctrl && key.shift && ['up', 'down'].includes(key.name)) {
      move(selected, selected + (key.name === 'up' ? -1 : 1));
    }
  });
  renderer.on('resize', () => { if (screen !== 'edit') draw(); });
  draw();
}
