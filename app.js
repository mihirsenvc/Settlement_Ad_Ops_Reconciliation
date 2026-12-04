'use strict';

// ---------- Column mapping (Excel header -> field) ----------
const HEADER_TO_FIELD = {
  'Sl No': 'slNo', 'Ticket id': 'ticketId', 'Email Subject': 'emailSubject', 'BU': 'bu',
  'Alpha / MP': 'alphaMp', 'Sales / Sales ops': 'salesOrSalesOps', 'Invoice Amount': 'invoiceAmount',
  'Ticket received Date & Time': 'ticketReceivedDateTime', 'Ticket type': 'ticketType',
  'Credit Note / Write off Amount': 'creditNoteOrWriteOffAmount', 'Ticket status': 'ticketStatus',
  'AR Team Remarks': 'arTeamRemarks',
  'Ticket assigned to Sales / Sales ops Date & Time': 'ticketAssignedToSalesOpsDateTime',
  'Ticket closed by Sales / Sales ops Date & Time': 'ticketClosedBySalesOpsDateTime',
  'Ticket assigned to Bizfin Date & Time': 'ticketAssignedToBizfinDateTime',
  'Ticket closed by Bizfin team Date & Time': 'ticketClosedByBizfinDateTime',
  'Ticket assigned to AR team Date & Time': 'ticketAssignedToArDateTime',
  'Ticket closed by AR team Date & Time': 'ticketClosedByArDateTime',
  'Final Status': 'finalStatus', 'Invoice count': 'invoiceCount', 'Inventory type': 'inventoryType',
  'Ads Support POC': 'adsSupportPoc', 'Reason for Revision': 'reasonForRevision', 'Pendency': 'pendency',
  'ETA by AR': 'etaByAr', 'BSS / Managed Invoice': 'bssOrManagedInvoice',
};
const LOWER_HEADER_TO_FIELD = Object.fromEntries(
  Object.entries(HEADER_TO_FIELD).map(([k, v]) => [k.toLowerCase(), v])
);
const NUMERIC = new Set(['invoiceAmount', 'creditNoteOrWriteOffAmount', 'invoiceCount', 'slNo']);
const EDITABLE = new Set([
  'ticketStatus', 'finalStatus', 'arTeamRemarks', 'creditNoteOrWriteOffAmount', 'invoiceAmount',
  'pendency', 'etaByAr', 'reasonForRevision', 'adsSupportPoc', 'bu', 'ticketType', 'emailSubject',
  'bssOrManagedInvoice', 'inventoryType', 'invoiceCount',
]);
const COLUMNS = [
  { key: 'ticketId', label: 'Ticket id' },
  { key: 'bu', label: 'BU' },
  { key: 'ticketType', label: 'Ticket type' },
  { key: 'finalStatus', label: 'Final Status' },
  { key: 'ticketStatus', label: 'Ticket status' },
  { key: 'pendency', label: 'Pendency' },
  { key: 'invoiceAmount', label: 'Invoice Amount', money: true },
  { key: 'creditNoteOrWriteOffAmount', label: 'CN / Write off', money: true },
  { key: 'reasonForRevision', label: 'Reason for Revision' },
  { key: 'arTeamRemarks', label: 'AR Team Remarks' },
  { key: 'etaByAr', label: 'ETA by AR', date: true },
  { key: 'adsSupportPoc', label: 'Ads Support POC' },
  { key: 'ticketReceivedDateTime', label: 'Received', date: true },
];
const PALETTE = ['#0f7a66', '#c46b2c', '#1f7a4c', '#9a6b12', '#4a5e59', '#2f6fed', '#a33b32'];

// ---------- State ----------
const state = { wb: null, sheetName: '', fileName: '', fieldCols: {}, rows: [], dirty: false };
const charts = {};
const $ = (id) => document.getElementById(id);

// ---------- Helpers ----------
const toNumber = (v) => {
  if (v == null || v === '') return 0;
  if (typeof v === 'number') return Number.isNaN(v) ? 0 : v;
  const n = parseFloat(String(v).replace(/,/g, '').replace(/[^\d.-]/g, ''));
  return Number.isNaN(n) ? 0 : n;
};
const money = (v) =>
  new Intl.NumberFormat(undefined, { style: 'currency', currency: 'INR', maximumFractionDigits: 0 }).format(toNumber(v));
