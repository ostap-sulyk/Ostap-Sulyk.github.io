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

  // What every cell means and what a save changes. Built into index.html from charts-app/src/lib/sheetRules.ts,
  // which Code.gs uses too; this file only signs in, reads and writes the cells, and lays out a new sheet.
  const RULES = SheetRules;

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
        try { await getCharts(); } catch (e) { useSheet(null); throw e; }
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

  // Dates arrive as serial numbers. Column A and "margin checked" hold no other numbers.
  function day(value) {
    if (typeof value !== 'number') return null;
    const date = new Date(Date.UTC(1899, 11, 30) + Math.round(value * 86400000));
    return isNaN(date) ? null : date.toISOString().slice(0, 10);
  }
  function today(zone) {
    const parts = new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date());
    return ['year', 'month', 'day'].map(type => parts.find(p => p.type === type).value).join('-');
  }

  async function values(ranges, how) {
    const r = await api(at() + '/values:batchGet', { query: { ranges, valueRenderOption: how, dateTimeRenderOption: 'SERIAL_NUMBER' } });
    return r.valueRanges.map(range => range.values || []);
  }

  /** Reads all of Sheet1 at once, values and formulas both, the way SheetRules takes it. */
  async function read() {
    const [m, [main, dips], [formulas]] = await Promise.all([
      info(), values(['Sheet1', "'DipFinder data'!A4:F8"], 'UNFORMATTED_VALUE'), values('Sheet1', 'FORMULA')
    ]);
    return { ...m, values: main, formulas, dips, day, today: today(m.zone) };
  }

  /** Writes what SheetRules says to change. Days go in as text: a number would show as one in an unformatted cell. */
  async function write(t, changes) {
    // An older sheet may be too narrow for the margin columns.
    const width = Math.max(0, ...changes.map(c => c.column));
    if (t.columns && t.columns < width) {
      await api(at() + ':batchUpdate', { method: 'POST', body: { requests: [{ appendDimension: { sheetId: t.sheetId, dimension: 'COLUMNS', length: width - t.columns } }] } });
      meta = null; t.columns = width;
    }
    const raw = [], typed = [], empty = [];
    changes.forEach(c => {
      const range = 'Sheet1!' + a1(c.row, c.column);
      if (c.formula) typed.push({ range, values: [[c.formula]] });
      else if (c.value === null) empty.push(range);
      else raw.push({ range, values: [[c.day ?? c.value]] });
    });
    if (raw.length) await api(at() + '/values:batchUpdate', { method: 'POST', body: { valueInputOption: 'RAW', data: raw } });
    if (typed.length) await api(at() + '/values:batchUpdate', { method: 'POST', body: { valueInputOption: 'USER_ENTERED', data: typed } });
    if (empty.length) await api(at() + '/values:batchClear', { method: 'POST', body: { ranges: empty } });
  }

  /* ---------- What Code.gs offers the page ---------- */

  async function getCharts() { return JSON.stringify(RULES.charts(await read())); }

  const saving = rule => async (...args) => {
    const t = await read();
    await write(t, rule(t, ...args));
    return getCharts();
  };
  const saveMonth = saving(RULES.saveMonth), saveMargin = saving(RULES.saveMargin), saveGoals = saving(RULES.saveGoals);

  async function saveFunds(changes, added) {
    const t = await read(), save = RULES.saveFunds(t, changes, added);
    if (save.add) {
      try {
        await addFund(t, save.add);
        await write(t, save.changes);
      } catch (e) { await write(t, save.add.undo); throw e; }
    } else await write(t, save.changes);
    return getCharts();
  }

  async function addFund(t, add) {
    const grid = row => ({ sheetId: t.sheetId, startRowIndex: row - 1, endRowIndex: row, startColumnIndex: add.column - 1, endColumnIndex: add.column - 1 + add.columns });
    if (add.copyFrom) await api(at() + ':batchUpdate', { method: 'POST', body: { requests: [{ copyPaste: { source: grid(add.copyFrom), destination: grid(add.row), pasteType: 'PASTE_NORMAL' } }] } });
    await write(t, add.changes);
    const [[formulas = []]] = await values(`Sheet1!${a1(add.row, add.column)}:${a1(add.row, add.column + add.columns - 1)}`, 'FORMULA');
    await write(t, add.corrections(formulas));
    for (let tries = 0; tries < 8; tries++) {
      if (tries) await sleep(1500);
      const [[[price] = []]] = await values('Sheet1!' + a1(add.row, add.priceColumn), 'UNFORMATTED_VALUE');
      if (price > 0) return;
    }
    throw new Error(add.noPrice);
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
      { setDataValidation: { range: box(0, 1, 20, 1, 20), rule: { condition: { type: 'ONE_OF_LIST', values: RULES.PERIODS.map(userEnteredValue => ({ userEnteredValue })) }, showCustomUi: true, strict: true } } }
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
