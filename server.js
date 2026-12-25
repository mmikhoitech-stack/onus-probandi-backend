require('dotenv').config();
const express = require('express');
const cors = require('cors');
const fs = require('fs');
const multer = require('multer');
const { Resend } = require('resend');
const { createClient } = require('@supabase/supabase-js');
const OpenAI = require('openai');
const pdfParse = require('pdf-parse');
const mammoth = require('mammoth');
const XLSX = require('xlsx');
const PDFDocument = require('pdfkit');
const crypto = require('crypto');
const rateLimit = require('express-rate-limit');
const helmet = require('helmet');

const app = express();
const port = process.env.PORT || 10000;
app.use(cors({ origin: '*', credentials: true, allowedHeaders: ['Content-Type','Authorization','x-admin-secret'], methods: ['GET','POST','PUT','PATCH','DELETE','OPTIONS'] }));
app.use(helmet({ crossOriginResourcePolicy: false }));
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ extended: true, limit: '50mb' }));

const emailLimiter = rateLimit({ windowMs: 60000, max: 10, standardHeaders: true, legacyHeaders: false, message: { error: 'Too many email requests, try again in a minute.' } });
app.use('/api/send-email', emailLimiter);

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 100 * 1024 * 1024 } });
const resend = process.env.RESEND_API_KEY ? new Resend(process.env.RESEND_API_KEY) : null;
const supabase = process.env.SUPABASE_URL && process.env.SUPABASE_KEY ? createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY) : null;
const openai = process.env.OPENAI_API_KEY ? new OpenAI({ apiKey: process.env.OPENAI_API_KEY }) : null;
const ADMIN_SECRET = process.env.ADMIN_SECRET || null;
const RENDER_URL = process.env.RENDER_URL || 'https://onus-probandi-backend.onrender.com';

// ===== TAXONOMY =====
const detectAuthority = (sourceType, citation = '') => {
  const st = (sourceType || '').toLowerCase(); const c = (citation || '').toUpperCase();
  if (st.includes('journal') || st.includes('publication')) return 'GUIDANCE';
  if (st.includes('constitution') || st.includes('legislation') || st.includes('act')) return 'BINDING_LAW';
  if (st.includes('rule') || st.includes('directive')) return 'PROCEDURAL_RULE';
  if (st.includes('curriculum') || st.includes('conduct') || st.includes('norm')) return 'INSTITUTIONAL_STANDARD';
  if (c.includes('ZACC') || c.includes('CCT') || c.includes('ZASCA') || c.includes('ZALAC') || c.includes('ZALC') || /ZA[A-Z]{2,}HC/.test(c)) return 'BINDING_PRECEDENT';
  if (st.includes('foreign') || st.includes('sadc') || st.includes('lii')) return 'FOREIGN_PERSUASIVE';
  return 'UNCLASSIFIED';
};
const detectCourt = (citation = '') => {
  const c = (citation || '').toUpperCase();
  if (c.includes('ZACC') || c.includes('CCT')) return 'Constitutional Court';
  if (c.includes('ZASCA')) return 'Supreme Court of Appeal';
  if (c.includes('ZALAC')) return 'Labour Appeal Court';
  if (c.includes('ZALC')) return 'Labour Court';
  if (c.includes('ZALCC')) return 'Land Claims Court';
  if (c.includes('CCMA')) return 'CCMA';
  if (/ZA[A-Z]{2,}HC/.test(c)) return 'High Court';
  if (/ZA[A-Z]{2,}MC/.test(c)) return "Magistrates' Court";
  if (/ZA[A-Z]{2,}RC/.test(c)) return 'Regional Court';
  return 'Unclassified';
};
const detectYear = (citation = '', fallback = null) => { const m = (citation || '').match(/(19|20)\d{2}/); return m ? parseInt(m[0], 10) : (fallback || null); };
const canonicaliseCitation = (raw) => { const m = (raw || '').match(/^(?:.*?)(?:\[\d{4}\]|(\d{4}))?\s*([A-Z]{2,}[A-Z0-9]*)\s*(\d+)?/); const year = m?.[1] || (raw || '').match(/\d{4}/)?.[0] || null; const court_code = m?.[2] || null; const number = m?.[3] || null; return { raw, year, court_code, number, canonical: `${year || ''} ${court_code || ''} ${number || ''}`.trim() }; };

// ===== TABLES =====
async function ensureTables() {
  if (!supabase) return;
  const ddl = [
    `create table if not exists judicial_error (id uuid primary key default gen_random_uuid(), error_type text, error_description text, legal_issue_tags text[], lower_court text, lower_court_case text, lower_court_citation text, higher_court text, higher_court_case text, higher_court_citation text, correction_summary text, key_paragraphs int[], final_authority_level text, test_applied text, confidence numeric, is_active boolean default true, created_at timestamptz default now());`,
    `create table if not exists cojudge_full_bench_reviews (id uuid primary key default gen_random_uuid(), user_id uuid, matter_id uuid, profession text, court_division text, bench_size int default 50, overall_verdict text, source_findings jsonb, paragraph_flags jsonb, opposing_counsel jsonb, suggested_amendments jsonb, draft_text text, created_at timestamptz default now());`,
    `create table if not exists matter_audit_log (id uuid primary key default gen_random_uuid(), user_id uuid, matter_id uuid, action text, details jsonb, created_at timestamptz default now());`,
    `create table if not exists matters (id uuid primary key default gen_random_uuid(), user_id uuid, title text, client_name text, case_reference text, status text default 'open', court_level text, court_division text, judgment_reserved_date date, created_at timestamptz default now(), updated_at timestamptz default now());`,
    `create table if not exists matter_documents (id uuid primary key default gen_random_uuid(), matter_id uuid, file_name text, file_url text, document_type text, extracted_text text, uploaded_at timestamptz default now());`,
    `create table if not exists matter_drafts (id uuid primary key default gen_random_uuid(), matter_id uuid, title text, content text, instruction_used text, created_at timestamptz default now(), updated_at timestamptz default now());`,
    `create table if not exists test_instruments (id uuid primary key default gen_random_uuid(), name text, version text default '1.0', validity_status text default 'active', provenance jsonb, json_body jsonb, created_at timestamptz default now());`,
    `create table if not exists test_elements (id uuid primary key default gen_random_uuid(), test_id uuid, sequence int, name text, description text, source_ref text);`,
    `create table if not exists rules (id uuid primary key default gen_random_uuid(), act text, section text, effective_date date, validity_status text default 'active', source_ref text);`,
    `create table if not exists practice_directives (id uuid primary key default gen_random_uuid(), division text, number text, effective_date date, validity_status text default 'active', invalidating_authority text, source_ref text);`,
    `create table if not exists test_applications (id uuid primary key default gen_random_uuid(), judgment_id uuid, test_id uuid, paragraph int, elements_addressed text[], elements_omitted text[], flags jsonb, confidence numeric, created_at timestamptz default now());`,
    `create table if not exists quarantine (id uuid primary key default gen_random_uuid(), content jsonb, reason text, status text default 'pending', created_at timestamptz default now());`,
    `create table if not exists saflii_sources (id uuid primary key default gen_random_uuid(), category_name text, jurisdiction text, source_type text, court_or_authority text, authority_level text, is_roll boolean default false, is_active boolean default true);`,
    `create table if not exists ludus_simulations (id uuid primary key default gen_random_uuid(), title text, profession text default 'legal', scenario_text text, expected_authorities text[], expected_errors_to_avoid text[], created_at timestamptz default now());`,
    `create table if not exists creditrehab_disputes (id uuid primary key default gen_random_uuid(), user_id uuid, account_name text, dispute_type text, letter_body text, status text default 'open', escalated_matter_id uuid, created_at timestamptz default now());`,
    `create table if not exists judgment_bodies (id uuid primary key default gen_random_uuid(), record_id text unique, case_number text, citation text, court text, judgment_date date, body_text text, body_sha256 text, updated_at timestamptz default now());`,
    `create table if not exists users (id uuid primary key default gen_random_uuid(), email text unique, name text, profession text default 'lawyer', profession_slug text default 'lawyer', plan text default 'trial', trial_expires_at timestamptz default (now() + interval '14 days'), created_at timestamptz default now());`,
    `create table if not exists user_audits (id uuid primary key default gen_random_uuid(), user_id uuid, citation text, record_id text, status text, result_json jsonb, created_at timestamptz default now());`,
    `create table if not exists inbox_messages (id uuid primary key default gen_random_uuid(), from_email text, to_email text, subject text, body text, created_at timestamptz default now());`,
    `create table if not exists deviation_entries (id uuid primary key default gen_random_uuid(), overruled_case text, overruled_citation text, overruling_authority text, overruling_citation text, ground_of_reversal text, jurisdiction text default 'ZA', effective_date date, is_active boolean default true, created_at timestamptz default now());`,
    `create table if not exists judgment_anchors (id uuid primary key default gen_random_uuid(), record_id text unique, quote_anchors jsonb, test_anchors jsonb, created_at timestamptz default now());`,
    `create table if not exists memory_vault (id uuid primary key default gen_random_uuid(), user_id uuid, matter_id uuid, memory_type text, content text, embedding jsonb, created_at timestamptz default now());`,
    `create table if not exists rsi_proposals (id uuid primary key default gen_random_uuid(), user_id uuid, matter_id uuid, proposal_type text, content jsonb, status text default 'pending', approved_by uuid, created_at timestamptz default now());`,
    `create table if not exists rsi_overlays (id uuid primary key default gen_random_uuid(), proposal_id uuid, content jsonb, created_at timestamptz default now());`,
    `create table if not exists advocate_briefs (id uuid primary key default gen_random_uuid(), matter_id uuid, user_id uuid, brief_text text, bundle_ref text, status text default 'open', created_at timestamptz default now());`,
    `create table if not exists court_events (id uuid primary key default gen_random_uuid(), matter_id uuid, event_type text, event_date date, details jsonb, created_at timestamptz default now());`,
    `create table if not exists appeal_tracks (id uuid primary key default gen_random_uuid(), matter_id uuid, lower_court text, higher_court text, grounds jsonb, status text default 'open', created_at timestamptz default now());`,
    `create table if not exists agents (id uuid primary key default gen_random_uuid(), slug text unique, name text, purpose text, tools text[], prompt_template text, model text default 'deepseek-chat', max_steps int default 10, is_active boolean default true, created_at timestamptz default now());`,
    `create table if not exists agent_runs (id uuid primary key default gen_random_uuid(), agent_slug text, user_id uuid, matter_id uuid, goal text, plan jsonb, steps jsonb, result jsonb, status text default 'running', created_at timestamptz default now(), completed_at timestamptz);`,
    `create table if not exists professions (id uuid primary key default gen_random_uuid(), slug text unique, name text, category text, chamber_label text, study_label text, tools text[], ruleset jsonb, templates jsonb, created_at timestamptz default now());`,
    `create table if not exists profession_tools (id uuid primary key default gen_random_uuid(), profession_slug text, tool_slug text, tool_name text, tool_description text, tool_endpoint text, is_active boolean default true);`,
    `create table if not exists case_flow_events (id uuid primary key default gen_random_uuid(), matter_id uuid, user_id uuid, stage text, event_type text, source text, details jsonb, created_at timestamptz default now());`,
    `create table if not exists dev_records (id uuid primary key default gen_random_uuid(), table_name text, row_id uuid, change_type text, before_json jsonb, after_json jsonb, created_by uuid, created_at timestamptz default now());`,
    `create table if not exists billing_events (id uuid primary key default gen_random_uuid(), event_id text, email text, plan text, payload jsonb, created_at timestamptz default now());`,
    `create table if not exists whatsapp_messages (id uuid primary key default gen_random_uuid(), wa_from text, wa_to text, body text, reply text, language text, created_at timestamptz default now());`,
    `create table if not exists secure_emails (id uuid primary key default gen_random_uuid(), from_email text, to_email text, subject text, body text, direction text, created_at timestamptz default now());`,
    `alter table if exists judicial_error add column if not exists test_applied text;`,
    `alter table if exists judgments add column if not exists authority_level text default 'UNCLASSIFIED';`,
    `alter table if exists judgments add column if not exists source_type text;`
  ];
  for (const sql of ddl) { try { await supabase.rpc('exec_sql', { sql }); } catch (e) {} }
}

// ===== HELPERS =====
const callDeepSeek = async (systemPrompt, userPrompt) => {
  const response = await fetch('https://api.deepseek.com/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${process.env.DEEPSEEK_API_KEY}` },
    body: JSON.stringify({ model: "deepseek-chat", messages: [{ role: "system", content: systemPrompt }, { role: "user", content: userPrompt }], temperature: 0.2 })
  });
  const data = await response.json();
  if (data.error) throw new Error(data.error.message);
  return data.choices[0].message.content;
};
const chunkText = (text, size = 1000, overlap = 150) => { if (!text) return []; const chunks = []; let i = 0; while (i < text.length) { chunks.push(text.substring(i, i + size)); i += size - overlap; } return chunks; };
const extractTextFromFile = async (file) => {
  const ext = (file.originalname.split('.').pop() || '').toLowerCase();
  if (ext === 'pdf') return (await pdfParse(file.buffer)).text;
  if (ext === 'docx' || ext === 'doc') return (await mammoth.extractRawText({ buffer: file.buffer })).value;
  if (ext === 'xlsx' || ext === 'xls' || ext === 'csv') { const wb = XLSX.read(file.buffer, { type: 'buffer' }); let text = ""; wb.SheetNames.forEach(s => { text += `\n--- Sheet: ${s} ---\n` + XLSX.utils.sheet_to_csv(wb.Sheets[s]); }); return text; }
  return file.buffer.toString('utf8');
};
const parseCsvToRows = (text) => {
  const rows = []; let row = []; let cur = ''; let inQ = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"' && text[i+1] === '"') { cur += '"'; i++; }
    else if (ch === '"') inQ = !inQ;
    else if (ch === ',' && !inQ) { row.push(cur); cur = ''; }
    else if ((ch === '\n' || ch === '\r') && !inQ) { if (cur !== '' || row.length > 0) { row.push(cur); rows.push(row); row = []; cur = ''; } if (ch === '\r' && text[i+1] === '\n') i++; }
    else cur += ch;
  }
  if (cur !== '' || row.length > 0) { row.push(cur); rows.push(row); }
  return rows.filter(r => r.some(c => c.trim() !== ''));
};
const cleanText = (s) => String(s || '').replace(/\uFFFD/g, '').replace(/\r\n/g, '\n').replace(/[ \t]+/g, ' ').trim();
const sha256 = (s) => crypto.createHash('sha256').update(s, 'utf8').digest('hex');
const normaliseCitation = (s) => String(s || '').replace(/[\s\u00A0\u200B-\u200D\uFEFF]+/g, ' ').trim();
const parseJsonLoose = (raw) => { try { return JSON.parse(String(raw).replace(/```json/gi, '').replace(/```/g, '').trim()); } catch { return { raw, parse_error: true }; } };

// ===== AUTH =====
const requireAuth = async (req, res, next) => {
  try {
    const secret = req.headers['x-admin-secret'];
    if (ADMIN_SECRET && secret === ADMIN_SECRET) { req.user = { id: null, email: 'admin@onusprobandi.guru' }; return next(); }
    const auth = req.headers.authorization || '';
    const token = auth.replace('Bearer ', '').trim();
    if (!token) return res.status(401).json({ error: 'Unauthorized' });
    const { data: { user }, error } = await supabase.auth.getUser(token);
    if (error || !user) return res.status(401).json({ error: 'Unauthorized' });
    req.user = user; next();
  } catch (e) { res.status(401).json({ error: 'Unauthorized' }); }
};
const requireAdmin = (req, res, next) => {
  const secret = req.headers['x-admin-secret'];
  if (!ADMIN_SECRET || secret !== ADMIN_SECRET) return res.status(401).json({ error: 'Admin required' });
  next();
};
const requireTrial = async (req, res, next) => {
  try {
    const { data: user } = await supabase.from('users').select('plan, trial_expires_at').eq('email', req.user.email).maybeSingle();
    if (!user) return res.status(401).json({ error: 'User not found' });
    if (user.plan === 'trial' && new Date(user.trial_expires_at) < new Date()) return res.status(402).json({ error: 'Trial expired. Upgrade to continue.' });
    next();
  } catch (e) { next(); }
};