const fmtDate = (v) => {
  if (v == null || v === '') return '—';
  const d = new Date(String(v));
  return Number.isNaN(d.getTime()) ? String(v) : d.toLocaleString();
};
const isClosed = (s) => ['closed', 'close', 'resolved', 'done'].includes(String(s ?? '').trim().toLowerCase());
const hasTs = (v) => v != null && String(v).trim() !== '';
const str = (v) => (v == null ? '' : v instanceof Date ? v.toISOString() : String(v));
const resolveField = (h) => HEADER_TO_FIELD[h] || LOWER_HEADER_TO_FIELD[h.toLowerCase()] || null;

function showError(msg) {
  $('error').textContent = msg || '';
  $('error').hidden = !msg;
}

function setDirty(v) {
  state.dirty = v;
  $('dirty').hidden = !v;
}

// ---------- Excel ----------
function parseSheet(sheetName) {
  const ws = state.wb.Sheets[sheetName];
  if (!ws) throw new Error('Sheet not found: ' + sheetName);
  const aoa = XLSX.utils.sheet_to_json(ws, { header: 1, defval: null, raw: false });
  if (!aoa.length) throw new Error('Sheet is empty');

  const headers = (aoa[0] || []).map((h) => String(h ?? '').trim());
  const fieldCols = {};
  headers.forEach((h, i) => {
    const f = h && resolveField(h);
    if (f && fieldCols[f] === undefined) fieldCols[f] = i;
  });

  const rows = [];
  for (let r = 1; r < aoa.length; r++) {
    const line = aoa[r] || [];
    if (!line.some((c) => c != null && String(c).trim() !== '')) continue;
    const row = { _rowIndex: r + 1 };
    headers.forEach((h, c) => {
      const f = resolveField(h);
      const raw = line[c];
      if (!f) return;
      if (NUMERIC.has(f)) row[f] = f === 'slNo' && (raw == null || raw === '') ? r : toNumber(raw);
      else row[f] = str(raw);
    });
    if (!row.ticketId) row.ticketId = 'ROW-' + (r + 1);
    rows.push(row);
  }
  state.sheetName = sheetName;
  state.fieldCols = fieldCols;
  state.rows = rows;
}

function writeCell(row, field, value) {
  const col = state.fieldCols[field];
  if (col === undefined) {
    throw new Error('Column "' + field + '" not found in the existing sheet. Refusing to add columns.');
  }
  const ws = state.wb.Sheets[state.sheetName];
  const addr = XLSX.utils.encode_cell({ r: row._rowIndex - 1, c: col });
  if (value == null || value === '') ws[addr] = { t: 's', v: '' };
  else if (NUMERIC.has(field)) ws[addr] = { t: 'n', v: toNumber(value) };
  else ws[addr] = { t: 's', v: String(value) };
}

async function loadFile(file) {
  showError('');
  try {
    const buf = await file.arrayBuffer();
    state.wb = XLSX.read(buf, { type: 'array', cellDates: true });
    if (!state.wb.SheetNames.length) throw new Error('Workbook has no sheets');
    state.fileName = file.name;
    parseSheet(state.wb.SheetNames[0]);
    setDirty(false);
    $('statusFilter').value = 'all';
    $('buFilter').value = 'all';
    $('search').value = '';
    renderAll(true);
  } catch (e) {
    showError(e.message || 'Failed to load Excel file');
  }
}

// ---------- Rendering ----------
function el(tag, props = {}, ...children) {
  const n = document.createElement(tag);
  Object.assign(n, props);
  children.forEach((c) => n.append(c));
  return n;
}

function renderAll(rebuildFilters) {
  const has = state.rows.length > 0;
  $('empty').hidden = has;
  $('dashboard').hidden = !has;
  $('saveBtn').disabled = !has;

  const sel = $('sheetSelect');
  sel.hidden = !state.wb;
  if (state.wb) {
    sel.replaceChildren(...state.wb.SheetNames.map((n) => el('option', { value: n, textContent: n })));
    sel.value = state.sheetName;
    $('active').hidden = false;
    $('active').replaceChildren(
      'Active: ', el('strong', { textContent: state.fileName }),
      ' · tab ', el('strong', { textContent: state.sheetName }),
      ' · edits write back to this same tab'
    );
    $('loadBtn').textContent = 'Replace file';
  }
  if (!has) return;

  if (rebuildFilters) buildFilters();
  renderKpis();
  renderCharts();
  renderGrid();
}

