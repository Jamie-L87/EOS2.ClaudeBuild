import { useState, useMemo, useEffect, useRef, useCallback, useId } from 'react';
import { AlphaBrand } from '../../components/AlphaBrand';
import type { CSSProperties } from 'react';
import { useNavigate } from 'react-router-dom';
import TopNav from '../../components/TopNav';
import NavDrawer from '../../components/NavDrawer';
import {
  IconChevronRight, IconUpload, IconCheck, IconClose,
  IconPlus, IconMinus, IconEdit, IconCopy, IconTrash, IconAlert,
} from '../../components/Icons';
import { t, size } from '../../tokens';
import {
  parseOBX, parseSIF, parseTextInput, parseXLSX, parseCSV,
  applyColumnMapping, autoDetectColumns, validateBasketItems,
  exportOBX, exportCSV, exportJSON, exportXLSXBlob,
  expandSuperItems, EXTRA_EXPORT_FIELDS, MAX_QTY,
} from '../../services/parsers';
import { CONTRACTS, PRODUCT_LINE_PLCS, getContractDiscount, getContractDateWarning } from '../../data/contracts';
import { formatDisplayDate } from '../CatalogueAccessAdmin/shared';
import type { Contract } from '../../data/contracts';
import { getPricedAsOf } from '../../data/priceChanges';

type ExportFormat = 'obx' | 'csv' | 'xlsx' | 'json';
import type { ParsedItem, SheetData, BasketItem, ExtraFieldKey } from '../../services/parsers';
import type { SuperChild } from '../../data/superProducts';
import { useFocusTrap } from '../../hooks/useFocusTrap';
import { upsert } from '../../services/orderStore';
import { validateItem } from '../../services/validation';
import type { ValidationResult } from '../../services/validation';
import { ACCOUNT_CHANGED_EVENT, getPricingCurrency } from '../../services/accountStore';
import type { StoredOrder } from '../../services/orderStore';

/* ------------------------------------------------------------------ */
/*  Token shorthands                                                    */
/* ------------------------------------------------------------------ */
const sBody   = { ...t.body   };
const sBodyB  = { ...t.bodyB  };
const sLargeB = { ...t.largeB };

const CURRENCY_SYMBOLS: Record<string, string> = { GBP: '£', EUR: '€', USD: '$' };
function formatPrice(n: number, ccy = 'EUR') {
  return (CURRENCY_SYMBOLS[ccy] ?? ccy + ' ') + Number(n || 0).toLocaleString('en-GB', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function hashCode(s: string): number {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) & 0x7fffffff;
  return h;
}

function mockEnrich(articleCode: string, listPrice: number, productLine: string | null, productName: string | null) {
  const h = hashCode(articleCode);
  const plcMeta = productLine ? PRODUCT_LINE_PLCS[productLine] : null;
  // Lead time is always a fixed number of working days (1 week = 5 working days), never a range or weeks.
  const leadTimes = ['5 days', '10 days', '15 days', '20 days', '25 days', '30 days', '40 days', '50 days'];
  const countries = ['Netherlands', 'Germany', 'Italy', 'United States'];
  return {
    plc: plcMeta?.plc ?? '',
    description: productName ?? '',
    longDescription: `${plcMeta?.name ?? productLine ?? 'Product'} — ${articleCode}`,
    unitListPrice: listPrice,
    leadTime: leadTimes[h % leadTimes.length],
    weightKg: parseFloat(((h % 200 + 50) / 10).toFixed(1)),
    volumeLtrs: parseFloat(((h % 300 + 80) / 10).toFixed(1)),
    countryOfOrigin: countries[h % countries.length],
  };
}

function itemContractPrice(item: BasketItem, contract: Contract): number | null {
  if (!item.productLine || item.listPrice <= 0) return null;
  const plc = PRODUCT_LINE_PLCS[item.productLine]?.plc;
  if (!plc) return null;
  const disc = getContractDiscount(contract, plc);
  if (disc === null) return null;
  return item.listPrice * (1 - disc / 100);
}

// Rounding tolerance only — a genuine mismatch (e.g. a stale price in the
// imported file) is any difference beyond ordinary floating-point/rounding noise.
const PRICE_MISMATCH_TOLERANCE = 0.01;

interface PriceMismatch { fileValue: number; catalogValue: number }

function getPriceMismatch(item: BasketItem): PriceMismatch | null {
  if (item.filePrice === undefined || item.listPrice <= 0) return null;
  if (item.fileCurrency && item.currency && item.fileCurrency !== item.currency) return null;
  if (Math.abs(item.filePrice - item.listPrice) <= PRICE_MISMATCH_TOLERANCE) return null;
  return { fileValue: item.filePrice, catalogValue: item.listPrice };
}

/* ------------------------------------------------------------------ */
/*  Accessibility helpers                                               */
/* ------------------------------------------------------------------ */
const LIVE_REGION_ID = 'eos-import-live';

/** Single polite live region for the page. Screen readers announce changes without focus moving. */
function LiveRegion() {
  return <div id={LIVE_REGION_ID} className="eos-sr-only" role="status" aria-live="polite" aria-atomic="true" />;
}

/** Announce a message through the live region (clears first so repeated messages are re-read). */
function announce(message: string) {
  const el = document.getElementById(LIVE_REGION_ID);
  if (!el) return;
  el.textContent = '';
  window.setTimeout(() => { el.textContent = message; }, 60);
}

// Validation results arrive one item at a time; batch them into a single announcement.
const validationTally = { passed: 0, failed: [] as string[], timer: 0 };
function recordValidation(articleCode: string, valid: boolean) {
  if (valid) validationTally.passed += 1; else validationTally.failed.push(articleCode);
  window.clearTimeout(validationTally.timer);
  validationTally.timer = window.setTimeout(() => {
    const { passed, failed } = validationTally;
    validationTally.passed = 0; validationTally.failed = [];
    const parts: string[] = [];
    if (passed) parts.push(`${passed} article${passed !== 1 ? 's' : ''} validated`);
    if (failed.length === 1) parts.push(`Article ${failed[0]} not found`);
    else if (failed.length > 1) parts.push(`${failed.length} articles not found`);
    if (parts.length) announce(parts.join('. '));
  }, 500);
}

const prefersReducedMotion = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;

/* ------------------------------------------------------------------ */
/*  File drop zone accept map                                           */
/* ------------------------------------------------------------------ */
const ACCEPT_MAP: Record<string, string> = {
  '.eos':  'EOS',
  '.obx':  'EOS',
  '.sif':  'SIF',
  '.xlsx': 'Excel',
  '.csv':  'CSV',
};
const ACCEPTED_EXT = Object.keys(ACCEPT_MAP).join(',');

interface FileParseEvent {
  items: ParsedItem[];
  error?: string | null;
  needsMapping?: boolean;
  sheetData?: SheetData[];
  fileName?: string | null;
  format?: string;
}

/* ------------------------------------------------------------------ */
/*  PAGE HEADER                                                         */
/* ------------------------------------------------------------------ */
function PageHeader() {
  return (
    <div style={{ padding: '32px 0 8px' }}>
      <nav style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 16 }} aria-label="Breadcrumb">
        <span style={{ ...sBody, color: 'var(--ink-2)' }}>Home</span>
        <IconChevronRight size={14} stroke={2} />
        <span style={{ ...sBodyB, color: 'var(--ink)' }} aria-current="page">Import</span>
      </nav>
      <h1 style={{ fontWeight: 700, fontSize: 30, lineHeight: 1.2, margin: '0 0 8px', color: 'var(--ink)', letterSpacing: '0.01em' }}>Import</h1>
      <p style={{ ...sBody, color: 'var(--ink-2)', margin: 0, maxWidth: 720 }}>
        Upload a file (EOS, SIF, Excel or CSV) or paste article codes to build a basket of items, then create an order.
      </p>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/*  FILE DROP ZONE                                                      */
/* ------------------------------------------------------------------ */
function FileDropZone({ onParsed, disabled }: { onParsed: (e: FileParseEvent) => void; disabled: boolean }) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);
  const [fileNames, setFileNames] = useState<string[]>([]);
  const [currentIdx, setCurrentIdx] = useState(0);
  const [loading, setLoading] = useState(false);
  const [summary, setSummary] = useState<string | null>(null);

  async function processFiles(files: FileList) {
    if (!files?.length) return;
    setLoading(true);
    announce('Parsing file…');
    setFileNames(Array.from(files).map(f => f.name));
    setCurrentIdx(0);
    setSummary(null);

    const all: ParsedItem[] = [];
    for (let i = 0; i < files.length; i++) {
      const file = files[i];
      setCurrentIdx(i);
      const ext = ('.' + file.name.split('.').pop()).toLowerCase();
      const format = ACCEPT_MAP[ext];
      if (!format) {
        onParsed({ items: [], fileName: file.name, error: `Unsupported file type: ${ext}` });
        setLoading(false); setFileNames([]); return;
      }
      let result;
      try {
        if (ext === '.xlsx') { const buf = await file.arrayBuffer(); result = parseXLSX(buf); }
        else {
          const text = await file.text();
          if (ext === '.csv') result = parseCSV(text);
          else result = (ext === '.obx' || ext === '.eos') ? parseOBX(text) : parseSIF(text);
        }
      } catch (err) { result = { items: [], error: (err as Error).message }; }

      if (result.error) {
        onParsed({ items: [], fileName: file.name, error: result.error });
        setLoading(false); setFileNames([]); return;
      }
      if (result.needsMapping) {
        onParsed({ ...result, fileName: file.name, format });
        setLoading(false); setFileNames([]); return;
      }
      if (result.items?.length) all.push(...result.items);
    }

    setLoading(false);
    setFileNames(Array.from(files).map(f => f.name));
    const count = all.length;
    const summaryText = count === 0
      ? 'No article codes detected'
      : `${count} article${count !== 1 ? 's' : ''} found from ${files.length} file${files.length !== 1 ? 's' : ''}`;
    setSummary(summaryText);
    announce(count === 0 ? summaryText : `${count} article${count !== 1 ? 's' : ''} imported from ${files.length} file${files.length !== 1 ? 's' : ''}`);
    onParsed({ items: all, fileName: Array.from(files).map(f => f.name).join(', '), format: 'Mixed' });
  }

  const idle = !loading && fileNames.length === 0;
  const zoneRef = useRef<HTMLDivElement>(null);
  const openPicker = () => { if (!disabled && !loading) inputRef.current?.click(); };

  return (
    <div
      ref={zoneRef}
      className="om-dropzone"
      data-state={loading ? 'loading' : (dragging ? 'dragging' : (fileNames.length ? 'files' : 'idle'))}
      onClick={() => !disabled && !loading && inputRef.current?.click()}
      onDragOver={(e) => { e.preventDefault(); if (!loading) setDragging(true); }}
      onDragLeave={() => setDragging(false)}
      onDrop={loading ? (e) => e.preventDefault() : (e) => {
        e.preventDefault(); setDragging(false);
        if (e.dataTransfer.files?.length) processFiles(e.dataTransfer.files);
      }}
      // Only a button while idle: once files are shown the zone holds its own "Change files" button.
      role={idle ? 'button' : 'group'}
      tabIndex={(disabled || !idle) ? -1 : 0}
      onKeyDown={idle ? (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openPicker(); } } : undefined}
      aria-label={idle ? 'Drop file here or browse files. Accepted types: ' + Object.keys(ACCEPT_MAP).join(', ') : 'File upload'}
      aria-busy={loading}
      style={dropzoneStyles.zone(dragging, loading)}
    >
      <input ref={inputRef} type="file" accept={ACCEPTED_EXT} multiple style={{ display: 'none' }} tabIndex={-1} aria-hidden="true"
        onChange={(e) => { if (e.target.files?.length) processFiles(e.target.files); e.target.value = ''; }} />

      {loading ? (
        <>
          <div style={dropzoneStyles.spinner} aria-hidden="true" />
          <div style={{ ...sBodyB, color: 'var(--ink)', marginTop: 12 }}>{fileNames[currentIdx]}</div>
          <div style={{ ...sBody, color: 'var(--ink-2)', marginTop: 4 }}>
            {fileNames.length > 1 ? `Processing file ${currentIdx + 1} of ${fileNames.length}…` : 'Parsing file…'}
          </div>
        </>
      ) : idle ? (
        <>
          <div style={dropzoneStyles.icon}><IconUpload size={28} stroke={1.7} /></div>
          <div style={{ ...sLargeB, color: 'var(--ink)', marginTop: 16 }}>Drop file here</div>
          <div style={{ ...sBody, color: 'var(--ink-2)', marginTop: 4 }}>or <span style={{ color: 'var(--brand-text)', textDecoration: 'underline', textUnderlineOffset: 3 }}>browse files</span></div>
          <div style={dropzoneStyles.exts}>
            {Object.keys(ACCEPT_MAP).map(e => (
              <span key={e} style={dropzoneStyles.extPill}>{e}</span>
            ))}
          </div>
        </>
      ) : (
        <>
          <div style={dropzoneStyles.icon}><IconCheck size={28} stroke={2.4} /></div>
          <div style={{ ...sBodyB, color: 'var(--ink)', marginTop: 16, textAlign: 'center', padding: '0 12px' }}>
            {fileNames.length > 1 ? `${fileNames.length} files imported` : fileNames[0]}
          </div>
          {summary && <div style={{ ...sBody, color: 'var(--ink-2)', marginTop: 4 }}>{summary}</div>}
          <button
            onClick={(e) => {
              e.stopPropagation(); setFileNames([]); setSummary(null); onParsed({ items: [], fileName: null });
              // The button unmounts; hand focus to the zone (a button again once idle).
              window.setTimeout(() => zoneRef.current?.focus(), 0);
            }}
            style={dropzoneStyles.clearBtn}>
            Change files
          </button>
        </>
      )}
    </div>
  );
}