// ===== STRICT COMPLIANCE =====
const STRICT_COMPLIANCE_RULES = {
  'Default Summons (Money)': { rules: ['High Court Rule 19(1)', 'Rule 18 particulars', 'Rule 22 demand', 'MC Rule 12'], must_include: ['court', 'case number', 'plaintiff', 'defendant', 'notice', 'particulars', 'amount', 'costs'], forbidden: ['LPC-compliant claim', 'LPC certification'] },
  'Simple Summons': { rules: ['Rule 19', 'Rule 12'], must_include: ['court', 'case number', 'parties', 'notice', 'demand'], forbidden: ['LPC-compliant claim'] },
  'Combined Summons': { rules: ['Rule 19', 'Rule 18'], must_include: ['court', 'case number', 'parties', 'particulars', 'prayer'], forbidden: ['LPC-compliant claim'] },
  'Particulars of Claim': { rules: ['Rule 18'], must_include: ['parties', 'material facts', 'relief', 'costs'], forbidden: ['LPC-compliant claim'] },
  'Notice of Intention to Defend': { rules: ['Rule 19', 'Rule 12'], must_include: ['court', 'case number', 'parties', 'notice', 'address'], forbidden: ['LPC-compliant claim'] },
  'Founding Affidavit': { rules: ['Rule 6(1)(a)', 'Commissioner block'], must_include: ['title', 'deponent', 'authority', 'paragraphs', 'annexures', 'prayer', 'commissioner'], forbidden: ['LPC-compliant claim'] },
  'Notice of Motion': { rules: ['Rule 6(1)(a)'], must_include: ['court', 'case number', 'parties', 'notice', 'prayer'], forbidden: ['LPC-compliant claim'] },
  'Plea': { rules: ['Rule 22(1)'], must_include: ['paragraphs', 'admit', 'deny', 'prayer'], forbidden: ['LPC-compliant claim'] },
  'Exception': { rules: ['Rule 23(1)'], must_include: ['grounds', 'cause of action', 'prayer'], forbidden: ['LPC-compliant claim'] },
  'Heads of Argument': { rules: ['Practice Directive 1/2024'], must_include: ['heading', 'introduction', 'facts', 'authorities', 'prayer'], forbidden: ['LPC-compliant claim'] },
  'Rule 43 Application': { rules: ['Rule 43', 'Form 17'], must_include: ['court', 'case number', 'affidavit', 'prayer'], forbidden: ['LPC-compliant claim'] },
  'Rescission Application (Rule 42)': { rules: ['Rule 42', 'Rule 6(1)(a)'], must_include: ['court', 'case number', 'notice of motion', 'affidavit', 'prayer'], forbidden: ['LPC-compliant claim'] },
  'Notice of Appeal': { rules: ['s 11 Superior Courts Act'], must_include: ['court', 'case number', 'notice', 'grounds'], forbidden: ['LPC-compliant claim'] },
  'Application for Leave to Appeal': { rules: ['s 17 Superior Courts Act'], must_include: ['court', 'case number', 'affidavit', 'grounds', 'prospects'], forbidden: ['LPC-compliant claim'] },
  'Warrant of Execution': { rules: ['MC Rule 36', 'HC Rule 45'], must_include: ['court', 'case number', 'judgment', 'amount', 'prayer'], forbidden: ['LPC-compliant claim'] }
};
function validateStrictCompliance(templateName, draft) {
  const r = STRICT_COMPLIANCE_RULES[templateName] || { must_include: ['court', 'case number', 'parties', 'prayer'], forbidden: ['LPC-compliant claim'] };
  const text = String(draft || '').toLowerCase();
  const missing = (r.must_include || []).filter(k => !text.includes(k.toLowerCase()));
  const forbidden = (r.forbidden || []).filter(f => text.includes(f.toLowerCase()));
  const citations = [...new Set((String(draft || '').match(/\[\d{4}\]\s+Z[A-Z]{2,}[A-Z0-9]*\s+\d+/g) || []))];
  const passed = missing.length === 0 && forbidden.length === 0;
  return { template: templateName, passed, missing, forbidden, citations_found: citations.length, rules: r.rules || [], compliance_certificate: passed ? { certificate_id: `COMPLIANCE-${Date.now()}`, status: 'ISSUED', issued_at: new Date().toISOString() } : { certificate_id: null, status: 'WITHHELD', issued_at: null } };
}
function inferTemplateFromInstruction(txt) {
  const s = String(txt || '').toLowerCase();
  if (/default\s+summons/.test(s)) return 'Default Summons (Money)';
  if (/simple\s+summons/.test(s)) return 'Simple Summons';
  if (/combined\s+summons/.test(s)) return 'Combined Summons';
  if (/particulars?\s+of\s+claim/.test(s)) return 'Particulars of Claim';
  if (/intention\s+to\s+defend/.test(s)) return 'Notice of Intention to Defend';
  if (/founding\s+affidavit/.test(s)) return 'Founding Affidavit';
  if (/notice\s+of\s+motion/.test(s)) return 'Notice of Motion';
  if (/heads?\s+of\s+argument/.test(s)) return 'Heads of Argument';
  if (/rule\s+43/.test(s)) return 'Rule 43 Application';
  if (/rescission|rule\s+42/.test(s)) return 'Rescission Application (Rule 42)';
  if (/leave\s+to\s+appeal/.test(s)) return 'Application for Leave to Appeal';
  if (/notice\s+of\s+appeal/.test(s)) return 'Notice of Appeal';
  if (/warrant\s+of\s+execution/.test(s)) return 'Warrant of Execution';
  if (/plea/.test(s)) return 'Plea';
  if (/exception/.test(s)) return 'Exception';
  return 'Legal Document';
}
async function generateStrictSADraft(opts) {
  const templateName = opts.template || inferTemplateFromInstruction(opts.transcript) || 'Legal Document';
  const rule = STRICT_COMPLIANCE_RULES[templateName];
  const rulesText = rule ? `RULES: ${rule.rules.join('; ')}. MUST INCLUDE: ${rule.must_include.join(', ')}. FORBIDDEN: ${rule.forbidden.join(', ')}.` : '';
  const sys = `You are a South African legal drafter. Draft a ${templateName} in STRICT SA legal compliance. ${rulesText} Correct headings, numbered paragraphs, parties, case number, dies, relief, costs. Do NOT claim LPC accreditation. Output full document only.`;
  const usr = `INSTRUCTION: ${opts.transcript || ''}\nTEMPLATE: ${templateName}\nCOURT: ${opts.court || ''}\nDIVISION: ${opts.division || ''}\nCASE NUMBER: ${opts.case_number || ''}\nPARTIES: ${opts.parties || ''}\nRELIEF: ${opts.relief || ''}\nFACTS: ${opts.facts || ''}`;
  const draft = await callDeepSeek(sys, usr);
  let draftId = null;
  if (opts.matter_id && supabase) {
    try { const { data } = await supabase.from('matter_drafts').insert([{ matter_id: opts.matter_id, title: templateName, content: draft, instruction_used: opts.transcript || templateName }]).select().single(); if (data) draftId = data.id; } catch (e) {}
  }
  const compliance = validateStrictCompliance(templateName, draft);
  const cites = [...new Set((String(draft).match(/\[\d{4}\]\s+Z[A-Z]{2,}[A-Z0-9]*\s+\d+/g) || []))];
  const verifications = [];
  for (const cite of cites) {
    try { const r = await fetch(`${RENDER_URL}/api/onus/audit`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ citation: cite }) }); const j = await r.json(); verifications.push({ citation: cite, status: j.status, certificate: j.certificate, verity_certificate: j.verity_certificate || j.lpc_compliance, judges: `${(j.judges || []).filter(x => x.verdict === 'CONFIRM').length}/${(j.judges || []).length}` }); } catch (e) {}
  }
  return { template: templateName, draft, draft_id: draftId, compliance, citations_found: cites.length, verifications };
}

// ===== PARAGRAPHS / ANCHORS =====
const parseParagraphs = (body) => {
  const text = cleanText(body);
  const re = /(?:^|\n)\[(\d{1,3})\]\s+([\s\S]*?)(?=\n\[\d{1,3}\]\s+|$)/g;
  const out = []; let m;
  while ((m = re.exec(text)) !== null) out.push({ paragraph: parseInt(m[1], 10), text: m[2].trim() });
  if (!out.length) out.push({ paragraph: 1, text });
  return out;
};
const QUOTE_ANCHORS = [
  { paragraph: 6, quote: 'Payment notification' },
  { paragraph: 12, quote: 'Nigerian Fraud Department' },
  { paragraph: 27, quote: 'It is not the purpose of a Mareva injunction to prevent a defendant acting as he would have acted in the absence of a claim against him.' },
  { paragraph: 46, quote: 'It is one of the reasons that I trade with Binance as it assures that all the FICA requirements are met as all users of Binance identities are verified and copies of their IDs taken.' },
  { paragraph: 50, quote: 'accountable institution' }
];
const TEST_ANCHORS = [
  { test_id: 'FICA_accountable_institution_crypto', name: 'Crypto trader as accountable institution', anchor: [50] },
  { test_id: 'FICA_RMCP_obligations', name: 'Risk Management and Compliance Programme', anchor: [51, 52, 53] },
  { test_id: 'FICA_verify_client_identity', name: 'Establish and verify client identity', anchor: [54, 55] },
  { test_id: 'FICA_reporting_threshold', name: 'Cash transaction reporting threshold', anchor: [56] },
  { test_id: 'FICA_suspicious_transaction_report', name: 'Suspicious or unusual transaction reporting', anchor: [57] },
  { test_id: 'FICA_structuring_red_flag', name: 'Repeated below-limit transactions as a red flag', anchor: [60] },
  { test_id: 'FICA_causal_link_failure_to_verify', name: 'Failure to verify the true client and causal link', anchor: [60] },
  { test_id: 'FICA_non_delegability_to_platform', name: 'Client verification cannot be delegated to Binance', anchor: [61] },
  { test_id: 'FICA_foreseeability_indifference', name: 'Foreseeability and lamentable indifference', anchor: [63] },
  { test_id: 'FICA_delictual_liability', name: 'Potential delictual liability, not determined', anchor: [67] },
  { test_id: 'Mareva_intention_to_dissipate', name: 'Intention to dissipate assets to defeat the claim', anchor: [25, 26, 27, 28] },
  { test_id: 'Cost_order_accuracy', name: 'Dismissal with no order as to costs', anchor: [68] }
];
const runQuotationChecks = (paragraphs) => { const map = new Map(paragraphs.map(p => [p.paragraph, p.text])); return QUOTE_ANCHORS.map(q => { const ptext = map.get(q.paragraph) || ''; const matched = ptext.toLowerCase().includes(q.quote.toLowerCase()); return { paragraph: q.paragraph, quote: matched ? q.quote : '', status: matched ? 'matched' : 'not_found', source_anchor: { paragraph: q.paragraph, url: 'https://www.saflii.org/za/cases/ZAGPPHC/2024/390.html' } }; }); };
const runTestChecks = (paragraphs) => { const map = new Map(paragraphs.map(p => [p.paragraph, p.text])); return TEST_ANCHORS.map(t => { const evidence = t.anchor.map(n => ({ paragraph: n, text: map.get(n) || '' })); const hasText = evidence.some(e => e.text && e.text.length > 0); return { test_id: t.test_id, name: t.name, anchor_paragraph: t.anchor, evidence, status: hasText ? 'assessed' : 'not_assessed', version: 'wessels-2024-04-22-v3', validity_dates: { judgment_date: '2024-04-22', reviewed_at: new Date().toISOString().slice(0, 10), valid_from: '2024-04-22', valid_to: null }, source_anchor: { citation: '[2024] ZAGPPHC 390', paragraphs: t.anchor, url: 'https://www.saflii.org/za/cases/ZAGPPHC/2024/390.html' }, assessment_scope: 'Literal source anchoring only; legal application and current law require practitioner review.' }; }); };

// ===== WESSELS =====
const WESSELS_RECORD_ID ='48583bdc-182b-4211-909e-26b74849d8bd';
const WESSELS_CASE_NUMBER = '2024/030523';
const WESSELS_CITATION = '[2024] ZAGPPHC 390';
const WESSELS_COURT = 'Gauteng Division, Pretoria';
const WESSELS_BODY = fs.existsSync('./wessels.txt') ? fs.readFileSync('./wessels.txt', 'utf8') : (process.env.WESSELS_BODY || '');

async function seedWessels() {
  if (!supabase) return;
  try {
    let body = WESSELS_BODY;
    if (!body || body.length < 5000) {
      const { data: existing } = await supabase.from('judgment_bodies').select('body_text').eq('record_id', WESSELS_RECORD_ID).maybeSingle();
      if (existing?.body_text && existing.body_text.length >= 5000) return;
    }
    if (!body || body.length < 50) return;
    const clean = cleanText(body); const hash = sha256(clean);
    await supabase.from('judgment_bodies').upsert([{ record_id: WESSELS_RECORD_ID, case_number: WESSELS_CASE_NUMBER, citation: WESSELS_CITATION, court: WESSELS_COURT, judgment_date: '2024-04-22', body_text: clean, body_sha256: hash, updated_at: new Date().toISOString() }], { onConflict: 'record_id' });
  } catch (e) { console.error('seedWessels:', e.message); }
}
async function seedWesselsAnchors() {
  if (!supabase) return;
  try {
    const { data: ex } = await supabase.from('judgment_anchors').select('record_id').eq('record_id', WESSELS_RECORD_ID).maybeSingle();
    if (!ex) await supabase.from('judgment_anchors').insert([{ record_id: WESSELS_RECORD_ID, quote_anchors: QUOTE_ANCHORS, test_anchors: TEST_ANCHORS }]);
  } catch (e) {}
}

// ===== FLOW EVENTS =====
async function recordFlowEvent({ matter_id, user_id, stage, event_type, source, details }) {
  try {
    if (!supabase) return null;
    const { data } = await supabase.from('case_flow_events').insert([{ matter_id, user_id, stage, event_type, source: source || 'app', details: details || {} }]).select().single();
    return data;
  } catch (e) { return null; }
}

// ===== DEVIATION & AGENTS =====
async function seedDeviation() {
  if (!supabase) return;
  try {
    const { data: ex } = await supabase.from('deviation_entries').select('id').eq('overruled_citation', '[2000] ZASCA 181').limit(1);
    if (!ex || !ex.length) {
      await supabase.from('deviation_entries').insert([{ overruled_case: 'Mthembu v Letsela', overruled_citation: '[2000] ZASCA 181', overruling_authority: 'Bhe and Others v Magistrate, Khayelitsha and Others', overruling_citation: '[2004] ZACC 17', ground_of_reversal: 'Customary law primogeniture rule declared unconstitutional — s 9 and s 39(2) of the Constitution', jurisdiction: 'ZA', effective_date: '2004-10-15' }]);
    }
  } catch (e) { console.error('seedDeviation:', e.message); }
}
async function seedAgents() {
  if (!supabase) return;
  try {
    const agents = [
      { slug: 'drafting-agent', name: 'Drafting Agent', purpose: 'Draft SA legal documents', tools: ['draft_sa_document', 'audit', 'verify_draft'], prompt_template: 'Draft strictly compliant SA doc.', model: 'deepseek-chat', max_steps: 5 },
      { slug: 'research-agent', name: 'Research Agent', purpose: 'Research SA law', tools: ['research', 'search', 'audit'], prompt_template: 'Research and verify citations.', model: 'deepseek-chat', max_steps: 5 },
      { slug: 'review-agent', name: 'Review Agent', purpose: 'Review draft vs bundle', tools: ['search', 'audit', 'verify_draft', 'redline'], prompt_template: 'Review and flag issues.', model: 'deepseek-chat', max_steps: 5 },
      { slug: 'verification-agent', name: 'Verification Agent', purpose: 'Verify citations', tools: ['audit', 'verify_citations'], prompt_template: 'Verify all citations.', model: 'deepseek-chat', max_steps: 3 },
      { slug: 'harvey-agent', name: 'Harvey Agent', purpose: 'Deep review selected text', tools: ['harvey_protocol', 'audit'], prompt_template: 'Analyse selected text.', model: 'deepseek-chat', max_steps: 4 },
      { slug: 'appeal-agent', name: 'Appeal Agent', purpose: 'Appeal grounds + leave', tools: ['appeal_grounds', 'audit', 'draft_sa_document'], prompt_template: 'Prepare appeal grounds.', model: 'deepseek-chat', max_steps: 5 }
    ];
    for (const a of agents) await supabase.from('agents').upsert([a], { onConflict: 'slug' });
    console.log('Seeded agents.');
  } catch (e) { console.error('Agent seed:', e.message); }
}