function buildFilters() {
  const uniq = (key, fallbackKey) =>
    [...new Set(state.rows.map((r) => String((fallbackKey ? r[key] || r[fallbackKey] : r[key]) || '').trim()).filter(Boolean))].sort();
  const fill = (id, allLabel, values) => {
    $(id).replaceChildren(el('option', { value: 'all', textContent: allLabel }),
      ...values.map((v) => el('option', { value: v, textContent: v })));
  };
  fill('statusFilter', 'All final statuses', uniq('finalStatus', 'ticketStatus'));
  fill('buFilter', 'All BUs', uniq('bu'));
}

function renderKpis() {
  let rev = 0, cn = 0, open = 0, closed = 0;
  const pend = {};
  state.rows.forEach((r) => {
    rev += toNumber(r.invoiceAmount);
    cn += toNumber(r.creditNoteOrWriteOffAmount);
    isClosed(r.finalStatus) ? closed++ : open++;
    const p = String(r.pendency || '').trim() || 'Unspecified';
    pend[p] = (pend[p] || 0) + 1;
  });
  const cards = [
    ['Total revenue impact', money(rev), 'Sum of Invoice Amount'],
    ['Credit notes / write-offs', money(cn), 'Sum of CN / Write off Amount'],
    ['Open tickets', String(open), 'Final Status ≠ Closed · ' + closed + ' closed'],
    ['Total tickets', String(state.rows.length), 'Rows in the active sheet'],
  ].map(([l, v, h]) => el('article', { className: 'card' },
    el('p', { className: 'label', textContent: l }),
    el('p', { className: 'value', textContent: v }),
    el('p', { className: 'muted small', textContent: h })));

  const pills = Object.entries(pend).sort((a, b) => b[1] - a[1]).map(([label, n]) =>
    el('span', { className: 'pill' }, el('strong', { textContent: n }), el('span', { textContent: label })));
  cards.push(el('article', { className: 'card wide' },
    el('p', { className: 'label', textContent: 'SLA pendency breakdown' }),
    el('div', { className: 'pills' }, ...pills)));
  $('kpis').replaceChildren(...cards);
}

function upsertChart(id, config) {
  if (charts[id]) { charts[id].destroy(); }
  charts[id] = new Chart($(id), config);
}

function renderCharts() {
  if (typeof Chart === 'undefined') return; // CDN blocked; table/KPIs still work
  const bu = {}, reason = {};
  state.rows.forEach((r) => {
    const b = String(r.bu || '').trim() || 'Unknown';
    bu[b] = bu[b] || { inv: 0, cn: 0 };
    bu[b].inv += toNumber(r.invoiceAmount);
    bu[b].cn += toNumber(r.creditNoteOrWriteOffAmount);
    const re = String(r.reasonForRevision || '').trim() || 'Unspecified';
    reason[re] = (reason[re] || 0) + 1;
  });
  const opts = { responsive: true, maintainAspectRatio: false };

  upsertChart('buChart', {
    type: 'bar',
    data: {
      labels: Object.keys(bu),
      datasets: [
        { label: 'Invoice Amount', data: Object.values(bu).map((v) => v.inv), backgroundColor: '#0f7a66' },
        { label: 'Credit Note / Write-off', data: Object.values(bu).map((v) => v.cn), backgroundColor: '#c46b2c' },
      ],
    },
    options: opts,
  });

  const reasons = Object.entries(reason).sort((a, b) => b[1] - a[1]);
  upsertChart('reasonChart', {
    type: 'doughnut',
    data: {
      labels: reasons.map((e) => e[0]),
      datasets: [{ data: reasons.map((e) => e[1]), backgroundColor: reasons.map((_, i) => PALETTE[i % PALETTE.length]) }],
    },
    options: { ...opts, plugins: { legend: { position: 'bottom' } } },
  });

  const stages = [
    ['Assigned Sales Ops', 'ticketAssignedToSalesOpsDateTime'], ['Closed Sales Ops', 'ticketClosedBySalesOpsDateTime'],
    ['Assigned BizFin', 'ticketAssignedToBizfinDateTime'], ['Closed BizFin', 'ticketClosedByBizfinDateTime'],
    ['Assigned AR', 'ticketAssignedToArDateTime'], ['Closed AR', 'ticketClosedByArDateTime'],
  ];
  upsertChart('funnelChart', {
    type: 'bar',
    data: {
      labels: stages.map((s) => s[0]),
      datasets: [{ label: 'Tickets', data: stages.map(([, k]) => state.rows.filter((r) => hasTs(r[k])).length), backgroundColor: '#0f7a66' }],
    },
    options: { ...opts, indexAxis: 'y', plugins: { legend: { display: false } } },
  });
}

