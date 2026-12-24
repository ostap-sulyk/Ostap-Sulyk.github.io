/*
 * Stands in for Code.gs on the website: the page's google.script.run calls land here and go straight
 * from the browser to the visitor's own sheet. Nothing passes through a server of ours.
 *
 * The only permission asked for is drive.file, which reaches just the sheets a visitor picks
 * or creates on this site, never the rest of their Drive.
 */
(() => {
  const CFG = window.CHARTS_CONFIG || {};
  const SCOPE = 'https://www.googleapis.com/auth/drive.file';
  const SHEETS = 'https://sheets.googleapis.com/v4/spreadsheets';

  // The same layout Code.gs reads. Keep the two in step.
  const ROOM = 5;
  const COL = { date: 1, loan: 2, portfolio: 3, rate: 4, charges: 5, dividends: 6, profit: 7, ticker: 9, price: 10, units: 11, target: 14, toBuy: 15, goal: 20, goalTarget: 21, goalNow: 22, input: 29, available: 32, lived: 33 };
  const MONTH_FIELDS = ['loan', 'portfolio', 'rate', 'charges', 'dividends', 'available'];
  // Margin health came later than the rest of the sheet, so its headings are added the first time something is saved.
  const AVAILABLE = 'margin available', LIVED = 'margin target', LIMIT = 'margin limit', CHECKED = 'margin checked';
  // Then the ticker, e.g. "color XEQT".
  const COLOR = 'color ';
  const PERIODS = ['1W', '1M', '3M', '6M', '1Y'];
  const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

  const store = {
    get(key) { try { return JSON.parse(localStorage.getItem(key)); } catch { return null; } },
    set(key, value) { try { value === null ? localStorage.removeItem(key) : localStorage.setItem(key, JSON.stringify(value)); } catch {} }
  };
  // Tokens last an hour and stay in this tab only.
  const tokenStore = {
    get() { try { const t = JSON.parse(sessionStorage.getItem('charts-token')); return t && t.expires > Date.now() + 60000 ? t.value : null; } catch { return null; } },
    set(value, seconds) { try { value ? sessionStorage.setItem('charts-token', JSON.stringify({ value, expires: Date.now() + seconds * 1000 })) : sessionStorage.removeItem('charts-token'); } catch {} }
  };

  let token = tokenStore.get(), sheet = store.get('charts-sheet'), meta = null, waiting = [];

  /* ---------- Sign-in and choosing a sheet ---------- */

  function script(src) {
    return new Promise((ok, bad) => {
      const s = document.createElement('script');
      s.src = src; s.async = true; s.onload = ok; s.onerror = () => bad(new Error("Couldn't reach Google. Check your connection and reload."));
      document.head.append(s);
    });
  }
  const gis = () => window.google?.accounts?.oauth2 ? Promise.resolve() : script('https://accounts.google.com/gsi/client');
  const pickerLib = () => window.google?.picker ? Promise.resolve()
    : script('https://apis.google.com/js/api.js').then(() => new Promise(ok => gapi.load('picker', ok)));

  // A token request opens a Google popup, so it must start from a click.
  function askForToken() {
    return gis().then(() => new Promise((ok, bad) => {
      google.accounts.oauth2.initTokenClient({
        client_id: CFG.clientId, scope: SCOPE,
        callback: r => {
          if (r.error || !google.accounts.oauth2.hasGrantedAllScopes(r, SCOPE)) return bad(new Error('Google sign-in was not completed.'));
          token = r.access_token; tokenStore.set(token, r.expires_in); ok();
        },
        error_callback: e => bad(new Error(e.type === 'popup_closed' ? 'The Google window was closed before signing in.' : "Google sign-in didn't open. Allow popups for this site and try again."))
      }).requestAccessToken({ prompt: '' });
    }));
  }

  function pick() {
    return pickerLib().then(() => new Promise(ok => {
      const view = new google.picker.DocsView(google.picker.ViewId.SPREADSHEETS).setMode(google.picker.DocsViewMode.LIST);
      new google.picker.PickerBuilder()
        .addView(view).setOAuthToken(token).setDeveloperKey(CFG.apiKey).setAppId(CFG.appId)
        .setTitle('Pick your charts sheet')
        .setCallback(r => {
          if (r.action === google.picker.Action.PICKED) ok({ id: r.docs[0].id, name: r.docs[0].name });
          if (r.action === google.picker.Action.CANCEL) ok(null);
        })
        .build().setVisible(true);
    }));
  }

  function useSheet(chosen) {
    sheet = chosen; meta = null;
    store.set('charts-sheet', chosen);
  }

  /*
   * One sheet per Google account. The chosen sheet carries a Drive app property, so signing in on
   * another device finds it again. drive.file only lists files this site created or was given,
   * which is why the name fallback can't match an unrelated sheet the visitor never picked here.
   */
  const DRIVE = 'https://www.googleapis.com/drive/v3/files';
  async function drive(path, init = {}) {
    const res = await fetch(DRIVE + path, { ...init, headers: { Authorization: 'Bearer ' + token, ...(init.body && { 'Content-Type': 'application/json' }) } });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(json.error?.message || `Google Drive answered ${res.status}.`);
    return json;
  }
  async function findMine() {
    const q = "mimeType='application/vnd.google-apps.spreadsheet' and trashed=false and "
      + "(appProperties has { key='chartsSite' and value='1' } or name='Charts tracker')";
    const r = await drive('?' + new URLSearchParams({ q, orderBy: 'modifiedTime desc', pageSize: '20', fields: 'files(id,name,appProperties)' }));
    const files = r.files || [];
    const chosenAt = f => f.appProperties?.chartsSite === '1' ? Number(f.appProperties.chartsChosen) || 1 : 0;
    const best = files.slice().sort((a, b) => chosenAt(b) - chosenAt(a))[0];
    return best ? { id: best.id, name: best.name } : null;
  }
  // Marking is a nicety for the next device, so a failure here shouldn't stop the page.
  function markMine(id) {
    return drive('/' + encodeURIComponent(id) + '?fields=id', { method: 'PATCH', body: JSON.stringify({ appProperties: { chartsSite: '1', chartsChosen: String(Date.now()) } }) })
      .catch(e => console.warn('Could not mark the sheet as yours:', e.message));
  }

  /** Resolves once there is a token and a sheet, showing the setup dialog until there are. */
  function ready() {
    if (token && sheet) return Promise.resolve();
    return new Promise(ok => { waiting.push(ok); settle(); });
  }
  // Drive decides which sheet is the account's, once per page load: a sheet this browser
  // remembers may be an old one, or belong to another account that signed in here before.
  let looking = null, checked = false;
  async function settle() {
    if (token && !checked) {
      looking = looking || findMine().catch(e => { console.warn('Could not look for your sheet:', e.message); return undefined; });
      const found = await looking;
      looking = null;
      if (found !== undefined) checked = true;
      if (found && found.id !== sheet?.id) { useSheet(found); markMine(found.id); }
    }
    if (!token || !sheet) return showSetup();
    setup.close();
    nameButton();
    waiting.splice(0).forEach(ok => ok());
  }

  const setup = document.createElement('dialog');
  setup.id = 'setup';
  setup.setAttribute('aria-labelledby', 'setupTitle');
  setup.oncancel = event => { if (!token || !sheet) event.preventDefault(); };
  document.body.append(setup);

  const css = document.createElement('style');
  css.textContent = `
    #setup p { color: var(--soft); margin-bottom: 14px; }
    #setup .actions { flex-wrap: wrap; }
    #setup .stack { display: grid; gap: 10px; margin: 6px 0 4px; }
    #setup .stack button { width: 100%; }
    #setup .box { margin: 6px 0 14px; }
    #setup a { color: var(--accent); }
    #sheetName { max-width: 30vw; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  `;
  document.head.append(css);

  function el(tag, props = {}, ...kids) {
    const node = Object.assign(document.createElement(tag), props);
    node.append(...kids);
    return node;
  }
  function busyButton(button, text, work) {
    button.onclick = async () => {
      const label = button.textContent, error = setup.querySelector('.error');
      button.disabled = true; button.textContent = text; error.hidden = true;
      try { await work(); } catch (e) { error.textContent = e.message; error.hidden = false; }
      button.disabled = false; button.textContent = label;
    };
  }

  function showSetup(managing) {
    const error = el('p', { className: 'error', role: 'alert', hidden: true });
    if (!CFG.clientId) {
      setup.replaceChildren(el('h2', { id: 'setupTitle' }, 'Almost there'), el('p', {}, 'This copy of the site has no Google client ID yet. Fill in config.js, as the README explains.'));
    } else if (!token) {
      const go = el('button', { className: 'save', type: 'button' }, 'Continue with Google');
      busyButton(go, 'Waiting for Google…', () => askForToken().then(settle));
      setup.replaceChildren(
        el('h2', { id: 'setupTitle' }, sheet ? 'Welcome back' : 'Track your dividends'),
        el('p', {}, sheet
          ? 'Sign in again to open your sheet. Google keeps you signed in here for an hour at a time.'
          : 'Sign in with Google to chart your own sheet. Your numbers stay in your Google Drive: this site has no server, and it can only open sheets you pick or create here.'),
        error, el('div', { className: 'actions' }, go));
    } else {
      const make = el('button', { className: 'save', type: 'button' }, 'Create my sheet');
      const open = el('button', { type: 'button' }, sheet ? 'Use a different sheet' : 'Use a sheet I already have');
      busyButton(make, 'Creating your sheet…', async () => {
        const made = (await findMine()) || await createSheet();
        useSheet(made); await markMine(made.id); settle(); reload();
      });
      busyButton(open, 'Opening Google Drive…', async () => {
        setup.close();
        const chosen = await pick();
        if (!chosen) return showSetup();
        useSheet(chosen);
        try { await tables_(); } catch (e) { useSheet(null); throw e; }
        await markMine(chosen.id);
        settle(); reload();
      });
      const kids = [
        el('h2', { id: 'setupTitle' }, managing ? 'Your sheet' : 'Pick your sheet'),
        el('p', {}, managing && sheet
          ? el('span', {}, 'Charts come from ', el('a', { href: `https://docs.google.com/spreadsheets/d/${sheet.id}/edit`, target: '_blank', rel: 'noopener' }, sheet.name || 'your sheet'), '. Every device you sign in on opens this sheet.')
          : 'This site keeps your numbers in one sheet in your Google Drive. You add your funds and months once it opens.'),
        el('div', { className: 'stack' }, ...(sheet ? [open] : [make, open])), error
      ];
      const actions = el('div', { className: 'actions' });
      if (managing) {
        const out = el('button', { type: 'button' }, 'Sign out');
        out.onclick = signOut;
        actions.append(out);
        if (sheet) { const close = el('button', { className: 'save', type: 'button' }, 'Close'); close.onclick = () => setup.close(); actions.append(close); }
      }
      if (actions.children.length) kids.push(actions);
      setup.replaceChildren(...kids);
    }
    if (!setup.open) setup.showModal();
  }

  function signOut() {
    if (token && window.google?.accounts?.oauth2) google.accounts.oauth2.revoke(token, () => {});
    token = null; tokenStore.set(null);
    useSheet(null);
    location.reload();
  }

  // The page reads the sheet once on load. A sheet chosen afterwards needs a fresh read.
  function reload() { document.getElementById('refresh')?.click(); }

  function nameButton() {
    let button = document.getElementById('sheetName');
    if (!button) {
      button = el('button', { id: 'sheetName', type: 'button', title: 'Your sheet' });
      button.onclick = () => showSetup(true);
      document.getElementById('refresh')?.before(button);
    }
    button.textContent = sheet?.name || 'Your sheet';
  }

  /* ---------- Talking to the Sheets API ---------- */

  async function api(path, { method = 'GET', query, body } = {}, retried) {
    await ready();
    const url = new URL(SHEETS + path);
    Object.entries(query || {}).forEach(([k, v]) => [].concat(v).forEach(x => url.searchParams.append(k, x)));
    const res = await fetch(url, { method, headers: { Authorization: 'Bearer ' + token, ...(body && { 'Content-Type': 'application/json' }) }, body: body && JSON.stringify(body) });
    const json = await res.json().catch(() => ({}));
    if (res.status === 401 && !retried) { token = null; tokenStore.set(null); return api(path, { method, query, body }, true); }
    if ((res.status === 403 || res.status === 404) && path.startsWith('/' + sheet?.id)) {
      useSheet(null);
      throw new Error("This site can no longer open that sheet. Pick it again, or make a new one.");
    }
    if (!res.ok) throw new Error(json.error?.message || `Google answered ${res.status}.`);
    return json;
  }
  const at = () => '/' + encodeURIComponent(sheet.id);
  const sleep = ms => new Promise(ok => setTimeout(ok, ms));

  function letter(column) {
    let s = '';
    for (let n = column; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + (n - 1) % 26) + s;
    return s;
  }
  const a1 = (row, column) => letter(column) + row;

  async function info() {
    if (!meta) {
      const r = await api(at(), { query: { fields: 'properties(title,timeZone),sheets.properties(sheetId,title,gridProperties.columnCount)' } });
      const main = r.sheets.find(s => s.properties.title === 'Sheet1');
      if (!main) throw new Error('That sheet has no tab named Sheet1. Pick a sheet made on this site.');
      meta = { zone: r.properties.timeZone, sheetId: main.properties.sheetId, columns: main.properties.gridProperties?.columnCount || 0 };
      if (sheet.name !== r.properties.title) { sheet.name = r.properties.title; store.set('charts-sheet', sheet); nameButton(); }
    }
    return meta;
  }

  function pad(rows, width) { return (rows || []).map(r => { const out = r.slice(); while (out.length < width) out.push(''); return out; }); }

  /** Reads all of Sheet1 at once, values and formulas both. */
  async function tables_() {
    const [m, values, formulas] = await Promise.all([
      info(),
      api(at() + '/values:batchGet', { query: { ranges: ['Sheet1', "'DipFinder data'!A4:F8"], valueRenderOption: 'UNFORMATTED_VALUE', dateTimeRenderOption: 'SERIAL_NUMBER' } }),
      api(at() + '/values:batchGet', { query: { ranges: 'Sheet1', valueRenderOption: 'FORMULA' } })
    ]);
    const main = values.valueRanges[0].values || [], forms = formulas.valueRanges[0].values || [];
    const width = Math.max(COL.lived, ...main.map(r => r.length), ...forms.map(r => r.length));
    const t = { ...m, values: pad(main, width), formulas: pad(forms, width), dips: pad(values.valueRanges[1].values, 6) };
    const head = t.values.findIndex(r => r[0] === 'Date') + 1;
    if (!head) throw new Error('There is no "Date" heading in column A of Sheet1.');
    return Object.assign(t, { head, first: head + 1, lastRow: t.values.length });
  }

  function block_(t, row, column, rows, columns) {
    return t.values.slice(row - 1, row - 1 + rows).map(r => r.slice(column - 1, column - 1 + columns));
  }
  function cell_(t, row, column) { return row > 0 && row <= t.values.length ? t.values[row - 1][column - 1] : ''; }
  function formula_(t, row, column) {
    const f = row > 0 && row <= t.formulas.length ? t.formulas[row - 1][column - 1] : '';
    return typeof f === 'string' && f.startsWith('=') ? f : '';
  }
  // With serial numbers, dates arrive as plain numbers. Column A holds nothing else below the headings.
  const isDate = v => typeof v === 'number';
  function dayOf(serial) { return new Date(Date.UTC(1899, 11, 30) + Math.round(serial * 86400000)); }
  function monthId_(serial) { const d = dayOf(serial); return d.getUTCFullYear() + '-' + String(d.getUTCMonth() + 1).padStart(2, '0'); }
  function today(zone) {
    const parts = new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date());
    return ['year', 'month', 'day'].map(type => parts.find(p => p.type === type).value).join('-');
  }
  const nowId = zone => today(zone).slice(0, 7);
  function isTicker_(r) { return typeof r[0] === 'string' && r[0] !== '' && !r[0].startsWith('#'); }
  function newestLoan_(rows) { return rows.reduce((found, r) => num_(r[1]) === null ? found : r[1], null); }
  function goalRow_(t, name) {
    const i = block_(t, t.first, COL.goal, 2, 1).findIndex(r => r[0] === name);
    return i < 0 ? 0 : t.first + i;
  }
  function amount_(value) {
    if (typeof value !== 'number' || !isFinite(value) || value < 0) throw new Error('Please enter a number that is 0 or more.');
    return value;
  }
  function target_(value) {
    if (!(amount_(value) > 0 && value <= 1)) throw new Error('Each target must be above 0% and no more than 100%.');
    return value;
  }
  function num_(value) { return typeof value === 'number' && isFinite(value) ? value : null; }
  function cleanTicker(text) {
    const ticker = String(text).trim().toUpperCase();
    if (!/^[A-Z][A-Z0-9.]{0,9}$/.test(ticker)) throw new Error(`"${ticker}" is not a ticker. Use the letters the TSX lists it under, like XDIV.`);
    return ticker;
  }

  /** Each cell is { row, column } with value (null empties it) or formula. */
  async function commit(cells) {
    const raw = [], typed = [], empty = [];
    cells.forEach(c => {
      const range = 'Sheet1!' + a1(c.row, c.column);
      if (c.formula) typed.push({ range, values: [[c.formula]] });
      else if (c.value === null || c.value === undefined) empty.push(range);
      else raw.push({ range, values: [[c.value]] });
    });
    if (raw.length) await api(at() + '/values:batchUpdate', { method: 'POST', body: { valueInputOption: 'RAW', data: raw } });
    if (typed.length) await api(at() + '/values:batchUpdate', { method: 'POST', body: { valueInputOption: 'USER_ENTERED', data: typed } });
    if (empty.length) await api(at() + '/values:batchClear', { method: 'POST', body: { ranges: empty } });
  }

  /** Checks every cell before writing any, so a problem leaves the sheet as it was. */
  function writable(t, cells) {
    cells.forEach(([row, column]) => {
      if (formula_(t, row, column)) throw new Error(`Cell ${a1(row, column)} holds a formula, so nothing was saved.`);
    });
    return cells.map(([row, column, value]) => ({ row, column, value }));
  }

  /* ---------- What Code.gs offers the page ---------- */

  async function getCharts() {
    const t = await tables_(), height = t.lastRow - t.head;

    const margin = hasMargin_(t), lived = hasTargets_(t);
    const months = block_(t, t.first, COL.date, height, COL.lived)
      .filter(r => isDate(r[0]))
      .map(([date, loan, portfolio, rate, charges, dividends, profit, ...rest]) => {
        const d = dayOf(date);
        return {
          id: monthId_(date), month: MONTHS[d.getUTCMonth()] + ' ' + d.getUTCFullYear(),
          loan: num_(loan), portfolio: num_(portfolio), rate: num_(rate), charges: num_(charges), dividends: num_(dividends),
          profit: charges === '' && dividends === '' ? null : profit === '' ? (num_(charges) || 0) + (num_(dividends) || 0) : num_(profit),
          available: margin ? num_(rest[COL.available - 8]) : null, target: lived ? num_(rest[COL.lived - 8]) : null
        };
      });

    const inputs = Object.fromEntries(block_(t, t.first, COL.input, 8, 2).map(([name, value]) => [name, num_(value)]));
    const ahead = { charges: inputs['charges/month'], dividends: inputs['dividends/month'], yield: inputs['yield on reinvested'],
    targetYield: num_(cell_(t, t.first, 19)) }; // "avg yield at target", what new money earns once bought toward the targets

    const checked = setting_(t, CHECKED);

    const funds = block_(t, t.first, COL.ticker, ROOM, 8)
      .filter(isTicker_)
      .map(([ticker, price, units, total, , target, , payout]) => ({ ticker, price: num_(price), units: num_(units), total: num_(total), target: num_(target), payout: num_(payout), color: isColor_(setting_(t, COLOR + ticker)) ? setting_(t, COLOR + ticker) : null }));
    const base = cell_(t, baseRow_(toBuy_(t)), COL.ticker) || null;

    const held = new Set(funds.map(f => f.ticker));
    const dips = t.dips
      .filter(r => isTicker_(r) && held.has(r[0]))
      .map(([ticker, ...changes]) => Object.assign({ ticker }, ...PERIODS.map((p, i) => ({ [p]: num_(changes[i]) }))));

    const goals = block_(t, t.first, COL.goal, 2, 3)
      .map(([name, target, current], i) => ({ name, target: num_(target), current: num_(current), typed: !formula_(t, t.first + i, COL.goalNow) }));

    const side = block_(t, t.first, COL.goal, height, 3), start = side.findIndex(r => r[0] === 'loan from');
    const tiers = (start < 0 ? [] : side.slice(start + 1))
      .filter(r => num_(r[0]) !== null && num_(r[1]) !== null)
      .map(([from, rate, name]) => ({ from, rate, name: String(name) }))
      .sort((a, b) => a.from - b.from);

    return JSON.stringify({
      months, ahead, funds, base, dips, goals, tiers, thisMonth: nowId(t.zone), room: ROOM, period: String(cell_(t, t.head - 1, COL.goal)),
      marginLimit: num_(setting_(t, LIMIT)), marginChecked: isDate(checked) ? dayOf(checked).toISOString().slice(0, 10) : checked || null
    });
  }

  async function saveMonth(id, changes) {
    const t = await tables_();
    await commitWide_(t, await monthCells_(t, id, changes));
    return getCharts();
  }

  async function saveMargin(id, { limit, ...month }) {
    const t = await tables_();
    const cells = limit === undefined ? [] : [...targetCells_(t, limit === null ? null : target_(limit)), ...settingCells_(t, LIMIT, limit)];
    await commitWide_(t, await monthCells_(t, id, month, cells));
    return getCharts();
  }

  /** Commits after adding the margin columns, which an older sheet may be too narrow for. */
  async function commitWide_(t, cells) {
    const width = Math.max(0, ...cells.map(c => c.column));
    if (t.columns && t.columns < width) {
      await api(at() + ':batchUpdate', { method: 'POST', body: { requests: [{ appendDimension: { sheetId: t.sheetId, dimension: 'COLUMNS', length: width - t.columns } }] } });
      meta = null;
    }
    await commit(cells);
  }

  async function monthCells_(t, id, changes, more = []) {
    const rows = block_(t, t.first, COL.date, t.lastRow - t.head, COL.dividends);
    const i = rows.findIndex(r => isDate(r[0]) && monthId_(r[0]) === id);
    if (i < 0) throw new Error('That month is no longer in the sheet. Press Refresh and try again.');
    const row = t.first + i, saved = rows[i].slice();

    const cells = writable(t, Object.keys(changes).map(key => {
      if (!MONTH_FIELDS.includes(key)) throw new Error('Unknown field: ' + key);
      const value = changes[key] === null ? null : amount_(changes[key]);
      saved[COL[key] - 1] = value === null ? '' : value;
      return [row, COL[key], key === 'charges' && value ? -value : value]; // The sheet keeps charges negative.
    }));

    if ('available' in changes) {
      if (!hasMargin_(t)) cells.push(...writable(t, [heading_(t, COL.available, 'Margin available')]));
      // Only this month's figure says how fresh the card is.
      if (changes.available !== null && id === nowId(t.zone)) {
        cells.push(...writable(t, settingCells_(t, CHECKED, today(t.zone))));
        if (!more.length) cells.push(...writable(t, targetCells_(t)));
      }
    }
    cells.push(...writable(t, more));

    const earned = saved[COL.charges - 1] !== '' || saved[COL.dividends - 1] !== '';
    if (earned && !formula_(t, row, COL.profit) && cell_(t, row, COL.profit) === '') cells.push({ row, column: COL.profit, formula: `=SUM(F${row},E${row})` });
    if (!earned && ('charges' in changes || 'dividends' in changes)) cells.push({ row, column: COL.profit, value: null });

    const before = newestLoan_(rows), after = newestLoan_(rows.map((r, j) => j === i ? saved : r)), goal = goalRow_(t, 'Loan');
    if (after !== null && after !== before && goal && !formula_(t, goal, COL.goalNow)) cells.push({ row: goal, column: COL.goalNow, value: after });
    return cells;
  }

  function hasMargin_(t) { return String(cell_(t, t.head, COL.available)).trim().toLowerCase() === AVAILABLE; }
  /** A heading's cell. The column has to be empty, so nothing of the owner's is written over. */
  function heading_(t, column, name) {
    if (t.values.some(r => (r[column - 1] ?? '') !== '')) throw new Error(`Column ${column === COL.lived ? 'AG' : 'AF'} of Sheet1 has something in it, so nothing was saved. ${name} goes there.`);
    return [t.head, column, name];
  }

  /**
   * Each month keeps the target it was lived by, so a new target leaves earlier months as they were. This month's row
   * follows the setting; earlier months still without one get the old target just before it changes.
   */
  function targetCells_(t, limit) {
    const now = nowId(t.zone), old = num_(setting_(t, LIMIT)), next = limit === undefined ? old : limit, kept = hasTargets_(t);
    const months = block_(t, t.first, COL.date, t.lastRow - t.head, COL.lived)
      .map((r, i) => ({ row: t.first + i, id: isDate(r[0]) ? monthId_(r[0]) : '', logged: num_(r[COL.loan - 1]) !== null && num_(r[COL.available - 1]) !== null, target: kept ? num_(r[COL.lived - 1]) : null }))
      .filter(m => m.id);
    const past = months.filter(m => m.id < now), since = past.findLastIndex(m => m.target !== null);
    const cells = old === null || next === old ? [] : past.slice(since + 1).filter(m => m.logged).map(m => [m.row, COL.lived, old]);
    const current = months.find(m => m.id === now);
    if (current && current.target !== next) cells.push([current.row, COL.lived, next]);
    if (cells.length && !kept) cells.push(heading_(t, COL.lived, 'Margin target'));
    return cells;
  }

  function hasTargets_(t) {
    return String(cell_(t, t.head, COL.lived)).trim().toLowerCase() === LIVED;
  }
  /** Settings sit under the projection inputs: a name and, beside it, its value. */
  function settingRow_(t, name) {
    const i = block_(t, t.first, COL.input, t.lastRow - t.head, 1).findIndex(r => r[0] === name);
    return i < 0 ? 0 : t.first + i;
  }
  function setting_(t, name) {
    const row = settingRow_(t, name);
    return row ? cell_(t, row, COL.input + 1) : '';
  }
  function settingCells_(t, name, value) {
    let row = settingRow_(t, name);
    if (row) return [[row, COL.input + 1, value]];
    const free = block_(t, t.first + 8, COL.input, t.lastRow - t.head - 8, 2).findIndex(r => r.join('') === '');
    if (free < 0) throw new Error('There is no empty row under the projection inputs of Sheet1, so nothing was saved.');
    row = t.first + 8 + free;
    t.values[row - 1][COL.input - 1] = name; // Taken, for the next setting saved with this one.
    return [[row, COL.input, name], [row, COL.input + 1, value]];
  }

  async function saveFunds(changes, added) {
    const t = await tables_(), tickers = block_(t, t.first, COL.ticker, ROOM, 1).map(r => r[0]);
    const cells = [], gone = [];
    let base = 0;
    Object.entries(changes).forEach(([ticker, c]) => {
      const row = t.first + tickers.indexOf(ticker);
      if (row < t.first) throw new Error(ticker + ' is no longer in the sheet. Press Refresh and try again.');
      if ('units' in c) cells.push([row, COL.units, amount_(c.units)]);
      if ('target' in c) cells.push([row, COL.target, target_(c.target)]);
      if ('color' in c) cells.push(...settingCells_(t, COLOR + ticker, color_(c.color)));
      if (c.base) base = row;
      if (c.gone) {
        gone.push(row);
        const setting = settingRow_(t, COLOR + ticker);
        if (setting) cells.push([setting, COL.input, null], [setting, COL.input + 1, null]);
      }
    });
    if (added?.color) cells.push(...settingCells_(t, COLOR + cleanTicker(added.ticker), color_(added.color)));
    const kept = tickers.map((ticker, i) => isTicker_([ticker]) ? t.first + i : 0).filter(row => row && !gone.includes(row));
    if (gone.length && !kept.length) throw new Error('Keep at least one ticker.');
    if (gone.includes(base || baseRow_(toBuy_(t)))) base = kept[0];
    const checked = writable(t, cells);
    const undo = added ? await addFund_(t, tickers, added) : null;
    try { await commit(checked); } catch (e) { if (undo) await undo(); throw e; }
    // An added row's formula isn't in t yet.
    if (base) await commit(toBuy_(added ? await tables_() : t).map((formula, i) =>
      baseRow_([formula]) && { row: t.first + i, column: COL.toBuy, formula: rebase_(formula, base) }).filter(Boolean));
    if (gone.length) await api(at() + '/values:batchClear', { method: 'POST', body: { ranges: gone.map(row => `Sheet1!${a1(row, COL.ticker)}:${a1(row, COL.ticker + 8)}`) } });
    return getCharts();
  }

  /** A ticker's own colour, as #b9636d. */
  function color_(value) {
    if (!isColor_(value)) throw new Error('Each color must look like #b9636d.');
    return value;
  }
  function isColor_(value) { return /^#[0-9a-f]{6}$/i.test(value); }

  /** The row that "to buy" sizes every other fund against. 0 when the column holds something else. */
  function baseRow_(formulas) {
    return Number(formulas.map(f => /^=IF\(I\d+=\$I\$(\d+),"base",/.exec(f)).find(Boolean)?.[1]) || 0;
  }
  /** A "to buy" formula sized against another row. */
  function rebase_(formula, row) { return formula.replace(/\$([ILN])\$\d+/g, `$$$1$$${row}`); }

  function toBuy_(t) {
    return Array.from({ length: ROOM }, (_, i) => formula_(t, t.first + i, COL.toBuy));
  }

  async function addFund_(t, tickers, added) {
    const ticker = cleanTicker(added.ticker);
    if (tickers.includes(ticker)) throw new Error(ticker + ' is already in your sheet.');
    target_(added.target);
    amount_(added.units);
    const free = tickers.indexOf(''), from = tickers.findIndex(Boolean);
    if (free < 0) throw new Error(`Your sheet has room for ${ROOM} tickers, and all ${ROOM} are in use.`);
    const row = t.first + free, source = t.first + from;
    if (block_(t, row, COL.ticker, 1, 9)[0].join('') !== '') throw new Error(`Row ${row} of the stocks table has something in it, so nothing was saved.`);

    const span = `Sheet1!${a1(row, COL.ticker)}:${a1(row, COL.ticker + 8)}`;
    const undo = () => api(at() + '/values:batchClear', { method: 'POST', body: { ranges: [span] } });
    const grid = r => ({ sheetId: t.sheetId, startRowIndex: r - 1, endRowIndex: r, startColumnIndex: COL.ticker - 1, endColumnIndex: COL.ticker + 8 });
    try {
      if (from < 0) await commit(fundRow(row, t.first));
      else await api(at() + ':batchUpdate', { method: 'POST', body: { requests: [{ copyPaste: { source: grid(source), destination: grid(row), pasteType: 'PASTE_NORMAL' } }] } });
      await commit([
        { row, column: COL.ticker, value: ticker },
        { row, column: COL.price, formula: `=GOOGLEFINANCE("TSE:"&I${row},"price")` },
        { row, column: COL.units, value: added.units },
        { row, column: COL.target, value: added.target }
      ]);
      // One ticker without a published payout would otherwise turn the average yield and the projections into errors.
      const copied = await api(at() + '/values:batchGet', { query: { ranges: `Sheet1!P${row}:Q${row}`, valueRenderOption: 'FORMULA' } });
      const wraps = ((copied.valueRanges[0].values || [])[0] || []).map((f, j) =>
        typeof f === 'string' && f.startsWith('=') && !f.startsWith('=IFERROR(') ? { row, column: 16 + j, formula: `=IFERROR(${f.slice(1)},"")` } : null).filter(Boolean);
      if (wraps.length) await commit(wraps);
      let price = null;
      for (let tries = 0; price === null && tries < 8; tries++) {
        if (tries) await sleep(1500);
        const r = await api(at() + '/values:batchGet', { query: { ranges: 'Sheet1!' + a1(row, COL.price), valueRenderOption: 'UNFORMATTED_VALUE' } });
        price = num_(((r.valueRanges[0].values || [])[0] || [])[0]);
      }
      if (!price) throw new Error(`Google Finance has no TSX price for ${ticker}, so nothing was saved. Check the ticker, or try again in a minute.`);
      await coverAllFunds_(t);
    } catch (e) { await undo(); throw e; }
    return undo;
  }

  const payout = r => `=IFERROR(VALUE(REGEXEXTRACT(TO_TEXT(INDEX(IMPORTXML("https://stockanalysis.com/quote/tsx/"&I${r}&"/dividend/","//main//div[starts-with(normalize-space(.),'Annual Dividend')]/div[contains(@class,'font-semibold')]"),1,1)),"[0-9.]+")),"")`;
  const yieldOf = r => `=IFERROR(VALUE(INDEX(IMPORTXML("https://stockanalysis.com/quote/tsx/"&I${r}&"/dividend/","//main//div[starts-with(normalize-space(.),'Dividend Yield')]/div[contains(@class,'font-semibold')]"),1,1)),"")`;
  /** One stocks row's formulas. The first fund in the table is the base the others are sized against. */
  function fundRow(r, first) {
    const last = first + ROOM - 1;
    return [
      { row: r, column: 12, formula: `=J${r}*K${r}` },
      { row: r, column: 13, formula: `=IFERROR(L${r}/SUM($L$${first}:$L$${last}),0)` },
      { row: r, column: 15, formula: `=IF(I${r}=$I$${first},"base",MAX(0,ROUND($L$${first}/$N$${first}*N${r}/J${r})-K${r}))` },
      { row: r, column: 16, formula: payout(r) },
      { row: r, column: 17, formula: yieldOf(r) }
    ];
  }

  async function coverAllFunds_(t) {
    const reinvested = block_(t, t.first, COL.input, 8, 1).findIndex(r => r[0] === 'yield on reinvested'), goal = goalRow_(t, 'Portfolio');
    const last = t.first + ROOM - 1, cells = [];
    [goal && [goal, COL.goalNow], reinvested >= 0 && [t.first + reinvested, COL.input + 1]].filter(Boolean).forEach(([row, column]) => {
      const formula = formula_(t, row, column);
      const whole = formula.replace(/^(=(?:SUM|AVERAGE)\(([LQ])(\d+):\2)(\d+)\)$/, (all, begin, l, first, end) =>
        Number(first) === t.first && Number(end) < last ? begin + last + ')' : all);
      if (whole !== formula) cells.push({ row, column, formula: whole });
    });
    if (cells.length) await commit(cells);
  }

  async function saveGoals(changes) {
    const t = await tables_(), cells = [];
    Object.entries(changes).forEach(([name, c]) => {
      const row = goalRow_(t, name);
      if (!row) throw new Error(name + ' is no longer in the goals table. Press Refresh and try again.');
      if ('target' in c) {
        if (!(amount_(c.target) > 0)) throw new Error('Each goal must be above 0.');
        cells.push([row, COL.goalTarget, c.target]);
      }
      if ('current' in c) cells.push([row, COL.goalNow, amount_(c.current)]);
    });
    await commit(writable(t, cells));
    return getCharts();
  }

  /* ---------- A new sheet laid out the way the page reads it ---------- */

  async function createSheet() {
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'America/Toronto';
    const made = await fetchJSON(SHEETS, {
      properties: { title: 'Charts tracker', timeZone: zone, locale: 'en_CA' },
      sheets: [
        { properties: { sheetId: 0, title: 'Sheet1', gridProperties: { rowCount: 200, columnCount: 33, frozenRowCount: 2 } } },
        { properties: { sheetId: 1, title: 'DipFinder data', gridProperties: { rowCount: 20, columnCount: 12 } } }
      ]
    });
    const id = made.spreadsheetId, base = '/' + encodeURIComponent(id);
    const t = template();
    await fetchJSON(SHEETS + base + '/values:batchUpdate', { valueInputOption: 'USER_ENTERED', data: t.values });
    await fetchJSON(SHEETS + base + ':batchUpdate', { requests: t.requests });
    return { id, name: 'Charts tracker' };
  }
  // The new sheet is not the chosen one yet, so these calls skip api()'s sheet checks.
  async function fetchJSON(url, body) {
    const res = await fetch(url, { method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error("Couldn't create the sheet: " + (json.error?.message || res.status));
    return json;
  }

  function template() {
    const values = [], put = (range, rows) => values.push({ range, values: rows });
    const site = location.origin + location.pathname;
    const MONTHS_AHEAD = 60, last = 2 + MONTHS_AHEAD;

    put('Sheet1!A1', [[`=HYPERLINK("${site}","Open charts")`]]);
    put('Sheet1!S1:T1', [['DipFinder period', '3M']]);
    put('Sheet1!A2:AD2', [['Date', 'Loan', 'Portfolio', 'Rate', 'Charges', 'Dividends', 'Profit', 'Sum', 'ticker', 'price', 'units', 'total', 'percentage', 'target', 'to buy', 'payout/yr', 'yield',
      'avg yield now', 'avg yield at target', 'goal', 'target', 'current', 'progress', 'remaining', 'Projected charges', 'Projected dividends', 'Projected profit', '', 'projection input', 'value']]);

    const now = new Date(), rows = [];
    for (let i = 0; i < MONTHS_AHEAD; i++) {
      const d = new Date(now.getFullYear(), now.getMonth() + i, 1), r = 3 + i;
      rows.push([`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-01`]);
      put(`Sheet1!Y${r}:AA${r}`, [[
        `=IF(AND($A${r}<>"",$A${r}>$AD$3),$AD$9,)`,
        `=IF(AND($A${r}<>"",$A${r}>$AD$3),$AD$8+SUMIFS(AA$2:AA${r - 1},$A$2:$A${r - 1},">"&$AD$3,AA$2:AA${r - 1},">0")*$AD$10/12,)`,
        `=IF($A${r}="",,IF($A${r}>$AD$3,Y${r}+Z${r},IF($A${r}=$AD$3,G${r},)))`
      ]]);
    }
    put(`Sheet1!A3:A${last}`, rows);
    put('Sheet1!H3', [['=SUM(F3:F)']]);

    put('Sheet1!R3:S3', [['=IFERROR(SUMPRODUCT(L3:L7,Q3:Q7)/SUM(L3:L7),0)', '=IFERROR(SUMPRODUCT(N3:N7,Q3:Q7)/SUM(N3:N7),0)']]);

    put('Sheet1!T3:X4', [
      ['Loan', 100000, '=IFERROR(INDEX(FILTER(B3:B,B3:B<>""),COUNT(B3:B)),0)', '=IF(U3=0,0,V3/U3)', '=MAX(0,1-W3)'],
      ['Portfolio', 100000, '=SUM(L3:L7)', '=IF(U4=0,0,V4/U4)', '=MAX(0,1-W4)']
    ]);
    // Typical Canadian broker margin rates by loan size. Each person should check their own.
    put('Sheet1!T7:V16', [
      ['loan from', 'CAD rate', 'milestone'],
      [0, 0.0595, 'Starting Line'], [10000, 0.057, 'Off the Ground'], [50000, 0.0545, 'Halfway to Six Figures'], [100000, 0.049, 'Six-Figure Club'],
      [500000, 0.0455, 'Half a Million'], [1000000, 0.042, 'Seven Figures'], [2500000, 0.039, 'Heavyweight'], [5000000, 0.037, 'Halfway There'], [10000000, 0.0349, 'The Summit']
    ]);
    put('Sheet1!AC3:AD10', [
      ['latest month', '=IFERROR(MAX(FILTER(A3:A,F3:F<>"")),"")'],
      ['portfolio', '=V4'],
      ['avg yield', '=R3'],
      ['loan', '=V3'],
      ['interest rate', '=IFERROR(INDEX(FILTER(D3:D,D3:D<>""),COUNT(D3:D))/100,0)'],
      ['dividends/month', '=AD4*AD5/12'],
      ['charges/month', '=-AD6*AD7/12'],
      ['yield on reinvested', '=IFERROR(AVERAGE(Q3:Q7),0)']
    ]);

    const D = "'DipFinder data'";
    put(`${D}!A1`, [['DipFinder calculations: feeds the DipFinder chart. Prices come from Google Finance.']]);
    put(`${D}!J2`, [['chart data (auto-sorted)']]);
    put(`${D}!A3:L3`, [['ticker', '1W', '1M', '3M', '6M', '1Y', 'avg', 'source', '', 'ticker', '=Sheet1!$T$1&" dip"', '=Sheet1!$T$1&" gain"']]);
    const change = (c, r) => `=IF($A${r}="","",IFERROR(IF(N(Sheet1!$J${r - 1})<=0,"",LET(dt,SWITCH(${c}$3,"1W",TODAY()-7,"1M",EDATE(TODAY(),-1),"3M",EDATE(TODAY(),-3),"6M",EDATE(TODAY(),-6),"1Y",EDATE(TODAY(),-12)),gf,GOOGLEFINANCE($H${r},"close",dt-14,dt),past,IF(LEFT($H${r},4)="TSE:",INDEX(gf,ROWS(gf),2),IFERROR(LET(tbl,IMPORTHTML("https://stockanalysis.com/quote/tsx/"&$A${r}&"/history/","table",1),dts,INDEX(tbl,0,1),INDEX(FILTER(INDEX(tbl,0,5),ISNUMBER(dts),dts<=dt),1)),LET(fxr,GOOGLEFINANCE("CURRENCY:USDCAD","close",dt-14,dt),INDEX(gf,ROWS(gf),2)*INDEX(fxr,ROWS(fxr),2)))),Sheet1!$J${r - 1}/past-1)),""))`;
    for (let r = 4; r <= 8; r++) {
      put(`${D}!A${r}:H${r}`, [[`=IF(Sheet1!I${r - 1}="","",Sheet1!I${r - 1})`, ...'BCDEF'.split('').map(c => change(c, r)),
        `=IF(A${r}="","",IFERROR(AVERAGE(B${r}:F${r}),""))`, `=IF(A${r}="","",IF(A${r}="EIT.UN","OTCMKTS:ENDTF","TSE:"&A${r}))`]]);
    }
    put(`${D}!J4`, [[`=IFERROR(LET(pc,MATCH(Sheet1!$T$1,${D}!$B$3:$G$3,0),vals,INDEX(${D}!$B$4:$G$11,0,pc),tk,${D}!$A$4:$A$11,srt,SORT(FILTER(HSTACK(tk,vals),tk<>"",ISNUMBER(vals)),2,TRUE),sv,INDEX(srt,0,2),HSTACK(INDEX(srt,0,1),MAP(sv,LAMBDA(x,IF(x<0,x,0))),MAP(sv,LAMBDA(x,IF(x>=0,x,0))))),"")`]]);

    const box = (sheetId, r1, c1, r2, c2) => ({ sheetId, startRowIndex: r1 - 1, endRowIndex: r2, startColumnIndex: c1 - 1, endColumnIndex: c2 });
    const format = (range, pattern, type = 'NUMBER') => ({ repeatCell: { range, cell: { userEnteredFormat: { numberFormat: { type, pattern } } }, fields: 'userEnteredFormat.numberFormat' } });
    const money = '#,##0.00', percent = '0.00%';
    const requests = [
      { repeatCell: { range: box(0, 2, 1, 2, 30), cell: { userEnteredFormat: { textFormat: { bold: true } } }, fields: 'userEnteredFormat.textFormat.bold' } },
      format(box(0, 3, 1, last, 1), 'mmm yyyy', 'DATE'),
      format(box(0, 3, 2, last, 3), money), format(box(0, 3, 5, last, 8), money),
      format(box(0, 3, 10, 7, 10), money), format(box(0, 3, 11, 7, 11), '0'), format(box(0, 3, 12, 7, 12), money),
      format(box(0, 3, 13, 7, 13), percent), format(box(0, 3, 14, 7, 14), '0%'), format(box(0, 3, 16, 7, 16), money),
      format(box(0, 3, 17, 7, 19), percent),
      format(box(0, 3, 21, 4, 22), '$#,##0'), format(box(0, 3, 23, 4, 24), percent),
      format(box(0, 8, 20, 16, 20), '$#,##0'), format(box(0, 8, 21, 16, 21), percent),
      format(box(0, 3, 25, last, 27), money),
      format(box(0, 3, 30, 3, 30), 'mmm yyyy', 'DATE'), format(box(0, 4, 30, 10, 30), money),
      format(box(0, 5, 30, 5, 30), percent), format(box(0, 7, 30, 7, 30), percent), format(box(0, 10, 30, 10, 30), percent),
      format(box(1, 4, 2, 8, 7), '0.0%'),
      { setDataValidation: { range: box(0, 1, 20, 1, 20), rule: { condition: { type: 'ONE_OF_LIST', values: PERIODS.map(userEnteredValue => ({ userEnteredValue })) }, showCustomUi: true, strict: true } } }
    ];
    return { values, requests };
  }

  /* ---------- The google.script.run the page already uses ---------- */

  const offered = { getCharts, saveMonth, saveMargin, saveFunds, saveGoals };
  function runner(ok = () => {}, bad = e => console.error(e)) {
    const r = {
      withSuccessHandler: f => runner(f, bad),
      withFailureHandler: f => runner(ok, f)
    };
    Object.entries(offered).forEach(([name, f]) => {
      r[name] = (...args) => { ready().then(() => f(...args)).then(ok, e => { bad(e instanceof Error ? e : new Error(String(e))); if (!sheet || !token) showSetup(); }); };
    });
    return r;
  }
  window.google = window.google || {};
  window.google.script = { get run() { return runner(); } };

  if (token && sheet) nameButton();
})();