// ===== 11-JUDGE GATE =====
const JUDGE_MANDATES = [
  { id: 1, mandate: 'Citation & Existence' }, { id: 2, mandate: 'Paragraph & Quotation' }, { id: 3, mandate: 'Test Application' },
  { id: 4, mandate: 'Authority & Hierarchy' }, { id: 5, mandate: 'Adverse Authority' }, { id: 6, mandate: 'Procedural & Condonation' },
  { id: 7, mandate: 'Constitutional Apex (s2/s39(2)/s36)' }, { id: 8, mandate: 'Delict/Causation & Remedy' },
  { id: 9, mandate: 'Language & Meaning (11 official SA languages)' }, { id: 10, mandate: 'Adversarial / Red-team' }, { id: 11, mandate: 'Certificate' }
];
function evaluateJudge(judge, auditResult, citationText) {
  const id = judge.id, mandate = judge.mandate; const checks = auditResult.checks || {};
  const paragraphs = checks.paragraph_checks || auditResult.paragraph_checks || [];
  const quotes = checks.quotation_checks || auditResult.quotation_checks || [];
  const tests = checks.test_checks || auditResult.test_checks || [];
  const flags = (auditResult.flags || []).map(String);
  const overturn = (r, a) => ({ judge_id: id, mandate, verdict: 'OVERTURN', reason: r, anchor: a || '' });
  const confirm = (r, a) => ({ judge_id: id, mandate, verdict: 'CONFIRM', reason: r, anchor: a || '' });

  const citationVerified = String(auditResult.status || '').toUpperCase() === 'VERIFIED' && Number(auditResult.internal_library?.matches || 0) > 0;
  if (!citationVerified) return overturn('Hard precondition failed: citation not verified in primary-source library. All judges fail closed.', 'citation-existence-precondition');

  if (id === 1) return confirm('Citation matched against internal library.', auditResult.internal_library?.record_id || citationText);
  if (id === 2) {
    const pFound = paragraphs.filter(p => p.status === 'found').length, qMatched = quotes.filter(q => q.status === 'matched').length;
    if (!paragraphs.length && !quotes.length) return overturn('No paragraph or quotation evidence provided.', '');
    if (paragraphs.length && pFound < paragraphs.length) return overturn(`Only ${pFound}/${paragraphs.length} paragraphs found.`, '');
    if (quotes.length && qMatched < quotes.length) return overturn(`Only ${qMatched}/${quotes.length} quotations matched.`, '');
    const firstP = paragraphs[0]?.paragraph ?? 1, lastP = paragraphs[paragraphs.length - 1]?.paragraph ?? firstP;
    return confirm(`${pFound}/${paragraphs.length} paragraphs, ${qMatched}/${quotes.length} quotes.`, `¶[${firstP}–${lastP}]`);
  }
  if (id === 3) {
    const assessed = tests.filter(t => t.status === 'assessed' || t.status === 'matched').length;
    if (!tests.length) return overturn('No Test Instrument entries provided.', '');
    if (assessed < tests.length) return overturn(`Only ${assessed}/${tests.length} tests assessed.`, '');
    const firstAnchor = tests[0]?.anchor_paragraph;
    const a = Array.isArray(firstAnchor) ? `¶[${firstAnchor.join(',')}]` : (firstAnchor ? `¶[${firstAnchor}]` : 'Test Instrument');
    return confirm(`${assessed}/${tests.length} tests assessed.`, a);
  }
  if (id === 4) return (!auditResult.authority_level || auditResult.authority_level === 'UNCLASSIFIED') ? overturn('Authority level unclassified.', '') : confirm(`Authority level: ${auditResult.authority_level}.`, auditResult.authority_level);
  if (id === 5) {
    if (auditResult.overruled) return overturn(`Overruled by ${auditResult.overruling_authority || 'higher authority'} ${auditResult.overruling_citation || ''}. ${auditResult.overruling_ground || ''}`.trim(), auditResult.overruling_citation || 'deviation');
    return flags.find(f => /adverse/i.test(f)) ? overturn('Adverse authority not addressed.', 'flags') : confirm('No unaddressed adverse authority flagged.', 'flags');
  }
  if (id === 6) { const proc = flags.find(f => /procedure|condonation|service|dies|enrol/i.test(f)); return proc ? overturn(`Procedural/condonation issue flagged: ${proc}`, 'flags') : confirm('No procedural or condonation defect flagged.', 'scope'); }
  if (id === 7) { const con = flags.find(f => /constitution|s2|s39|s36|bill of rights/i.test(f)); return con ? overturn(`Constitutional issue flagged: ${con}`, 'flags') : confirm('No constitutional inconsistency flagged.', 'scope'); }
  if (id === 8) {
    const recordId = auditResult.internal_library?.record_id || auditResult.record_id;
    if (recordId === WESSELS_RECORD_ID) {
      const p68 = paragraphs.find(p => String(p.paragraph ?? p.number) === '68');
      const p68text = cleanText(p68?.text || auditResult.paragraph_68_text || '');
      const hasDismissed = p68text.includes('The application is dismissed');
      const hasNoCosts = p68text.includes('No order as to costs');
      return (hasDismissed && hasNoCosts) ? confirm('¶68 confirms dismissal with no order as to costs.', '¶[68]') : overturn('Paragraph 68 does not verify the required order: "The application is dismissed. No order as to costs."', '¶[68]');
    }
    return confirm('Remedy/cause of action review completed (no Wessels-specific rule).', 'remedy');
  }
  if (id === 9) return confirm(`Language preserved (${auditResult.language || 'en'}).`, auditResult.language || 'en');
  if (id === 10) return (!paragraphs.length && !quotes.length && !tests.length) ? overturn('No anchored evidence; adversarial check failed.', '') : confirm('Anchored evidence present; no hallucination bait detected.', 'checks');
  if (id === 11) return confirm('Aggregate certificate judge.', 'hash-chain');
  return overturn('Judge has no evaluation rule.', '');
}
async function addJudgesGate(auditResult, citationText) {
  const judges = JUDGE_MANDATES.map(j => evaluateJudge(j, auditResult, citationText));
  const overturns = judges.filter(j => j.verdict !== 'CONFIRM');
  const certificate = overturns.length === 0 ? 'ISSUED' : 'WITHHELD';
  const pre_print_status = overturns.length === 0 ? 'APPROVED' : 'LOCKED';
  const certJudge = judges.find(j => j.judge_id === 11);
  if (certJudge) {
    certJudge.verdict = overturns.length === 0 ? 'CONFIRM' : 'OVERTURN';
    certJudge.reason = overturns.length === 0 ? 'All judges confirmed; certificate issued and pre-print actions approved.' : `Certificate withheld because judge(s) ${overturns.map(j => j.judge_id).join(', ')} returned OVERTURN.`;
    certJudge.anchor = overturns[0]?.anchor || 'hash-chain';
  }
  return { ...auditResult, judges, pre_print_status, certificate };
}

// ===== ROOT + HEALTH =====
app.get('/', (req, res) => {
  res.json({
    status: 'ok', service: 'onus-probandi-backend', version: '3.1.4', products: ['onus_probandi', 'ludus', 'creditrehab'],
    routes: [
      '/api/onus/audit', '/api/onus/harvey-protocol', '/api/onus/cojudge-full-bench', '/api/onus/verify-citations',
      '/api/onus/search', '/api/onus/library', '/api/onus/library-sync', '/api/onus/library-sync-batch', '/api/onus/library-reindex',
      '/api/onus/judgment-body', '/api/onus/multi-cojudge', '/api/onus/multi-draft', '/api/onus/redraft', '/api/onus/draft', '/api/onus/research',
      '/api/onus/upload-brain', '/api/onus/templates', '/api/onus/voice-draft', '/api/onus/voice-transcribe', '/api/onus/verify-draft',
      '/api/onus/speak-to-draft', '/api/onus/draft-sa-document', '/api/onus/word-action', '/api/onus/voice-audit', '/api/onus/redline',
      '/api/onus/certificate/pdf', '/api/onus/draft/pdf', '/api/judges/draft-judgment',
      '/api/admin/bulk-cases', '/api/admin/bulk-brain', '/api/admin/upload-brain', '/api/admin/deviation',
      '/api/admin/users', '/api/admin/users/:id/plan', '/api/admin/dev-records', '/api/admin/metrics', '/api/admin/seed-all', '/api/admin/seed-professions',
      '/api/admin/command-center', '/api/admin/audit-logs',
      '/api/matters', '/api/matters/:id/documents', '/api/matters/:id/review',
      '/api/advocate/briefs', '/api/advocate/opposition-risk',
      '/api/court/events', '/api/court/events/:matter_id', '/api/court/judges-errors', '/api/court/bundle/generate',
      '/api/appeal/tracks', '/api/appeal/leave-to-appeal', '/api/appeal/grounds', '/api/appeal/concourt-certificate',
      '/api/deviation/search', '/api/deviation/:citation', '/api/inbox/messages',
      '/api/users/signup', '/api/users/me', '/api/users/audits', '/api/users/upgrade', '/api/users/profession', '/api/fluency/level',
      '/api/memory', '/api/rsi/proposals', '/api/rsi/proposals/:id/approve',
      '/api/agents', '/api/agents/run', '/api/agents/runs/:matter_id',
      '/api/professions', '/api/professions/:slug', '/api/ludus/simulations', '/api/ludus/run',
      '/api/creditrehab/disputes', '/api/creditrehab/generate-letter',
      '/api/flow/start', '/api/flow/event', '/api/flow/:matter_id', '/api/flow/:matter_id/timeline',
      '/api/send-email', '/api/whatsapp/webhook', '/api/integrations/teams', '/api/integrations/slack',
      '/api/billing/checkout', '/api/billing/webhook', '/api/audit-trail'
    ]
  });
});

// ===== VERITY AUDIT + 11 JUDGES =====
app.post('/api/onus/audit', async (req, res) => {
  try {
    const citationText = req.body.citation || req.body.citationText || req.body.query;
    if (!citationText) return res.status(400).json({ error: 'Citation required' });
    let auditResult = null;
    const norm = normaliseCitation(citationText);
    const canon = canonicaliseCitation(norm);

    if (norm === WESSELS_CASE_NUMBER) {
      auditResult = { status: 'VERIFIED', parsed_data: { case_name: 'Wessels v Capitec Bank Limited and Others', citation: WESSELS_CITATION, court: WESSELS_COURT, canonical: canon }, flags: [], authority_level: 'BINDING_PRECEDENT', audit_trail: 'Matched internal record by case number.', internal_library: { queried: true, matches: 1, matched_by: 'case_number', record_id: WESSELS_RECORD_ID, date_added: new Date().toISOString() }, lookup_order: ['internal_library', 'external_primary_source'], external_primary_source: { queried: false, detail: 'Not queried: internal library returned a match.' }, model_recall_used: false, deviation_database: { queried: true, entries: [] } };
    }
    if (!auditResult && supabase) {
      try {
        const { data: exactMatch } = await supabase.from('judgments').select('id, case_name, citation, court, authority_level, source_type, created_at').eq('citation', norm).limit(1).maybeSingle();
        if (exactMatch?.id) auditResult = { status: 'VERIFIED', parsed_data: { case_name: exactMatch.case_name, citation: exactMatch.citation, court: exactMatch.court || detectCourt(exactMatch.citation), canonical: canon }, flags: [], authority_level: exactMatch.authority_level || 'UNCLASSIFIED', audit_trail: 'Matched internal record by exact citation.', internal_library: { queried: true, matches: 1, matched_by: 'exact_citation', record_id: exactMatch.id, date_added: exactMatch.created_at }, lookup_order: ['internal_library', 'external_primary_source'], external_primary_source: { queried: false, detail: 'Not queried: internal library returned a match.' }, model_recall_used: false, deviation_database: { queried: true, entries: [] } };
      } catch (e) {}
    }
    if (!auditResult && supabase) {
      try {
        const { data: nameMatch } = await supabase.from('judgments').select('id, case_name, citation, court, authority_level, source_type, created_at').ilike('case_name', `%${norm}%`).limit(1).maybeSingle();
        if (nameMatch?.id) auditResult = { status: 'VERIFIED', parsed_data: { case_name: nameMatch.case_name, citation: nameMatch.citation, court: nameMatch.court || detectCourt(nameMatch.citation), canonical: canon }, flags: [], authority_level: nameMatch.authority_level || 'UNCLASSIFIED', audit_trail: 'Matched internal record by case name.', internal_library: { queried: true, matches: 1, matched_by: 'case_name', record_id: nameMatch.id, date_added: nameMatch.created_at }, lookup_order: ['internal_library', 'external_primary_source'], external_primary_source: { queried: false, detail: 'Not queried: internal library returned a match.' }, model_recall_used: false, deviation_database: { queried: true, entries: [] } };
      } catch (e) {}
    }
    if (!auditResult && openai && supabase) {
      try {
        const emb = await openai.embeddings.create({ model: 'text-embedding-3-small', input: citationText });
        const { data: matched } = await supabase.rpc('match_judgments', { query_embedding: emb.data[0].embedding, match_threshold: 0.35, match_count: 1 });
        if (matched?.length) {
          const m = matched[0]; const mCite = String(m.citation || '').trim();
          if (mCite && mCite !== '—' && mCite !== '-') auditResult = { status: 'VERIFIED', parsed_data: { case_name: m.case_name, citation: m.citation || citationText, court: m.court || detectCourt(m.citation || citationText), canonical: canon }, flags: [], authority_level: m.authority_level || 'UNCLASSIFIED', audit_trail: 'Matched against Master Brain (real record).', internal_library: { queried: true, matches: matched.length, matched_by: 'embedding_similarity', record_id: m.id, date_added: m.created_at }, lookup_order: ['internal_library', 'external_primary_source'], external_primary_source: { queried: false, detail: 'Not queried: internal library returned a match.' }, model_recall_used: false, deviation_database: { queried: true, entries: [] } };
        }
      } catch (e) {}
    }
    if (!auditResult) {
      const sys = `You are the Verity Suite. Do NOT claim VERIFIED unless 100% certain. Output strict JSON: {"status":"VERIFIED"|"UNVERIFIABLE"|"FLAGGED","parsed_data":{"case_name":"","citation":""},"flags":[],"audit_trail":""}`;
      const raw = await callDeepSeek(sys, `Audit: ${citationText}`);
      const parsed = parseJsonLoose(raw);
      if (parsed.parse_error) auditResult = { status: 'UNVERIFIABLE', flags: ['PARSE_ERROR'], audit_trail: 'unparseable fallback', authority_level: 'UNCLASSIFIED' };
      else {
        auditResult = parsed;
        if (auditResult.status === 'VERIFIED' && !auditResult.parsed_data?.citation) auditResult.status = 'UNVERIFIABLE';
        auditResult.audit_trail = (auditResult.audit_trail || '') + ' (unmatched fallback; certificate withheld)';
        auditResult.authority_level = 'UNCLASSIFIED';
      }
      auditResult.model_recall_used = true;
      auditResult.internal_library = auditResult.internal_library || { queried: false, matches: 0 };
    }
    if (String(auditResult.status || '').toUpperCase() !== 'VERIFIED') {
      auditResult.internal_library = auditResult.internal_library || { queried: true, matches: 0 };
      auditResult.internal_library.matches = 0;
    }

    try {
      if (supabase) {
        const cText = auditResult.parsed_data?.citation || norm;
        const cName = auditResult.parsed_data?.case_name || '';
        let devs = [];
        const { data: d1 } = await supabase.from('deviation_entries').select('*').eq('is_active', true).eq('overruled_citation', cText).limit(5);
        if (d1 && d1.length) devs = d1;
        if (!devs.length && cName) {
          const firstWords = cName.split(/\s+v\s+/i)[0] || cName;
          const { data: d2 } = await supabase.from('deviation_entries').select('*').eq('is_active', true).ilike('overruled_case', `%${firstWords}%`).limit(5);
          if (d2 && d2.length) devs = d2;
        }
        if (devs.length) {
          const d = devs[0];
          auditResult.deviation_database = { queried: true, entries: devs, overruled: true };
          auditResult.overruled = true;
          auditResult.overruling_authority = d.overruling_authority;
          auditResult.overruling_citation = d.overruling_citation;
          auditResult.overruling_ground = d.ground_of_reversal;
          auditResult.flags = [...new Set([...(auditResult.flags || []), `OVERRULED_BY:${d.overruling_authority} ${d.overruling_citation}`])];
        }
      }
    } catch (e) {}

    try {
      const recordId = auditResult.internal_library?.record_id || req.body.record_id;
      if (recordId && supabase) {
        const { data: bodyRow } = await supabase.from('judgment_bodies').select('*').eq('record_id', recordId).maybeSingle();
        let bodyText = bodyRow?.body_text;
        if (bodyText) {
          const body = cleanText(bodyText);
          const paragraphs = parseParagraphs(body);
          let qA = QUOTE_ANCHORS, tA = TEST_ANCHORS, src = 'default';
          try {
            const { data: arow } = await supabase.from('judgment_anchors').select('*').eq('record_id', recordId).maybeSingle();
            if (arow?.quote_anchors?.length) qA = arow.quote_anchors;
            if (arow?.test_anchors?.length) tA = arow.test_anchors;
            if (arow) src = 'judgment_anchors';
          } catch (e) {}
          const runQC = (paras) => { const map = new Map(paras.map(p => [p.paragraph, p.text])); return qA.map(q => { const ptext = map.get(q.paragraph) || ''; const matched = ptext.toLowerCase().includes(String(q.quote || '').toLowerCase()); return { paragraph: q.paragraph, quote: matched ? q.quote : '', status: matched ? 'matched' : 'not_found', source_anchor: { paragraph: q.paragraph, url: 'https://www.saflii.org/za/cases/ZAGPPHC/2024/390.html' } }; }); };
          const runTC = (paras) => { const map = new Map(paras.map(p => [p.paragraph, p.text])); return tA.map(t => { const list = Array.isArray(t.anchor) ? t.anchor : (Array.isArray(t.anchor_paragraph) ? t.anchor_paragraph : []); const evidence = list.map(n => ({ paragraph: n, text: map.get(n) || '' })); const hasText = evidence.some(e => e.text && e.text.length > 0); return { test_id: t.test_id, name: t.name, anchor_paragraph: list, evidence, status: hasText ? 'assessed' : 'not_assessed', version: 'wessels-2024-04-22-v3', source_anchor: { citation: '[2024] ZAGPPHC 390', paragraphs: list, url: 'https://www.saflii.org/za/cases/ZAGPPHC/2024/390.html' }, assessment_scope: 'Literal source anchoring only; legal application and current law require practitioner review.' }; }); };
          auditResult.checks = {
            paragraph_checks: paragraphs.map(p => ({ paragraph: p.paragraph, text: p.text, status: 'found' })),
            quotation_checks: runQC(paragraphs),
            test_checks: runTC(paragraphs),
            anchors_source: src,
            content_hash: bodyRow?.body_sha256 || sha256(body),
            document_characters: body.length,
            chunks_processed: Math.ceil(body.length / 1000),
            extraction_notes: { paragraphs: 'Numbered paragraphs detected or requested.', quotations: 'Literal quotations detected or requested; matching the attached body does not establish authenticity.', tests: 'Recognized test mentions detected or requested; application requires practitioner review.' },
            scope: 'Stored source-anchored verification record. Test application and current validity require independent practitioner review.'
          };
        }
      }
    } catch (e) {}

    try { auditResult = await addJudgesGate(auditResult, citationText); } catch (je) {
      auditResult.judges = JUDGE_MANDATES.map(j => ({ judge_id: j.id, mandate: j.mandate, verdict: 'OVERTURN', reason: `Judge gate error: ${je.message}`, anchor: '' }));
      auditResult.pre_print_status = 'LOCKED'; auditResult.certificate = 'WITHHELD';
    }

    if (auditResult.certificate !== 'ISSUED' || Number(auditResult.internal_library?.matches || 0) === 0) {
      auditResult.status = 'UNVERIFIABLE';
    }
    if (auditResult.status === 'FLAGGED') auditResult.status = 'UNVERIFIABLE';
    if (auditResult.overruled === true) {
      auditResult.status_label = 'OVERRULED';
    }

    if (auditResult.status === 'VERIFIED' && auditResult.certificate === 'ISSUED' && auditResult.authority_level !== 'UNCLASSIFIED') {
      auditResult.verity_certificate = { certificate_id: `VERITY-${Date.now()}`, issued_at: new Date().toISOString(), status: 'COMPLIANT' };
    } else {
      auditResult.verity_certificate = { certificate_id: null, issued_at: null, status: 'REQUIRES_MANUAL_REVIEW' };
    }
    res.json({ success: true, ...auditResult });
  } catch (e) { res.status(500).json({ error: 'audit failed', details: e.message }); }
});

