'use strict';
/*
 * Static (browser-only) port of the Streamlit "settlement-reconciliation" app.
 * Mirrors modules/ads_settlement.py, wallet_export.py, validator.py,
 * reconciler.py and dashboard.calculate_ads_campaign_summary.
 * Not ported: SQLite audit trail, XLSX expanded-size check.
 * Test gap: no JS unit tests; behavior is covered by the Python tests in
 * settlementadsreportautomation/settlement-reconciliation/tests.
 */

// ---------- Constants ----------
const STATUS = {
  MATCH: 'STATUS_MATCH',
  AMOUNT: 'STATUS_AMOUNT_MISMATCH',
  TXN_MISSING: 'STATUS_TRANSACTION_MISSING',
  SETTLE_MISSING: 'STATUS_SETTLEMENT_MISSING',
  DUP: 'STATUS_DUPLICATE',
  CAMPAIGN: 'STATUS_CAMPAIGN_MISMATCH',
  DATE: 'STATUS_DATE_MISMATCH',
};
const REQUIRED = {
  settlement: ['Date', 'Campaign_ID', 'Transaction_ID', 'Customer_ID', 'Amount', 'Settlement_Status'],
  wallet: ['Date', 'Campaign_ID', 'Transaction_ID', 'Customer_ID', 'Amount'],
};
const MAX_UPLOAD_MB = 200;
const TABLE_PAGE_SIZE = 500;
const CAMPAIGNS = new Set(['PC', 'ANPL', 'SARAL']);
const SPWT = /^SPWT(\d+)([A-Za-z]+)$/i;
const SARAL_ADS = /^ADS_GMV_SETTLE_(\d+)$/i;
const WALLET_REQUIRED = ['transactionid', 'campaignid', 'wallettransactiondate', 'grossamountincloftax'];

class ValidationError extends Error {}

// ---------- Generic helpers ----------
const $ = (id) => document.getElementById(id);
const canon = (v) => String(v ?? '').trim().toLowerCase().replace(/[^a-z0-9]/g, '');
const clean = (v) => {
  if (v == null) return null;
  const s = String(v).trim();
  return s === '' ? null : s;
};
const fmt = (n) => Number(n).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const sum = (arr) => arr.reduce((a, b) => a + b, 0);