const dropzoneStyles = {
  zone: (dragging: boolean, loading: boolean) => ({
    height: 260,
    border: `2px ${dragging ? 'solid' : 'dashed'} var(--ink)`,
    borderColor: dragging ? 'var(--brand)' : 'var(--ink)',
    borderRadius: 'var(--radius)',
    background: dragging ? 'var(--brand-soft)' : 'var(--bg)',
    display: 'flex', flexDirection: 'column' as const, alignItems: 'center', justifyContent: 'center',
    cursor: loading ? 'default' : 'pointer',
    transition: 'border-color .15s ease, background .15s ease',
    padding: 20,
  }),
  icon: {
    width: 64, height: 64, borderRadius: '50%',
    background: 'var(--line)', color: 'var(--ink)',
    display: 'flex', alignItems: 'center', justifyContent: 'center',
  },
  exts: { marginTop: 20, display: 'flex', gap: 8, flexWrap: 'wrap' as const, justifyContent: 'center' },
  extPill: {
    ...sBodyB, fontSize: 11,
    padding: '4px 10px', borderRadius: 999,
    background: 'var(--line)', color: 'var(--ink-2)',
    textTransform: 'uppercase' as const, letterSpacing: 0.4,
  },
  spinner: {
    width: 32, height: 32, borderRadius: '50%',
    border: '3px solid var(--line)',
    borderTopColor: 'var(--brand)',
    animation: 'spin .8s linear infinite',
  },
  clearBtn: {
    marginTop: 14, ...sBody, color: 'var(--ink-2)',
    border: 'none', background: 'transparent', cursor: 'pointer',
    textDecoration: 'underline', textUnderlineOffset: 3,
    fontFamily: 'inherit',
  },
};