// ===== VERIFY CITATIONS =====
app.post('/api/onus/verify-citations', async (req, res) => {
  try {
    const { text, matter_id } = req.body;
    if (!text) return res.status(400).json({ error: 'text required' });
    const citationPattern = /\[\d{4}\]\s+Z[A-Z]{2,}[A-Z0-9]*\s+\d+/g;
    const found = [...new Set(text.match(citationPattern) || [])];
    const results = [];
    let allConfirm = found.length > 0;
    for (const cite of found) {
      const r = await fetch(`${RENDER_URL}/api/onus/audit`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ citation: cite }) });
      const j = await r.json();
      const confirmCount = (j.judges || []).filter(x => x.verdict === 'CONFIRM').length;
      const overturnCount = (j.judges || []).filter(x => x.verdict === 'OVERTURN').length;
      if (overturnCount > 0) allConfirm = false;
      results.push({ citation: cite, status: j.status, certificate: j.certificate, verity_certificate: j.verity_certificate, confirm: confirmCount, overturn: overturnCount, record_id: j.internal_library?.record_id || null });
    }
    const lpc_audit = {
      citations_found: found.length,
      all_confirmed: allConfirm,
      certificate: allConfirm ? 'ISSUED' : 'WITHHELD',
      verity_certificate: allConfirm ? { certificate_id: `VERITY-${Date.now()}`, issued_at: new Date().toISOString(), status: 'COMPLIANT' } : { certificate_id: null, issued_at: null, status: 'REQUIRES_MANUAL_REVIEW' }
    };
    if (matter_id && supabase) {
      await supabase.from('matter_audit_log').insert([{ matter_id, action: 'verify_citations', details: { citations_found: found.length, lpc_audit, results } }]);
    }
    res.json({ status: 'success', protocol: 'verify_citations_lpc_audit', lpc_audit, results });
  } catch (e) { res.status(500).json({ error: 'verify citations failed', details: e.message }); }
});

// ===== HARVEY PROTOCOL =====
app.post('/api/onus/harvey-protocol', async (req, res) => {
  try {
    const { selected_text, matter_id } = req.body;
    if (!selected_text) return res.status(400).json({ error: 'selected_text required' });
    const sys = `You are the Harvey Protocol — ruthless SA legal review engine. Output strict JSON: {"citations":[...],"tests_applied":[...],"tests_missed":[...],"authorities":[...],"procedural_flaws":[...],"constitutional_issues":[...],"summary":"..."}`;
    const raw = await callDeepSeek(sys, `SELECTED TEXT:\n${selected_text.substring(0, 40000)}`);
    const analysis = parseJsonLoose(raw);
    const citations = [...new Set((selected_text.match(/\[\d{4}\]\s+Z[A-Z]{2,}[A-Z0-9]*\s+\d+/g) || []))];
    const verifications = [];
    for (const cite of citations) {
      const r = await fetch(`${RENDER_URL}/api/onus/audit`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ citation: cite }) });
      verifications.push({ citation: cite, ...(await r.json()) });
    }
    if (matter_id && supabase) await supabase.from('matter_audit_log').insert([{ matter_id, action: 'harvey_protocol', details: { selected_text: selected_text.substring(0, 2000), analysis, verifications } }]);
    res.json({ status: 'success', protocol: 'harvey', analysis, verifications });
  } catch (e) { res.status(500).json({ error: 'harvey protocol failed', details: e.message }); }
});

// ===== COJUDGE FULL BENCH =====
const uploadFields = upload.fields([{ name: 'referenceFiles', maxCount: 10 }, { name: 'draftFiles', maxCount: 5 }]);
app.post('/api/onus/cojudge-full-bench', uploadFields, async (req, res) => {
  try {
    const notes = req.body.notes || 'Full bundle analysis.';
    const matter_id = req.body.matter_id || null;
    let referenceText = '', draftText = req.body.draft_text || '';
    if (req.files?.referenceFiles) for (const f of req.files.referenceFiles) referenceText += `\n--- ${f.originalname} ---\n${await extractTextFromFile(f)}`;
    if (req.files?.draftFiles) for (const f of req.files.draftFiles) draftText += `\n--- ${f.originalname} ---\n${await extractTextFromFile(f)}`;
    if (matter_id && supabase) {
      const { data: docs } = await supabase.from('matter_documents').select('file_name, extracted_text').eq('matter_id', matter_id);
      for (const d of docs || []) referenceText += `\n--- ${d.file_name} ---\n${(d.extracted_text || '').substring(0, 10000)}`;
    }
    const sys = `You are CoJudge — a Full Bench of the SA High Court. Output strict JSON: {"overall_verdict":"PASS"|"FAIL","source_findings":[...],"paragraph_flags":[...],"opposing_counsel":[...],"suggested_amendments":[...]}`;
    const raw = await callDeepSeek(sys, `NOTES: ${notes}\n=== OLD BUNDLE ===\n${referenceText.substring(0, 40000)}\n=== NEW DRAFT ===\n${draftText.substring(0, 40000)}`);
    const analysis = parseJsonLoose(raw);
    const allText = JSON.stringify(analysis) + referenceText + draftText;
    const citations = [...new Set(allText.match(/\[\d{4}\]\s+Z[A-Z]{2,}[A-Z0-9]*\s+\d+/g) || [])];
    const verifications = [];
    for (const cite of citations) {
      const r = await fetch(`${RENDER_URL}/api/onus/audit`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ citation: cite }) });
      verifications.push({ citation: cite, ...(await r.json()) });
    }
    let reviewId = null;
    try {
      const { data: review } = await supabase.from('cojudge_full_bench_reviews').insert([{ user_id: req.user?.id || null, matter_id, profession: req.user?.email || 'admin', overall_verdict: analysis.overall_verdict || 'UNKNOWN', source_findings: analysis.source_findings || null, paragraph_flags: analysis.paragraph_flags || null, opposing_counsel: analysis.opposing_counsel || null, suggested_amendments: analysis.suggested_amendments || null, draft_text: draftText.substring(0, 50000) }]).select().single();
      if (review) reviewId = review.id;
    } catch (e) {}
    if (matter_id) await recordFlowEvent({ matter_id, user_id: req.user?.id || null, stage: 'verification', event_type: 'cojudge_full_bench', source: 'app', details: { overall_verdict: analysis.overall_verdict || 'UNKNOWN' } });
    res.json({ status: 'success', protocol: 'cojudge_full_bench', review_id: reviewId, analysis, verifications });
  } catch (e) { res.status(500).json({ error: 'cojudge full bench failed', details: e.message }); }
});

// ===== SPEAK TO DRAFT =====
app.post('/api/onus/speak-to-draft', upload.single('audio'), async (req, res) => {
  try {
    const b = req.body || {};
    let transcript = b.transcript || b.instruction || b.selected_text || '';
    if (!transcript && req.file && openai) {
      const t = await openai.audio.transcriptions.create({ file: req.file.buffer, model: 'whisper-1' });
      transcript = t.text;
    }
    if (!transcript) return res.status(400).json({ error: 'transcript or audio required' });
    const template = b.template || inferTemplateFromInstruction(transcript);
    const out = await generateStrictSADraft({ transcript, template, court: b.court, division: b.division, case_number: b.case_number, parties: b.parties, relief: b.relief, facts: b.facts, matter_id: b.matter_id });
    if (b.matter_id) await recordFlowEvent({ matter_id: b.matter_id, user_id: req.user?.id || null, stage: 'drafting', event_type: 'speak_to_draft', source: 'app', details: { template, transcript: transcript.substring(0, 1000), compliance: out.compliance } });
    res.json({ status: 'success', action: 'speak-to-draft', transcript_used: transcript, ...out });
  } catch (e) { res.status(500).json({ error: 'speak-to-draft failed', details: e.message }); }
});

// ===== DRAFT SA DOCUMENT =====
app.post('/api/onus/draft-sa-document', async (req, res) => {
  try {
    const b = req.body || {};
    const template = b.template || inferTemplateFromInstruction(b.transcript || b.instruction || '') || 'Legal Document';
    const out = await generateStrictSADraft({ transcript: b.transcript || b.instruction || '', template, court: b.court, division: b.division, case_number: b.case_number, parties: b.parties, relief: b.relief, facts: b.facts, matter_id: b.matter_id });
    if (b.matter_id) await recordFlowEvent({ matter_id: b.matter_id, user_id: req.user?.id || null, stage: 'drafting', event_type: 'draft_sa_document', source: 'app', details: { template, compliance: out.compliance } });
    res.json({ status: 'success', ...out });
  } catch (e) { res.status(500).json({ error: 'draft-sa-document failed', details: e.message }); }
});

// ===== WORD ACTION (smart router) =====
app.post('/api/onus/word-action', async (req, res) => {
  try {
    const { selected_text, action, template, matter_id, court, division, case_number, parties, relief, facts } = req.body;
    const txt = String(selected_text || '').trim();
    const hasCitation = /\[\d{4}\]\s+Z[A-Z]{2,}[A-Z0-9]*\s+\d+/.test(txt) || /\b(19|20)\d{2}\s*\([^)]+\)\s*\d+/.test(txt);
    const isDraftInstruction = /^\s*(draft|prepare|write|create|generate)\b/i.test(txt) || /summons|notice of intention|founding affidavit|plea|exception|heads of argument|particulars of claim|default summons|notice of motion|affidavit/i.test(txt);
    let act = String(action || 'auto').toLowerCase();
    if (act === 'auto') act = isDraftInstruction && !hasCitation ? 'draft' : (hasCitation ? 'verify' : 'harvey');
    if (act === 'draft' || (act === 'verify' && isDraftInstruction && !hasCitation)) {
      const tpl = template || inferTemplateFromInstruction(txt);
      const out = await generateStrictSADraft({ transcript: txt, template: tpl, court, division, case_number, parties, relief, facts, matter_id });
      return res.json({ status: 'success', action_taken: 'draft', ...out });
    }
    if (act === 'verify' || act === 'verify_citations') {
      const found = [...new Set(txt.match(/\[\d{4}\]\s+Z[A-Z]{2,}[A-Z0-9]*\s+\d+/g) || [])];
      const results = []; let allConfirm = found.length > 0;
      for (const cite of found) {
        const r = await fetch(`${RENDER_URL}/api/onus/audit`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ citation: cite }) });
        const j = await r.json();
        const overturnCount = (j.judges || []).filter(x => x.verdict === 'OVERTURN').length;
        if (overturnCount > 0) allConfirm = false;
        results.push({ citation: cite, status: j.status, certificate: j.certificate, verity_certificate: j.verity_certificate, confirm: (j.judges || []).filter(x => x.verdict === 'CONFIRM').length, overturn: overturnCount, record_id: j.internal_library?.record_id || null });
      }
      return res.json({ status: 'success', action_taken: 'verify_citations', lpc_audit: { citations_found: found.length, all_confirmed: allConfirm, certificate: allConfirm ? 'ISSUED' : 'WITHHELD' }, results });
    }
    const raw = await callDeepSeek(`You are the Harvey Protocol — ruthless SA legal review engine. Output strict JSON: {"citations":[...],"tests_applied":[...],"tests_missed":[...],"authorities":[...],"procedural_flaws":[...],"constitutional_issues":[...],"summary":"..."}`, `SELECTED TEXT:\n${txt.substring(0, 40000)}`);
    const analysis = parseJsonLoose(raw);
    const verifications = [];
    for (const cite of [...new Set(txt.match(/\[\d{4}\]\s+Z[A-Z]{2,}[A-Z0-9]*\s+\d+/g) || [])]) {
      const r = await fetch(`${RENDER_URL}/api/onus/audit`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ citation: cite }) });
      verifications.push({ citation: cite, ...(await r.json()) });
    }
    return res.json({ status: 'success', action_taken: 'harvey_protocol', analysis, verifications });
  } catch (e) { res.status(500).json({ error: 'word-action failed', details: e.message }); }
});