function mkISO(y, m, d) {
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return null;
  return `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

/** Any date-ish cell value -> 'YYYY-MM-DD' (or null). Day-first for dd/mm/yyyy. */
function toISODate(v) {
  if (v == null || v === '') return null;
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : mkISO(v.getFullYear(), v.getMonth() + 1, v.getDate());
  if (typeof v === 'number') {
    if (v > 20000 && v < 80000) {
      const p = XLSX.SSF.parse_date_code(v);
      return p ? mkISO(p.y, p.m, p.d) : null;
    }
    return null;
  }
  const s = String(v).trim();
  let m = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(s);
  if (m) return mkISO(+m[1], +m[2], +m[3]);
  m = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})/.exec(s);
  if (m) return mkISO(+m[3], +m[2], +m[1]);
  const t = Date.parse(s);
  if (Number.isNaN(t)) return null;
  const d = new Date(t);
  return mkISO(d.getFullYear(), d.getMonth() + 1, d.getDate());
}

const strictNumber = (v) => {
  const t = String(v ?? '').trim();
  if (t === '') return NaN;
  const n = Number(t);
  return Number.isFinite(n) ? n : NaN;
};

function parseCSV(text) {
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  const rows = [];
  let row = [], field = '', quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; } else quoted = false;
      } else field += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') { row.push(field); field = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(field); rows.push(row); row = []; field = '';
    } else field += ch;
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row); }
  return rows;
}

// ---------- Campaign / date from transaction ID ----------
function campaignFromTxn(id) {
  if (id == null) return null;
  const s = String(id).trim();
  const m = SPWT.exec(s);
  if (m) {
    const e = m[2].toUpperCase();
    return CAMPAIGNS.has(e) ? e : null;
  }
  return SARAL_ADS.test(s) ? 'SARAL' : null;
}

/** YYMMDD embedded in SPWT / ADS_GMV_SETTLE ids. pandas %y: 00-68 -> 20xx, 69-99 -> 19xx. */
function dateFromTxn(id) {
  if (id == null) return null;
  const s = String(id).trim();
  const m = SPWT.exec(s) || SARAL_ADS.exec(s);
  if (!m || m[1].length < 6) return null;
  const yy = +m[1].slice(0, 2);
  return mkISO(yy <= 68 ? 2000 + yy : 1900 + yy, +m[1].slice(2, 4), +m[1].slice(4, 6));
}

// ---------- Loaders ----------
function tableFromFile(entry) {
  const lower = entry.name.toLowerCase();
  if (lower.endsWith('.csv')) {
    return parseCSV(new TextDecoder('utf-8').decode(entry.buf));
  }
  const wb = XLSX.read(entry.buf, { type: 'array' });
  const ws = wb.Sheets[wb.SheetNames[0]];
  return XLSX.utils.sheet_to_json(ws, { header: 1, raw: true, defval: null });
}

/** validator.load_report */
function loadStandard(aoa, name, role) {
  const required = REQUIRED[role];
  const header = (aoa[0] || []).map((h) => String(h ?? ''));
  const expected = Object.fromEntries(required.map((c) => [canon(c), c]));
  const colIndex = {};
  header.forEach((h, i) => {
    const target = expected[canon(h)] || h;
    if (colIndex[target] !== undefined) {
      throw new ValidationError(`${name}: duplicate column(s) after header normalization: ${target}.`);
    }
    colIndex[target] = i;
  });
  const missing = required.filter((c) => colIndex[c] === undefined);
  if (missing.length) throw new ValidationError(`${name}: missing required column(s): ${missing.join(', ')}.`);

  const body = aoa.slice(1).filter((r) => r.some((c) => c != null && String(c).trim() !== ''));
  if (!body.length) throw new ValidationError(`${name}: report contains no data rows.`);

  let badDates = 0, badAmounts = 0;
  const rows = body.map((r) => {
    const out = {};
    required.forEach((c) => { out[c] = r[colIndex[c]] ?? null; });
    out.Date = toISODate(out.Date);
    if (!out.Date) badDates++;
    out.Amount = strictNumber(out.Amount);
    if (Number.isNaN(out.Amount)) badAmounts++;
    ['Campaign_ID', 'Transaction_ID', 'Customer_ID'].forEach((c) => { out[c] = clean(out[c]); });
    if ('Settlement_Status' in out) out.Settlement_Status = clean(out.Settlement_Status);
    return out;
  });
  if (badDates) throw new ValidationError(`${name}: ${badDates} row(s) have invalid or blank dates.`);
  if (badAmounts) throw new ValidationError(`${name}: Amount contains ${badAmounts} blank, non-numeric, or non-finite value(s).`);
  return { rows, warnings: [] };
}

/** wallet_export.load_wallet_export */
function loadWalletExport(aoa, name) {
  let walletId = null, headerRow = -1;
  for (let i = 0; i < Math.min(20, aoa.length); i++) {
    const fields = aoa[i];
    const idx = new Set(fields.filter((f) => String(f ?? '').trim()).map(canon));
    if (fields.length >= 2 && canon(fields[0]) === 'walletidselected') walletId = clean(fields[1]);
    if (WALLET_REQUIRED.every((h) => idx.has(h))) { headerRow = i; break; }
  }
  if (headerRow < 0) {
    throw new ValidationError(
      `${name}: wallet export header was not found. Expected Transaction Id, campaign_id, Gross Amount (Incl. of Tax), and Wallet Transaction Date.`
    );
  }
  const headers = aoa[headerRow].map((h) => String(h ?? '').trim());
  const at = {};
  headers.forEach((h, i) => { if (at[canon(h)] === undefined) at[canon(h)] = i; });

  const rows = [];
  let badDates = 0, badAmounts = 0;
  for (const r of aoa.slice(headerRow + 1)) {
    const cell = (k) => String(r[at[k]] ?? '').trim();
    const txn = cell('transactionid'), amountText = cell('grossamountincloftax'), dateText = cell('wallettransactiondate');
    if (txn === '' && amountText === '' && dateText === '') continue;
    const date = toISODate(dateText.slice(0, 10));
    if (!date) badDates++;
    const amount = strictNumber(amountText.replace(/,/g, ''));
    if (Number.isNaN(amount)) badAmounts++;
    const row = {
      Date: date,
      Campaign_ID: clean(campaignFromTxn(txn) ?? cell('campaignid')),
      Transaction_ID: clean(txn),
      Customer_ID: walletId,
      Amount: amount,
    };
    headers.forEach((h, i) => { row[`Wallet_${h}`] = String(r[i] ?? '').trim(); });
    rows.push(row);
  }
  if (!rows.length) throw new ValidationError(`${name}: wallet export contains no transaction records.`);
  if (badDates) throw new ValidationError(`${name}: ${badDates} wallet row(s) have invalid or blank Wallet Transaction Date values.`);
  if (badAmounts) throw new ValidationError(`${name}: ${badAmounts} wallet row(s) have invalid or blank Gross Amount (Incl. of Tax) values.`);
  return {
    rows,
    warnings: [
      'Wallet export metadata was skipped; Gross Amount (Incl. of Tax) was used as Amount.',
      'SPWT transaction suffixes and ADS_GMV_SETTLE identifiers were used as campaign categories; original wallet columns were retained.',
    ],
  };
}

function loadWallet(entry) {
  const aoa = tableFromFile(entry);
  try {
    return loadStandard(aoa, entry.name, 'wallet');
  } catch (e) {
    const isCsv = entry.name.toLowerCase().endsWith('.csv');
    if (e instanceof ValidationError && isCsv && /missing required column/i.test(e.message)) {
      return loadWalletExport(aoa, entry.name);
    }
    throw e;
  }
}

function isDateCell(x) {
  if (!x || x.t !== 'n' || !x.z) return false;
  const f = String(x.z).replace(/\[[^\]]*\]|"[^"]*"/g, '');
  return !/^general$/i.test(f) && /[ymd]/i.test(f);
}

/** ads_settlement.load_ads_settlement: always reads the 'Ads' sheet. */
function loadAds(entry) {
  const name = entry.name;
  let names;
  try {
    names = XLSX.read(entry.buf, { type: 'array', bookSheets: true }).SheetNames;
  } catch {
    throw new ValidationError(`${name}: unable to read the Ads settlement workbook.`);
  }
  if (!names.includes('Ads')) {
    throw new ValidationError(`${name}: required columns were not found and the workbook has no 'Ads' sheet.`);
  }
  const ws = XLSX.read(entry.buf, { type: 'array', sheets: 'Ads', cellFormula: true, cellNF: true }).Sheets.Ads;
  if (!ws || !ws['!ref']) throw new ValidationError(`${name}: the 'Ads' sheet contains no transaction rows.`);
  const range = XLSX.utils.decode_range(ws['!ref']);
  const cell = (r, c) => ws[XLSX.utils.encode_cell({ r, c })];
  const ncols = range.e.c + 1;

  const need = ['paymentdate', 'campaigntransactionid', canon('Settlement Value (Rs.) = SUM(G:K)')];
  let hr = -1, idx = {};
  for (let r = 0; r < Math.min(20, range.e.r + 1); r++) {
    const found = {};
    for (let c = 0; c < ncols; c++) {
      const x = cell(r, c);
      if (x && x.v != null) found[canon(x.v)] = c;
    }
    if (need.every((k) => k in found)) { hr = r; idx = found; break; }
  }
  if (hr < 0) {
    throw new ValidationError(`${name}: the 'Ads' sheet is missing Payment Date, Campaign / Transaction ID, or Settlement Value columns.`);
  }
  const [dc, tc, ac] = need.map((k) => idx[k]);

  const used = new Set();
  const sourceNames = [];
  for (let c = 0; c < ncols; c++) {
    const x = cell(hr, c);
    const label = x && x.v != null && String(x.v).trim() ? String(x.v).trim() : `Column_${c + 1}`;
    let unique = `Ads_${label}`, n = 2;
    while (used.has(unique)) unique = `Ads_${label}_${n++}`;
    used.add(unique);
    sourceNames.push(unique);
  }

  const rows = [];
  let blankAmount = 0, incomplete = 0, badDates = 0;
  for (let r = hr + 1; r <= range.e.r; r++) {
    let any = false;
    for (let c = 0; c < ncols && !any; c++) { const x = cell(r, c); if (x && (x.v != null || x.f)) any = true; }
    if (!any) continue;

    const dCell = cell(r, dc), aCell = cell(r, ac), tCell = cell(r, tc);
    const dateBlank = !dCell || dCell.v == null || dCell.v === '';
    const amountBlank = !aCell || ((aCell.v == null || aCell.v === '') && !aCell.f);
    if (dateBlank && amountBlank) { incomplete++; continue; }

    const txnId = tCell && tCell.v != null && String(tCell.v).trim() ? String(tCell.v).trim() : null;
    const campaign = txnId == null ? null : campaignFromTxn(txnId) ?? txnId;

    let amount;
    if (amountBlank) { amount = 0; blankAmount++; }
    else if (aCell.t === 'e') {
      throw new ValidationError(`${name}: Ads row ${r + 1} has an Excel error in its settlement value.`);
    } else if (aCell.f && typeof aCell.v !== 'number') {
      // Uncached formula: only a row-level SUM(G:K) can be recomputed from its components.
      const m = /^=?\s*SUM\(\s*\$?G\$?(\d+)\s*:\s*\$?K\$?(\d+)\s*\)\s*$/i.exec(String(aCell.f));
      if (!m || +m[1] !== r + 1 || +m[2] !== r + 1) {
        throw new ValidationError(`${name}: Ads row ${r + 1} has an uncached settlement formula that is not a row-level SUM(G:K); recalculate the workbook in Excel and upload it again.`);
      }
      amount = 0;
      for (let c = 6; c <= 10; c++) {
        const x = cell(r, c);
        if (!x) continue;
        if (x.t === 'e') throw new ValidationError(`${name}: Ads row ${r + 1} has an Excel error in column ${XLSX.utils.encode_col(c)}, used by its settlement formula.`);
        if (x.f && x.v == null) throw new ValidationError(`${name}: Ads row ${r + 1} has an uncached formula in columns G:K and no usable settlement result; recalculate the workbook in Excel and upload it again.`);
        if (typeof x.v === 'number') amount += x.v;
      }
    } else {
      amount = typeof aCell.v === 'number' ? aCell.v : strictNumber(String(aCell.v).replace(/,/g, ''));
      if (Number.isNaN(amount)) throw new ValidationError(`${name}: non-numeric settlement value on Ads row ${r + 1}.`);
    }

    const payDate = toISODate(dateBlank ? null : dCell.v);
    const date = dateFromTxn(txnId) ?? payDate;
    if (!date) { badDates++; continue; }

    const row = { Date: date, Campaign_ID: campaign, Transaction_ID: txnId, Customer_ID: null, Amount: amount, Settlement_Status: 'SETTLED' };
    for (let c = 0; c < ncols; c++) {
      const x = cell(r, c);
      let value = null;
      if (c === dc) value = payDate ?? (x ? x.w ?? x.v : null);
      else if (c === ac) value = amount;
      else if (x) value = isDateCell(x) ? toISODate(x.v) : x.t === 'n' ? x.v : x.w ?? x.v ?? null;
      row[sourceNames[c]] = value;
    }
    row.Ads_Settlement_Amount_Raw = amount;
    if (CAMPAIGNS.has(campaign)) row.Amount = Math.abs(amount);
    rows.push(row);
  }
  if (badDates) throw new ValidationError(`${name}: ${badDates} Ads row(s) have invalid or blank Payment Date values.`);
  if (!rows.length) throw new ValidationError(`${name}: the 'Ads' sheet contains no transaction rows.`);

  const warnings = [];
  if (blankAmount) warnings.push(`${blankAmount.toLocaleString()} Ads row(s) had a blank settlement value and were treated as 0.00.`);
  if (rows.some((r) => CAMPAIGNS.has(r.Campaign_ID))) {
    warnings.push('Recognized campaign Ads amounts are compared by absolute value; original signed values are retained in Ads_Settlement_Amount_Raw. The transaction date is read from the transaction ID when available; the original Payment Date is retained.');
  }
  if (incomplete) warnings.push(`${incomplete.toLocaleString()} Ads row(s) with both blank Payment Date and settlement value were excluded.`);
  return { rows, warnings };
}

function loadSettlement(entry) {
  if (entry.name.toLowerCase().endsWith('.xlsx')) return loadAds(entry);
  return loadStandard(tableFromFile(entry), entry.name, 'settlement');
}

// ---------- Reconciliation (reconciler.py) ----------
function reconcile(settlement, wallet, tol) {
  const sKeys = settlement.map((r) => clean(r.Transaction_ID));
  const wKeys = wallet.map((r) => clean(r.Transaction_ID));
  const dupKeys = new Set();
  for (const keys of [sKeys, wKeys]) {
    const seen = new Set();
    for (const k of keys) {
      if (k == null) continue;
      if (seen.has(k)) dupKeys.add(k); else seen.add(k);
    }
  }
  const pick = (extra, src, prefix) => {
    if (!src) return;
    for (const k in src) if (k.startsWith(prefix)) extra[k] = src[k];
  };
  const records = [];
  const walletIndex = new Map();
  const wUnique = [];
  wallet.forEach((r, i) => {
    const k = wKeys[i];
    if (k != null && dupKeys.has(k)) {
      records.push(dupRecord(null, r, STATUS.DUP, 'wallet', 'settlement', k));
    } else {
      wUnique.push(i);
      if (k != null) walletIndex.set(k, i);
    }
  });
  const used = new Set();
  settlement.forEach((s, i) => {
    const k = sKeys[i];
    if (k != null && dupKeys.has(k)) {
      records.push(dupRecord(s, null, STATUS.DUP, 'settlement', 'wallet', k));
      return;
    }
    const wi = k != null ? walletIndex.get(k) : undefined;
    if (wi === undefined) { records.push(joinRecord(s, null, k, tol)); return; }
    used.add(wi);
    records.push(joinRecord(s, wallet[wi], k, tol));
  });
  for (const wi of wUnique) if (!used.has(wi)) records.push(joinRecord(null, wallet[wi], wKeys[wi], tol));

  function joinRecord(s, w, key, tolerance) {
    let status;
    if (s && !w) status = STATUS.TXN_MISSING;
    else if (!s && w) status = STATUS.SETTLE_MISSING;
    else {
      const sc = s.Campaign_ID ?? null, wc = w.Campaign_ID ?? null;
      if (sc !== wc) status = STATUS.CAMPAIGN;
      else if (Math.abs(s.Amount - w.Amount) > tolerance) status = STATUS.AMOUNT;
      else if (s.Date !== w.Date) status = STATUS.DATE;
      else status = STATUS.MATCH;
    }
    const rec = {
      Date: s?.Date ?? w?.Date ?? null,
      Campaign_ID: s?.Campaign_ID ?? w?.Campaign_ID ?? null,
      Transaction_ID: key,
      Settlement_Campaign_ID: s ? s.Campaign_ID ?? null : null,
      Wallet_Campaign_ID: w ? w.Campaign_ID ?? null : null,
      Customer_ID: s?.Customer_ID ?? w?.Customer_ID ?? null,
      Settlement_Date: s ? s.Date : null,
      Wallet_Date: w ? w.Date : null,
      Settlement_Amount: s ? s.Amount : null,
      Wallet_Amount: w ? w.Amount : null,
      Amount_Variance: (s ? s.Amount : 0) - (w ? w.Amount : 0),
      Settlement_Status: s?.Settlement_Status ?? null,
      Reconciliation_Status: status,
    };
    pick(rec, s, 'Ads_');
    pick(rec, w, 'Wallet_');
    return rec;
  }

  function dupRecord(s, w, status, dupSource, otherSource, key) {
    const row = s || w;
    const rec = {
      Date: row.Date,
      Campaign_ID: row.Campaign_ID ?? null,
      Transaction_ID: key,
      Settlement_Campaign_ID: s ? s.Campaign_ID ?? null : null,
      Wallet_Campaign_ID: w ? w.Campaign_ID ?? null : null,
      Customer_ID: row.Customer_ID ?? null,
      Settlement_Date: s ? s.Date : null,
      Wallet_Date: w ? w.Date : null,
      Settlement_Amount: s ? s.Amount : null,
      Wallet_Amount: w ? w.Amount : null,
      Amount_Variance: s ? s.Amount : -w.Amount,
      Settlement_Status: s ? s.Settlement_Status ?? null : null,
      Reconciliation_Status: status,
      Duplicate_Source: dupSource,
      Other_Source: otherSource,
    };
    pick(rec, s, 'Ads_');
    pick(rec, w, 'Wallet_');
    return rec;
  }

  // Metrics
  const counts = {};
  records.forEach((r) => { counts[r.Reconciliation_Status] = (counts[r.Reconciliation_Status] || 0) + 1; });
  const paired = records.filter((r) => r.Settlement_Amount != null && r.Wallet_Amount != null);
  const pv = paired.map((r) => r.Settlement_Amount - r.Wallet_Amount);
  const pDen = Math.max(Math.abs(sum(paired.map((r) => r.Settlement_Amount))), Math.abs(sum(paired.map((r) => r.Wallet_Amount))));
  const totalS = sum(settlement.map((r) => r.Amount)), totalW = sum(wallet.map((r) => r.Amount));
  const matched = counts[STATUS.MATCH] || 0;
  const metrics = {
    total: records.length,
    matched,
    matchPct: records.length ? (matched / records.length) * 100 : 0,
    unmatched: records.length - matched,
    duplicates: counts[STATUS.DUP] || 0,
    pairedAbsVariance: sum(pv.map(Math.abs)),
    pairedVariancePct: pDen ? (sum(pv.map(Math.abs)) / pDen) * 100 : 0,
    netGap: totalS - totalW,
    settlementRows: settlement.length,
    walletRows: wallet.length,
    counts,
  };
  const meta = {
    adsPaymentCol: settlement.length > 0 && 'Ads_Payment Date' in settlement[0],
    walletTxnCol: wallet.length > 0 && 'Wallet_Transaction Id' in wallet[0],
    walletCampaignCol: wallet.length > 0 && 'Wallet_campaign_id' in wallet[0],
  };
  return { records, metrics, meta };
}

// ---------- Campaign calculation (dashboard.calculate_ads_campaign_summary) ----------
function calcCampaign(result, groupIds, start, end) {
  const { records, meta } = result;
  const dateKey = meta.adsPaymentCol ? 'Ads_Payment Date' : 'Date';
  const wanted = new Set(groupIds.map((c) => c.toUpperCase()));
  const details = [];
  for (const rec of records) {
    const camp = rec.Campaign_ID == null ? null : String(rec.Campaign_ID).toUpperCase();
    if (!wanted.has(camp) || rec.Settlement_Amount == null) continue;
    const d = toISODate(rec[dateKey]);
    if (!d || d < start || d > end) continue;
    const walletTxn = meta.walletTxnCol ? rec['Wallet_Transaction Id'] : rec.Transaction_ID;
    const ok = rec.Wallet_Amount != null && rec.Transaction_ID != null && walletTxn != null &&
      String(rec.Transaction_ID) === String(walletTxn);
    if (!ok) continue;
    details.push({
      Date: rec.Date,
      Campaign_ID: rec.Campaign_ID,
      Wallet_Campaign_ID: rec.Wallet_Campaign_ID,
      Lookup_Result: 'SUCCESS',
      Transaction_ID: rec.Transaction_ID,
      'Wallet_Transaction Id': meta.walletTxnCol ? rec['Wallet_Transaction Id'] : undefined,
      Wallet_campaign_id: meta.walletCampaignCol ? rec.Wallet_campaign_id : undefined,
      Settlement_Amount: rec.Settlement_Amount,
      Wallet_Amount: rec.Wallet_Amount,
      Amount_Variance: rec.Settlement_Amount - rec.Wallet_Amount,
      Reconciliation_Status: rec.Reconciliation_Status,
    });
  }
  const s = sum(details.map((r) => r.Settlement_Amount));
  const w = sum(details.map((r) => r.Wallet_Amount));
  const vars = details.map((r) => r.Amount_Variance);
  const den = Math.max(Math.abs(s), Math.abs(w));
  const absVar = sum(vars.map(Math.abs));
  return {
    summary: [
      ['Successful exact transaction lookups', details.length, 'int'],
      ['Fully reconciled rows', details.filter((r) => r.Reconciliation_Status === STATUS.MATCH).length, 'int'],
      ['Ads settlement total', s, 'amt'],
      ['Linked wallet gross total', w, 'amt'],
      ['Campaign net variance', s - w, 'amt'],
      ['Paired net variance', sum(vars), 'amt'],
      ['Paired absolute variance', absVar, 'amt'],
      ['Paired variance rate (%)', den ? (absVar / den) * 100 : 0, 'amt'],
    ],
    details,
  };
}

const DETAIL_COLUMNS = [
  ['Date', 'Date'],
  ['Campaign_ID', 'Campaign_ID'],
  ['Wallet_Campaign_ID', 'Wallet Campaign Category'],
  ['Lookup_Result', 'Lookup_Result'],
  ['Transaction_ID', 'Ads Transaction ID (lookup value)'],
  ['Wallet_Transaction Id', 'Wallet Transaction ID (lookup key)'],
  ['Wallet_campaign_id', 'Wallet Campaign ID (lookup result)'],
  ['Settlement_Amount', 'Settlement_Amount', true],
  ['Wallet_Amount', 'Wallet_Amount', true],
  ['Amount_Variance', 'Amount_Variance', true],
  ['Reconciliation_Status', 'Reconciliation_Status'],
];

// ---------- UI ----------
const state = { settlement: null, wallet: null, result: null, calc: null, runId: null };

function el(tag, props = {}, ...kids) {
  const n = document.createElement(tag);
  Object.assign(n, props);
  kids.forEach((k) => n.append(k));
  return n;
}
const showError = (m) => { $('error').textContent = m || ''; $('error').hidden = !m; };
const showStatus = (m) => { $('status').textContent = m || ''; $('status').hidden = !m; };
const tick = () => new Promise((r) => setTimeout(r, 20));

async function sha256Hex(buf) {
  if (!globalThis.crypto?.subtle) return null;
  const d = await crypto.subtle.digest('SHA-256', buf);
  return Array.from(new Uint8Array(d), (b) => b.toString(16).padStart(2, '0')).join('');
}

function refreshProcessButton() {
  const ready = state.settlement?.parsed && state.wallet?.parsed;
  $('processBtn').disabled = !ready;
  $('hint').hidden = !!state.result || !!ready;
}

async function onFile(role, file) {
  const caption = $(`${role}Caption`);
  state[role] = null;
  showError('');
  $('results').hidden = true;
  state.result = null;
  $('exportAll').disabled = true;
  if (role === 'settlement') $('rangeCaption').hidden = true;
  if (!file) { refreshProcessButton(); return; }
  if (!/\.(csv|xlsx)$/i.test(file.name)) {
    caption.textContent = '';
    showError(`${file.name}: only .csv and .xlsx files are supported.`);
    return;
  }
  if (file.size > MAX_UPLOAD_MB * 1024 * 1024) {
    showError(`${file.name} exceeds the ${MAX_UPLOAD_MB} MB upload limit.`);
    return;
  }
  if (file.size === 0) { showError(`${file.name}: the uploaded file is empty.`); return; }
  caption.textContent = `Reading ${file.name}…`;
  await tick();
  try {
    const entry = { name: file.name, buf: await file.arrayBuffer() };
    entry.parsed = role === 'settlement' ? loadSettlement(entry) : loadWallet(entry);
    entry.hash = await sha256Hex(entry.buf);
    state[role] = entry;
    caption.textContent = `Ready · ${file.name} · ${(file.size / 1024).toLocaleString(undefined, { maximumFractionDigits: 0 })} KB · ${entry.parsed.rows.length.toLocaleString()} rows`;
    if (role === 'settlement') renderRangePreview(entry.parsed.rows);
  } catch (e) {
    caption.textContent = '';
    showError(e instanceof ValidationError ? `Input validation failed: ${e.message}` : `Could not read ${file.name}: ${e.message}`);
    console.error(e);
  }
  refreshProcessButton();
}

function renderRangePreview(rows) {
  $('rangeCaption').hidden = false;
  const dates = rows.map((r) => dateFromTxn(r.Transaction_ID)).filter(Boolean).sort();
  $('rangeCaption').textContent = dates.length
    ? `Dates detected from Campaign / Transaction ID: ${dates[0]} to ${dates[dates.length - 1]}`
    : 'No dates in YYMMDD format were found after SPWT in the Campaign / Transaction ID column.';
}

async function process() {
  showError('');
  const s = state.settlement, w = state.wallet;
  if (!s || !w) return;
  if (s.hash && s.hash === w.hash) { showError('Input validation failed: The same file was uploaded more than once.'); return; }
  const tol = Number($('tolerance').value);
  if (!Number.isFinite(tol) || tol < 0) { showError('Amount tolerance must be zero or greater.'); return; }
  $('processBtn').disabled = true;
  showStatus('Reconciling settlement and wallet activity…');
  await tick();
  try {
    const result = reconcile(s.parsed.rows, w.parsed.rows, tol);
    result.warnings = [...s.parsed.warnings, ...w.parsed.warnings];
    if (s.parsed.rows.length !== w.parsed.rows.length) {
      result.warnings.unshift(
        `Source coverage differs: ${s.parsed.rows.length.toLocaleString()} Ads settlement row(s) and ${w.parsed.rows.length.toLocaleString()} wallet row(s). Totals include transactions missing from one source; confirm the wallet export covers the same period.`
      );
    }
    state.result = result;
    state.runId = (globalThis.crypto?.randomUUID?.() ?? String(Date.now())).slice(0, 8);
    state.calc = null;
    renderResults();
  } catch (e) {
    console.error(e);
    showError(`Reconciliation failed: ${e.message}`);
  } finally {
    showStatus('');
    $('processBtn').disabled = false;
  }
}

function renderResults() {
  const { metrics, records, meta, warnings } = state.result;
  $('hint').hidden = true;
  $('results').hidden = false;
  $('calcOut').hidden = true;
  $('runMeta').textContent = `Run ${state.runId} · Completed ${new Date().toLocaleString()}`;

  const kpi = (l, v, tone = '') => el('div', { className: 'kpi' }, el('div', { className: 'l', textContent: l }), el('div', { className: `v ${tone}`, textContent: v }));
  const rateTone = metrics.matchPct >= 95 ? 'good' : metrics.matchPct >= 70 ? 'warn' : 'bad';
  $('overview').replaceChildren(
    kpi('Total records', metrics.total.toLocaleString()),
    kpi('Matched records', metrics.matched.toLocaleString()),
    kpi('Match rate', `${metrics.matchPct.toFixed(1)}%`, rateTone),
    kpi('Unmatched records', metrics.unmatched.toLocaleString(), metrics.unmatched ? 'warn' : 'good'),
    kpi('Duplicate records', metrics.duplicates.toLocaleString(), metrics.duplicates ? 'bad' : 'good'),
    kpi('Paired transaction variance', fmt(metrics.pairedAbsVariance)),
    kpi('Paired variance rate', `${metrics.pairedVariancePct.toFixed(2)}%`),
    kpi('Net source-total gap', fmt(metrics.netGap)),
  );
  $('warnings').replaceChildren(...warnings.map((t) => el('li', { textContent: t })));
  renderExecutive();
  initExceptions();
  $('exportAll').disabled = false;
  showTab('overview');

  const dateKey = meta.adsPaymentCol ? 'Ads_Payment Date' : 'Date';
  const dated = records
    .filter((r) => r.Settlement_Amount != null)
    .map((r) => ({ r, d: toISODate(r[dateKey]) }))
    .filter((x) => x.d);
  if (!dated.length) {
    $('calcRange').textContent = 'No usable dates were found in the uploaded settlement report.';
    $('calcControls').hidden = true;
    return;
  }
  $('calcControls').hidden = false;
  const ds = dated.map((x) => x.d).sort();
  state.calc = {
    min: ds[0],
    max: ds[ds.length - 1],
    available: new Set(dated.map((x) => String(x.r.Campaign_ID ?? '').toUpperCase()).filter((c) => CAMPAIGNS.has(c))),
  };
  $('calcRange').textContent = `Dates detected in report: ${state.calc.min} to ${state.calc.max}`;
  $('calcStart').value = $('calcStart').min = $('calcEnd').min = state.calc.min;
  $('calcEnd').value = $('calcStart').max = $('calcEnd').max = state.calc.max;
  const groups = [];
  if (['PC', 'ANPL'].some((c) => state.calc.available.has(c))) groups.push('PC + ANPL');
  groups.push('SARAL');
  $('campaignGroup').replaceChildren(...groups.map((g) => el('option', { value: g, textContent: g })));
}

function calculate() {
  const group = $('campaignGroup').value;
  const start = $('calcStart').value, end = $('calcEnd').value;
  if (!start || !end || start > end) { showError('Choose a valid date range.'); return; }
  showError('');
  if (group === 'SARAL' && !state.calc.available.has('SARAL')) { $('saralDialog').showModal(); return; }
  const ids = group === 'SARAL' ? ['SARAL'] : ['PC', 'ANPL'];
  const out = calcCampaign(state.result, ids, start, end);
  state.calc.last = { group, start, end, ...out };

  $('calcOut').hidden = false;
  $('calcTitle').textContent = `${group} · ${start} to ${end}`;
  const table = $('summaryTable');
  table.replaceChildren(
    el('thead', {}, el('tr', {}, el('th', { textContent: 'Calculation' }), el('th', { className: 'num', textContent: 'Value' }))),
    el('tbody', {}, ...out.summary.map(([label, value, kind]) =>
      el('tr', {}, el('td', { textContent: label }),
        el('td', { className: 'num', textContent: kind === 'int' ? value.toLocaleString() : fmt(value) }))))
  );

  const cols = DETAIL_COLUMNS.filter(([key]) => out.details.some((d) => d[key] !== undefined));
  const shown = out.details.slice(0, TABLE_PAGE_SIZE);
  $('detailTable').replaceChildren(
    el('thead', {}, el('tr', {}, ...cols.map(([, label, num]) => el('th', { className: num ? 'num' : '', textContent: label })))),
    el('tbody', {}, ...shown.map((d) =>
      el('tr', {}, ...cols.map(([key, , num]) =>
        el('td', { className: num ? 'num' : '', textContent: d[key] == null ? '' : num ? fmt(d[key]) : String(d[key]) })))))
  );
  $('detailNote').textContent = out.details.length > shown.length
    ? `Showing first ${shown.length.toLocaleString()} of ${out.details.length.toLocaleString()} rows. Download for the full detail.`
    : `${out.details.length.toLocaleString()} row(s).`;
}

function download() {
  const last = state.calc?.last;
  if (!last) return;
  const cols = DETAIL_COLUMNS.filter(([key]) => last.details.some((d) => d[key] !== undefined));
  const detail = [cols.map(([, label]) => label), ...last.details.map((d) => cols.map(([key]) => d[key] ?? ''))];
  const summary = [['Calculation', 'Value'], ...last.summary.map(([l, v]) => [l, v])];
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(summary), 'Summary');
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(detail), 'Detail');
  XLSX.writeFile(wb, `Campaign_${last.group.replace(/\W+/g, '_')}_${last.start}_${last.end}.xlsx`);
}

// ---------- Executive overview ----------
const STATUS_LABEL = {
  [STATUS.MATCH]: 'Matched',
  [STATUS.AMOUNT]: 'Amount mismatch',
  [STATUS.CAMPAIGN]: 'Campaign mismatch',
  [STATUS.DATE]: 'Date mismatch',
  [STATUS.TXN_MISSING]: 'Missing in wallet',
  [STATUS.SETTLE_MISSING]: 'Missing in settlement',
  [STATUS.DUP]: 'Duplicate',
};
const STATUS_COLOR = {
  [STATUS.MATCH]: '#00875a', [STATUS.AMOUNT]: '#e5a000', [STATUS.CAMPAIGN]: '#c46b2c', [STATUS.DATE]: '#2f6fed',
  [STATUS.TXN_MISSING]: '#d64545', [STATUS.SETTLE_MISSING]: '#8a4fd6', [STATUS.DUP]: '#4a5e59',
};
const label = (s) => STATUS_LABEL[s] || s;
const badgeTone = (s) => (s === STATUS.MATCH ? 'ok' : s === STATUS.DUP || s === STATUS.TXN_MISSING || s === STATUS.SETTLE_MISSING ? 'bad' : 'warn');
const charts = {};

function drawChart(id, config) {
  if (typeof Chart === 'undefined') return; // CDN blocked: tables/KPIs still work
  charts[id]?.destroy();
  charts[id] = new Chart($(id), config);
}

function campaignSummary(records) {
  const map = new Map();
  for (const r of records) {
    const k = r.Campaign_ID ?? 'Unassigned';
    const g = map.get(k) || { campaign: k, total: 0, matched: 0, settlement: 0, wallet: 0, variance: 0 };
    g.total++;
    if (r.Reconciliation_Status === STATUS.MATCH) g.matched++;
    g.settlement += r.Settlement_Amount ?? 0;
    g.wallet += r.Wallet_Amount ?? 0;
    g.variance += r.Amount_Variance ?? 0;
    map.set(k, g);
  }
  return [...map.values()].sort((a, b) => Math.abs(b.variance) - Math.abs(a.variance));
}

function buildInsights(metrics, campaigns) {
  const c = metrics.counts, n = (s) => c[s] || 0;
  const lines = [];
  let headline;
  if (metrics.matchPct >= 95) headline = `Reconciliation is healthy: ${metrics.matchPct.toFixed(1)}% of ${metrics.total.toLocaleString()} records matched.`;
  else if (metrics.matched === 0) headline = `No records matched across ${metrics.total.toLocaleString()} rows. Likely a source mismatch; verify before acting on the variance.`;
  else headline = `${metrics.matchPct.toFixed(1)}% of ${metrics.total.toLocaleString()} records matched; ${metrics.unmatched.toLocaleString()} need review.`;

  if (metrics.matched === 0) lines.push('Check that both files cover the same period and that transaction IDs use the same format (SPWT… / ADS_GMV_SETTLE_…).');
  if (n(STATUS.TXN_MISSING)) lines.push(`${n(STATUS.TXN_MISSING).toLocaleString()} settlement transaction(s) have no wallet entry.`);
  if (n(STATUS.SETTLE_MISSING)) lines.push(`${n(STATUS.SETTLE_MISSING).toLocaleString()} wallet transaction(s) have no settlement entry.`);
  if (n(STATUS.AMOUNT)) lines.push(`${n(STATUS.AMOUNT).toLocaleString()} transaction(s) differ in amount beyond tolerance.`);
  if (n(STATUS.CAMPAIGN)) lines.push(`${n(STATUS.CAMPAIGN).toLocaleString()} transaction(s) carry different campaigns in the two sources.`);
  if (n(STATUS.DATE)) lines.push(`${n(STATUS.DATE).toLocaleString()} transaction(s) differ in date.`);
  if (n(STATUS.DUP)) lines.push(`${n(STATUS.DUP).toLocaleString()} row(s) share a duplicated transaction ID and were isolated.`);
  if (campaigns.length) {
    const t = campaigns[0];
    lines.push(`Largest campaign variance: ${t.campaign} at ${fmt(t.variance)} across ${t.total.toLocaleString()} record(s).`);
  }
  lines.push(`Net source-total gap (settlement − wallet): ${fmt(metrics.netGap)}; paired variance rate ${metrics.pairedVariancePct.toFixed(2)}%.`);
  return { headline, lines };
}

function renderExecutive() {
  const { records, metrics } = state.result;
  const campaigns = campaignSummary(records);
  state.result.campaigns = campaigns;
  const { headline, lines } = buildInsights(metrics, campaigns);
  state.result.insights = { headline, lines };
  $('headline').textContent = headline;
  $('insights').replaceChildren(...lines.map((t) => el('li', { textContent: t })));

  const statuses = Object.entries(metrics.counts).sort((a, b) => b[1] - a[1]);
  drawChart('chartOutcome', {
    type: 'doughnut',
    data: {
      labels: statuses.map(([s]) => label(s)),
      datasets: [{ data: statuses.map(([, n]) => n), backgroundColor: statuses.map(([s]) => STATUS_COLOR[s] || '#999') }],
    },
    options: { responsive: true, maintainAspectRatio: false, cutout: '62%', plugins: { legend: { position: 'bottom' } } },
  });

  const top = campaigns.slice(0, 12);
  drawChart('chartCampaign', {
    type: 'bar',
    data: {
      labels: top.map((c) => c.campaign),
      datasets: [{ label: 'Net variance', data: top.map((c) => c.variance), backgroundColor: top.map((c) => (c.variance < 0 ? '#d64545' : '#00875a')) }],
    },
    options: { indexAxis: 'y', responsive: true, maintainAspectRatio: false, plugins: { legend: { display: false } } },
  });

  const byDay = new Map();
  for (const r of records) {
    if (!r.Date) continue;
    const d = byDay.get(r.Date) || { matched: 0, exception: 0 };
    r.Reconciliation_Status === STATUS.MATCH ? d.matched++ : d.exception++;
    byDay.set(r.Date, d);
  }
  const days = [...byDay.keys()].sort();
  drawChart('chartDaily', {
    type: 'line',
    data: {
      labels: days,
      datasets: [
        { label: 'Matched', data: days.map((d) => byDay.get(d).matched), borderColor: '#00875a', backgroundColor: '#00875a', tension: .25 },
        { label: 'Exceptions', data: days.map((d) => byDay.get(d).exception), borderColor: '#e5a000', backgroundColor: '#e5a000', tension: .25 },
      ],
    },
    options: { responsive: true, maintainAspectRatio: false, plugins: { legend: { position: 'bottom' } } },
  });

  const cols = [['Campaign', false], ['Records', true], ['Matched', true], ['Match %', true], ['Settlement amount', true], ['Wallet amount', true], ['Variance', true]];
  $('campaignTable').replaceChildren(
    el('thead', {}, el('tr', {}, ...cols.map(([t, num]) => el('th', { className: num ? 'num' : '', textContent: t })))),
    el('tbody', {}, ...campaigns.map((c) => el('tr', {},
      el('td', { textContent: c.campaign }),
      el('td', { className: 'num', textContent: c.total.toLocaleString() }),
      el('td', { className: 'num', textContent: c.matched.toLocaleString() }),
      el('td', { className: 'num', textContent: `${((c.matched / c.total) * 100).toFixed(1)}%` }),
      el('td', { className: 'num', textContent: fmt(c.settlement) }),
      el('td', { className: 'num', textContent: fmt(c.wallet) }),
      el('td', { className: 'num', textContent: fmt(c.variance) }))))
  );
}

// ---------- Exceptions browser ----------
const EXC_PAGE = 100;
const exc = { rows: [], page: 0 };
const EXC_COLUMNS = [
  ['Date', 'Date'], ['Campaign_ID', 'Campaign'], ['Transaction_ID', 'Transaction ID'],
  ['Settlement_Date', 'Settlement date'], ['Wallet_Date', 'Wallet date'],
  ['Settlement_Amount', 'Settlement amount', true], ['Wallet_Amount', 'Wallet amount', true],
  ['Amount_Variance', 'Variance', true], ['Reconciliation_Status', 'Status'],
];

function initExceptions() {
  const exceptions = state.result.records.filter((r) => r.Reconciliation_Status !== STATUS.MATCH);
  state.result.exceptions = exceptions;
  const opt = (v, t) => el('option', { value: v, textContent: t });
  const statuses = [...new Set(exceptions.map((r) => r.Reconciliation_Status))].sort();
  const campaigns = [...new Set(exceptions.map((r) => r.Campaign_ID ?? 'Unassigned'))].sort();
  $('excStatus').replaceChildren(opt('all', 'All statuses'), ...statuses.map((s) => opt(s, label(s))));
  $('excCampaign').replaceChildren(opt('all', 'All campaigns'), ...campaigns.map((c) => opt(c, c)));
  $('excSearch').value = '';
  applyExceptionFilters();
}

function applyExceptionFilters() {
  const status = $('excStatus').value, campaign = $('excCampaign').value;
  const q = $('excSearch').value.trim().toLowerCase();
  exc.rows = state.result.exceptions.filter((r) =>
    (status === 'all' || r.Reconciliation_Status === status) &&
    (campaign === 'all' || (r.Campaign_ID ?? 'Unassigned') === campaign) &&
    (!q || String(r.Transaction_ID ?? '').toLowerCase().includes(q) || String(r.Customer_ID ?? '').toLowerCase().includes(q)));
  exc.page = 0;
  renderExceptionPage();
}

function renderExceptionPage() {
  const pages = Math.max(1, Math.ceil(exc.rows.length / EXC_PAGE));
  exc.page = Math.min(exc.page, pages - 1);
  const slice = exc.rows.slice(exc.page * EXC_PAGE, (exc.page + 1) * EXC_PAGE);
  $('excCount').textContent = `${exc.rows.length.toLocaleString()} exception(s)`;
  $('excPage').textContent = `Page ${exc.page + 1} of ${pages}`;
  $('excPrev').disabled = exc.page === 0;
  $('excNext').disabled = exc.page >= pages - 1;
  $('excTable').replaceChildren(
    el('thead', {}, el('tr', {}, ...EXC_COLUMNS.map(([, t, num]) => el('th', { className: num ? 'num' : '', textContent: t })))),
    el('tbody', {}, ...(slice.length ? slice.map((r) => el('tr', {}, ...EXC_COLUMNS.map(([k, , num]) => {
      const v = r[k];
      if (k === 'Reconciliation_Status') return el('td', {}, el('span', { className: `badge ${badgeTone(v)}`, textContent: label(v) }));
      return el('td', { className: num ? 'num' : '', textContent: v == null ? '' : num ? fmt(v) : String(v) });
    }))) : [el('tr', {}, el('td', { colSpan: EXC_COLUMNS.length, textContent: 'No exceptions match your filters.' }))]))
  );
}

function showTab(name) {
  document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t.dataset.tab === name));
  document.querySelectorAll('.panel').forEach((p) => { p.hidden = p.id !== `panel-${name}`; });
}

function exportFullReport() {
  const r = state.result;
  if (!r) return;
  const m = r.metrics;
  const summary = [
    ['Flipkart Search Ad Ops · Settlement Reconciliation'],
    [`Run ${state.runId}`, new Date().toLocaleString()],
    [],
    ['Headline', r.insights.headline],
    ...r.insights.lines.map((t) => ['', t]),
    [],
    ['Metric', 'Value'],
    ['Total records', m.total], ['Matched records', m.matched], ['Match rate (%)', +m.matchPct.toFixed(2)],
    ['Unmatched records', m.unmatched], ['Duplicate records', m.duplicates],
    ['Paired absolute variance', m.pairedAbsVariance], ['Paired variance rate (%)', +m.pairedVariancePct.toFixed(2)],
    ['Net source-total gap', m.netGap],
    ['Settlement rows', m.settlementRows], ['Wallet rows', m.walletRows],
    [],
    ['Status', 'Records'],
    ...Object.entries(m.counts).map(([s, n]) => [label(s), n]),
  ];
  const campaigns = [
    ['Campaign', 'Records', 'Matched', 'Match %', 'Settlement amount', 'Wallet amount', 'Variance'],
    ...r.campaigns.map((c) => [c.campaign, c.total, c.matched, +((c.matched / c.total) * 100).toFixed(2), c.settlement, c.wallet, c.variance]),
  ];
  const exceptions = [
    EXC_COLUMNS.map(([, t]) => t),
    ...r.exceptions.map((x) => EXC_COLUMNS.map(([k]) => (k === 'Reconciliation_Status' ? label(x[k]) : x[k] ?? ''))),
  ];
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(summary), 'Executive Summary');
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(campaigns), 'Campaign Summary');
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(exceptions), 'Exceptions');
  XLSX.writeFile(wb, `Settlement_Reconciliation_${state.runId}.xlsx`);
}

// ---------- Wiring ----------
if (typeof XLSX === 'undefined') {
  showError('Could not load the Excel library (SheetJS). Check your network connection and reload.');
} else {
  document.querySelectorAll('.tab').forEach((t) => t.addEventListener('click', () => showTab(t.dataset.tab)));
  ['excStatus', 'excCampaign'].forEach((id) => $(id).addEventListener('change', applyExceptionFilters));
  $('excSearch').addEventListener('input', applyExceptionFilters);
  $('excPrev').addEventListener('click', () => { exc.page--; renderExceptionPage(); });
  $('excNext').addEventListener('click', () => { exc.page++; renderExceptionPage(); });
  $('exportAll').addEventListener('click', exportFullReport);
  $('settlementFile').addEventListener('change', (e) => onFile('settlement', e.target.files[0]));
  $('walletFile').addEventListener('change', (e) => onFile('wallet', e.target.files[0]));
  $('processBtn').addEventListener('click', process);
  $('calcBtn').addEventListener('click', calculate);
  $('downloadBtn').addEventListener('click', download);
  $('saralClose').addEventListener('click', () => $('saralDialog').close());
}