function filteredRows() {
  const q = $('search').value.trim().toLowerCase();
  const status = $('statusFilter').value;
  const bu = $('buFilter').value;
  return state.rows.filter((r) => {
    if (status !== 'all' && String(r.finalStatus || r.ticketStatus) !== status) return false;
    if (bu !== 'all' && String(r.bu) !== bu) return false;
    return !q || Object.values(r).some((v) => String(v ?? '').toLowerCase().includes(q));
  });
}

function renderGrid() {
  $('thead').replaceChildren(el('tr', {}, ...COLUMNS.map((c) => el('th', { textContent: c.label }))));
  const rows = filteredRows();
  $('count').textContent = rows.length + ' shown';
  if (!rows.length) {
    $('tbody').replaceChildren(el('tr', {}, el('td', { className: 'none', colSpan: COLUMNS.length, textContent: 'No rows match your filters.' })));
    return;
  }
  $('tbody').replaceChildren(...rows.map((row) => el('tr', {}, ...COLUMNS.map((c) => {
    const v = row[c.key];
    const text = c.money ? money(v) : c.date ? fmtDate(v) : v == null || v === '' ? '—' : String(v);
    const td = el('td', { textContent: text });
    if (EDITABLE.has(c.key)) {
      td.className = 'edit';
      td.title = 'Double-click to edit';
      td.addEventListener('dblclick', () => startEdit(td, row, c));
    }
    return td;
  }))));
}

function startEdit(td, row, col) {
  if (td.querySelector('input')) return;
  const input = el('input', { value: row[col.key] == null ? '' : String(row[col.key]) });
  let done = false;
  const finish = (save) => {
    if (done) return;
    done = true;
    if (save) {
      try {
        const next = NUMERIC.has(col.key) ? toNumber(input.value) : input.value;
        writeCell(row, col.key, next);
        row[col.key] = next;
        setDirty(true);
        showError('');
        renderKpis();
        renderCharts();
      } catch (e) {
        showError(e.message);
      }
    }
    renderGrid();
  };
  input.addEventListener('blur', () => finish(true));
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') finish(true);
    if (e.key === 'Escape') finish(false);
  });
  td.replaceChildren(input);
  input.focus();
  input.select();
}

// ---------- Wiring ----------
$('loadBtn').addEventListener('click', () => $('fileInput').click());
$('fileInput').addEventListener('change', (e) => {
  const f = e.target.files[0];
  if (f) loadFile(f);
  e.target.value = '';
});
$('sheetSelect').addEventListener('change', (e) => {
  try {
    parseSheet(e.target.value);
    setDirty(state.dirty); // workbook object keeps prior edits
    renderAll(true);
  } catch (err) {
    showError(err.message);
  }
});
['search', 'statusFilter', 'buFilter'].forEach((id) => $(id).addEventListener('input', renderGrid));
$('saveBtn').addEventListener('click', () => {
  if (!state.wb) return;
  XLSX.writeFile(state.wb, state.fileName || 'AR_Tickets_updated.xlsx', { bookType: 'xlsx' });
  setDirty(false);
});
window.addEventListener('beforeunload', (e) => {
  if (state.dirty) { e.preventDefault(); e.returnValue = ''; }
});

if (typeof XLSX === 'undefined') showError('Could not load the Excel library (SheetJS). Check your network and reload.');