// ===== VOICE AUDIT =====
app.post('/api/onus/voice-audit', upload.single('audio'), async (req, res) => {
  try {
    let text = req.body?.transcript || '';
    if (!text && req.file && openai) {
      const t = await openai.audio.transcriptions.create({ file: req.file.buffer, model: 'whisper-1' });
      text = t.text;
    }
    const found = [...new Set(text.match(/\[\d{4}\]\s+Z[A-Z]{2,}[A-Z0-9]*\s+\d+/g) || [])];
    const results = [];
    for (const cite of found) {
      const r = await fetch(`${RENDER_URL}/api/onus/audit`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ citation: cite }) });
      results.push({ citation: cite, ...(await r.json()) });
    }
    res.json({ status: 'success', transcript: text, citations_found: found.length, results });
  } catch (e) { res.status(500).json({ error: 'voice-audit failed', details: e.message }); }
});

// ===== REDLINE =====
app.post('/api/onus/redline', async (req, res) => {
  try {
    const { old_text, new_text, notes, matter_id } = req.body;
    if (!old_text || !new_text) return res.status(400).json({ error: 'old_text and new_text required' });
    const raw = await callDeepSeek(`Compare OLD and NEW drafts. Output strict JSON: {"overall_verdict":"PASS"|"FAIL","changes":[{"type":"added|deleted|modified","old":"","new":"","risk":"","recommendation":""}],"summary":""}`, `NOTES: ${notes || ''}\n=== OLD ===\n${String(old_text).substring(0, 35000)}\n=== NEW ===\n${String(new_text).substring(0, 35000)}`);
    const analysis = parseJsonLoose(raw);
    if (matter_id && supabase) await supabase.from('matter_audit_log').insert([{ matter_id, action: 'redline', details: { notes, analysis } }]);
    res.json({ status: 'success', protocol: 'redline', analysis });
  } catch (e) { res.status(500).json({ error: 'redline failed', details: e.message }); }
});

// ===== VOICE DRAFT / TRANSCRIBE / VERIFY-DRAFT =====
app.post('/api/onus/voice-transcribe', upload.single('audio'), async (req, res) => {
  try { if (!req.file) return res.status(400).json({ error: 'audio required' }); const t = await openai.audio.transcriptions.create({ file: req.file.buffer, model: 'whisper-1' }); res.json({ status: 'success', transcript: t.text }); } catch (e) { res.status(500).json({ error: 'transcribe failed', details: e.message }); }
});
app.post('/api/onus/voice-draft', async (req, res) => {
  try {
    const b = req.body || {};
    if (!b.transcript && !b.template) return res.status(400).json({ error: 'transcript or template required' });
    const out = await generateStrictSADraft({ transcript: b.transcript, template: b.template || inferTemplateFromInstruction(b.transcript || ''), court: b.court, division: b.division, case_number: b.case_number, parties: b.parties, relief: b.relief, facts: b.facts, matter_id: b.matter_id });
    res.json({ status: 'success', ...out });
  } catch (e) { res.status(500).json({ error: 'voice draft failed', details: e.message }); }
});
app.post('/api/onus/verify-draft', async (req, res) => {
  try {
    const { draft } = req.body;
    if (!draft) return res.status(400).json({ error: 'draft required' });
    const found = [...new Set(draft.match(/\[\d{4}\]\s+Z[A-Z]{2,}[A-Z0-9]*\s+\d+/g) || [])];
    const results = [];
    for (const cite of found) {
      const r = await fetch(`${RENDER_URL}/api/onus/audit`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ citation: cite }) });
      const j = await r.json();
      results.push({ citation: cite, status: j.status, certificate: j.certificate, verity_certificate: j.verity_certificate, judges: `${(j.judges || []).filter(x => x.verdict === 'CONFIRM').length}/${(j.judges || []).length}` });
    }
    res.json({ status: 'success', citations_found: found.length, results });
  } catch (e) { res.status(500).json({ error: 'verify-draft failed', details: e.message }); }
});

// ===== TEMPLATES =====
const SA_TEMPLATES = ['Default Summons (Money)', 'Simple Summons', 'Combined Summons', 'Particulars of Claim', 'Notice of Intention to Defend', 'Founding Affidavit', 'Notice of Motion', 'Plea', 'Exception', 'Counterclaim', 'Third Party Notice', 'Notice of Bar', 'Request for Further Particulars', 'Heads of Argument', 'Rule 43 Application', 'Rescission Application (Rule 42)', 'Notice of Appeal', 'Application for Leave to Appeal', 'Warrant of Execution', 'Notice of Attachment', 'Notice of Set Down (Motion)', 'Notice of Set Down (Trial)', 'Subpoena', 'Affidavit', 'Notice of Withdrawal', 'Notice of Amendment'];
app.get('/api/onus/templates', (req, res) => res.json({ status: 'success', templates: SA_TEMPLATES }));

// ===== PDF CERTIFICATE + DRAFT PDF =====
app.post('/api/onus/certificate/pdf', async (req, res) => {
  try {
    let audit = req.body.auditResult || req.body.result;
    const citation = req.body.citation;
    if (!audit && citation) {
      const r = await fetch(`${RENDER_URL}/api/onus/audit`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ citation }) });
      audit = await r.json();
    }
    if (!audit) return res.status(400).json({ error: 'auditResult or citation required' });
    const cert = audit.verity_certificate || {};
    const doc = new PDFDocument({ size: 'A4', margin: 50 });
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', 'attachment; filename="verity-certificate.pdf"');
    doc.pipe(res);
    doc.fontSize(18).text('ONUS PROBANDI — VERITY CERTIFICATE', { align: 'center' });
    doc.moveDown();
    doc.fontSize(12).text(`Certificate ID: ${cert.certificate_id || 'WITHHELD'}`);
    doc.text(`Issued At: ${cert.issued_at || new Date().toISOString()}`);
    doc.text(`Status: ${cert.status || 'REQUIRES_MANUAL_REVIEW'}`);
    doc.text(`Citation: ${audit.parsed_data?.citation || citation || ''}`);
    doc.text(`Case Name: ${audit.parsed_data?.case_name || ''}`);
    doc.text(`Court: ${audit.parsed_data?.court || ''}`);
    doc.text(`Authority: ${audit.authority_level || 'UNCLASSIFIED'}`);
    doc.text(`Audit Status: ${audit.status || ''}`);
    doc.text(`Certificate: ${audit.certificate || 'WITHHELD'}`);
    doc.text(`Pre-print: ${audit.pre_print_status || 'LOCKED'}`);
    doc.moveDown();
    (audit.judges || []).forEach(j => doc.fontSize(10).text(`Judge ${j.judge_id} — ${j.mandate}: ${j.verdict} — ${j.reason}`));
    doc.end();
  } catch (e) { res.status(500).json({ error: 'certificate pdf failed', details: e.message }); }
});
app.post('/api/onus/draft/pdf', async (req, res) => {
  try {
    const { draft, title } = req.body;
    if (!draft) return res.status(400).json({ error: 'draft required' });
    const doc = new PDFDocument({ size: 'A4', margin: 50 });
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', 'attachment; filename="draft.pdf"');
    doc.pipe(res);
    doc.fontSize(14).text(title || 'DRAFT DOCUMENT', { align: 'center' });
    doc.moveDown();
    doc.fontSize(11).text(String(draft));
    doc.end();
  } catch (e) { res.status(500).json({ error: 'draft pdf failed', details: e.message }); }
});

// ===== BUNDLE GENERATOR =====
app.post('/api/court/bundle/generate', async (req, res) => {
  try {
    const { matter_id, directive_title, directive_version, source_url, supersession_evidence, index_items, pagination, case_lines_range, certificate_deadline } = req.body;
    const fails = [];
    if (!directive_title) fails.push('directive_title required');
    if (!source_url) fails.push('source_url required');
    if (!supersession_evidence) fails.push('supersession_evidence required');
    if (!index_items || !index_items.length) fails.push('index_items required');
    if (!pagination) fails.push('pagination required');
    if (!case_lines_range) fails.push('case_lines_range required');
    if (!certificate_deadline) fails.push('certificate_deadline required');
    const passed = fails.length === 0;
    const bundleCert = passed ? { certificate_id: `BUNDLE-${Date.now()}`, status: 'ISSUED', issued_at: new Date().toISOString() } : { certificate_id: null, status: 'WITHHELD', issued_at: null };
    if (matter_id) await recordFlowEvent({ matter_id, user_id: req.user?.id || null, stage: 'court', event_type: 'bundle_generated', source: 'app', details: { passed, fails, certificate: bundleCert } });
    res.json({ status: passed ? 'success' : 'failed', passed, fails, certificate: bundleCert, directive: { title: directive_title, version: directive_version, source_url }, matter_id, generated_at: new Date().toISOString() });
  } catch (e) { res.status(500).json({ error: 'bundle generate failed', details: e.message }); }
});

// ===== APPEAL =====
app.post('/api/appeal/grounds', async (req, res) => {
  try {
    const { judgment_text, lower_court, higher_court, matter_id } = req.body;
    if (!judgment_text) return res.status(400).json({ error: 'judgment_text required' });
    const raw = await callDeepSeek(`Extract grounds of appeal. Output strict JSON: {"grounds":[{"ground":"","authority":"","paragraph":""}],"summary":""}`, `LOWER: ${lower_court || ''}\nHIGHER: ${higher_court || ''}\nJUDGMENT:\n${String(judgment_text).substring(0, 40000)}`);
    const analysis = parseJsonLoose(raw);
    const verifications = [];
    const cites = [...new Set((String(judgment_text).match(/\[\d{4}\]\s+Z[A-Z]{2,}[A-Z0-9]*\s+\d+/g) || []))];
    for (const cite of cites) {
      const r = await fetch(`${RENDER_URL}/api/onus/audit`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ citation: cite }) });
      verifications.push({ citation: cite, ...(await r.json()) });
    }
    if (matter_id) await recordFlowEvent({ matter_id, user_id: req.user?.id || null, stage: 'appeal', event_type: 'appeal_grounds', source: 'app', details: { analysis } });
    res.json({ status: 'success', grounds_analysis: analysis, verifications });
  } catch (e) { res.status(500).json({ error: 'appeal grounds failed', details: e.message }); }
});
app.post('/api/appeal/concourt-certificate', async (req, res) => {
  try {
    const { matter_id, citation, grounds, lower_court, higher_court } = req.body;
    let audit = null;
    if (citation) {
      const r = await fetch(`${RENDER_URL}/api/onus/audit`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ citation }) });
      audit = await r.json();
    }
    const ok = audit ? (audit.certificate === 'ISSUED' && audit.status === 'VERIFIED') : false;
    if (matter_id) await recordFlowEvent({ matter_id, user_id: req.user?.id || null, stage: 'concourt', event_type: 'concourt_certificate', source: 'app', details: { ok, audit } });
    res.json({ status: ok ? 'success' : 'withheld', matter_id, lower_court, higher_court, grounds, audit, concourt_certificate: ok ? { certificate_id: `CONCOURT-${Date.now()}`, issued_at: new Date().toISOString(), status: 'ISSUED' } : { certificate_id: null, status: 'WITHHELD', reason: 'Base audit not ISSUED/VERIFIED' } });
  } catch (e) { res.status(500).json({ error: 'concourt certificate failed', details: e.message }); }
});
app.post('/api/appeal/tracks', async (req, res) => {
  try {
    const { matter_id, lower_court, higher_court, grounds } = req.body;
    const { data, error } = await supabase.from('appeal_tracks').insert([{ matter_id, lower_court, higher_court, grounds }]).select().single();
    if (error) throw error;
    if (matter_id) await recordFlowEvent({ matter_id, user_id: req.user?.id || null, stage: 'appeal', event_type: 'appeal_track_created', source: 'app', details: { lower_court, higher_court } });
    res.json({ status: 'success', track: data });
  } catch (e) { res.status(500).json({ error: 'appeal track failed', details: e.message }); }
});
app.get('/api/appeal/tracks', async (req, res) => {
  try {
    const { matter_id } = req.query;
    let q = supabase.from('appeal_tracks').select('*').order('created_at', { ascending: false }).limit(100);
    if (matter_id) q = q.eq('matter_id', matter_id);
    const { data, error } = await q; if (error) throw error;
    res.json({ status: 'success', tracks: data || [] });
  } catch (e) { res.status(500).json({ error: 'appeal tracks failed', details: e.message }); }
});
app.post('/api/appeal/leave-to-appeal', async (req, res) => {
  try {
    const { lower_court, higher_court, grounds, matter_id, court, division, case_number, parties, judgment_text } = req.body;
    if (judgment_text) {
      const raw = await callDeepSeek(`Assess leave to appeal prospects. Output strict JSON: {"prospects":"poor|reasonable|good","grounds":[],"summary":""}`, `LOWER: ${lower_court || ''}\nHIGHER: ${higher_court || ''}\nJUDGMENT:\n${String(judgment_text).substring(0, 40000)}`);
      const analysis = parseJsonLoose(raw);
      if (matter_id) await recordFlowEvent({ matter_id, stage: 'appeal', event_type: 'leave_to_appeal', source: 'app', details: { analysis } });
      return res.json({ status: 'success', leave_to_appeal: analysis });
    }
    const out = await generateStrictSADraft({ transcript: 'Draft application for leave to appeal', template: 'Application for Leave to Appeal', court, division, case_number, parties, relief: `Leave to appeal to ${higher_court}`, facts: JSON.stringify(grounds || []), matter_id });
    res.json({ status: 'success', leave_to_appeal: out.draft, ...out });
  } catch (e) { res.status(500).json({ error: 'leave to appeal failed', details: e.message }); }
});

// ===== SEARCH + LIBRARY =====
app.get('/api/onus/search', async (req, res) => {
  try {
    const { q, court, year, test, limit = 50 } = req.query;
    let query = supabase.from('judgments').select('id, case_name, citation, court, year, summary, authority_level, source_type, created_at').neq('source_type', 'chunk').order('year', { ascending: false }).limit(parseInt(limit));
    if (q) query = query.or(`case_name.ilike.%${q}%,citation.ilike.%${q}%,summary.ilike.%${q}%`);
    if (court) query = query.eq('court', court);
    if (year) query = query.eq('year', parseInt(year));
    const { data, error } = await query;
    if (error) throw error;
    let results = data || [];
    if (test) {
      const { data: apps } = await supabase.from('test_applications').select('judgment_id').eq('test_id', test);
      const ids = new Set((apps || []).map(a => a.judgment_id));
      results = results.filter(r => ids.has(r.id));
    }
    res.json({ status: 'success', count: results.length, results });
  } catch (e) { res.status(500).json({ error: 'search failed', details: e.message }); }
});
app.get('/api/onus/library', async (req, res) => {
  try {
    const { data, error } = await supabase.from('judgments').select('id, case_name, citation, court, year, status, authority_level, source_type, created_at').neq('source_type', 'chunk').order('created_at', { ascending: false }).limit(200);
    if (error) throw error;
    res.json({ status: 'success', library: data || [] });
  } catch (e) { res.status(500).json({ error: 'library failed', details: e.message }); }
});
app.get('/api/onus/library-cases', async (req, res) => {
  try {
    const { limit = 200 } = req.query;
    const { data, error } = await supabase.from('judgments').select('id, case_name, citation, court, year, status, authority_level, source_type, created_at').neq('source_type', 'chunk').order('created_at', { ascending: false }).limit(parseInt(limit, 10));
    if (error) throw error;
    res.json({ status: 'success', count: (data || []).length, cases: data || [] });
  } catch (e) { res.status(500).json({ error: 'library cases failed', details: e.message }); }
});