/* ------------------------------------------------------------------ */
/*  ARTICLE INPUT                                                       */
/* ------------------------------------------------------------------ */
function ArticleInput({ onAdd, disabled }: { onAdd: (items: ParsedItem[]) => void; disabled: boolean }) {
  const [value, setValue] = useState('');
  const parsed = parseTextInput(value);
  const hasInput = value.trim().length > 0;

  const submit = () => {
    if (!parsed.length) return;
    onAdd(parsed);
    setValue('');
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%' }}>
      <label style={{ ...sBodyB, color: 'var(--ink)', marginBottom: 10 }} htmlFor="article-textarea">
        Paste article codes
      </label>
      <textarea
        id="article-textarea"
        value={value}
        onChange={(e) => setValue(e.target.value)}
        onKeyDown={(e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); submit(); } }}
        disabled={disabled}
        rows={7}
        spellCheck={false}
        autoComplete="off"
        placeholder={'e.g.\nAER1B23DW ALP G1 G1 G1 BB BK 23103\nMI1E325AA\nBA512LN DB3 CSQ'}
        style={{
          flex: 1, minHeight: 180,
          border: '2px solid var(--strong)', borderRadius: 'var(--radius)',
          padding: '14px 16px',
          fontFamily: "ui-monospace, 'SF Mono', Menlo, Consolas, monospace",
          ...sBody, fontSize: 13.5,
          color: 'var(--ink)', background: 'var(--bg)',
          resize: 'vertical',
          transition: 'border-color .15s ease, box-shadow .15s ease',
        }}
      />
      <div style={{ marginTop: 12, display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
        <span style={{ ...sBody, color: 'var(--ink-2)' }}>
          One code per line{hasInput && parsed.length > 0 && (
            <> · <strong style={{ color: 'var(--ink)' }}>{parsed.length} code{parsed.length !== 1 ? 's' : ''} ready</strong></>
          )}
        </span>
        <button
          onClick={submit}
          disabled={disabled || !parsed.length}
          className="om-primary-btn"
          style={{
            ...sLargeB,
            height: 44, padding: '0 20px',
            border: `2px solid ${parsed.length ? 'var(--brand)' : 'var(--line)'}`,
            borderRadius: 'var(--radius)',
            background: parsed.length ? 'var(--brand)' : 'var(--line)',
            color: parsed.length ? '#fff' : 'var(--ink-3)',
            cursor: parsed.length ? 'pointer' : 'not-allowed',
            transition: 'background .15s ease',
            fontFamily: 'inherit',
          }}>
          Add to basket
        </button>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/*  COLUMN MAPPER                                                       */
/* ------------------------------------------------------------------ */
function ColumnMapper({ sheetData, onConfirm, onCancel }: {
  sheetData: SheetData[];
  onConfirm: (items: ParsedItem[]) => void;
  onCancel: () => void;
}) {
  const [sheetIdx, setSheetIdx] = useState(0);
  const [skipRows, setSkipRows] = useState(0);
  const [columnRoles, setColumnRoles] = useState<Record<string, string>>({});

  useEffect(() => {
    const auto = autoDetectColumns(sheetData, sheetIdx);
    if (auto) { setSkipRows(auto.skipRows); setColumnRoles(auto.columnRoles); }
    else { setSkipRows(1); setColumnRoles({}); }
  }, [sheetIdx, sheetData]);

  const sheet = sheetData[sheetIdx];
  const rows = sheet.rows as unknown[][];
  const maxCols = Math.max(...rows.map(r => (r as unknown[]).length), 0);
  const preview = rows.slice(0, Math.min(rows.length, 12));

  const setRole = (col: number, role: string) => {
    const next = { ...columnRoles };
    for (const k of Object.keys(next)) if (next[k] === role) delete next[k];
    if (role === 'ignore') delete next[col];
    else next[col] = role;
    setColumnRoles(next);
  };

  const previewItems = useMemo(
    () => applyColumnMapping(sheetData, sheetIdx, skipRows, columnRoles),
    [sheetData, sheetIdx, skipRows, columnRoles]
  );

  const ROLE_OPTIONS = [
    { value: 'ignore',          label: 'Ignore' },
    { value: 'articleCode',     label: 'Article Code' },
    { value: 'articleAndFeature', label: 'Code + Feature' },
    { value: 'featureString',   label: 'Feature String' },
    { value: 'qty',             label: 'Quantity' },
    { value: 'listPrice',       label: 'List Price' },
  ];

  const btnBase = { ...sLargeB, height: 44, padding: '0 18px', borderRadius: 'var(--radius)', border: '2px solid var(--strong)', background: 'var(--bg)', color: 'var(--ink)', cursor: 'pointer', fontFamily: 'inherit' };

  return (
    <div style={{ border: '1px solid var(--line)', borderRadius: 'var(--radius)', background: 'var(--bg)', padding: 24, marginBottom: 20, animation: 'slideDown .2s ease' }}>
      <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', marginBottom: 16, gap: 16 }}>
        <div>
          <div style={{ ...sLargeB, color: 'var(--ink)', marginBottom: 4 }}>Map columns</div>
          <div style={{ ...sBody, color: 'var(--ink-2)' }}>
            We couldn't recognise this file's layout. Pick the columns that contain article codes and quantities. This works best when each row represents a single line item.
          </div>
        </div>
        <button onClick={onCancel} aria-label="Cancel mapping" title="Cancel mapping"
          style={{ width: 36, height: 36, border: 'none', background: 'transparent', cursor: 'pointer', color: 'var(--ink)', borderRadius: 'var(--radius)', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
          <IconClose size={18} />
        </button>
      </div>

      <div style={{ display: 'flex', gap: 18, marginBottom: 18, flexWrap: 'wrap' }}>
        {sheetData.length > 1 && (
          <label style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <span style={{ ...sBodyB, color: 'var(--ink-2)' }}>SHEET</span>
            <select value={sheetIdx} aria-label="Sheet" onChange={(e) => setSheetIdx(Number(e.target.value))}
              style={{ height: 40, padding: '0 12px', border: '1px solid var(--input-border)', borderRadius: 'var(--radius)', background: 'var(--bg)', ...sBody, color: 'var(--ink)', minWidth: 140 }}>
              {sheetData.map((s, i) => <option key={i} value={i}>{s.name}</option>)}
            </select>
          </label>
        )}
        <label style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          <span style={{ ...sBodyB, color: 'var(--ink-2)' }}>SKIP ROWS</span>
          <input type="number" min={0} value={skipRows} aria-label="Skip rows"
            onChange={(e) => setSkipRows(Number(e.target.value || 0))}
            style={{ height: 40, padding: '0 12px', border: '1px solid var(--input-border)', borderRadius: 'var(--radius)', background: 'var(--bg)', ...sBody, color: 'var(--ink)', minWidth: 140 }} />
        </label>
      </div>

      <div style={{ border: '1px solid var(--line)', borderRadius: 'var(--radius)', overflow: 'auto', maxHeight: 360, marginBottom: 18 }}>
        <table style={{ width: '100%', borderCollapse: 'collapse', tableLayout: 'auto' }}>
          <caption className="eos-sr-only">Spreadsheet preview: choose what each column contains</caption>
          <thead>
            <tr>
              <th scope="col" style={{ background: 'var(--ink-fill)', color: '#fff', padding: '10px 12px', textAlign: 'left', verticalAlign: 'top', borderRight: '1px solid #3a3a3a', minWidth: 60, position: 'sticky', top: 0, zIndex: 1 }}>Row</th>
              {Array.from({ length: maxCols }).map((_, c) => (
                <th scope="col" key={c} style={{ background: 'var(--ink-fill)', color: '#fff', padding: '10px 12px', textAlign: 'left', verticalAlign: 'top', borderRight: '1px solid #3a3a3a', minWidth: 140, position: 'sticky', top: 0, zIndex: 1 }}>
                  <div style={{ ...sBody, color: '#fff', marginBottom: 6 }}>Col {c + 1}</div>
                  <select
                    aria-label={`Column ${c + 1} contents`}
                    value={columnRoles[c] || 'ignore'}
                    onChange={(e) => setRole(c, e.target.value)}
                    style={{ width: '100%', height: 32, padding: '0 8px', background: 'var(--bg)', border: '1px solid var(--input-border)', ...sBody, color: 'var(--ink)', borderRadius: 4 }}>
                    {ROLE_OPTIONS.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
                  </select>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {preview.map((row, ri) => (
              <tr key={ri} style={{ background: ri < skipRows ? 'var(--line)' : 'var(--bg)', opacity: ri < skipRows ? 'var(--skipped-row-opacity)' : 1 }}>
                <td style={{ padding: '8px 12px', borderTop: '1px solid var(--line)', borderRight: '1px solid var(--line)', ...sBody, color: 'var(--ink-2)' }}>{ri + 1}</td>
                {Array.from({ length: maxCols }).map((_, c) => (
                  <td key={c} style={{ padding: '8px 12px', borderTop: '1px solid var(--line)', borderRight: '1px solid var(--line)', whiteSpace: 'nowrap', maxWidth: 220, overflow: 'hidden', textOverflow: 'ellipsis', background: columnRoles[c] && ri >= skipRows ? 'var(--brand-soft)' : undefined }}>
                    <span style={{ ...sBody, color: 'var(--ink)' }}>{String((row as unknown[])[c] ?? '')}</span>
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 16, flexWrap: 'wrap' }}>
        <span style={{ ...sBody, color: 'var(--ink-2)' }}>
          {previewItems.length === 0
            ? 'No rows match yet — pick at least an Article Code column.'
            : <><strong style={{ color: 'var(--ink)' }}>{previewItems.length}</strong> row{previewItems.length !== 1 ? 's' : ''} will be imported</>}
        </span>
        <div style={{ display: 'flex', gap: 12 }}>
          <button onClick={onCancel} className="om-stroke-btn" style={btnBase}>Cancel</button>
          <button
            onClick={() => onConfirm(previewItems)}
            disabled={previewItems.length === 0}
            className="om-primary-btn"
            style={{
              ...sLargeB, height: 44, padding: '0 22px',
              border: `2px solid ${previewItems.length ? 'var(--brand)' : 'var(--line)'}`,
              borderRadius: 'var(--radius)',
              background: previewItems.length ? 'var(--brand)' : 'var(--line)',
              color: previewItems.length ? '#fff' : 'var(--ink-3)',
              cursor: previewItems.length ? 'pointer' : 'not-allowed',
              transition: 'background .15s ease', fontFamily: 'inherit',
            }}>
            Add to basket
          </button>
        </div>
      </div>
    </div>
  );
}

/** Fold a validation result (status, product, list price in the account currency) into a basket item. */
function applyValidation(i: BasketItem, result: ValidationResult): BasketItem {
  const price = result.price || 0;
  return {
    ...i,
    validationStatus: result.valid ? 'passed' : 'failed',
    validationError: result.error,
    productName: result.valid ? result.productName : null,
    productLine: result.productLine || null,
    listPrice: price,
    currency: result.currency || getPricingCurrency(),
    isSuper: !!result.isSuper,
    superChildren: result.superChildren || null,
    ...(result.valid ? mockEnrich(i.articleCode, price, result.productLine, result.productName) : {}),
    ...(result.plc ? { plc: result.plc } : {}),
  };
}

/* ------------------------------------------------------------------ */
/*  BASKET HOOK                                                         */
/* ------------------------------------------------------------------ */
const BASKET_KEY = 'eos-basket';

function useBasket() {
  const [items, setItems] = useState<BasketItem[]>(() => {
    try {
      const saved = sessionStorage.getItem(BASKET_KEY);
      return saved ? (JSON.parse(saved) as BasketItem[]) : [];
    } catch {
      return [];
    }
  });

  useEffect(() => {
    if (items.length > 0) {
      sessionStorage.setItem(BASKET_KEY, JSON.stringify(items));
    } else {
      sessionStorage.removeItem(BASKET_KEY);
    }
  }, [items]);

  // Switching dealer account switches the list currency, so reprice what is already in the basket.
  useEffect(() => {
    const reprice = () => {
      const ccy = getPricingCurrency();
      setItems(cur => cur.map(i =>
        i.validationStatus === 'passed' && i.currency !== ccy ? applyValidation(i, validateItem(i.articleCode, i.featureString, ccy)) : i));
    };
    window.addEventListener(ACCOUNT_CHANGED_EVENT, reprice);
    return () => window.removeEventListener(ACCOUNT_CHANGED_EVENT, reprice);
  }, []);

  const addItems = useCallback((incoming: ParsedItem[]) => {
    const newItems: BasketItem[] = incoming
      .map(({ articleCode, featureString = '', qty = 1, filePrice, fileCurrency }) => {
        const parsedQty = parseInt(String(qty), 10) || 1;
        return {
          id: `i-${Math.random().toString(36).slice(2, 9)}-${Date.now()}`,
          articleCode: articleCode.trim(),
          featureString: (featureString || '').trim(),
          qty: Math.min(MAX_QTY, Math.max(1, parsedQty)),
          qtyCapped: parsedQty > MAX_QTY,
          productName: null, productLine: null, listPrice: 0, currency: getPricingCurrency(),
          validationStatus: 'pending' as const, validationError: null,
          ...(filePrice !== undefined ? { filePrice } : {}),
          ...(fileCurrency ? { fileCurrency } : {}),
        };
      })
      .filter(i => i.articleCode);

    setItems(prev => {
      const next = [...prev, ...newItems];
      setTimeout(() => {
        validateBasketItems(newItems, ({ id, result }) => {
          recordValidation(newItems.find(n => n.id === id)?.articleCode ?? '', result.valid);
          setItems(cur => cur.map(i => {
            if (i.id !== id) return i;
            return applyValidation(i, result);
          }));
        });
      }, 0);
      return next;
    });
  }, []);

  const removeItem = useCallback((id: string) => setItems(p => {
    const next = p.filter(i => i.id !== id);
    if (next.length === 0) sessionStorage.removeItem(BASKET_KEY);
    return next;
  }), []);

  const updateQty = useCallback((id: string, qty: number | string) => {
    const parsed = parseInt(String(qty), 10) || 1;
    const v = Math.min(MAX_QTY, Math.max(1, parsed));
    setItems(p => p.map(i => i.id === id ? { ...i, qty: v, qtyCapped: parsed > MAX_QTY } : i));
  }, []);

  const copyItem = useCallback((id: string) => setItems(p => {
    const idx = p.findIndex(i => i.id === id); if (idx < 0) return p;
    const dup = { ...p[idx], id: `i-${Math.random().toString(36).slice(2, 9)}-${Date.now()}` };
    const next = [...p]; next.splice(idx + 1, 0, dup); return next;
  }), []);

  const clear = useCallback(() => {
    sessionStorage.removeItem(BASKET_KEY);
    setItems([]);
  }, []);

  const updateArticleCode = useCallback((id: string, newCode: string) => {
    const combined = newCode.trim(); if (!combined) return;
    const sp = combined.indexOf(' ');
    const code = sp > 0 ? combined.slice(0, sp) : combined;
    const feat = sp > 0 ? combined.slice(sp + 1) : '';
    setItems(p => {
      const idx = p.findIndex(i => i.id === id);
      if (idx < 0 || (p[idx].articleCode === code && p[idx].featureString === feat)) return p;
      const updated = p.map(i => i.id === id
        ? { ...i, articleCode: code, featureString: feat, validationStatus: 'pending' as const, validationError: null, productName: null, listPrice: 0 }
        : i
      );
      const it = updated[idx];
      setTimeout(() => {
        validateBasketItems([it], ({ id: vid, result }) => {
          recordValidation(it.articleCode, result.valid);
          setItems(cur => cur.map(i => {
            if (i.id !== vid) return i;
            return applyValidation(i, result);
          }));
        });
      }, 0);
      return updated;
    });
  }, []);

  const explodeItem = useCallback((id: string) => {
    setItems(p => {
      const idx = p.findIndex(i => i.id === id);
      if (idx < 0) return p;
      const parent = p[idx];
      if (!parent.isSuper || !parent.superChildren) return p;
      const groupId = `exp-${Math.random().toString(36).slice(2, 9)}-${Date.now()}`;
      const expanded: BasketItem[] = parent.superChildren.map((c, i) => ({
        id: `i-${Math.random().toString(36).slice(2, 9)}-${Date.now()}-${i}`,
        articleCode: c.articleCode,
        featureString: c.featureString || '',
        qty: (c.qty || 1) * parent.qty,
        productName: c.shortDescription,
        productLine: parent.productLine,
        plc: c.productCode,
        listPrice: c.listPrice || 0,
        currency: c.currency || parent.currency,
        validationStatus: 'passed' as const,
        validationError: null,
        isSuper: false,
        superChildren: null,
        _explodedSuper: {
          groupId,
          parentArticleCode: parent.articleCode,
          parentQty: parent.qty,
          childIndex: i,
          totalChildren: parent.superChildren!.length,
          childOriginalQty: c.qty || 1,
          productCode: c.productCode,
          shortDescription: c.shortDescription,
          finishOptions: c.finishOptions || null,
          editableFinish: !!c.editableFinish,
        },
      }));
      const next = [...p];
      next.splice(idx, 1, ...expanded);
      return next;
    });
  }, []);

  return { items, addItems, removeItem, updateQty, copyItem, clear, updateArticleCode, explodeItem };
}

/* ------------------------------------------------------------------ */
/*  CHIP                                                                */
/* ------------------------------------------------------------------ */
function Chip({ label, color, title }: { label: string; color?: 'green' | 'red' | 'amber' | 'blue'; title?: string }) {
  const colorMap = {
    green: { bg: 'var(--green-soft)', fg: 'var(--green-text)' },
    red:   { bg: 'var(--red-soft)',   fg: 'var(--red-text)'   },
    amber: { bg: 'var(--amber-soft)', fg: 'var(--amber-text)' },
    blue:  { bg: 'var(--blue-soft)',  fg: 'var(--blue)'  },
  };
  const c = color ? colorMap[color] : { bg: 'var(--line)', fg: 'var(--ink-2)' };
  return (
    <span title={title} style={{ ...sBodyB, color: c.fg, background: c.bg, padding: '4px 10px', borderRadius: 999 }}>
      {title
        ? <><span style={{ textDecoration: 'underline dotted', textDecorationColor: c.fg, textUnderlineOffset: 3 }}>{label}</span><span className="eos-sr-only">. {title}</span></>
        : label}
    </span>
  );
}

/* ------------------------------------------------------------------ */

/* ------------------------------------------------------------------ */
/*  ICON EXPLODE (inline — only used on Import page)                   */
/* ------------------------------------------------------------------ */
function IconExplode({ size = 18 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.7} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="12" cy="12" r="2" />
      <path d="M12 4v3M12 17v3M4 12h3M17 12h3M6.3 6.3l2.1 2.1M15.6 15.6l2.1 2.1M6.3 17.7l2.1-2.1M15.6 8.4l2.1-2.1" />
    </svg>
  );
}

/* ------------------------------------------------------------------ */
/*  SUPER CHILDREN TABLE                                                */
/* ------------------------------------------------------------------ */
function SuperChildrenTable({ parent }: { parent: BasketItem }) {
  const parentQty = parent.qty || 1;
  return (
    <div style={{ padding: '12px 16px 16px 56px' }}>
      <div style={{ ...sBodyB, color: 'var(--ink-2)', fontSize: 11, textTransform: 'uppercase', letterSpacing: 0.6, marginBottom: 8 }}>
        Bundle Contents · {parent.superChildren!.length} parts
      </div>
      <table style={{ width: '100%', borderCollapse: 'collapse', background: 'var(--bg)', border: '1px solid var(--line)', borderRadius: 'var(--radius)', overflow: 'hidden' }}>
        <caption className="eos-sr-only">Bundle contents for {parent.articleCode}</caption>
        <thead>
          <tr style={{ background: 'var(--bg-soft)' }}>
            {['Component Item', 'Feature String', 'Short Description', 'PLC', 'Quantity', 'Total Price'].map((h, i) => (
              <th scope="col" key={h} style={{ ...sBodyB, color: 'var(--ink-2)', fontSize: 11, textTransform: 'uppercase', letterSpacing: 0.4, padding: '10px 12px', textAlign: i >= 4 ? 'center' : 'left', whiteSpace: 'nowrap' }}>{h}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {parent.superChildren!.map((c: SuperChild) => {
            const effQty = (c.qty || 1) * parentQty;
            const total = (c.listPrice || 0) * effQty;
            return (
              <tr key={c.id} style={{ borderTop: '1px solid var(--line)' }}>
                <td style={{ padding: '10px 12px', verticalAlign: 'middle' }}><span style={{ ...sBodyB, color: 'var(--ink)' }}>{c.articleCode}</span></td>
                <td style={{ padding: '10px 12px', verticalAlign: 'middle' }}><span style={{ ...sBody, color: 'var(--ink-2)', fontFamily: "ui-monospace, 'SF Mono', Menlo, Consolas, monospace", fontSize: 12 }}>{c.featureString || '—'}</span></td>
                <td style={{ padding: '10px 12px', verticalAlign: 'middle' }}><span style={{ ...sBody, color: 'var(--ink)' }}>{c.shortDescription}</span></td>
                <td style={{ padding: '10px 12px', verticalAlign: 'middle' }}><span style={{ ...sBody, color: 'var(--ink-2)', fontFamily: "ui-monospace, 'SF Mono', Menlo, Consolas, monospace", fontSize: 12 }}>{c.productCode}</span></td>
                <td style={{ padding: '10px 12px', verticalAlign: 'middle', textAlign: 'center' }}>
                  <span style={{ ...sBodyB, color: 'var(--ink)', fontVariantNumeric: 'tabular-nums' }}>{effQty}</span>
                  {parentQty > 1 && <span style={{ ...sBody, color: 'var(--ink-3-text)', marginLeft: 6, fontSize: 11 }}>({c.qty} × {parentQty})</span>}
                </td>
                <td style={{ padding: '10px 12px', verticalAlign: 'middle', textAlign: 'right' }}>
                  <span style={{ ...sBody, color: 'var(--ink)', fontVariantNumeric: 'tabular-nums' }}>{formatPrice(total, c.currency || parent.currency)}</span>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/*  BASKET ROW                                                          */
/* ------------------------------------------------------------------ */
const rowActionStyle = { width: 28, height: 28, borderRadius: 4, border: 'none', background: 'transparent', cursor: 'pointer', color: 'var(--ink-2)', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', transition: 'background .12s ease, color .12s ease' };

function BasketRow({ item, lineNum, onRemove, onQtyChange, onCopy, onUpdateArticleCode, onExplode, contractUnitPrice, contractDiscount, pricedListPrice, priceDated, priceNote, priceMismatch }: {
  item: BasketItem; lineNum: number | 'SP';
  onRemove: () => void; onQtyChange: (q: number | string) => void;
  onCopy: () => void; onUpdateArticleCode: (code: string) => void;
  onExplode: () => void;
  contractUnitPrice: number | null;
  contractDiscount: number | null;
  pricedListPrice: number;
  priceDated: boolean;
  priceNote: string | null;
  priceMismatch: PriceMismatch | null;
}) {
  const [editing, setEditing] = useState(false);
  const [editVal, setEditVal] = useState('');
  const [expanded, setExpanded] = useState(false);

  const combined = item.articleCode + (item.featureString ? ' ' + item.featureString : '');
  const startEdit = () => { setEditVal(combined); setEditing(true); };
  const saveEdit = () => {
    const v = editVal.trim();
    if (v) onUpdateArticleCode(v);
    setEditing(false);
  };

  const status = item.validationStatus;
  const errId = `err-${item.id}`;
  const capId = `cap-${item.id}`;
  const priceDateText = priceNote ?? 'Pricing date differs from today - figures shown may change';
  const isSuper = !!item.isSuper && Array.isArray(item.superChildren);
  const rowBg = status === 'failed' ? 'var(--red-soft)' : (isSuper && expanded ? 'var(--blue-soft)' : 'transparent');

  return (
    <>
      <tr style={{ borderTop: '1px solid var(--line)', transition: 'background .12s ease', background: rowBg }} className="om-basket-row">
        <td style={{ padding: '12px 12px', verticalAlign: 'middle', textAlign: 'center' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, justifyContent: 'center' }}>
            {isSuper ? (
              <button onClick={() => setExpanded(!expanded)} aria-label={expanded ? 'Collapse parts' : 'Expand parts'} aria-expanded={expanded}
                style={{ width: 22, height: 22, borderRadius: 4, border: 'none', background: 'transparent', cursor: 'pointer', color: 'var(--ink-2)', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0, transition: 'background .12s ease' }}>
                {expanded ? <IconMinus size={14} stroke={2.4} /> : <IconPlus size={14} stroke={2.4} />}
              </button>
            ) : <span style={{ width: 22 }} />}
            <span style={{ ...sBody, color: 'var(--ink-2)', fontVariantNumeric: 'tabular-nums' }}>{lineNum}</span>
            {status === 'pending' && <span role="img" aria-label="Validating" style={{ width: 14, height: 14, borderRadius: '50%', border: '2px solid var(--line)', borderTopColor: 'var(--brand)', display: 'inline-block', animation: 'spin .8s linear infinite', flexShrink: 0 }} />}
            {status === 'passed' && !isSuper && <span role="img" aria-label="Validated" style={{ width: 16, height: 16, borderRadius: 8, background: 'var(--green)', color: '#fff', display: 'inline-flex', alignItems: 'center', justifyContent: 'center' }}><IconCheck size={10} stroke={3} /></span>}
            {status === 'failed' && <span role="img" aria-label="Not found" style={{ width: 16, height: 16, borderRadius: 8, background: 'var(--red)', color: 'var(--on-red)', display: 'inline-flex', alignItems: 'center', justifyContent: 'center' }}><IconClose size={10} stroke={3} /></span>}
          </div>
        </td>
        <td style={{ padding: '12px 18px', verticalAlign: 'middle' }}>
          {editing ? (
            <>
            <input autoFocus value={editVal} onChange={(e) => setEditVal(e.target.value)}
              aria-label={`Article code and feature string, line ${lineNum}`}
              aria-required="true"
              aria-invalid={status === 'failed' && !!item.validationError}
              aria-describedby={status === 'failed' && item.validationError ? errId : undefined}
              onBlur={saveEdit}
              onKeyDown={(e) => { if (e.key === 'Enter') saveEdit(); if (e.key === 'Escape') setEditing(false); }}
              style={{ width: '100%', height: 36, border: '2px solid var(--brand)', borderRadius: 4, padding: '0 10px', ...sBody, color: 'var(--ink)', fontFamily: "ui-monospace, 'SF Mono', Menlo, Consolas, monospace" }} />
            {status === 'failed' && item.validationError && <span id={errId} className="eos-sr-only">{item.validationError}</span>}
            </>
          ) : (
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <div style={{ flex: 1, minWidth: 0, cursor: 'text' }} onClick={startEdit}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                  <span style={{ ...sBodyB, color: 'var(--ink)' }}>{item.articleCode}</span>
                  {item.featureString && (
                    <span style={{ ...sBody, color: 'var(--ink-2)', fontFamily: "ui-monospace, 'SF Mono', Menlo, Consolas, monospace", fontSize: 12 }}>{item.featureString}</span>
                  )}
                </div>
                {status === 'failed' && item.validationError && (
                  <div id={errId} style={{ ...sBody, fontSize: 12, color: 'var(--red-text)', marginTop: 4 }}>{item.validationError}</div>
        )}
              </div>
              <button onClick={startEdit} aria-label={`Edit article code ${item.articleCode}`} aria-describedby={status === 'failed' && item.validationError ? errId : undefined} className="om-row-action" style={rowActionStyle}>
                <IconEdit size={14} stroke={1.7} />
              </button>
            </div>
          )}
        </td>
        <td style={{ padding: '12px 18px', verticalAlign: 'middle' }}>
          {status === 'pending' && <span style={{ ...sBody, color: 'var(--ink-3-text)' }}>Looking up…</span>}
          {status === 'passed'  && (
            <div>
              <span style={{ ...sBody, color: 'var(--ink)' }}>{item.productName || '—'}</span>
              {item.plc && (
                <span style={{ display: 'block', fontFamily: "ui-monospace, 'SF Mono', Menlo, Consolas, monospace", fontSize: 11, color: 'var(--ink-2)', marginTop: 2 }}>
                  {item.plc}
                </span>
              )}
            </div>
          )}
          {status === 'failed'  && <span style={{ ...sBodyB, color: 'var(--red-text)' }}>Not found</span>}
        </td>
        <td style={{ padding: '12px 18px', verticalAlign: 'middle' }}>
          {status === 'passed' && item.leadTime
            ? <span style={{ ...sBody, color: 'var(--ink-2)' }}>{item.leadTime}</span>
            : <span style={{ color: 'var(--ink-3-text)' }}>—</span>}
        </td>
        <td style={{ padding: '12px 12px', verticalAlign: 'middle', textAlign: 'center' }}>
          <div style={{ display: 'inline-flex', alignItems: 'center', border: '1px solid var(--control-border)', borderRadius: 'var(--radius)', overflow: 'hidden' }}>
            <button onClick={() => onQtyChange(item.qty - 1)} disabled={item.qty <= 1} className="eos-qty-ctl" aria-label={`Decrease quantity of ${item.articleCode}`}
              style={{ width: 32, height: 32, border: 'none', background: 'var(--bg)', color: 'var(--ink)', cursor: 'pointer', ...sLargeB, fontSize: 18, lineHeight: 1, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>−</button>
            <input value={item.qty} type="number" min={1} max={MAX_QTY} maxLength={5} onChange={(e) => onQtyChange(e.target.value)} className="eos-qty-ctl"
              aria-invalid={!!item.qtyCapped} aria-describedby={item.qtyCapped ? capId : undefined} aria-required="true"
              style={{ width: 50, height: 32, border: 'none', borderLeft: '1px solid var(--control-border)', borderRight: '1px solid var(--control-border)', textAlign: 'center', ...sBodyB, color: 'var(--ink)', background: 'var(--bg)', MozAppearance: 'textfield' as const }} aria-label={`Quantity of ${item.articleCode}`} />
            <button onClick={() => onQtyChange(item.qty + 1)} disabled={item.qty >= MAX_QTY} className="eos-qty-ctl" aria-label={`Increase quantity of ${item.articleCode}`}
              style={{ width: 32, height: 32, border: 'none', background: 'var(--bg)', color: 'var(--ink)', cursor: 'pointer', ...sLargeB, fontSize: 18, lineHeight: 1, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>+</button>
          </div>
          {item.qtyCapped && (
            <div id={capId} style={{ ...sBody, fontSize: 11, color: 'var(--amber-text)', marginTop: 4, maxWidth: 90 }}>Quantity cannot exceed 99,999</div>
          )}
        </td>
        <td style={{ padding: '12px 18px', verticalAlign: 'middle', textAlign: 'right' }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: 6 }}>
            {priceMismatch && (
              <span role="img" aria-label={`Price mismatch: imported file shows ${formatPrice(priceMismatch.fileValue, item.currency)}, EOS shows ${formatPrice(priceMismatch.catalogValue, item.currency)}`}
                title={`Price mismatch: imported file shows ${formatPrice(priceMismatch.fileValue, item.currency)}, EOS shows ${formatPrice(priceMismatch.catalogValue, item.currency)}`}
                style={{ display: 'inline-flex', color: 'var(--amber-text)', flexShrink: 0 }}>
                <IconAlert size={15} stroke={1.8} />
              </span>
            )}
            <span title={priceDated ? priceNote ?? 'Pricing date differs from today — figures shown may change' : undefined}>
              {item.listPrice > 0 ? <><span style={{ ...sBody, color: priceDated ? 'var(--red-text)' : 'var(--ink)', fontVariantNumeric: 'tabular-nums' }}>{formatPrice(pricedListPrice, item.currency)}</span>{priceDated && <span className="eos-sr-only">. {priceDateText}</span>}</> : <span style={{ color: 'var(--ink-3-text)' }}>—</span>}
            </span>
          </div>
        </td>
        <td style={{ padding: '12px 12px', verticalAlign: 'middle', textAlign: 'center' }}>
          {contractDiscount !== null
            ? <span style={{ ...sBodyB, color: 'var(--ink)', fontVariantNumeric: 'tabular-nums' }}>{contractDiscount}%</span>
            : <span style={{ color: 'var(--ink-3-text)' }}>—</span>}
        </td>
        <td style={{ padding: '12px 18px', verticalAlign: 'middle', textAlign: 'right' }} title={priceDated ? priceNote ?? 'Pricing date differs from today — figures shown may change' : undefined}>
          {item.listPrice > 0
            ? <><span style={{ ...sBody, color: priceDated ? 'var(--red-text)' : 'var(--ink)', fontVariantNumeric: 'tabular-nums' }}>{formatPrice(contractUnitPrice ?? pricedListPrice, item.currency)}</span>{priceDated && <span className="eos-sr-only">. Pricing date differs from today</span>}</>
            : <span style={{ color: 'var(--ink-3-text)' }}>—</span>}
        </td>
        <td style={{ padding: '12px 18px', verticalAlign: 'middle', textAlign: 'right' }} title={priceDated ? priceNote ?? 'Pricing date differs from today — figures shown may change' : undefined}>
          {item.listPrice > 0
            ? <><span style={{ ...sBodyB, color: priceDated ? 'var(--red-text)' : 'var(--ink)', fontVariantNumeric: 'tabular-nums' }}>{formatPrice((contractUnitPrice ?? pricedListPrice) * item.qty, item.currency)}</span>{priceDated && <span className="eos-sr-only">. Pricing date differs from today</span>}</>
            : <span style={{ color: 'var(--ink-3-text)' }}>—</span>}
        </td>
        <td style={{ padding: '12px 12px', verticalAlign: 'middle', textAlign: 'center' }}>
          <div style={{ display: 'flex', gap: 4, justifyContent: 'center' }}>
            {isSuper && (
              <button onClick={onExplode} aria-label={`Explode super product ${item.articleCode}`} title="Explode into individual lines" className="om-row-action" style={rowActionStyle}>
                <IconExplode size={15} />
              </button>
            )}
            <button onClick={onCopy}   aria-label={`Duplicate ${item.articleCode}`} className="om-row-action" style={rowActionStyle}><IconCopy size={15} stroke={1.7} /></button>
            <button onClick={onRemove} aria-label={`Remove ${item.articleCode}`} className="om-row-action" style={rowActionStyle}><IconTrash size={15} stroke={1.7} /></button>
          </div>
        </td>
      </tr>
      {isSuper && expanded && (
        <tr>
          <td colSpan={10} style={{ padding: 0, background: 'var(--blue-soft)' }}>
            <SuperChildrenTable parent={item} />
          </td>
        </tr>
      )}
    </>
  );
}

/* ------------------------------------------------------------------ */
/*  EXPORT FIELD PICKER                                                 */
/* ------------------------------------------------------------------ */
const STANDARD_EXPORT_FIELDS = ['Article Code', 'Qty', 'Currency'];
const CONTRACT_ONLY_FIELDS = new Set<ExtraFieldKey>(['discountPct', 'unitBuyingPrice']);

function fmtPreviewValue(key: ExtraFieldKey, item: BasketItem, currency: string): string {
  const fmt = (n: number) => {
    try {
      return new Intl.NumberFormat('en-GB', { style: 'currency', currency }).format(n);
    } catch {
      return n.toLocaleString('en-GB', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    }
  };
  if (key === 'totalPrice') {
    const base = item.unitBuyingPrice ?? item.listPrice;
    return fmt(base * item.qty);
  }
  if (key === 'unitListPrice') return item.unitListPrice != null ? fmt(item.unitListPrice) : '—';
  if (key === 'unitBuyingPrice') return item.unitBuyingPrice != null ? fmt(item.unitBuyingPrice) : '—';
  if (key === 'discountPct') return item.discountPct != null ? `${item.discountPct}%` : '—';
  if (key === 'weightKg') return item.weightKg != null ? `${item.weightKg} kg` : '—';
  if (key === 'volumeLtrs') return item.volumeLtrs != null ? `${item.volumeLtrs} L` : '—';
  const val = (item as unknown as Record<string, unknown>)[key];
  return val != null && val !== '' ? String(val) : '—';
}

function ExportFieldPicker({ format, hasSuperProducts, hasContract, items, selectedContract, onConfirm, onCancel, returnFocusTo }: {
  format: ExportFormat;
  hasSuperProducts: boolean;
  hasContract: boolean;
  items: BasketItem[];
  selectedContract: Contract | null;
  onConfirm: (fields: ExtraFieldKey[], expandSuper: boolean) => Promise<void>;
  onCancel: () => void;
  returnFocusTo: () => HTMLElement | null | undefined;
}) {
  const titleId = useId();
  const [selected, setSelected] = useState<Set<ExtraFieldKey>>(new Set());
  const [expandSuper, setExpandSuper] = useState(false);
  const [loading, setLoading] = useState(false);
  const formatMeta = { obx: 'EOS', csv: 'CSV', xlsx: 'Excel', json: 'JSON' }[format];
  const dialogRef = useFocusTrap<HTMLDivElement>(true, { onEscape: loading ? undefined : onCancel, returnFocusTo });

  const previewRows = useMemo(() => {
    const raw = expandSuper ? expandSuperItems(items) : items;
    return raw.map(item => {
      if (!selectedContract || !item.productLine || item.listPrice <= 0) return item;
      const plc = PRODUCT_LINE_PLCS[item.productLine]?.plc;
      const disc = plc ? getContractDiscount(selectedContract, plc) : null;
      if (disc === null) return item;
      return { ...item, discountPct: disc, unitBuyingPrice: parseFloat((item.listPrice * (1 - disc / 100)).toFixed(2)) };
    }).slice(0, 5);
  }, [items, expandSuper, selectedContract]);

  const toggle = (key: ExtraFieldKey) => setSelected(prev => {
    const next = new Set(prev);
    if (next.has(key)) next.delete(key); else next.add(key);
    return next;
  });

  const handleConfirm = async () => {
    setLoading(true);
    dialogRef.current?.focus(); // the Download button is about to unmount
    await onConfirm(
      EXTRA_EXPORT_FIELDS.filter(f => selected.has(f.key)).map(f => f.key),
      expandSuper,
    );
  };

  /* Picker sections — left panel of the export dialog */
  const pickerSections = (
    <>
      {/* Always included */}
      <div style={{ padding: '16px 24px 14px' }}>
        <div style={{ ...sBodyB, color: 'var(--ink-2)', fontSize: 11, textTransform: 'uppercase', letterSpacing: '0.06em', marginBottom: 10 }}>Always included</div>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 12 }}>
          {STANDARD_EXPORT_FIELDS.map(f => (
            <div key={f} style={{ display: 'flex', alignItems: 'center', gap: 6, background: 'var(--bg-soft)', border: '1px solid var(--line)', borderRadius: 'var(--radius)', padding: '4px 10px' }}>
              <svg width={11} height={11} viewBox="0 0 24 24" fill="none" stroke="var(--ink-3)" strokeWidth={2.5} strokeLinecap="round" strokeLinejoin="round"><rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>
              <span style={{ ...sBody, color: 'var(--ink-2)', fontSize: 12 }}>{f}</span>
            </div>
          ))}
        </div>
      </div>

      {hasSuperProducts && (
        <>
          <div style={{ height: 1, background: 'var(--line)', margin: '0 24px' }} />
          <div style={{ padding: '14px 24px' }}>
            <label style={{ position: 'relative', display: 'flex', alignItems: 'center', gap: 10, cursor: 'pointer' }}>
              <input type="checkbox" className="eos-check-input eos-sr-only" checked={expandSuper} onChange={e => setExpandSuper(e.target.checked)} />
              <div className="eos-check-box" aria-hidden="true" style={{ flexShrink: 0, width: 18, height: 18, borderRadius: 2, border: expandSuper ? 'none' : '1px solid var(--ink-2)', background: expandSuper ? 'var(--check-fill)' : 'transparent', display: 'flex', alignItems: 'center', justifyContent: 'center', transition: 'background .15s ease' }}>
                {expandSuper && <svg width={11} height={11} viewBox="0 0 12 12" fill="none"><polyline points="2,6 5,9 10,3" stroke="#fff" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round"/></svg>}
              </div>
              <div>
                <div style={{ ...sBody, color: 'var(--ink)', fontSize: 13 }}>Expand super products into component lines</div>
                <div style={{ ...sBody, color: 'var(--ink-2)', fontSize: 12, marginTop: 1 }}>Each super product is replaced by its individual component articles</div>
              </div>
            </label>
          </div>
        </>
      )}

      <div style={{ height: 1, background: 'var(--line)', margin: '0 24px' }} />

      {/* Optional fields */}
      <div style={{ padding: '16px 24px 20px' }}>
        <div style={{ ...sBodyB, color: 'var(--ink-2)', fontSize: 11, textTransform: 'uppercase', letterSpacing: '0.06em', marginBottom: 10 }}>Add to export</div>
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '2px 16px' }}>
          {EXTRA_EXPORT_FIELDS.map(f => {
            const needsContract = CONTRACT_ONLY_FIELDS.has(f.key);
            const disabled = needsContract && !hasContract;
            const checked = selected.has(f.key);
            return (
              <label key={f.key} style={{ position: 'relative', display: 'flex', alignItems: 'center', gap: 10, minHeight: 40, cursor: disabled ? 'not-allowed' : 'pointer', opacity: disabled ? 0.4 : 1 }}>
                <input type="checkbox" className="eos-check-input eos-sr-only" checked={checked} disabled={disabled} onChange={() => !disabled && toggle(f.key)} />
                <div className="eos-check-box" aria-hidden="true" style={{ flexShrink: 0, width: 18, height: 18, borderRadius: 2, border: checked ? 'none' : '1px solid var(--ink-2)', background: checked ? 'var(--check-fill)' : 'transparent', display: 'flex', alignItems: 'center', justifyContent: 'center', transition: 'background .15s ease' }}>
                  {checked && <svg width={11} height={11} viewBox="0 0 12 12" fill="none"><polyline points="2,6 5,9 10,3" stroke="#fff" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round"/></svg>}
                </div>
                <span style={{ ...sBody, color: 'var(--ink)', fontSize: 13 }}>{f.label}</span>
              </label>
            );
          })}
        </div>
        {!hasContract && (
          <div style={{ marginTop: 12, display: 'flex', alignItems: 'center', gap: 8, padding: '8px 10px', background: 'var(--bg-soft)', border: '1px solid var(--line)', borderRadius: 'var(--radius)' }}>
            <svg width={14} height={14} viewBox="0 0 24 24" fill="none" stroke="var(--ink-3)" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }}><rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>
            <span style={{ ...sBody, color: 'var(--ink-2)', fontSize: 12 }}>Select a contract in the basket to enable Discount % and Unit Buying Price</span>
          </div>
        )}
      </div>
    </>
  );

  /* Preview table — rendered live in the right panel */
  const previewTable = (
    <table style={{ width: '100%', borderCollapse: 'collapse', tableLayout: 'fixed' }}>
      <caption className="eos-sr-only">Export preview: first {previewRows.length} rows</caption>
      <colgroup>
        <col style={{ width: '32%', minWidth: 160 }} />
        <col style={{ width: 52 }} />
        {EXTRA_EXPORT_FIELDS.filter(f => selected.has(f.key)).map(f => (
          <col key={f.key} style={{ minWidth: 90 }} />
        ))}
      </colgroup>
      <thead>
        <tr>
          <th scope="col" style={{ background: 'var(--ink-fill)', color: '#fff', ...sBodyB, fontSize: 12, padding: '0 12px', height: 36, textAlign: 'left', overflow: 'hidden', fontFamily: 'inherit' }}>
            <div style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>Article Code</div>
          </th>
          <th scope="col" style={{ background: 'var(--ink-fill)', color: '#fff', ...sBodyB, fontSize: 12, padding: '0 12px', height: 36, textAlign: 'left', fontFamily: 'inherit' }}>Qty</th>
          {EXTRA_EXPORT_FIELDS.filter(f => selected.has(f.key)).map(f => (
            <th scope="col" key={f.key} style={{ background: 'var(--ink-fill)', color: '#fff', ...sBodyB, fontSize: 12, padding: '0 12px', height: 36, textAlign: 'left', overflow: 'hidden', fontFamily: 'inherit' }}>
              <div style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{f.label}</div>
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {previewRows.map((item, i) => {
          const combined = item.featureString ? `${item.articleCode} ${item.featureString}` : item.articleCode;
          const isParent = !!item.superExpanded;
          const isComp   = !!item.superParentCode;
          const rowBg    = isParent ? 'var(--blue-soft)' : isComp ? 'var(--blue-wash)' : (i % 2 === 0 ? 'var(--bg)' : 'var(--bg-soft)');
          const textCol  = isComp ? 'var(--ink-2)' : 'var(--ink)';
          return (
            <tr key={item.id} style={{ background: rowBg, borderBottom: '1px solid var(--line)' }}>
              <td title={combined} style={{ ...sBody, fontSize: 13, padding: '0 12px', height: 40, color: textCol, fontFamily: 'inherit', overflow: 'hidden', fontWeight: isParent ? 700 : undefined }}>
                <div style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', paddingLeft: isComp ? 16 : 0 }}>
                  {isComp && <span style={{ marginRight: 6, opacity: 0.5 }}>└</span>}
                  {combined}
                </div>
              </td>
              <td style={{ ...sBody, fontSize: 13, padding: '0 12px', height: 40, color: textCol, fontFamily: 'inherit' }}>{item.qty}</td>
              {EXTRA_EXPORT_FIELDS.filter(f => selected.has(f.key)).map(f => {
                const val = fmtPreviewValue(f.key, item, selectedContract?.currency || 'GBP');
                return (
                  <td key={f.key} title={val !== '—' ? val : undefined} style={{ ...sBody, fontSize: 13, padding: '0 12px', height: 40, color: textCol, fontFamily: 'inherit', overflow: 'hidden' }}>
                    <div style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{val}</div>
                  </td>
                );
              })}
            </tr>
          );
        })}
      </tbody>
    </table>
  );

  const btnCancel = (
    <button onClick={onCancel} className="om-stroke-btn" style={{ ...sLargeB, height: 44, padding: '0 20px', borderRadius: 'var(--radius)', border: '2px solid var(--strong)', background: 'transparent', color: 'var(--ink)', cursor: 'pointer', fontFamily: 'inherit' }}>
      Cancel
    </button>
  );
  const btnConfirm = (label: string) => (
    <button onClick={handleConfirm} className="om-primary-btn" style={{ ...sLargeB, height: 44, padding: '0 20px', borderRadius: 'var(--radius)', border: '2px solid var(--brand)', background: 'var(--brand)', color: '#fff', cursor: 'pointer', fontFamily: 'inherit' }}>
      {label}
    </button>
  );

  return (
    <>
      <div
        onClick={loading ? undefined : onCancel}
        style={{ position: 'fixed', inset: 0, background: 'var(--backdrop)', zIndex: 300 }}
      />
      <div ref={dialogRef} role="dialog" aria-modal="true" aria-labelledby={titleId} aria-busy={loading} style={{
        position: 'fixed', top: '50%', left: '50%', transform: 'translate(-50%,-50%)',
        zIndex: 301, background: 'var(--bg)', border: '2px solid var(--black)',
        borderRadius: 'var(--radius)', boxShadow: 'var(--shadow-pop)',
        width: 1060,
        maxWidth: 'calc(100vw - 32px)',
        animation: 'pickerIn .14s cubic-bezier(.4,0,.2,1)',
      }}>
        {/* Header */}
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '20px 24px 16px' }}>
          <div>
            <div id={titleId} style={{ ...sLargeB, color: 'var(--ink)' }}>Export as {formatMeta}</div>
            <div style={{ ...sBody, color: 'var(--ink-2)', marginTop: 2 }}>Choose which fields to include</div>
          </div>
          <button onClick={onCancel} aria-label="Close export dialog" disabled={loading} className="om-row-action" style={{ width: 32, height: 32, border: 'none', background: 'transparent', cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center', borderRadius: 'var(--radius)', flexShrink: 0, color: 'var(--ink-2)' }}>
            <IconClose size={16} />
          </button>
        </div>

        {loading ? (
          <div role="status" style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 16, padding: '32px 24px' }}>
            <div aria-hidden="true" style={{ width: 32, height: 32, borderRadius: '50%', border: '3px solid var(--line)', borderTopColor: 'var(--brand)', animation: 'spin 0.7s linear infinite', flexShrink: 0 }} />
            <div style={{ textAlign: 'center' }}>
              <div style={{ ...sLargeB, color: 'var(--ink)', marginBottom: 4 }}>Fetching field data…</div>
              <div style={{ ...sBody, color: 'var(--ink-2)', fontSize: 13 }}>Retrieving additional product information. This may take a moment.</div>
            </div>
          </div>
        ) : (
          /* Two-panel layout with live preview */
          <>
            <div style={{ display: 'flex', borderTop: '1px solid var(--line)' }}>
              {/* Left: picker */}
              <div style={{ width: 320, flexShrink: 0, borderRight: '1px solid var(--line)', overflowY: 'auto', maxHeight: '65vh' }}>
                {pickerSections}
              </div>
              {/* Right: live preview */}
              <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column' }}>
                <div style={{ padding: '10px 16px', borderBottom: '1px solid var(--line)', display: 'flex', alignItems: 'center', gap: 12, flexShrink: 0 }}>
                  <div style={{ ...sBodyB, color: 'var(--ink-2)', fontSize: 11, textTransform: 'uppercase', letterSpacing: '0.06em' }}>
                    Live preview · first {previewRows.length} of {(expandSuper ? expandSuperItems(items) : items).length} rows
                  </div>
                  {selected.size > 0 && (
                    <div style={{ ...sBody, color: 'var(--ink-2)', fontSize: 12 }}>{selected.size} extra field{selected.size > 1 ? 's' : ''}</div>
                  )}
                </div>
                <div style={{ overflowX: 'auto', overflowY: 'auto' }}>
                  {previewTable}
                </div>
              </div>
            </div>
            <div style={{ height: 1, background: 'var(--line)' }} />
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 10, padding: '16px 24px' }}>
              {btnCancel}
              {btnConfirm('Download')}
            </div>
          </>
        )}
      </div>
    </>
  );
}

/* ------------------------------------------------------------------ */
/*  CLEAR BASKET CONFIRMATION                                          */
/* ------------------------------------------------------------------ */
// Hand-drawn flame silhouette: bulgy body tapering to a leaning point, with a
// notch on one side so it reads as a flickering tongue rather than a blob.
const FLAME_PATH = 'M32 94C15 83 7 64 12 47 C16 58 23 61 25 53 C19 39 25 18 37 2 C32 25 47 27 45 45 C55 52 59 67 49 81 C43 90 36 94 32 94Z';

function FlameSVG({ gradId, tone }: { gradId: string; tone: 'outer' | 'inner' }) {
  const stops = tone === 'outer'
    ? [['0%', '#FFD166'], ['35%', 'var(--brand)'], ['75%', 'var(--brand-dark)'], ['100%', 'var(--brand-darker)']]
    : [['0%', '#FFFBEA'], ['45%', '#FFD166'], ['100%', 'var(--brand)']];
  return (
    <svg viewBox="0 0 64 96" style={{ position: 'absolute', inset: 0, width: '100%', height: '100%' }}>
      <defs>
        <linearGradient id={gradId} x1="0" y1="1" x2="0" y2="0">
          {stops.map(([off, col]) => <stop key={off} offset={off} stopColor={col} />)}
        </linearGradient>
      </defs>
      <path d={FLAME_PATH} fill={`url(#${gradId})`} />
    </svg>
  );
}

function Flame({ id, x, y, w, h, delay, dur, rot = 0, giant = false }: { id: string; x: number; y: number; w: number; h: number; delay: number; dur: number; rot?: number; giant?: boolean }) {
  return (
    <div className="om-flame-flicker" style={{
      position: 'absolute', left: x, bottom: y, width: w, height: h,
      transformOrigin: 'bottom center',
      '--rot': `${rot}deg`, '--dur': `${dur}ms`,
    } as CSSProperties}>
      <div className={giant ? 'om-flame-grow-giant' : 'om-flame-grow'} style={{ position: 'absolute', inset: 0, transformOrigin: 'bottom center', animationDelay: `${delay}ms` }}>
        <FlameSVG gradId={`${id}-o`} tone="outer" />
        <div style={{ position: 'absolute', left: '20%', bottom: '4%', width: '58%', height: '58%' }}>
          <FlameSVG gradId={`${id}-i`} tone="inner" />
        </div>
      </div>
    </div>
  );
}

function Smoke({ x, y, size, delay, dur }: { x: number; y: number; size: number; delay: number; dur: number }) {
  return (
    <div className="om-smoke" style={{
      position: 'absolute', left: x, bottom: y, width: size, height: size,
      animationDelay: `${delay}ms`, animationDuration: `${dur}ms`,
    }} />
  );
}

function Ember({ x, y, delay }: { x: number; y: number; delay: number }) {
  return <div className="om-ember" style={{ position: 'absolute', left: x, bottom: y, animationDelay: `${delay}ms` }} />;
}

interface Tongue { x: number; y: number; w: number; h: number; delay: number; dur: number; rot: number; giant: boolean }

// Randomised mosaic of flame tongues in three size classes, packed into
// overlapping rows across the dialog's full width and height so there are no
// gaps - every tongue is rooted somewhere on the box itself, nothing floats
// off free-standing out on the page.
function buildTongues(w: number, h: number): Tongue[] {
  // Size multipliers are relative to each cell's own spacing, not an absolute
  // fraction of the box - so overlap (and therefore gap-free coverage) holds
  // regardless of how big or small the dialog itself measures out to.
  const SIZE_MULT = [
    { w: [1.4, 1.8], h: [2.0, 2.6] }, // small
    { w: [1.8, 2.3], h: [2.6, 3.4] }, // medium
    { w: [2.3, 2.9], h: [3.4, 4.4] }, // big
  ];
  const rand = (a: number, b: number) => a + Math.random() * (b - a);
  const rows = 6;
  const rowSpacing = h / (rows - 1);
  const tongues: Tongue[] = [];
  for (let r = 0; r < rows; r++) {
    const rowFrac = r / (rows - 1);
    const cols = 6 + Math.floor(Math.random() * 3);
    const cellW = w / cols;
    for (let c = 0; c < cols; c++) {
      const size = SIZE_MULT[Math.floor(Math.random() * SIZE_MULT.length)];
      const fw = cellW * rand(size.w[0], size.w[1]);
      const fh = rowSpacing * rand(size.h[0], size.h[1]);
      const baseX = cellW * (c + 0.5) - fw / 2 + rand(-cellW * 0.25, cellW * 0.25);
      const baseY = h * rowFrac - fh * rand(0.3, 0.45);
      tongues.push({
        x: baseX,
        y: Math.max(-h * 0.1, baseY),
        w: fw, h: fh,
        delay: Math.round(rand(0, 750)),
        dur: Math.round(rand(700, 1200)),
        rot: rand(-9, 9),
        giant: Math.random() < 0.45,
      });
    }
  }
  return tongues;
}

function buildSmoke(w: number, h: number) {
  return [
    { x: w * 0.1,  y: h * 0.5, size: 70,  delay: 1400, dur: 3200 },
    { x: w * 0.35, y: h * 0.7, size: 90,  delay: 2000, dur: 3400 },
    { x: w * 0.6,  y: h * 0.55, size: 80, delay: 1700, dur: 3300 },
    { x: w * 0.8,  y: h * 0.65, size: 65, delay: 2500, dur: 3000 },
    { x: w * 0.45, y: h * 0.4, size: 100, delay: 3000, dur: 3400 },
    { x: w * 0.2,  y: h * 0.6, size: 75,  delay: 3400, dur: 3200 },
  ];
}

function buildEmbers(w: number) {
  return [0.05, 0.2, 0.38, 0.55, 0.72, 0.9].map((f, i) => ({ x: w * f, y: -4 - (i % 3) * 3, delay: i * 180 }));
}

// A lit match, thrown in from off-screen and tumbling end-over-end before it
// lands on the dialog - the spark that starts the whole thing.
function Match({ w, h }: { w: number; h: number }) {
  return (
    <div className="om-match-throw" style={{ position: 'absolute', left: w / 2 - 6, bottom: h / 2 - 30 }}>
      <svg width="12" height="60" viewBox="0 0 12 60">
        <rect x="4" y="16" width="4" height="42" rx="2" fill="#B08355" />
        <ellipse className="om-match-head" cx="6" cy="10" rx="6" ry="9" fill="var(--brand)" />
      </svg>
    </div>
  );
}

function ClearBasketConfirm({ onConfirm, onCancel }: { onConfirm: () => void; onCancel: () => void }) {
  const [phase, setPhase] = useState<'idle' | 'match' | 'burning'>('idle');
  const [origin, setOrigin] = useState<{ x: number; y: number; w: number; h: number } | null>(null);
  const titleId = useId();
  const descId = useId();
  const busy = phase !== 'idle';
  // Moves focus in (to "No", the safe choice), traps Tab, Escape cancels, focus returns to the opener.
  const boxRef = useFocusTrap<HTMLDivElement>(true, { onEscape: busy ? undefined : onCancel });
  const burning = phase === 'burning';
  const tongues = useMemo(() => (origin ? buildTongues(origin.w, origin.h) : []), [origin]);

  const handleYes = () => {
    if (busy) return;
    // Reduced motion: skip the 5.5s burn animation and clear straight away.
    if (prefersReducedMotion()) { onConfirm(); return; }
    const rect = boxRef.current?.getBoundingClientRect();
    if (rect) setOrigin({ x: rect.left, y: window.innerHeight - rect.bottom, w: rect.width, h: rect.height });
    setPhase('match');
    setTimeout(() => setPhase('burning'), 550);
    setTimeout(onConfirm, 550 + 5000);
  };

  return (
    <>
      <div onClick={busy ? undefined : onCancel} className={burning ? 'om-burn-backdrop' : undefined} style={{ position: 'fixed', inset: 0, background: 'var(--backdrop)', zIndex: 300 }} />
      {phase === 'match' && origin && (
        <div style={{ position: 'fixed', left: origin.x, bottom: origin.y, width: origin.w, height: origin.h, zIndex: 302, pointerEvents: 'none' }}>
          <Match w={origin.w} h={origin.h} />
        </div>
      )}
      {burning && origin && (
        <div style={{ position: 'fixed', left: origin.x, bottom: origin.y, width: origin.w, height: origin.h, zIndex: 302, pointerEvents: 'none', overflow: 'visible' }}>
          {tongues.map((f, i) => (
            <Flame key={`t-${i}`} id={`cbft-${i}`} x={f.x} y={f.y} w={f.w} h={f.h} delay={f.delay} dur={f.dur} rot={f.rot} giant={f.giant} />
          ))}
          {buildEmbers(origin.w).map((e, i) => (
            <Ember key={`ember-${i}`} x={e.x} y={e.y} delay={e.delay} />
          ))}
          {buildSmoke(origin.w, origin.h).map((s, i) => (
            <Smoke key={`smoke-${i}`} x={s.x} y={s.y} size={s.size} delay={s.delay} dur={s.dur} />
          ))}
        </div>
      )}
      <div ref={boxRef} role="dialog" aria-modal="true" aria-labelledby={titleId} aria-describedby={descId} className={burning ? 'om-burn-box' : undefined} style={{
        position: 'fixed', top: '50%', left: '50%', transform: 'translate(-50%,-50%)',
        zIndex: 301, background: 'var(--bg)', border: '2px solid var(--black)',
        borderRadius: 'var(--radius)', boxShadow: 'var(--shadow-pop)',
        width: 420, maxWidth: 'calc(100vw - 32px)', overflow: 'hidden',
        animation: 'pickerIn .14s cubic-bezier(.4,0,.2,1)',
      }}>
        <div className={burning ? 'om-burn-content' : undefined} style={{ padding: '24px 24px 20px', position: 'relative', zIndex: 1 }}>
          <div id={titleId} style={{ ...sLargeB, color: 'var(--ink)', marginBottom: 8 }}>Clear Basket</div>
          <div id={descId} style={{ ...sBody, color: 'var(--ink-2)' }}>Are you sure you want to clear your basket? This can't be undone.</div>
        </div>
        <div style={{ borderTop: '1px solid var(--line)', padding: 16, display: 'flex', justifyContent: 'flex-end', gap: 10, position: 'relative', zIndex: 1, opacity: busy ? 0.4 : 1, pointerEvents: busy ? 'none' : 'auto' }}>
          <button onClick={onCancel} className="om-stroke-btn"
            style={{ ...sLargeB, height: 44, padding: '0 20px', borderRadius: 'var(--radius)', border: '2px solid var(--strong)', background: 'transparent', color: 'var(--ink)', cursor: 'pointer', fontFamily: 'inherit' }}>
            No
          </button>
          <button onClick={handleYes} className="om-danger-btn"
            style={{ ...sLargeB, height: 44, padding: '0 20px', borderRadius: 'var(--radius)', border: '2px solid var(--red)', background: 'var(--red)', color: 'var(--on-red)', cursor: 'pointer', fontFamily: 'inherit' }}>
            Yes
          </button>
        </div>
      </div>
    </>
  );
}

/* ------------------------------------------------------------------ */
/*  BASKET TABLE                                                        */
/* ------------------------------------------------------------------ */
const EXPORT_FORMATS: { id: ExportFormat; label: string; desc: string; ext: string }[] = [
  { id: 'obx',  label: 'EOS',   desc: 'EOS 2 Export/Import',  ext: '.eos'  },
  { id: 'xlsx', label: 'Excel', desc: 'Re-importable workbook', ext: '.xlsx' },
  { id: 'csv',  label: 'CSV',   desc: 'Universal spreadsheet',  ext: '.csv'  },
  { id: 'json', label: 'JSON',  desc: 'Structured data / API',  ext: '.json' },
];

function BasketTable({ items, onRemove, onQtyChange, onCopy, onClear, onUpdateArticleCode, onExplode, onCreateOrder, onExport, selectedContract, onContractChange, pricingDate, onPricingDateChange }: {
  items: BasketItem[];
  onRemove: (id: string) => void;
  onQtyChange: (id: string, q: number | string) => void;
  onCopy: (id: string) => void;
  onClear: () => void;
  onUpdateArticleCode: (id: string, code: string) => void;
  onExplode: (id: string) => void;
  onCreateOrder: () => void;
  onExport: (format: ExportFormat, extraFields: ExtraFieldKey[], expandSuper: boolean) => void;
  selectedContract: Contract | null;
  onContractChange: (id: string) => void;
  pricingDate: string;
  onPricingDateChange: (date: string) => void;
}) {
  const [saveMenuOpen, setSaveMenuOpen] = useState(false);
  const [exportPicker, setExportPicker] = useState<ExportFormat | null>(null);
  const [confirmClearOpen, setConfirmClearOpen] = useState(false);
  const saveMenuRef = useRef<HTMLDivElement>(null);
  const exportBtnRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!saveMenuOpen) return;
    const handler = (e: MouseEvent) => {
      if (saveMenuRef.current && !saveMenuRef.current.contains(e.target as Node)) setSaveMenuOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { setSaveMenuOpen(false); exportBtnRef.current?.focus(); }
    };
    document.addEventListener('mousedown', handler);
    document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('mousedown', handler); document.removeEventListener('keydown', onKey); };
  }, [saveMenuOpen]);

  const lineNumMap = useMemo(() => {
    const map = new Map<string, number | 'SP'>();
    let counter = 1;
    for (const item of items) {
      const isSuper = !!item.isSuper && !!item.superChildren?.length;
      if (isSuper) {
        map.set(item.id, 'SP');
        counter += item.superChildren?.length ?? 1;
      } else {
        map.set(item.id, counter);
        counter += 1;
      }
    }
    return map;
  }, [items]);

  if (!items.length) return null;

  const todayISO    = new Date().toISOString().slice(0, 10);
  const priceDated  = pricingDate !== todayISO;
  const pricedItems = items.map(i => getPricedAsOf(i.productLine, i.listPrice, pricingDate, todayISO));
  const priceMismatches = items.map(i => getPriceMismatch(i));

  const totalQty    = items.reduce((s, i) => s + i.qty, 0);
  const grand       = items.reduce((s, i, idx) => s + (pricedItems[idx].price * i.qty), 0);
  const passedCount = items.filter(i => i.validationStatus === 'passed').length;
  const failedCount = items.filter(i => i.validationStatus === 'failed').length;
  const pendingCount = items.filter(i => i.validationStatus === 'pending').length;
  const superCount  = items.filter(i => i.isSuper).length;
  const mismatchCount = priceMismatches.filter(Boolean).length;
  const canCreate   = passedCount > 0;
  const btnBase     = { ...sLargeB, height: 50, padding: '0 18px', border: '2px solid var(--strong)', borderRadius: 'var(--radius)', background: 'var(--bg)', color: 'var(--ink)', cursor: 'pointer', transition: 'background .15s ease, color .15s ease', fontFamily: 'inherit' };

  const hasContract = selectedContract !== null;
  const contractDateWarning = getContractDateWarning(selectedContract, pricingDate);
  const contractPrices = hasContract
    ? items.map((i, idx) => itemContractPrice({ ...i, listPrice: pricedItems[idx].price }, selectedContract!))
    : items.map(() => null as number | null);
  const contractDiscounts = hasContract
    ? items.map(i => {
        if (!i.productLine || i.listPrice <= 0) return null;
        const plc = PRODUCT_LINE_PLCS[i.productLine]?.plc;
        return plc ? getContractDiscount(selectedContract!, plc) : null;
      })
    : items.map(() => null as number | null);
  const buyingTotal = items.reduce((s, i, idx) => s + (contractPrices[idx] ?? pricedItems[idx].price) * i.qty, 0);

  return (
    <>
    <div style={{ border: '1px solid var(--line)', borderRadius: 'var(--radius)', background: 'var(--bg)', overflow: 'hidden', marginTop: 24 }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '20px 24px', borderBottom: '1px solid var(--line)', flexWrap: 'wrap', gap: 12 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 16 }}>
          <h2 style={{ ...sLargeB, margin: 0, fontSize: 20 }}>Basket</h2>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <Chip label={`${items.length} item${items.length !== 1 ? 's' : ''}`} />
            <Chip label={`${totalQty} unit${totalQty !== 1 ? 's' : ''}`} />
            {superCount   > 0 && <Chip label={`${superCount} super product${superCount !== 1 ? 's' : ''}`}   color="blue" />}
            {passedCount  > 0 && <Chip label={`${passedCount} validated`}                                     color="green" />}
            {failedCount  > 0 && <Chip label={`${failedCount} not found`}                                     color="red" />}
            {pendingCount > 0 && <Chip label={`${pendingCount} validating…`}                                  color="amber" />}
            {mismatchCount > 0 && (
              <Chip
                label={`${mismatchCount} price${mismatchCount !== 1 ? 's' : ''} to review`}
                color="amber"
                title={`${mismatchCount} imported price${mismatchCount !== 1 ? 's' : ''} ${mismatchCount !== 1 ? "don't" : "doesn't"} match EOS's list price. EOS's price will be used — see flagged row${mismatchCount !== 1 ? 's' : ''} below.`}
              />
            )}
          </div>
        </div>
        <button onClick={() => setConfirmClearOpen(true)} className="om-link-btn"
          style={{ ...sBody, color: 'var(--ink-2)', border: 'none', background: 'transparent', cursor: 'pointer', textDecoration: 'underline', textUnderlineOffset: 3, fontFamily: 'inherit' }}>
          Clear basket
        </button>
      </div>

      <div style={{ padding: '12px 24px', borderBottom: '1px solid var(--line)', display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' as const }}>
        <label htmlFor="basket-contract" style={{ ...sBodyB, color: 'var(--ink-2)', fontSize: 11, textTransform: 'uppercase' as const, letterSpacing: 0.6, whiteSpace: 'nowrap' as const }}>
          Contract
        </label>
        <select
          id="basket-contract"
          value={selectedContract?.id ?? ''}
          onChange={e => onContractChange(e.target.value)}
          style={{ height: 36, padding: '0 12px', border: '1.5px solid var(--input-border)', borderRadius: 'var(--radius)', ...sBody, color: 'var(--ink)', background: 'var(--bg)', minWidth: 260, fontFamily: 'inherit' }}
        >
          <option value="">No contract — list prices only</option>
          {CONTRACTS.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
        </select>

        <label htmlFor="basket-pricing-date" style={{ ...sBodyB, color: 'var(--ink-2)', fontSize: 11, textTransform: 'uppercase' as const, letterSpacing: 0.6, whiteSpace: 'nowrap' as const, marginLeft: 12 }}>
          Pricing Date
        </label>
        <input
          id="basket-pricing-date"
          type="date"
          value={pricingDate}
          onChange={e => onPricingDateChange(e.target.value)}
          style={{ height: 36, padding: '0 12px', border: '1.5px solid var(--input-border)', borderRadius: 'var(--radius)', ...sBody, color: 'var(--ink)', background: 'var(--bg)', fontFamily: 'inherit' }}
        />
      </div>

      {contractDateWarning && (
        <div role="status" style={{ ...sBody, padding: '12px 24px', background: 'var(--warn-bg)', color: 'var(--warn-text)', borderBottom: '1px solid var(--line)' }}>
          {contractDateWarning.kind === 'before-start'
            ? `Contract start (${formatDisplayDate(contractDateWarning.date)}) is after the pricing date. Discounts will still apply in the basket and show in exports.`
            : `Contract expiry (${formatDisplayDate(contractDateWarning.date)}) is before the pricing date. Discounts will still apply in the basket and show in exports.`}
        </div>
      )}

      <div style={{ overflowX: 'auto' }}>
        <table style={{ width: '100%', borderCollapse: 'collapse' }}>
          <caption className="eos-sr-only">Basket items</caption>
          <thead>
            <tr>
              <th scope="col" style={{ background: 'var(--ink-fill)', color: '#fff', padding: '14px 12px', ...sBodyB, fontSize: 12.5, textAlign: 'center', whiteSpace: 'nowrap' }}>#</th>
              <th scope="col" style={{ background: 'var(--ink-fill)', color: '#fff', padding: '14px 18px', ...sBodyB, fontSize: 12.5, textAlign: 'left', whiteSpace: 'nowrap' }}>Article Code</th>
              <th scope="col" style={{ background: 'var(--ink-fill)', color: '#fff', padding: '14px 18px', ...sBodyB, fontSize: 12.5, textAlign: 'left', whiteSpace: 'nowrap' }}>Product Name</th>
              <th scope="col" style={{ background: 'var(--ink-fill)', color: '#fff', padding: '14px 18px', ...sBodyB, fontSize: 12.5, textAlign: 'left', whiteSpace: 'nowrap' }}>Lead Time</th>
              <th scope="col" style={{ background: 'var(--ink-fill)', color: '#fff', padding: '14px 12px', ...sBodyB, fontSize: 12.5, textAlign: 'center', whiteSpace: 'nowrap' }}>Qty</th>
              <th scope="col" style={{ background: 'var(--ink-fill)', color: '#fff', padding: '14px 18px', ...sBodyB, fontSize: 12.5, textAlign: 'right', whiteSpace: 'nowrap' }}>List Price</th>
              <th scope="col" style={{ background: 'var(--ink-fill)', color: '#fff', padding: '14px 12px', ...sBodyB, fontSize: 12.5, textAlign: 'center', whiteSpace: 'nowrap' }}>Discount</th>
              <th scope="col" style={{ background: 'var(--ink-fill)', color: '#fff', padding: '14px 18px', ...sBodyB, fontSize: 12.5, textAlign: 'right', whiteSpace: 'nowrap' }}>Unit Buying Price</th>
              <th scope="col" style={{ background: 'var(--ink-fill)', color: '#fff', padding: '14px 18px', ...sBodyB, fontSize: 12.5, textAlign: 'right', whiteSpace: 'nowrap' }}>Total Buying Price</th>
              <th scope="col" style={{ background: 'var(--ink-fill)', color: '#fff', padding: '14px 12px', ...sBodyB, fontSize: 12.5, textAlign: 'center', whiteSpace: 'nowrap' }}><span className="eos-sr-only">Actions</span></th>
            </tr>
          </thead>
          <tbody>
            {items.map((item, i) => (
              <BasketRow key={item.id} item={item} lineNum={lineNumMap.get(item.id) ?? i + 1}
                onRemove={() => onRemove(item.id)}
                onQtyChange={(q) => onQtyChange(item.id, q)}
                onCopy={() => onCopy(item.id)}
                onUpdateArticleCode={(c) => onUpdateArticleCode(item.id, c)}
                onExplode={() => onExplode(item.id)}
                contractUnitPrice={contractPrices[i]}
                contractDiscount={contractDiscounts[i]}
                pricedListPrice={pricedItems[i].price}
                priceDated={priceDated}
                priceNote={pricedItems[i].note}
                priceMismatch={priceMismatches[i]}
              />
            ))}
          </tbody>
        </table>
      </div>

      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '20px 24px', borderTop: '1px solid var(--line)', background: 'var(--bg-soft)', gap: 16, flexWrap: 'wrap' }}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
          <div style={{ display: 'flex', alignItems: 'baseline', gap: 14 }}>
            <span style={{ ...sBody, color: 'var(--ink-2)' }}>Subtotal</span>
            <span style={{ fontWeight: 700, fontSize: 24, letterSpacing: '0.01em', color: 'var(--ink)', fontVariantNumeric: 'tabular-nums' }}>
              {formatPrice(buyingTotal, items[0]?.currency || 'EUR')}
            </span>
            {hasContract && (
              <span style={{ ...sBody, color: 'var(--ink-3-text)', fontSize: 13 }}>List: {formatPrice(grand, items[0]?.currency || 'EUR')}</span>
            )}
          </div>
          <div style={{ ...sBody, color: 'var(--ink-2)' }}>
            {passedCount === 0 && pendingCount > 0
              ? 'Validating items against the catalog…'
              : passedCount === 0
                ? 'Add validated items to create an order.'
                : failedCount > 0
                  ? `${passedCount} ready · ${failedCount} can be fixed on the order page.`
                  : pendingCount > 0
                    ? `${passedCount} validated · still checking ${pendingCount}…`
                    : 'All items validated. Ready to create the order.'}
          </div>
        </div>
        <div style={{ display: 'flex', gap: 12 }}>
          <button onClick={() => setConfirmClearOpen(true)} className="om-stroke-btn" style={btnBase}>Clear Basket</button>
          <div ref={saveMenuRef} style={{ position: 'relative' }}>
            {saveMenuOpen && (
              <div style={{ position: 'absolute', bottom: 'calc(100% + 8px)', right: 0, background: 'var(--bg)', border: '2px solid var(--black)', borderRadius: 'var(--radius)', boxShadow: 'var(--shadow-pop)', minWidth: 220, zIndex: 100, overflow: 'hidden', animation: 'menuPop .14s cubic-bezier(.4,0,.2,1)' }}>
                {EXPORT_FORMATS.map(f => (
                  <button key={f.id} onClick={() => {
                    setSaveMenuOpen(false);
                    setExportPicker(f.id);
                  }}
                    className="om-export-option"
                    style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', width: '100%', padding: '12px 16px', border: 'none', background: 'transparent', cursor: 'pointer', textAlign: 'left', gap: 16, fontFamily: 'inherit' }}>
                    <span style={{ ...sBodyB, color: 'var(--ink)' }}>{f.label}</span>
                    <span style={{ ...sBody, color: 'var(--ink-2)', fontSize: 12 }}>{f.desc}</span>
                  </button>
                ))}
              </div>
            )}
            <button ref={exportBtnRef} onClick={() => setSaveMenuOpen(v => !v)} className="om-stroke-btn" aria-haspopup="true" aria-expanded={saveMenuOpen}
              style={{ ...btnBase, display: 'flex', alignItems: 'center', gap: 8 }}>
              Export as…
              <svg width={14} height={14} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.2} strokeLinecap="round" strokeLinejoin="round" style={{ transition: 'transform .15s ease', transform: saveMenuOpen ? 'rotate(180deg)' : 'rotate(0deg)', flexShrink: 0 }}><path d="M6 9l6 6 6-6"/></svg>
            </button>
          </div>
          <button disabled={!canCreate} onClick={onCreateOrder} className="om-primary-btn"
            style={{ ...sLargeB, height: 50, padding: '0 28px', border: `2px solid ${canCreate ? 'var(--brand)' : 'var(--line)'}`, borderRadius: 'var(--radius)', background: canCreate ? 'var(--brand)' : 'var(--line)', color: canCreate ? '#fff' : 'var(--ink-3)', cursor: canCreate ? 'pointer' : 'not-allowed', transition: 'background .15s ease', fontFamily: 'inherit' }}>
            Create order
          </button>
        </div>
      </div>
    </div>
    {exportPicker && (
      <ExportFieldPicker
        format={exportPicker}
        hasSuperProducts={items.some(i => i.isSuper)}
        hasContract={hasContract}
        items={items}
        selectedContract={selectedContract}
        onConfirm={async (fields, expandSuper) => { const fmt = exportPicker; await onExport(fmt, fields, expandSuper); setExportPicker(null); }}
        onCancel={() => setExportPicker(null)}
        returnFocusTo={() => exportBtnRef.current}
      />
    )}
    {confirmClearOpen && (
      <ClearBasketConfirm
        onConfirm={() => {
          onClear(); setConfirmClearOpen(false);
          announce('Basket cleared');
          // The basket (and the button that opened the dialog) is gone; put focus somewhere useful.
          window.setTimeout(() => document.getElementById('article-textarea')?.focus(), 0);
        }}
        onCancel={() => setConfirmClearOpen(false)}
      />
    )}
    </>
  );
}

/* ------------------------------------------------------------------ */
/*  FOOTER                                                              */
/* ------------------------------------------------------------------ */
function Footer() {
  return (
    <footer style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '0 40px', height: 72, marginTop: 40, borderTop: '1px solid var(--line)', background: 'var(--bg)' }}>
      <AlphaBrand uppercase style={{ ...sLargeB, color: 'var(--brand-text)', letterSpacing: '0.05em' }} />
      <span style={{ ...sBody, color: 'var(--ink-2)' }}>2026 - MillerKnoll</span>
      <span style={{ ...sBodyB, color: 'var(--ink-2)' }}>Tsunami Axis Ltd</span>
    </footer>
  );
}

/* ------------------------------------------------------------------ */
/*  ERROR BANNER                                                        */
/* ------------------------------------------------------------------ */
function ErrorBanner({ message, onClose }: { message: string; onClose: () => void }) {
  return (
    <div role="alert" style={{ display: 'flex', alignItems: 'center', gap: 12, padding: '14px 18px', background: 'var(--red-soft)', color: 'var(--red-text)', border: '1px solid var(--red)', borderRadius: 'var(--radius)', marginBottom: 20 }}>
      <span style={{ ...sBodyB, flex: 1 }}>{message}</span>
      <button onClick={onClose} aria-label="Dismiss error" style={{ border: 'none', background: 'transparent', cursor: 'pointer', color: 'var(--red-text)', padding: 4 }}>
        <IconClose size={16} stroke={2} />
      </button>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/*  TOAST                                                               */
/* ------------------------------------------------------------------ */
function Toast({ message, onDone }: { message: string; onDone: () => void }) {
  useEffect(() => { const id = setTimeout(onDone, 6000); return () => clearTimeout(id); }, [onDone]);
  return (
    <div role="status" aria-live="polite" style={{ position: 'fixed', bottom: 24, left: '50%', transform: 'translateX(-50%)', background: 'var(--ink-fill)', color: '#fff', padding: '14px 22px', borderRadius: 'var(--radius)', ...sBody, zIndex: 80, boxShadow: 'var(--shadow-pop)', animation: 'toastIn .2s cubic-bezier(.4,0,.2,1)' }}>{message}</div>
  );
}

/* ------------------------------------------------------------------ */
/*  PAGE                                                                */
/* ------------------------------------------------------------------ */
export default function ImportPage() {
  const navigate = useNavigate();
  const basket = useBasket();
  const [fileError, setFileError] = useState<string | null>(null);
  const [pendingSheet, setPendingSheet] = useState<SheetData[] | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [navOpen, setNavOpen] = useState(false);
  const [selectedContractId, setSelectedContractId] = useState('');
  const selectedContract = useMemo(() => CONTRACTS.find(c => c.id === selectedContractId) ?? null, [selectedContractId]);
  const [pricingDate, setPricingDate] = useState(() => new Date().toISOString().slice(0, 10));

  const onParsed = useCallback(({ items, error, needsMapping, sheetData }: FileParseEvent) => {
    if (needsMapping && sheetData) { setFileError(null); setPendingSheet(sheetData); announce('Column mapping needed. Choose what each column contains.'); return; }
    setFileError(error || null);
    if (items?.length) basket.addItems(items);
  }, [basket]);

  const onMappingConfirm = useCallback((mapped: ParsedItem[]) => {
    setPendingSheet(null);
    basket.addItems(mapped);
    announce(`${mapped.length} article${mapped.length !== 1 ? 's' : ''} imported`);
  }, [basket]);

  const onPasteAdd = useCallback((items: ParsedItem[]) => {
    basket.addItems(items);
    announce(`${items.length} article${items.length !== 1 ? 's' : ''} added to basket`);
  }, [basket]);

  const onCreateOrder = useCallback(() => {
    const draftOrderNo = '234' + String(Math.floor(Math.random() * 9999999)).padStart(7, '0');
    const order = {
      orderNo: draftOrderNo,
      status: 'Draft',
      currency: basket.items[0]?.currency || getPricingCurrency(),
      orderPlaced: new Date().toISOString().slice(0, 10),
      reference: null, customer: null, purchaseOrder: null, contract: selectedContractId || null,
      pricingDate: pricingDate || null,
      lines: basket.items.map((it, idx) => ({
        id: it.id, lineNo: idx + 1,
        articleCode: it.articleCode, featureString: it.featureString,
        productName: it.productName, productLine: it.productLine,
        qty: it.qty, listPrice: it.listPrice, discount: 0,
        currency: it.currency, validationStatus: it.validationStatus,
        isSuper: !!it.isSuper, superChildren: it.superChildren || null,
      })),
    };
    const stored: StoredOrder = { id: draftOrderNo, ...order, lines: order.lines as unknown[] };
    upsert(stored);
    basket.clear();
    setToast(`Creating order ${draftOrderNo}…`);
    setTimeout(() => navigate(`/orders/${draftOrderNo}`, { state: { order } }), 600);
  }, [basket, navigate, selectedContractId, pricingDate]);

  const onExport = useCallback(async (format: ExportFormat, extraFields: ExtraFieldKey[], expandSuper: boolean) => {
    const now = new Date();
    const ts = `${now.getFullYear()}-${String(now.getMonth()+1).padStart(2,'0')}-${String(now.getDate()).padStart(2,'0')}-${String(now.getHours()).padStart(2,'0')}${String(now.getMinutes()).padStart(2,'0')}`;

    const rawItems = expandSuper ? expandSuperItems(basket.items) : basket.items;
    const exportItems = rawItems.map(item => {
      if (!selectedContract || !item.productLine || item.listPrice <= 0) return item;
      const plc = PRODUCT_LINE_PLCS[item.productLine]?.plc;
      const disc = plc ? getContractDiscount(selectedContract, plc) : null;
      if (disc === null) return item;
      return {
        ...item,
        discountPct: disc,
        unitBuyingPrice: parseFloat((item.listPrice * (1 - disc / 100)).toFixed(2)),
      };
    });
    const finalItems = exportItems.map(item => ({
      ...item,
      articleCode: item.featureString ? `${item.articleCode} ${item.featureString}` : item.articleCode,
      featureString: '',
    }));
    if (extraFields.length > 0) {
      await new Promise(res => setTimeout(res, 1800));
    }
    const getConfig = async (): Promise<{ blob: Blob; ext: string }> => {
      switch (format) {
        case 'obx':  return { blob: new Blob([exportOBX(finalItems)],              { type: 'application/xml'  }), ext: 'eos'  };
        case 'csv':  return { blob: new Blob([exportCSV(finalItems, extraFields)],  { type: 'text/csv'         }), ext: 'csv'  };
        case 'json': return { blob: new Blob([exportJSON(finalItems, extraFields)], { type: 'application/json' }), ext: 'json' };
        case 'xlsx': return { blob: await exportXLSXBlob(finalItems, extraFields),                                  ext: 'xlsx' };
      }
    };
    const { blob, ext } = await getConfig();
    const fileName = `basket-${ts}.${ext}`;

    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = fileName; a.click();
    URL.revokeObjectURL(url);
    basket.clear();
  }, [basket, selectedContract]);

  const inputPanelGrid: React.CSSProperties = {
    display: 'grid', gridTemplateColumns: '1fr auto 1fr', gap: 24, alignItems: 'stretch',
  };

  return (
    <>
      <style>{`
        @keyframes slideDown { from { opacity: 0; transform: translateY(-4px); } to { opacity: 1; transform: translateY(0); } }
        @keyframes toastIn   { from { opacity: 0; transform: translate(-50%, 12px); } to { opacity: 1; transform: translate(-50%, 0); } }
        @keyframes spin      { to { transform: rotate(360deg); } }
        @keyframes pickerIn  { from { opacity: 0; transform: translate(-50%,-50%) scale(.97); } to { opacity: 1; transform: translate(-50%,-50%) scale(1); } }
        .om-dropzone[data-state="idle"]:hover { border-color: var(--brand) !important; background: var(--brand-soft) !important; }
        .om-iconplus:hover { background: var(--line); border-radius: var(--radius); }
        .om-stroke-btn:hover { background: var(--ink-fill) !important; color: #fff !important; }
        .om-export-option:hover { background: var(--bg-soft) !important; }
        @keyframes menuPop { from { opacity: 0; transform: scale(.97) translateY(4px); } to { opacity: 1; transform: scale(1) translateY(0); } }
        .om-primary-btn:not(:disabled):hover { background: var(--brand-hover) !important; border-color: var(--brand-hover) !important; }
        .om-danger-btn:hover { background: var(--danger-hover) !important; border-color: var(--danger-hover) !important; }
        @keyframes boxBurn5s {
          0%   { transform: translate(-50%,-50%) scale(1); filter: brightness(1) saturate(1);      box-shadow: var(--shadow-pop); }
          15%  { transform: translate(-50%,-50%) scale(1); filter: brightness(1.05) saturate(1.3);  box-shadow: 0 0 30px 6px rgba(226,45,0,0.35); }
          40%  { transform: translate(-50%,-50%) scale(1); filter: brightness(1.15) saturate(1.7);  box-shadow: 0 0 60px 16px rgba(226,45,0,0.6); }
          62%  { transform: translate(-50%,-50%) scale(1); filter: brightness(1.3) saturate(2);     box-shadow: 0 0 95px 30px rgba(226,45,0,0.8); }
          80%  { transform: translate(-50%,-50%) scale(1); filter: brightness(0.8) saturate(1);     box-shadow: 0 0 55px 16px rgba(120,20,10,0.55); }
          92%  { transform: translate(-50%,-50%) scale(1); filter: brightness(0.55) saturate(0.6);  box-shadow: 0 0 28px 8px rgba(60,10,5,0.35); opacity: 1; }
          100% { transform: translate(-50%,-50%) scale(0.88); filter: brightness(0.4) saturate(0.4); box-shadow: none; opacity: 0; }
        }
        .om-burn-box { animation: boxBurn5s 5s ease-in forwards !important; }
        @keyframes contentChar {
          0%   { opacity: 1; filter: none; }
          45%  { opacity: 1; filter: none; }
          65%  { opacity: 0.35; filter: brightness(0.5) sepia(0.4); }
          85%  { opacity: 0.08; }
          100% { opacity: 0; }
        }
        .om-burn-content { animation: contentChar 5s ease-in forwards; }
        @keyframes backdropGlow {
          0%   { background: rgba(9,9,9,0.32); }
          30%  { background: rgba(80,14,0,0.5); }
          60%  { background: rgba(90,20,5,0.6); }
          85%  { background: rgba(35,25,25,0.68); }
          100% { background: rgba(9,9,9,0.32); }
        }
        .om-burn-backdrop { animation: backdropGlow 5s ease-in forwards; }
        @keyframes flameSway {
          0%   { transform: rotate(var(--rot, 0deg)); }
          25%  { transform: rotate(calc(var(--rot, 0deg) + 6deg)) scaleX(0.94); }
          50%  { transform: rotate(calc(var(--rot, 0deg) - 5deg)); }
          75%  { transform: rotate(calc(var(--rot, 0deg) + 4deg)) scaleX(1.05); }
          100% { transform: rotate(var(--rot, 0deg)); }
        }
        @keyframes flameGrow {
          0%   { transform: scaleY(0.08) scaleX(0.4); opacity: 0; }
          12%  { opacity: 1; }
          40%  { transform: scaleY(1) scaleX(1); }
          82%  { transform: scaleY(1.05) scaleX(0.95); opacity: 1; }
          100% { transform: scaleY(0.6) scaleX(0.55); opacity: 0; }
        }
        @keyframes flameGrowGiant {
          0%   { transform: scaleY(0.05) scaleX(0.3); opacity: 0; }
          15%  { opacity: 1; }
          45%  { transform: scaleY(1) scaleX(1); }
          70%  { transform: scaleY(1.1) scaleX(1.03); opacity: 1; }
          100% { transform: scaleY(0.45) scaleX(0.55); opacity: 0; }
        }
        .om-flame-flicker { animation: flameSway var(--dur, 900ms) ease-in-out infinite; }
        .om-flame-grow { animation: flameGrow 4.6s ease-in forwards; }
        .om-flame-grow-giant { animation: flameGrowGiant 3.4s ease-in forwards; }
        @keyframes smokeRise {
          0%   { transform: translateY(0) scale(0.5); opacity: 0; }
          12%  { opacity: 0.55; }
          65%  { transform: translateY(-90px) scale(1.4); opacity: 0.5; }
          100% { transform: translateY(-190px) scale(2.1); opacity: 0; }
        }
        .om-smoke {
          border-radius: 50%; pointer-events: none;
          background: radial-gradient(circle, rgba(100,100,100,0.85) 0%, rgba(70,70,70,0.5) 55%, transparent 80%);
          filter: blur(5px);
          animation: smokeRise 3.2s ease-out forwards;
        }
        @keyframes emberPulse {
          0%   { opacity: 0; transform: scale(0.5); }
          15%  { opacity: 1; transform: scale(1); }
          45%  { opacity: 0.55; transform: scale(0.8); }
          70%  { opacity: 1; transform: scale(1.1); }
          100% { opacity: 0; transform: scale(0.6); }
        }
        .om-ember {
          width: 10px; height: 10px; border-radius: 50%; pointer-events: none;
          background: radial-gradient(circle, #FFF3B0 0%, var(--brand) 55%, transparent 100%);
          animation: emberPulse 1300ms ease-in-out infinite;
        }
        @keyframes matchThrow {
          0%   { transform: translate(260px, -220px) rotate(-70deg); opacity: 0; }
          12%  { opacity: 1; }
          90%  { transform: translate(4px, -4px) rotate(300deg); opacity: 1; }
          100% { transform: translate(0,0) rotate(320deg); opacity: 0; }
        }
        @keyframes matchHeadGlow {
          0%   { filter: drop-shadow(0 0 0px #FFD166); }
          50%  { filter: drop-shadow(0 0 2px #FFD166); }
          100% { filter: drop-shadow(0 0 10px #FFD166) brightness(1.6); }
        }
        .om-match-throw { animation: matchThrow 550ms ease-in forwards; }
        .om-match-head { animation: matchHeadGlow 550ms ease-in forwards; transform-origin: center; }
        .om-link-btn:hover { color: var(--brand-text) !important; }
        .om-row-action:hover { background: var(--line); color: var(--ink); }
        .om-basket-row:hover { background: var(--bg-soft); }
        textarea:focus, input:focus { box-shadow: 0 0 0 4px rgba(226,45,0,0.08); }
        textarea:focus { border-color: var(--brand) !important; }
        input[type="number"]::-webkit-inner-spin-button,
        input[type="number"]::-webkit-outer-spin-button { -webkit-appearance: none; margin: 0; }
      `}</style>

      <TopNav onMenu={() => setNavOpen(true)} basketCount={basket.items.length} />
      <NavDrawer open={navOpen} onClose={() => setNavOpen(false)} current="import" />

      <main id="main" tabIndex={-1} style={{ maxWidth: size.maxWidth, margin: '0 auto', padding: `0 ${size.pagePad}px 40px`, outline: 'none' }}>
        <PageHeader />

        <div style={{ marginTop: 24 }}>
          {fileError && <ErrorBanner message={fileError} onClose={() => setFileError(null)} />}

          {!pendingSheet && (
            <div style={inputPanelGrid}>
              <div>
                <div style={{ ...sBodyB, color: 'var(--ink-2)', fontSize: 11, textTransform: 'uppercase', letterSpacing: 1, marginBottom: 10 }}>UPLOAD FILE</div>
                <FileDropZone onParsed={onParsed} disabled={!!pendingSheet} />
              </div>
              <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 12, paddingTop: 28 }}>
                <span style={{ width: 1, flex: 1, background: 'var(--line)' }} />
                <span style={{ ...sBodyB, color: 'var(--ink-3-text)', textTransform: 'uppercase', letterSpacing: 1, fontSize: 11 }}>or</span>
                <span style={{ width: 1, flex: 1, background: 'var(--line)' }} />
              </div>
              <div>
                <div style={{ ...sBodyB, color: 'var(--ink-2)', fontSize: 11, textTransform: 'uppercase', letterSpacing: 1, marginBottom: 10 }}>PASTE CODES</div>
                <ArticleInput onAdd={onPasteAdd} disabled={!!pendingSheet} />
              </div>
            </div>
          )}

          {pendingSheet && (
            <ColumnMapper sheetData={pendingSheet} onConfirm={onMappingConfirm} onCancel={() => setPendingSheet(null)} />
          )}

          <BasketTable
            items={basket.items}
            onRemove={basket.removeItem}
            onQtyChange={basket.updateQty}
            onCopy={basket.copyItem}
            onClear={basket.clear}
            onUpdateArticleCode={basket.updateArticleCode}
            onExplode={basket.explodeItem}
            onCreateOrder={onCreateOrder}
            onExport={onExport}
            selectedContract={selectedContract}
            onContractChange={setSelectedContractId}
            pricingDate={pricingDate}
            onPricingDateChange={setPricingDate}
          />

          {basket.items.length === 0 && !pendingSheet && (
            <div style={{ marginTop: 40, padding: '40px 24px', background: 'var(--bg-soft)', borderRadius: 'var(--radius)', textAlign: 'center' }}>
              <div style={{ ...sBodyB, color: 'var(--ink)' }}>Your basket is empty</div>
            </div>
          )}
        </div>
      </main>

      <Footer />
      <LiveRegion />
      {toast && <Toast message={toast} onDone={() => setToast(null)} />}
    </>
  );
}
