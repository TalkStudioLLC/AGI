// F3IL memory vault — a single page over the bridge's /memories routes.
// The token lives in sessionStorage (this tab only) and is sent as a bearer
// header. Memory text is only ever written with textContent, never as HTML.
(() => {
  'use strict';

  const PAGE = 50;
  const KEY = 'f3il-vault-token';
  const $ = id => document.getElementById(id);
  const els = {
    gate: $('gate'), gateForm: $('gate-form'), token: $('token'), gateError: $('gate-error'),
    vault: $('vault'), stats: $('stats'), lock: $('lock'),
    total: $('stat-total'), flagged: $('stat-flagged'),
    q: $('q'), fContext: $('f-context'), fType: $('f-type'), fFlagged: $('f-flagged'),
    count: $('count'), listError: $('list-error'), list: $('list'), more: $('more'),
    row: $('row'),
    talk: $('talk'), askForm: $('ask-form'), askInput: $('ask-input'), askSend: $('ask-send'),
    tidyDupes: $('tidy-dupes'), tidyRelated: $('tidy-related'), tidyStatus: $('tidy-status'),
    tidyError: $('tidy-error'), groups: $('tidy-groups'), group: $('group'), member: $('member'),
    archive: $('archive'), archiveSummary: $('archive-summary'), archiveError: $('archive-error'), archiveList: $('archive-list'),
    askClear: $('ask-clear'), askStatus: $('ask-status'), askError: $('ask-error'), turn: $('turn'),
  };

  let token = sessionStorage.getItem(KEY) || '';
  let offset = 0;
  let total = 0;
  let request = 0;

  class AuthError extends Error {}

  async function api(path, options = {}) {
    const res = await fetch(path, {
      ...options,
      headers: { Authorization: `Bearer ${token}`, ...(options.body ? { 'Content-Type': 'application/json' } : {}) },
    });
    if (res.status === 401) throw new AuthError('That token was not accepted.');
    let data = null;
    try { data = await res.json(); } catch { /* not JSON */ }
    if (!res.ok) throw new Error((data && data.error) || `Request failed (${res.status})`);
    return data;
  }

  function show(el, on) { el.hidden = !on; }
  function fail(el, message) { el.textContent = message || ''; show(el, Boolean(message)); }

  function lock(message) {
    token = '';
    sessionStorage.removeItem(KEY);
    els.list.replaceChildren();
    resetTalk();
    resetTidy();
    show(els.vault, false); show(els.stats, false); show(els.lock, false);
    show(els.gate, true);
    fail(els.gateError, message);
    els.token.value = '';
    els.token.focus();
  }

  function fillSelect(select, items) {
    const keep = select.value;
    select.replaceChildren(new Option('All', ''));
    for (const item of items) {
      if (item.name == null || item.name === '') continue;
      select.add(new Option(`${item.name} (${item.count})`, item.name));
    }
    select.value = [...select.options].some(o => o.value === keep) ? keep : '';
  }

  function setFacets(facets) {
    els.total.textContent = facets.total;
    els.flagged.textContent = facets.flagged;
    fillSelect(els.fContext, facets.contexts);
    fillSelect(els.fType, facets.types);
  }

  function when(timestamp) {
    const d = new Date(timestamp);
    return Number.isNaN(d.getTime()) ? String(timestamp || '') : d.toLocaleString();
  }

  function paint(li, m) {
    li.dataset.id = m.id;
    li.classList.toggle('flagged', m.never_backup);
    li.querySelector('.ctx').textContent = m.context || 'no context';
    li.querySelector('.type').textContent = m.type || '';
    const time = li.querySelector('time');
    time.textContent = when(m.timestamp);
    time.dateTime = m.timestamp || '';
    show(li.querySelector('.flag'), m.never_backup);
    const content = li.querySelector('.content');
    content.textContent = m.content;
    const long = m.content.length > 420 || m.content.split('\n').length > 5;
    content.classList.toggle('clamped', long);
    const expand = li.querySelector('.a-expand');
    show(expand, long);
    expand.textContent = 'Show all';
    const tags = li.querySelector('.tags');
    tags.textContent = m.tags ? `tags: ${m.tags}` : '';
    show(tags, Boolean(m.tags));
    li.querySelector('.a-flag').textContent = m.never_backup ? 'Allow backup' : 'Never back up';
  }

  function buildRow(m) {
    const li = els.row.content.firstElementChild.cloneNode(true);
    let memory = m;
    paint(li, memory);

    const q = sel => li.querySelector(sel);
    const error = q('.row-error');
    const form = q('.edit');
    const actions = [q('.a-edit'), q('.a-flag'), q('.a-delete')];
    const busy = on => { for (const b of li.querySelectorAll('button')) b.disabled = on; };

    async function change(body) {
      fail(error, '');
      busy(true);
      try {
        const data = await api(`/memories/${encodeURIComponent(memory.id)}`, { method: 'PATCH', body: JSON.stringify(body) });
        memory = data.memory;
        paint(li, memory);
        return true;
      } catch (err) {
        if (err instanceof AuthError) lock(err.message); else fail(error, err.message);
        return false;
      } finally {
        busy(false);
      }
    }

    q('.a-expand').addEventListener('click', e => {
      const clamped = q('.content').classList.toggle('clamped');
      e.currentTarget.textContent = clamped ? 'Show all' : 'Show less';
    });

    q('.a-edit').addEventListener('click', () => {
      q('.e-content').value = memory.content;
      q('.e-context').value = memory.context || '';
      q('.e-tags').value = memory.tags || '';
      show(form, true); show(q('.content'), false); show(q('.row-actions'), false);
      q('.e-content').focus();
    });
    const closeEdit = () => { show(form, false); show(q('.content'), true); show(q('.row-actions'), true); };
    q('.e-cancel').addEventListener('click', () => { fail(error, ''); closeEdit(); });
    form.addEventListener('submit', async e => {
      e.preventDefault();
      const body = {};
      const content = q('.e-content').value;
      const context = q('.e-context').value.trim();
      const tags = q('.e-tags').value.trim();
      if (!content.trim()) return fail(error, 'The text cannot be empty.');
      if (!context) return fail(error, 'The context cannot be empty.');
      if (content !== memory.content) body.content = content;
      if (context !== (memory.context || '')) body.context = context;
      if (tags !== (memory.tags || '')) body.tags = tags;
      if (Object.keys(body).length === 0) return closeEdit();
      if (await change(body)) { closeEdit(); refreshFacets(); }
    });

    q('.a-flag').addEventListener('click', async () => {
      if (await change({ never_backup: !memory.never_backup })) refreshFacets();
    });

    const confirm = q('.confirm');
    q('.a-delete').addEventListener('click', () => {
      for (const b of actions) show(b, false);
      show(confirm, true);
      q('.a-keep').focus();
    });
    q('.a-keep').addEventListener('click', () => {
      show(confirm, false);
      for (const b of actions) show(b, true);
    });
    q('.a-confirm').addEventListener('click', async () => {
      fail(error, '');
      busy(true);
      try {
        await api(`/memories/${encodeURIComponent(memory.id)}`, { method: 'DELETE' });
        li.remove();
        offset = Math.max(0, offset - 1);
        total = Math.max(0, total - 1);
        describe();
        refreshFacets();
      } catch (err) {
        busy(false);
        if (err instanceof AuthError) lock(err.message); else fail(error, err.message);
      }
    });

    return li;
  }

  // ── Ask F3IL: the local agent (POST /chat). The conversation lives in this
  // page only; an exchange reaches memory only through "Save to memory".
  let history = [];

  function resetTalk() {
    history = [];
    els.talk.replaceChildren();
    show(els.askClear, false);
    fail(els.askError, '');
    els.askStatus.textContent = '';
  }

  function addTurn(who, text) {
    const li = els.turn.content.firstElementChild.cloneNode(true);
    li.classList.add(who === 'You' ? 'mine' : 'theirs');
    li.querySelector('.who').textContent = who;
    li.querySelector('.said').textContent = text;
    els.talk.append(li);
    li.scrollIntoView({ block: 'nearest' });
    return li;
  }

  function addAnswer(question, data) {
    const li = addTurn('F3IL', data.reply);
    li.querySelector('.who').textContent = `F3IL · ${data.model} · ${((data.recall_ms + data.model_ms) / 1000).toFixed(1)} s`;
    if (data.sources.length) {
      const details = li.querySelector('.sources');
      details.querySelector('summary').textContent =
        `${data.sources.length} ${data.sources.length === 1 ? 'memory' : 'memories'} recalled`;
      const list = details.querySelector('ol');
      for (const s of data.sources) {
        const item = document.createElement('li');
        const ctx = document.createElement('span');
        ctx.className = 'ctx';
        ctx.textContent = s.context || 'no context';
        item.append(ctx, ` ${s.snippet}`);
        list.append(item);
      }
      show(details, true);
    }
    const save = li.querySelector('.t-save');
    const saved = li.querySelector('.t-saved');
    show(li.querySelector('.turn-actions'), true);
    save.addEventListener('click', async () => {
      save.disabled = true;
      saved.textContent = '';
      try {
        await api('/remember', { method: 'POST', body: JSON.stringify({
          content: `Conversation with F3IL (local model ${data.model}).\nQuestion: ${question}\nAnswer: ${data.reply}`,
          context: 'conversation', type: 'episodic', tags: 'chat,local-agent',
        }) });
        show(save, false);
        saved.textContent = 'Saved to memory.';
        load(true);
      } catch (err) {
        save.disabled = false;
        if (err instanceof AuthError) lock(err.message); else saved.textContent = err.message;
      }
    });
  }

  els.askForm.addEventListener('submit', async e => {
    e.preventDefault();
    const message = els.askInput.value.trim();
    if (!message) return;
    fail(els.askError, '');
    addTurn('You', message);
    show(els.askClear, true);
    els.askInput.value = '';
    els.askSend.disabled = true;
    els.askStatus.textContent = 'Thinking. The first answer can take a minute while the model loads.';
    try {
      const data = await api('/chat', { method: 'POST', body: JSON.stringify({ message, history }) });
      history.push({ role: 'user', content: message }, { role: 'assistant', content: data.reply });
      addAnswer(message, data);
    } catch (err) {
      if (err instanceof AuthError) { lock(err.message); return; }
      fail(els.askError, err.message);
      els.askInput.value = message;
    } finally {
      els.askSend.disabled = false;
      els.askStatus.textContent = '';
    }
  });
  els.askInput.addEventListener('keydown', e => {
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); els.askForm.requestSubmit(); }
  });
  els.askClear.addEventListener('click', resetTalk);

  // ── Tidy up: duplicates, merging and combining (the /lifecycle routes).
  // Every change here archives memories; none is deleted.
  function resetTidy() {
    els.groups.replaceChildren();
    els.archiveList.replaceChildren();
    els.archive.open = false;
    els.tidyStatus.textContent = '';
    fail(els.tidyError, '');
    fail(els.archiveError, '');
  }

  function buildGroup(g, index) {
    const li = els.group.content.firstElementChild.cloneNode(true);
    const q = sel => li.querySelector(sel);
    const error = q('.g-error');
    const status = q('.g-status');
    const form = q('.g-combine');
    q('.g-title').textContent = `${g.size} memories, ${g.kind === 'exact' ? 'identical text' : 'alike'}` +
      (g.size > g.memories.length ? ` (showing ${g.memories.length})` : '') +
      (g.numbers_differ ? ' — the numbers or dates differ, so these may be separate records' : '');
    li.classList.toggle('caution', Boolean(g.numbers_differ));
    const members = g.memories.map(m => {
      const row = els.member.content.firstElementChild.cloneNode(true);
      row.querySelector('.ctx').textContent = m.context || 'no context';
      const time = row.querySelector('time');
      time.textContent = when(m.timestamp);
      time.dateTime = m.timestamp || '';
      row.querySelector('.m-sim').textContent = m.id === g.keep ? 'fullest text' : `${Math.round(m.similarity * 100)}% alike`;
      row.querySelector('.content').textContent = m.content;
      const keep = row.querySelector('.m-keep');
      keep.name = `keep-${index}`;
      keep.checked = m.id === g.keep;
      q('.g-members').append(row);
      return { id: m.id, use: row.querySelector('.m-use'), keep };
    });
    const busy = on => { for (const el of li.querySelectorAll('button, input, textarea')) el.disabled = on; };
    const chosen = () => members.filter(m => m.use.checked);

    async function run(work) {
      fail(error, '');
      busy(true);
      try {
        await work();
      } catch (err) {
        if (err instanceof AuthError) lock(err.message); else fail(error, err.message);
      } finally {
        busy(false);
        status.textContent = '';
      }
    }
    function done(message) {
      li.replaceChildren(Object.assign(document.createElement('p'), { className: 'hint', textContent: message }));
      load(true);
      loadArchive();
    }

    q('.g-merge').addEventListener('click', () => run(async () => {
      const picked = chosen();
      const keeper = picked.find(m => m.keep.checked);
      if (!keeper) throw new Error('Pick the memory to keep, and include it.');
      if (picked.length < 2) throw new Error('Include at least two memories.');
      const remove = picked.filter(m => m !== keeper).map(m => m.id);
      await api('/lifecycle/merge', { method: 'POST', body: JSON.stringify({ keep: keeper.id, remove }) });
      done(`Kept one memory and archived ${remove.length}.`);
    }));

    q('.g-propose').addEventListener('click', () => run(async () => {
      const ids = chosen().map(m => m.id);
      if (ids.length < 2) throw new Error('Include at least two memories.');
      status.textContent = 'Asking the local model…';
      const data = await api('/lifecycle/propose', { method: 'POST', body: JSON.stringify({ ids }) });
      q('.g-text').value = data.content;
      q('.g-model').textContent = `Written by ${data.model} in ${(data.model_ms / 1000).toFixed(1)} s. Check it against the memories above before saving.` +
        (data.cut_short.length ? ' One or more long memories were cut short for the model, so compare carefully.' : '');
      form.dataset.ids = JSON.stringify(ids);
      show(form, true);
      show(q('.g-actions'), false);
    }));

    q('.g-cancel').addEventListener('click', () => { show(form, false); show(q('.g-actions'), true); fail(error, ''); });
    form.addEventListener('submit', e => {
      e.preventDefault();
      run(async () => {
        const ids = JSON.parse(form.dataset.ids);
        await api('/lifecycle/consolidate', { method: 'POST', body: JSON.stringify({ ids, content: q('.g-text').value }) });
        done(`Saved one combined memory and archived ${ids.length}.`);
      });
    });
    return li;
  }

  async function findGroups(threshold, label) {
    fail(els.tidyError, '');
    els.tidyStatus.textContent = 'Looking…';
    els.tidyDupes.disabled = els.tidyRelated.disabled = true;
    try {
      const data = await api(`/lifecycle/duplicates?threshold=${threshold}`);
      els.groups.replaceChildren(...data.groups.map(buildGroup));
      els.tidyStatus.textContent = data.groups.length
        ? `${data.groups.length} ${data.groups.length === 1 ? 'group' : 'groups'} of ${label} memories among ${data.scanned}.`
        : `No ${label} memories among ${data.scanned}.`;
    } catch (err) {
      els.tidyStatus.textContent = '';
      if (err instanceof AuthError) lock(err.message); else fail(els.tidyError, err.message);
    } finally {
      els.tidyDupes.disabled = els.tidyRelated.disabled = false;
    }
  }

  async function loadArchive() {
    fail(els.archiveError, '');
    try {
      const data = await api('/lifecycle/archive?limit=100');
      els.archiveSummary.textContent = `Archive (${data.total})`;
      els.archiveList.replaceChildren(...data.archived.map(m => {
        const li = document.createElement('li');
        li.className = 'mem';
        const meta = Object.assign(document.createElement('div'), { className: 'meta' });
        const ctx = Object.assign(document.createElement('span'), { className: 'ctx', textContent: m.context || 'no context' });
        const why = document.createElement('span');
        why.textContent = `${m.reason === 'duplicate' ? 'merged as a duplicate' : 'combined'} ${when(m.archived_at)}`;
        meta.append(ctx, why);
        const content = Object.assign(document.createElement('p'), { className: 'content clamped', textContent: m.content });
        const button = Object.assign(document.createElement('button'), { type: 'button', className: 'ghost', textContent: 'Restore' });
        const actions = Object.assign(document.createElement('div'), { className: 'actions row-actions' });
        actions.append(button);
        button.addEventListener('click', async () => {
          button.disabled = true;
          try {
            await api('/lifecycle/restore', { method: 'POST', body: JSON.stringify({ id: m.id }) });
            await loadArchive();
            load(true);
          } catch (err) {
            button.disabled = false;
            if (err instanceof AuthError) lock(err.message); else fail(els.archiveError, err.message);
          }
        });
        li.append(meta, content, actions);
        return li;
      }));
    } catch (err) {
      if (err instanceof AuthError) lock(err.message); else fail(els.archiveError, err.message);
    }
  }

  els.tidyDupes.addEventListener('click', () => findGroups(0.92, 'duplicate'));
  els.tidyRelated.addEventListener('click', () => findGroups(0.78, 'related'));

  function describe() {
    const shown = els.list.children.length;
    els.count.textContent = total === 0 ? 'No memories match.' : `Showing ${shown} of ${total}`;
    show(els.more, shown < total);
  }

  function params(extra) {
    const p = new URLSearchParams(extra);
    if (els.q.value.trim()) p.set('query', els.q.value.trim());
    if (els.fContext.value) p.set('context', els.fContext.value);
    if (els.fType.value) p.set('type', els.fType.value);
    if (els.fFlagged.value) p.set('flagged', els.fFlagged.value);
    return p;
  }

  async function load(reset) {
    const mine = ++request;
    if (reset) offset = 0;
    fail(els.listError, '');
    try {
      const data = await api(`/memories?${params({ limit: PAGE, offset })}`);
      if (mine !== request) return true;
      if (reset) els.list.replaceChildren();
      for (const m of data.memories) els.list.append(buildRow(m));
      offset += data.memories.length;
      total = data.total;
      setFacets(data.facets);
      describe();
      return true;
    } catch (err) {
      if (err instanceof AuthError) { lock(err.message); return false; }
      fail(els.listError, err.message);
      return true;
    }
  }

  async function refreshFacets() {
    try {
      const data = await api(`/memories?${params({ limit: 1, offset: 0 })}`);
      setFacets(data.facets);
    } catch { /* the list itself reports errors */ }
  }

  async function open() {
    show(els.gate, false);
    show(els.vault, true); show(els.stats, true); show(els.lock, true);
    await load(true);
    if (token) loadArchive();
  }

  els.gateForm.addEventListener('submit', async e => {
    e.preventDefault();
    const value = els.token.value.trim();
    if (!value) return fail(els.gateError, 'Paste the token first.');
    token = value;
    sessionStorage.setItem(KEY, token);
    fail(els.gateError, '');
    await open();
  });
  els.lock.addEventListener('click', () => lock(''));
  els.more.addEventListener('click', () => load(false));

  let timer = 0;
  els.q.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(() => load(true), 250); });
  for (const select of [els.fContext, els.fType, els.fFlagged]) select.addEventListener('change', () => load(true));
  $('filters').addEventListener('submit', e => { e.preventDefault(); load(true); });

  if (token) open(); else lock('');
})();