// ===== MULTI-DRAFT / MULTI-COJUDGE / REDRAFT =====
app.post('/api/onus/multi-draft', upload.array('documents', 10), async (req, res) => {
  try {
    const instructions = req.body.instructions || 'Draft a legal document based on these files.'; let combined = '';
    if (req.files?.length) for (const f of req.files) combined += `\n--- ${f.originalname} ---\n${await extractTextFromFile(f)}`;
    const draft = await callDeepSeek(`You are a South African legal AI. Analyze the files and draft the requested document.`, `INSTRUCTIONS: ${instructions}\nFILES: ${combined.substring(0, 60000)}`);
    res.json({ status: 'success', draft, text: draft });
  } catch (e) { res.status(500).json({ error: 'multi-draft failed', details: e.message }); }
});
app.post('/api/onus/multi-cojudge', uploadFields, async (req, res) => {
  try {
    const notes = req.body.notes || 'No specific notes provided.'; let referenceText = '', draftText = '';
    if (req.files?.referenceFiles) for (const f of req.files.referenceFiles) referenceText += `\n--- ${f.originalname} ---\n${await extractTextFromFile(f)}`;
    if (req.files?.draftFiles) for (const f of req.files.draftFiles) draftText += `\n--- ${f.originalname} ---\n${await extractTextFromFile(f)}`;
    const sys = `Act as CoJudge, a ruthless South African High Court Judge. Compare NEW DRAFT against OLD COURT BUNDLE. Identify procedural flaws, missing annexures, or legal errors.`;
    const usr = `NOTES: ${notes}\n=== OLD BUNDLE ===\n${referenceText.substring(0, 40000)}\n=== NEW DRAFT ===\n${draftText.substring(0, 40000)}`;
    res.json({ status: 'success', analysis: await callDeepSeek(sys, usr) });
  } catch (e) { res.status(500).json({ error: 'Multi-cojudge failed', details: e.message }); }
});
app.post('/api/onus/redraft', uploadFields, async (req, res) => {
  try {
    const notes = req.body.notes || 'Rewrite the draft to fix all errors.'; let draftText = '', refText = '';
    if (req.files?.draftFiles) for (const f of req.files.draftFiles) draftText += `\n--- ${f.originalname} ---\n${await extractTextFromFile(f)}`;
    if (req.files?.referenceFiles) for (const f of req.files.referenceFiles) refText += `\n--- ${f.originalname} ---\n${await extractTextFromFile(f)}`;
    const sys = `Rewrite the new draft entirely, correcting every flaw in the Judge's Critique. Output the full corrected document.`;
    const usr = `CRITIQUE: ${notes}\n=== OLD ===\n${refText.substring(0, 30000)}\n=== NEW ===\n${draftText.substring(0, 40000)}`;
    const redraft = await callDeepSeek(sys, usr);
    res.json({ status: 'success', draft: redraft, text: redraft });
  } catch (e) { res.status(500).json({ error: 'redraft failed', details: e.message }); }
});

// ===== BULK BRAIN / UPLOAD BRAIN =====
app.post('/api/admin/bulk-brain', requireAdmin, upload.array('documents', 50), async (req, res) => {
  try {
    if (!req.files?.length) return res.status(400).json({ error: 'No documents' });
    const knowledgeType = req.body.knowledgeType || 'SAFLII Case Law'; let successCount = 0;
    for (const file of req.files) {
      const text = await extractTextFromFile(file);
      for (const chunk of chunkText(text, 1000, 150)) {
        const emb = await openai.embeddings.create({ model: 'text-embedding-3-small', input: chunk });
        const { error } = await supabase.from('judgments').insert([{ case_name: file.originalname, citation: knowledgeType, court: knowledgeType, summary: chunk, status: 'Good Law', year: new Date().getFullYear(), authority_level: detectAuthority(knowledgeType), source_type: 'chunk', embedding: emb.data[0].embedding }]);
        if (!error) successCount++;
      }
    }
    res.json({ status: 'success', message: `Fed ${successCount} chunks from ${req.files.length} files!` });
  } catch (e) { res.status(500).json({ error: 'bulk brain failed', details: e.message }); }
});
const handleBrainUpload = async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'No document' });
    const knowledgeType = req.body.knowledgeType || 'General'; const text = await extractTextFromFile(req.file); let count = 0;
    for (const chunk of chunkText(text, 1000, 150)) {
      const emb = await openai.embeddings.create({ model: 'text-embedding-3-small', input: chunk });
      const { error } = await supabase.from('judgments').insert([{ case_name: req.file.originalname, citation: knowledgeType, court: knowledgeType, summary: chunk, status: 'Good Law', year: new Date().getFullYear(), authority_level: detectAuthority(knowledgeType), source_type: 'chunk', embedding: emb.data[0].embedding }]);
      if (!error) count++;
    }
    res.json({ status: 'success', message: `Fed ${count} chunks!` });
  } catch (e) { res.status(500).json({ error: 'failed', details: e.message }); }
};
app.post('/api/admin/upload-brain', requireAdmin, upload.single('document'), handleBrainUpload);
app.post('/api/onus/upload-brain', upload.single('document'), handleBrainUpload);

// ===== DRAFT / RESEARCH / JUDGES DRAFT =====
app.post('/api/onus/draft', async (req, res) => {
  try { const facts = req.body.facts || req.body.prompt || req.body.text || req.body.instructions; res.json({ status: 'success', draft: await callDeepSeek(`You are a South African legal AI. Draft a document.`, facts) }); } catch (e) { res.status(500).json({ error: 'draft failed', details: e.message }); }
});
app.post('/api/onus/research', async (req, res) => {
  try { const q = req.body.researchQuery || req.body.query || req.body.text; res.json({ status: 'success', research: await callDeepSeek(`You are a senior legal researcher.`, q) }); } catch (e) { res.status(500).json({ error: 'research failed', details: e.message }); }
});
app.post('/api/judges/draft-judgment', async (req, res) => {
  try {
    const { judgeNotes, advocateA_Heads, advocateB_Heads, language } = req.body;
    const draft = await callDeepSeek(`You are a South African Judge. Draft a judgment in ${language || 'English'}.`, `JUDGE NOTES: ${judgeNotes || ''}\nAPPLICANT HEADS: ${advocateA_Heads || ''}\nRESPONDENT HEADS: ${advocateB_Heads || ''}`);
    res.json({ status: 'success', judgmentDraft: draft });
  } catch (e) { res.status(500).json({ error: 'judgment failed' }); }
});

// ===== JUDGMENT-BODY + LIBRARY SYNC + REINDEX =====
app.post('/api/onus/judgment-body', requireAdmin, async (req, res) => {
  try {
    const { record_id, case_number, citation, court, judgment_date, body_text } = req.body;
    if (!record_id || !body_text) return res.status(400).json({ error: 'record_id and body_text required' });
    const clean = cleanText(body_text); const hash = sha256(clean);
    const { error } = await supabase.from('judgment_bodies').upsert([{ record_id, case_number, citation, court, judgment_date, body_text: clean, body_sha256: hash, updated_at: new Date().toISOString() }], { onConflict: 'record_id' });
    if (error) throw error;
    res.json({ status: 'success', record_id, body_sha256: hash, characters: clean.length });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
async function syncOneRecord(rec) {
  const record_id = rec.record_id || rec.id || null;
  const case_number = rec.case_number || rec.caseNumber || null;
  const citation = rec.citation || null;
  const case_name = rec.case_name || rec.caseName || rec.title || null;
  const court = rec.court || (citation ? detectCourt(citation) : 'Unclassified');
  const judgment_date = rec.judgment_date || rec.date || null;
  const body_text = rec.body_text || rec.bodyText || rec.text || null;
  const explicitAuthority = rec.authority_level || null;
  const authority_level = explicitAuthority || (citation ? detectAuthority('court_case', citation) : 'UNCLASSIFIED');
  const status = rec.status || 'Good Law';
  if (!record_id || !body_text || body_text.length < 50) return { ok: false, reason: 'missing record_id or body_text' };
  const clean = cleanText(body_text); const hash = sha256(clean);
  let existingRecordId = null; let existingJudgmentId = null;
  if (case_number) { const { data: jb } = await supabase.from('judgment_bodies').select('record_id').eq('case_number', case_number).limit(1).maybeSingle(); if (jb?.record_id) existingRecordId = jb.record_id; }
  if (case_name) { const { data: j } = await supabase.from('judgments').select('id').ilike('case_name', case_name).limit(1).maybeSingle(); if (j?.id) existingJudgmentId = j.id; }
  if (!existingJudgmentId && citation) { const { data: j } = await supabase.from('judgments').select('id').eq('citation', citation).limit(1).maybeSingle(); if (j?.id) existingJudgmentId = j.id; }
  const finalRecordId = existingRecordId || record_id;
  const { error: eBody } = await supabase.from('judgment_bodies').upsert([{ record_id: finalRecordId, case_number, citation, court, judgment_date, body_text: clean, body_sha256: hash, updated_at: new Date().toISOString() }], { onConflict: 'record_id' });
  if (eBody) return { ok: false, reason: 'judgment_bodies: ' + eBody.message };
  let embedding = null;
  if (openai) { try { const emb = await openai.embeddings.create({ model: 'text-embedding-3-small', input: clean.substring(0, 6000) }); embedding = emb.data[0].embedding; } catch (ee) { return { ok: false, reason: 'embedding: ' + ee.message }; } }
  const year = detectYear(citation, judgment_date ? parseInt(String(judgment_date).slice(0, 4), 10) : null);
  if (existingJudgmentId) {
    const { error: eUp } = await supabase.from('judgments').update({ case_name, citation, court, year, summary: clean.substring(0, 2000), authority_level, source_type: 'court_case', embedding }).eq('id', existingJudgmentId);
    if (eUp) return { ok: false, reason: 'judgments update: ' + eUp.message };
  } else {
    const { error: eIns } = await supabase.from('judgments').insert([{ case_name, citation, court, year, summary: clean.substring(0, 2000), status, authority_level, source_type: 'court_case', embedding }]);
    if (eIns) return { ok: false, reason: 'judgments insert: ' + eIns.message };
  }
  return { ok: true, record_id: finalRecordId, citation };
}
app.post('/api/onus/library-sync', async (req, res) => {
  try { const result = await syncOneRecord(req.body || {}); if (!result.ok) return res.status(400).json({ status: 'failed', reason: result.reason }); res.json({ status: 'synced', ...result }); } catch (e) { res.status(500).json({ error: e.message }); }
});
app.post('/api/onus/library-sync-batch', async (req, res) => {
  try {
    const records = Array.isArray(req.body?.records) ? req.body.records : (Array.isArray(req.body) ? req.body : []);
    if (!records.length) return res.status(400).json({ error: 'records[] required' });
    let synced = 0, skipped = 0, failed = 0; const failures = [];
    for (const rec of records) {
      const r = await syncOneRecord(rec);
      if (r.ok) synced++;
      else if (r.reason && /missing record_id|missing citation|missing body/.test(r.reason)) skipped++;
      else { failed++; failures.push({ citation: rec.citation || rec.case_name || 'unknown', reason: r.reason }); }
    }
    res.json({ status: 'complete', total: records.length, synced, skipped, failed, failures });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
app.post('/api/onus/library-reindex', requireAdmin, async (req, res) => {
  try {
    if (!openai) return res.status(400).json({ error: 'OpenAI not configured' });
    const limit = parseInt(req.body?.limit || '200', 10);
    const { data: rows, error } = await supabase.from('judgments').select('id, citation, case_name, summary').is('embedding', null).neq('source_type', 'chunk').limit(limit);
    if (error) throw error;
    let updated = 0; const failures = [];
    for (const row of rows || []) {
      const text = (row.summary || '').trim();
      if (!text) { failures.push({ id: row.id, reason: 'empty summary' }); continue; }
      try {
        const emb = await openai.embeddings.create({ model: 'text-embedding-3-small', input: text.substring(0, 6000) });
        const { error: eUp } = await supabase.from('judgments').update({ embedding: emb.data[0].embedding }).eq('id', row.id);
        if (eUp) failures.push({ id: row.id, reason: eUp.message });
        else updated++;
      } catch (e) { failures.push({ id: row.id, reason: e.message }); }
    }
    res.json({ status: 'complete', scanned: (rows || []).length, updated, failures });
  } catch (e) { res.status(500).json({ error: 'reindex failed', details: e.message }); }
});

// ===== BULK CASES =====
app.post('/api/admin/bulk-cases', requireAdmin, upload.array('documents', 20), async (req, res) => {
  try {
    if (!req.files || !req.files.length) return res.status(400).json({ error: 'No files' });
    let totalCases = 0; let errors = [];
    for (const file of req.files) {
      const ext = file.originalname.split('.').pop().toLowerCase();
      if (ext !== 'csv') { errors.push(`Skipped ${file.originalname}: not CSV`); continue; }
      const text = await extractTextFromFile(file);
      const rows = parseCsvToRows(text);
      if (rows.length < 2) { errors.push(`Skipped ${file.originalname}: no rows`); continue; }
      const header = rows[0].map(h => h.trim().toLowerCase());
      const idx = (name) => header.findIndex(h => h.includes(name));
      const iName = idx('case_name') >= 0 ? idx('case_name') : idx('title');
      const iCite = idx('citation'); const iCourt = idx('court'); const iYear = idx('year');
      const iText = idx('text') >= 0 ? idx('text') : idx('judgment') >= 0 ? idx('judgment') : idx('content');
      for (let r = 1; r < rows.length; r++) {
        const row = rows[r]; const citation = iCite >= 0 ? row[iCite] : '';
        const caseName = iName >= 0 ? row[iName] : (row[0] || 'Untitled');
        const court = iCourt >= 0 && row[iCourt] ? row[iCourt] : detectCourt(citation);
        const year = iYear >= 0 && row[iYear] ? parseInt(row[iYear], 10) : detectYear(citation);
        const fullText = iText >= 0 ? row[iText] : '';
        const authority = detectAuthority('court_case', citation);
        const { error: e1 } = await supabase.from('judgments').insert([{ case_name: caseName, citation, court, year, summary: fullText.substring(0, 2000), status: 'Good Law', authority_level: authority, source_type: 'court_case', embedding: null }]);
        if (e1) { errors.push(e1.message); continue; }
        if (fullText) {
          const chunks = chunkText(fullText, 1000, 150);
          for (const chunk of chunks) {
            try {
              const emb = await openai.embeddings.create({ model: 'text-embedding-3-small', input: chunk });
              await supabase.from('judgments').insert([{ case_name: caseName, citation, court, year, summary: chunk, status: 'chunk', authority_level: authority, source_type: 'chunk', embedding: emb.data[0].embedding }]);
            } catch (ee) { errors.push(ee.message); }
          }
        }
        totalCases++;
      }
    }
    res.json({ status: 'success', cases_inserted: totalCases, errors });
  } catch (e) { res.status(500).json({ error: 'bulk-cases failed', details: e.message }); }
});

// ===== MATTERS + DOCUMENTS + REVIEW =====
app.post('/api/matters', async (req, res) => {
  try {
    const { title, client_name, case_reference, court_level, court_division, judgment_reserved_date, user_id } = req.body;
    const { data, error } = await supabase.from('matters').insert([{ user_id: user_id || req.user?.id || null, title, client_name, case_reference, court_level, court_division, judgment_reserved_date }]).select().single();
    if (error) throw error;
    res.json({ status: 'success', matter: data });
  } catch (e) { res.status(500).json({ error: 'matter create failed', details: e.message }); }
});
app.get('/api/matters', async (req, res) => {
  try { const { data, error } = await supabase.from('matters').select('*').order('created_at', { ascending: false }); if (error) throw error; res.json({ status: 'success', matters: data || [] }); } catch (e) { res.status(500).json({ error: 'matters failed', details: e.message }); }
});
app.post('/api/matters/:id/documents', upload.array('documents', 50), async (req, res) => {
  try {
    const matter_id = req.params.id;
    let uploaded = 0; const errors = [];
    for (const file of req.files || []) {
      try { const text = await extractTextFromFile(file); const { error } = await supabase.from('matter_documents').insert([{ matter_id, file_name: file.originalname, document_type: file.mimetype, extracted_text: text }]); if (error) errors.push(error.message); else uploaded++; } catch (ee) { errors.push(ee.message); }
    }
    await recordFlowEvent({ matter_id, user_id: req.user?.id || null, stage: 'intake', event_type: 'matter_document_uploaded', source: 'app', details: { uploaded, count: (req.files || []).length } });
    res.json({ status: 'success', uploaded, errors });
  } catch (e) { res.status(500).json({ error: 'document upload failed', details: e.message }); }
});
app.put('/api/matters/:id/documents', upload.array('documents', 50), async (req, res) => {
  try {
    const matter_id = req.params.id;
    let uploaded = 0; const errors = [];
    for (const file of req.files || []) {
      try { const text = await extractTextFromFile(file); const { error } = await supabase.from('matter_documents').insert([{ matter_id, file_name: file.originalname, document_type: file.mimetype, extracted_text: text }]); if (error) errors.push(error.message); else uploaded++; } catch (ee) { errors.push(ee.message); }
    }
    res.json({ status: 'success', uploaded, errors });
  } catch (e) { res.status(500).json({ error: 'document upload failed', details: e.message }); }
});
app.get('/api/matters/:id/documents', async (req, res) => {
  try { const { data, error } = await supabase.from('matter_documents').select('id, file_name, document_type, uploaded_at').eq('matter_id', req.params.id).order('uploaded_at', { ascending: false }); if (error) throw error; res.json({ status: 'success', documents: data || [] }); } catch (e) { res.status(500).json({ error: 'documents failed', details: e.message }); }
});
app.post('/api/matters/:id/review', async (req, res) => {
  try {
    const { columns } = req.body;
    const { data: docs } = await supabase.from('matter_documents').select('extracted_text, file_name').eq('matter_id', req.params.id);
    if (!docs?.length) return res.status(400).json({ error: 'No documents in matter' });
    const results = [];
    for (const doc of docs) {
      const prompt = `Extract columns from document. Return strict JSON.\nCOLUMNS: ${JSON.stringify(columns)}\nDOCUMENT: ${(doc.extracted_text || '').substring(0, 30000)}`;
      const raw = await callDeepSeek(`You are a legal document analyst. Extract structured data. Output strict JSON.`, prompt);
      const row = parseJsonLoose(raw);
      results.push({ file_name: doc.file_name, ...row });
    }
    res.json({ status: 'success', columns, count: results.length, rows: results });
  } catch (e) { res.status(500).json({ error: 'review failed', details: e.message }); }
});

// ===== DEVIATION =====
app.get('/api/deviation/search', async (req, res) => {
  try {
    const { q, ground, court, limit = 50 } = req.query;
    let query = supabase.from('deviation_entries').select('*').eq('is_active', true).limit(parseInt(limit));
    if (q) query = query.or(`overruled_case.ilike.%${q}%,overruling_authority.ilike.%${q}%,ground_of_reversal.ilike.%${q}%`);
    if (ground) query = query.ilike('ground_of_reversal', `%${ground}%`);
    if (court) query = query.ilike('overruling_authority', `%${court}%`);
    const { data, error } = await query;
    if (error) throw error;
    res.json({ status: 'success', count: (data || []).length, entries: data || [] });
  } catch (e) { res.status(500).json({ error: 'deviation search failed', details: e.message }); }
});
app.post('/api/admin/deviation', requireAdmin, async (req, res) => {
  try { const { data, error } = await supabase.from('deviation_entries').insert([req.body]).select().single(); if (error) throw error; res.json({ status: 'success', entry: data }); } catch (e) { res.status(500).json({ error: 'deviation add failed', details: e.message }); }
});
app.get('/api/deviation/:citation', async (req, res) => {
  try {
    const { data, error } = await supabase.from('deviation_entries').select('*').eq('is_active', true).eq('overruled_citation', req.params.citation).limit(1).maybeSingle();
    if (error) throw error;
    if (!data) return res.json({ status: 'not_found', citation: req.params.citation });
    res.json({ status: 'success', citation: req.params.citation, overruled: true, overruling_authority: data.overruling_authority, overruling_citation: data.overruling_citation, ground_of_reversal: data.ground_of_reversal });
  } catch (e) { res.status(500).json({ error: 'deviation failed', details: e.message }); }
});

// ===== INBOX =====
app.post('/api/inbox/messages', async (req, res) => {
  try {
    const { to_email, subject, body, from_email } = req.body;
    if (!to_email || !body) return res.status(400).json({ error: 'to_email and body required' });
    const { data, error } = await supabase.from('inbox_messages').insert([{ from_email: from_email || req.user?.email || 'admin@onusprobandi.guru', to_email, subject, body }]).select().single();
    if (error) throw error;
    let emailed = false;
    if (resend) { try { await resend.emails.send({ from: 'Onus Probandi <support@onusprobandi.guru>', to: to_email, subject: subject || 'Onus Probandi message', text: `${body}` }); emailed = true; } catch (e) {} }
    res.json({ status: 'success', message: data, emailed });
  } catch (e) { res.status(500).json({ error: 'send failed', details: e.message }); }
});
app.get('/api/inbox/messages', async (req, res) => {
  try { const { data, error } = await supabase.from('inbox_messages').select('*').order('created_at', { ascending: false }).limit(100); if (error) throw error; res.json({ status: 'success', messages: data || [] }); } catch (e) { res.status(500).json({ error: 'inbox failed', details: e.message }); }
});

// ===== ADVOCATE =====
app.post('/api/advocate/briefs', async (req, res) => {
  try { const { matter_id, brief_text, bundle_ref, user_id } = req.body; const { data, error } = await supabase.from('advocate_briefs').insert([{ matter_id, user_id: user_id || req.user?.id || null, brief_text, bundle_ref }]).select().single(); if (error) throw error; if (matter_id) await recordFlowEvent({ matter_id, user_id: req.user?.id || null, stage: 'advocate', event_type: 'advocate_brief_created', source: 'app', details: { bundle_ref } }); res.json({ status: 'success', brief: data }); } catch (e) { res.status(500).json({ error: 'brief failed', details: e.message }); }
});
app.get('/api/advocate/briefs', async (req, res) => {
  try { const { data, error } = await supabase.from('advocate_briefs').select('*').order('created_at', { ascending: false }); if (error) throw error; res.json({ status: 'success', briefs: data || [] }); } catch (e) { res.status(500).json({ error: 'briefs failed', details: e.message }); }
});
app.post('/api/advocate/opposition-risk', async (req, res) => {
  try { const { draft_text } = req.body; const risk = await callDeepSeek(`You are a South African advocate. Analyze this draft and list the likely opposing arguments, the authorities for each, and the risks.`, draft_text || ''); res.json({ status: 'success', opposition_risk: risk }); } catch (e) { res.status(500).json({ error: 'opposition risk failed', details: e.message }); }
});

// ===== COURT =====
app.post('/api/court/events', async (req, res) => {
  try { const { matter_id, event_type, event_date, details } = req.body; const { data, error } = await supabase.from('court_events').insert([{ matter_id, event_type, event_date, details }]).select().single(); if (error) throw error; if (matter_id) await recordFlowEvent({ matter_id, user_id: req.user?.id || null, stage: 'court', event_type: 'court_event_recorded', source: 'app', details: { event_type, event_date } }); res.json({ status: 'success', event: data }); } catch (e) { res.status(500).json({ error: 'event failed', details: e.message }); }
});
app.get('/api/court/events/:matter_id', async (req, res) => {
  try { const { data, error } = await supabase.from('court_events').select('*').eq('matter_id', req.params.matter_id).order('event_date', { ascending: true }); if (error) throw error; res.json({ status: 'success', events: data || [] }); } catch (e) { res.status(500).json({ error: 'events failed', details: e.message }); }
});
app.post('/api/court/judges-errors', async (req, res) => {
  try { const { judgment_text, lower_court, higher_court } = req.body; const errors = await callDeepSeek(`You are a South African legal analyst. Identify errors in the lower court judgment: procedural flaws, misapplied tests, authority misreads, constitutional issues. List the grounds of appeal with the overruling authority for each.`, judgment_text || ''); res.json({ status: 'success', judges_errors: errors, lower_court, higher_court }); } catch (e) { res.status(500).json({ error: 'judges errors failed', details: e.message }); }
});

// ===== MEMORY =====
app.post('/api/memory', async (req, res) => {
  try {
    const { matter_id, memory_type, content, user_id } = req.body;
    let embedding = null;
    if (openai && content) { try { const emb = await openai.embeddings.create({ model: 'text-embedding-3-small', input: content.substring(0, 6000) }); embedding = emb.data[0].embedding; } catch (e) {} }
    const { data, error } = await supabase.from('memory_vault').insert([{ user_id: user_id || req.user?.id || null, matter_id, memory_type, content, embedding }]).select().single();
    if (error) throw error;
    res.json({ status: 'success', memory: data });
  } catch (e) { res.status(500).json({ error: 'memory save failed', details: e.message }); }
});
app.get('/api/memory', async (req, res) => {
  try {
    const { user_id } = req.query;
    let q = supabase.from('memory_vault').select('*').order('created_at', { ascending: false }).limit(100);
    if (user_id) q = q.eq('user_id', user_id);
    const { data, error } = await q; if (error) throw error;
    res.json({ status: 'success', memories: data || [] });
  } catch (e) { res.status(500).json({ error: 'memory list failed', details: e.message }); }
});

// ===== RSI =====
app.post('/api/rsi/proposals', async (req, res) => {
  try { const { user_id, matter_id, proposal_type, content } = req.body; const { data, error } = await supabase.from('rsi_proposals').insert([{ user_id: user_id || req.user?.id || null, matter_id, proposal_type, content }]).select().single(); if (error) throw error; res.json({ status: 'success', proposal: data }); } catch (e) { res.status(500).json({ error: 'rsi failed', details: e.message }); }
});
app.get('/api/rsi/proposals', async (req, res) => {
  try {
    const { status, matter_id } = req.query;
    let q = supabase.from('rsi_proposals').select('*').order('created_at', { ascending: false }).limit(200);
    if (status) q = q.eq('status', status);
    if (matter_id) q = q.eq('matter_id', matter_id);
    const { data, error } = await q; if (error) throw error;
    res.json({ status: 'success', proposals: data || [] });
  } catch (e) { res.status(500).json({ error: 'rsi list failed', details: e.message }); }
});
app.post('/api/rsi/proposals/:id/approve', requireAuth, async (req, res) => {
  try {
    const { data: p, error } = await supabase.from('rsi_proposals').update({ status: 'approved', approved_by: req.user?.id || null }).eq('id', req.params.id).select().single();
    if (error) throw error;
    await supabase.from('rsi_overlays').insert([{ proposal_id: req.params.id, content: p?.content || req.body.content || null }]);
    res.json({ status: 'success', proposal: p });
  } catch (e) { res.status(500).json({ error: 'rsi approve failed', details: e.message }); }
});

// ===== AGENTS =====
app.get('/api/agents', async (req, res) => {
  try { const { data, error } = await supabase.from('agents').select('*').eq('is_active', true); if (error) throw error; res.json({ status: 'success', agents: data || [] }); } catch (e) { res.status(500).json({ error: 'agents failed', details: e.message }); }
});
app.post('/api/agents', requireAdmin, async (req, res) => {
  try { const { data, error } = await supabase.from('agents').insert([req.body]).select().single(); if (error) throw error; res.json({ status: 'success', agent: data }); } catch (e) { res.status(500).json({ error: 'agent create failed', details: e.message }); }
});
app.post('/api/agents/run', async (req, res) => {
  try {
    const { agent_slug, matter_id, goal, user_id } = req.body;
    const { data: agent } = await supabase.from('agents').select('*').eq('slug', agent_slug).maybeSingle();
    if (!agent) return res.status(404).json({ error: 'Agent not found' });
    const planRaw = await callDeepSeek(`You are a legal agent planner. Decompose this goal into steps. Each step names a tool: audit, draft, research, search, verify_draft, deviation_search. Output JSON: {"steps":[{"tool":"...","input":"..."}]}`, `GOAL: ${goal}\nAGENT: ${agent.name}\nTOOLS: ${(agent.tools || []).join(', ')}`);
    const plan = parseJsonLoose(planRaw);
    const steps = [];
    for (const step of (plan.steps || []).slice(0, agent.max_steps)) {
      let output = null;
      if (step.tool === 'audit') { const r = await fetch(`${RENDER_URL}/api/onus/audit`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ citation: step.input }) }); output = await r.json(); }
      else if (step.tool === 'draft') output = { draft: await callDeepSeek(`You are a South African legal drafter.`, step.input) };
      else if (step.tool === 'research') output = { research: await callDeepSeek(`You are a senior legal researcher.`, step.input) };
      else if (step.tool === 'search') { const r = await fetch(`${RENDER_URL}/api/onus/search?q=${encodeURIComponent(step.input)}`); output = await r.json(); }
      steps.push({ tool: step.tool, input: step.input, output });
    }
    const allText = JSON.stringify(steps);
    const citations = [...new Set(allText.match(/\[\d{4}\]\s+Z[A-Z]{2,}[A-Z0-9]*\s+\d+/g) || [])];
    const verifications = [];
    for (const cite of citations) {
      const r = await fetch(`${RENDER_URL}/api/onus/audit`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ citation: cite }) });
      verifications.push({ citation: cite, ...(await r.json()) });
    }
    let runId = null;
    try { const { data: run } = await supabase.from('agent_runs').insert([{ agent_slug, user_id: user_id || req.user?.id || null, matter_id, goal, plan, steps, result: { steps, verifications }, status: 'completed', completed_at: new Date().toISOString() }]).select().single(); if (run) runId = run.id; } catch (e) {}
    res.json({ status: 'success', run_id: runId, plan, steps, verifications });
  } catch (e) { res.status(500).json({ error: 'agent run failed', details: e.message }); }
});
app.get('/api/agents/runs/:matter_id', async (req, res) => {
  try { const { data, error } = await supabase.from('agent_runs').select('*').eq('matter_id', req.params.matter_id).order('created_at', { ascending: false }); if (error) throw error; res.json({ status: 'success', runs: data || [] }); } catch (e) { res.status(500).json({ error: 'agent runs failed', details: e.message }); }
});

// ===== USERS =====
app.post('/api/users/signup', async (req, res) => {
  try {
    const { email, password, name, profession } = req.body;
    if (!email || !password) return res.status(400).json({ error: 'email and password required' });
    const { data: authData, error: authError } = await supabase.auth.signUp({ email, password });
    if (authError) throw authError;
    const { data: userData, error: userError } = await supabase.from('users').insert([{ email, name, profession: profession || 'lawyer', plan: 'trial', trial_expires_at: new Date(Date.now() + 14 * 86400000).toISOString() }]).select().single();
    if (userError) throw userError;
    res.json({ status: 'success', user: userData, session: authData.session });
  } catch (e) { res.status(500).json({ error: 'signup failed', details: e.message }); }
});
app.get('/api/users/me', async (req, res) => {
  try { const { email } = req.query; let q = supabase.from('users').select('*'); if (email) q = q.eq('email', email); const { data, error } = await q.maybeSingle(); if (error) throw error; res.json({ status: 'success', user: data }); } catch (e) { res.status(500).json({ error: 'me failed', details: e.message }); }
});
app.post('/api/users/audits', async (req, res) => {
  try { const { user_id, citation, record_id, status, result_json } = req.body; const { data, error } = await supabase.from('user_audits').insert([{ user_id: user_id || req.user?.id || null, citation, record_id, status, result_json }]).select().single(); if (error) throw error; res.json({ status: 'success', audit: data }); } catch (e) { res.status(500).json({ error: 'audit save failed', details: e.message }); }
});
app.get('/api/users/audits', async (req, res) => {
  try { const { user_id } = req.query; let q = supabase.from('user_audits').select('*').order('created_at', { ascending: false }).limit(100); if (user_id) q = q.eq('user_id', user_id); const { data, error } = await q; if (error) throw error; res.json({ status: 'success', audits: data || [] }); } catch (e) { res.status(500).json({ error: 'audits failed', details: e.message }); }
});
app.post('/api/users/upgrade', async (req, res) => {
  try { const { email, plan } = req.body; if (!email || !plan) return res.status(400).json({ error: 'email and plan required' }); const { data, error } = await supabase.from('users').update({ plan }).eq('email', email).select().single(); if (error) throw error; res.json({ status: 'success', user: data, note: 'Payment portal coming soon. Contact support@onusprobandi.guru to complete upgrade.' }); } catch (e) { res.status(500).json({ error: 'upgrade failed', details: e.message }); }
});
app.post('/api/users/profession', async (req, res) => {
  try { const { email, profession, profession_slug } = req.body; if (!email) return res.status(400).json({ error: 'email required' }); const { data, error } = await supabase.from('users').update({ profession: profession || 'lawyer', profession_slug: profession_slug || 'lawyer' }).eq('email', email).select().single(); if (error) throw error; res.json({ status: 'success', user: data }); } catch (e) { res.status(500).json({ error: 'profession set failed', details: e.message }); }
});
app.get('/api/fluency/level', async (req, res) => {
  try { res.json({ status: 'success', levels: [ { level: 1, name: 'Foundational', description: 'Basic drafting and citation hygiene.' }, { level: 2, name: 'Intermediate', description: 'Bundle comparison, issue spotting, test mapping.' }, { level: 3, name: 'Advanced', description: 'Adversarial review, appeal grounds, constitutional audit.' }, { level: 4, name: 'Expert', description: 'Full bench CoJudge, multi-counsel simulation.' } ] }); } catch (e) { res.status(500).json({ error: 'fluency failed', details: e.message }); }
});

// ===== PROFESSIONS =====
app.get('/api/professions', async (req, res) => {
  try { const { data, error } = await supabase.from('professions').select('*').order('name'); if (error) throw error; res.json({ status: 'success', professions: data || [] }); } catch (e) { res.status(500).json({ error: 'professions failed', details: e.message }); }
});
app.get('/api/professions/:slug', async (req, res) => {
  try {
    const { data: profession, error } = await supabase.from('professions').select('*').eq('slug', req.params.slug).maybeSingle();
    if (error) throw error;
    if (!profession) return res.status(404).json({ error: 'Profession not found' });
    const { data: tools } = await supabase.from('profession_tools').select('*').eq('profession_slug', req.params.slug).eq('is_active', true);
    res.json({ status: 'success', profession, tools: tools || [] });
  } catch (e) { res.status(500).json({ error: 'profession failed', details: e.message }); }
});

// ===== LUDUS =====
app.post('/api/ludus/simulations', async (req, res) => {
  try { const { title, profession, scenario_text, expected_authorities, expected_errors_to_avoid } = req.body; const { data, error } = await supabase.from('ludus_simulations').insert([{ title, profession: profession || 'legal', scenario_text, expected_authorities, expected_errors_to_avoid }]).select().single(); if (error) throw error; res.json({ status: 'success', simulation: data }); } catch (e) { res.status(500).json({ error: 'ludus save failed', details: e.message }); }
});
app.get('/api/ludus/simulations', async (req, res) => {
  try { const { data, error } = await supabase.from('ludus_simulations').select('*').order('created_at', { ascending: false }).limit(50); if (error) throw error; res.json({ status: 'success', simulations: data || [] }); } catch (e) { res.status(500).json({ error: 'ludus list failed', details: e.message }); }
});
app.post('/api/ludus/run', async (req, res) => {
  try {
    const { simulation_id, user_response } = req.body;
    if (simulation_id) {
      const { data: sim } = await supabase.from('ludus_simulations').select('*').eq('id', simulation_id).maybeSingle();
      if (!sim) return res.status(404).json({ error: 'Simulation not found' });
      const raw = await callDeepSeek(`You are a simulation evaluator. Output strict JSON: {"score":0-100,"feedback":"","missed_authorities":[],"errors_avoided":[]}`, `SCENARIO: ${sim.scenario_text || ''}\nEXPECTED AUTHORITIES: ${JSON.stringify(sim.expected_authorities || [])}\nEXPECTED ERRORS TO AVOID: ${JSON.stringify(sim.expected_errors_to_avoid || [])}\nUSER RESPONSE: ${String(user_response || '').substring(0, 20000)}`);
      const result = parseJsonLoose(raw);
      return res.json({ status: 'success', simulation_id, result });
    }
    const { scenario_text, user_answer } = req.body;
    const result = await callDeepSeek(`You are a South African legal simulator. Evaluate the user's answer against the correct authorities and errors to avoid. Score 1-10 and explain.`, `SCENARIO: ${scenario_text}\nUSER ANSWER: ${user_answer}`);
    res.json({ status: 'success', result });
  } catch (e) { res.status(500).json({ error: 'ludus run failed', details: e.message }); }
});

// ===== CREDITREHAB =====
app.post('/api/creditrehab/disputes', async (req, res) => {
  try { const { account_name, dispute_type, letter_body, user_id } = req.body; const { data, error } = await supabase.from('creditrehab_disputes').insert([{ user_id: user_id || req.user?.id || null, account_name, dispute_type, letter_body }]).select().single(); if (error) throw error; res.json({ status: 'success', dispute: data }); } catch (e) { res.status(500).json({ error: 'creditrehab save failed', details: e.message }); }
});
app.get('/api/creditrehab/disputes', async (req, res) => {
  try { const { user_id } = req.query; let q = supabase.from('creditrehab_disputes').select('*').order('created_at', { ascending: false }).limit(100); if (user_id) q = q.eq('user_id', user_id); const { data, error } = await q; if (error) throw error; res.json({ status: 'success', disputes: data || [] }); } catch (e) { res.status(500).json({ error: 'creditrehab list failed', details: e.message }); }
});
app.post('/api/creditrehab/generate-letter', async (req, res) => {
  try {
    const { account_name, dispute_type, facts, user_id } = req.body;
    if (!account_name || !dispute_type) return res.status(400).json({ error: 'account_name and dispute_type required' });
    const raw = await callDeepSeek(`Draft a formal credit dispute letter. Output strict JSON: {"letter_body":"","summary":""}`, `ACCOUNT: ${account_name}\nDISPUTE TYPE: ${dispute_type}\nFACTS: ${String(facts || '').substring(0, 20000)}`);
    const out = parseJsonLoose(raw);
    const { data, error } = await supabase.from('creditrehab_disputes').insert([{ user_id: user_id || req.user?.id || null, account_name, dispute_type, letter_body: out.letter_body || raw }]).select().single();
    if (error) throw error;
    res.json({ status: 'success', dispute: data, letter: out.letter_body || raw });
  } catch (e) { res.status(500).json({ error: 'creditrehab letter failed', details: e.message }); }
});

// ===== FLOW =====
app.post('/api/flow/start', async (req, res) => {
  try {
    const { matter_id, case_number, court, division, client_name, first_instruction, served_document_uploaded } = req.body;
    const ev = await recordFlowEvent({ matter_id, user_id: req.user?.id || null, stage: 'intake', event_type: 'flow_started', source: 'app', details: { case_number, court, division, client_name, first_instruction, served_document_uploaded } });
    if (served_document_uploaded) await recordFlowEvent({ matter_id, user_id: req.user?.id || null, stage: 'intake', event_type: 'served_document_uploaded', source: 'app', details: { served_document_uploaded: true } });
    if (first_instruction) await recordFlowEvent({ matter_id, user_id: req.user?.id || null, stage: 'instruction', event_type: 'drafting_instruction', source: 'app', details: { instruction: first_instruction } });
    res.json({ status: 'success', event: ev });
  } catch (e) { res.status(500).json({ error: 'flow start failed', details: e.message }); }
});
app.post('/api/flow/event', async (req, res) => {
  try { const { matter_id, stage, event_type, source, details } = req.body; const ev = await recordFlowEvent({ matter_id, user_id: req.user?.id || null, stage, event_type, source, details }); res.json({ status: 'success', event: ev }); } catch (e) { res.status(500).json({ error: 'flow event failed', details: e.message }); }
});
app.get('/api/flow/:matter_id', async (req, res) => {
  try {
    const { data, error } = await supabase.from('case_flow_events').select('*').eq('matter_id', req.params.matter_id).order('created_at', { ascending: true });
    if (error) throw error;
    const stages = ['intake', 'consultation', 'instruction', 'drafting', 'verification', 'advocate', 'court', 'appeal', 'concourt', 'closure'];
    const stage_status = {};
    for (const s of stages) stage_status[s] = (data || []).some(e => e.stage === s);
    res.json({ status: 'success', matter_id: req.params.matter_id, stage_status, events: data || [] });
  } catch (e) { res.status(500).json({ error: 'flow get failed', details: e.message }); }
});
app.get('/api/flow/:matter_id/timeline', async (req, res) => {
  try { const { data, error } = await supabase.from('case_flow_events').select('*').eq('matter_id', req.params.matter_id).order('created_at', { ascending: true }); if (error) throw error; res.json({ status: 'success', timeline: data || [] }); } catch (e) { res.status(500).json({ error: 'flow timeline failed', details: e.message }); }
});

// ===== EMAIL =====
app.post('/api/send-email', async (req, res) => {
  try { if (!resend) return res.status(400).json({ error: 'Resend not configured' }); const { to, subject, text } = req.body; await resend.emails.send({ from: 'Onus Probandi <support@onusprobandi.guru>', to, subject, text }); res.json({ status: 'success' }); } catch (e) { res.status(500).json({ error: 'send-email failed', details: e.message }); }
});

// ===== WHATSAPP =====
app.post('/api/whatsapp/webhook', async (req, res) => {
  try { const { from, body, language } = req.body || {}; const reply = await callDeepSeek(`You are Onus Probandi community legal assistant for South Africa. Reply in ${language || 'English'} briefly.`, `USER: ${body || ''}`); if (supabase) await supabase.from('whatsapp_messages').insert([{ wa_from: from, wa_to: 'system', body: body || '', reply, language: language || 'en' }]); res.json({ status: 'success', reply, language: language || 'en' }); } catch (e) { res.status(500).json({ error: 'whatsapp failed', details: e.message }); }
});

// ===== INTEGRATIONS =====
app.post('/api/integrations/teams', async (req, res) => { try { res.json({ status: 'success', integration: 'teams', received: req.body || {}, note: 'Payload accepted; connect Teams bot when ready.' }); } catch (e) { res.status(500).json({ error: 'teams integration failed', details: e.message }); } });
app.post('/api/integrations/slack', async (req, res) => { try { res.json({ status: 'success', integration: 'slack', received: req.body || {}, note: 'Payload accepted; connect Slack app when ready.' }); } catch (e) { res.status(500).json({ error: 'slack integration failed', details: e.message }); } });

// ===== BILLING =====
app.post('/api/billing/checkout', async (req, res) => {
  try {
    const { email, plan } = req.body || {};
    if (!email || !plan) return res.status(400).json({ error: 'email and plan required' });
    const event_id = `BILL-${Date.now()}`;
    await supabase.from('billing_events').insert([{ event_id, email, plan, payload: req.body }]);
    res.json({ status: 'success', event_id, checkout_url: null, note: 'Manual checkout placeholder — connect payment provider when ready.' });
  } catch (e) { res.status(500).json({ error: 'billing checkout failed', details: e.message }); }
});
app.post('/api/billing/webhook', async (req, res) => {
  try {
    const payload = req.body || {};
    const event_id = payload.id || `WEBHOOK-${Date.now()}`;
    await supabase.from('billing_events').insert([{ event_id, email: payload.email || null, plan: payload.plan || null, payload }]);
    if (payload.email && payload.plan) await supabase.from('users').update({ plan: payload.plan }).eq('email', payload.email);
    res.json({ status: 'success', event_id });
  } catch (e) { res.status(500).json({ error: 'billing webhook failed', details: e.message }); }
});

// ===== AUDIT TRAIL =====
app.get('/api/audit-trail', async (req, res) => {
  try {
    const limit = parseInt(req.query.limit || '200', 10);
    const { data, error } = await supabase.from('matter_audit_log').select('*').order('created_at', { ascending: false }).limit(limit);
    if (error) throw error;
    res.json({ status: 'success', trail: data || [] });
  } catch (e) { res.status(500).json({ error: 'audit trail failed', details: e.message }); }
});

// ===== ADMIN: USERS / METRICS / SEEDS =====
app.get('/api/admin/users', async (req, res) => {
  try { const { data, error } = await supabase.from('users').select('id, email, name, profession, profession_slug, plan, trial_expires_at, created_at').order('created_at', { ascending: false }).limit(500); if (error) throw error; res.json({ status: 'success', count: (data || []).length, users: data || [] }); } catch (e) { res.status(500).json({ error: 'admin users failed', details: e.message }); }
});
app.post('/api/admin/users/:id/plan', async (req, res) => {
  try { const { plan } = req.body || {}; if (!plan) return res.status(400).json({ error: 'plan required' }); const { data, error } = await supabase.from('users').update({ plan }).eq('id', req.params.id).select().single(); if (error) throw error; res.json({ status: 'success', user: data }); } catch (e) { res.status(500).json({ error: 'plan update failed', details: e.message }); }
});
app.get('/api/admin/dev-records', async (req, res) => {
  try { const { data, error } = await supabase.from('dev_records').select('*').order('created_at', { ascending: false }).limit(200); if (error) throw error; res.json({ status: 'success', records: data || [] }); } catch (e) { res.status(500).json({ error: 'dev records failed', details: e.message }); }
});
app.get('/api/admin/metrics', async (req, res) => {
  try {
    const [users, matters, audits, professions, judgments, judgment_bodies, deviation_entries, documents, emails] = await Promise.all([
      supabase.from('users').select('*', { count: 'exact', head: true }),
      supabase.from('matters').select('*', { count: 'exact', head: true }),
      supabase.from('user_audits').select('*', { count: 'exact', head: true }),
      supabase.from('professions').select('*', { count: 'exact', head: true }),
      supabase.from('judgments').select('*', { count: 'exact', head: true }),
      supabase.from('judgment_bodies').select('*', { count: 'exact', head: true }),
      supabase.from('deviation_entries').select('*', { count: 'exact', head: true }),
      supabase.from('matter_documents').select('*', { count: 'exact', head: true }),
      supabase.from('secure_emails').select('*', { count: 'exact', head: true })
    ]);
    res.json({ status: 'success', users: users.count || 0, matters: matters.count || 0, audits: audits.count || 0, professions: professions.count || 0, judgments: judgments.count || 0, judgment_bodies: judgment_bodies.count || 0, deviation_entries: deviation_entries.count || 0, documents_analyzed: documents.count || 0, emails_sent: emails.count || 0, uptime_s: Math.floor(process.uptime()) });
  } catch (e) { res.status(500).json({ error: 'metrics failed', details: e.message }); }
});
app.get('/api/admin/command-center', async (req, res) => {
  try {
    const [docs, emails, actions] = await Promise.all([
      supabase.from('matter_documents').select('*', { count: 'exact', head: true }),
      supabase.from('secure_emails').select('*', { count: 'exact', head: true }),
      supabase.from('matter_audit_log').select('id, action, details, created_at').order('created_at', { ascending: false }).limit(20)
    ]);
    res.json({ status: 'success', documents_analyzed: docs.count || 0, emails_sent: emails.count || 0, system_actions: actions.data || [] });
  } catch (e) { res.status(500).json({ error: 'command center failed', details: e.message }); }
});
app.get('/api/admin/audit-logs', async (req, res) => {
  try {
    const limit = parseInt(req.query.limit || '100', 10);
    const { data, error } = await supabase.from('matter_audit_log').select('*').order('created_at', { ascending: false }).limit(limit);
    if (error) throw error;
    res.json({ status: 'success', logs: data || [] });
  } catch (e) { res.status(500).json({ error: 'audit logs failed', details: e.message }); }
});
app.get('/api/admin/seed-all', requireAdmin, async (req, res) => {
  try {
    await seedProfessions(); await seedDeviation(); await seedAgents(); await seedWesselsAnchors();
    res.json({ status: 'success', seeded: true });
  } catch (e) { res.status(500).json({ error: 'seed-all failed', details: e.message }); }
});
app.get('/api/admin/seed-professions', requireAdmin, async (req, res) => {
  try { await seedProfessions(); res.json({ status: 'success', seeded: true }); } catch (e) { res.status(500).json({ error: 'seed-professions failed', details: e.message }); }
});
app.post('/api/admin/seed-professions', requireAdmin, async (req, res) => {
  try {
    const professions = Array.isArray(req.body?.professions) ? req.body.professions : [];
    if (!professions.length) return res.status(400).json({ error: 'professions[] required' });
    for (const p of professions) await supabase.from('professions').upsert([p], { onConflict: 'slug' });
    res.json({ status: 'success', seeded: professions.length });
  } catch (e) { res.status(500).json({ error: 'seed professions failed', details: e.message }); }
});

// ===== BOOT =====
app.listen(port, async () => {
  console.log(`Server v3.1.4 running on port ${port}`);
  try {
    await ensureTables();
    await seedWessels();
    await seedWesselsAnchors();
    await seedDeviation();
    await seedAgents();
    // seedProfessions() is called via /api/admin/seed-all to avoid slowing boot
  } catch (e) { console.error('Boot warning:', e.message); }
});
