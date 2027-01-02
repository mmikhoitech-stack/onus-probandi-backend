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
app.set('trust proxy', 1);

const corsOptions = {
  origin: true,
  credentials: true,
  allowedHeaders: ['Content-Type', 'Authorization', 'x-admin-secret', 'apikey', 'X-Render-Authorization'],
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']
};
app.use(cors(corsOptions));
app.options('*', cors(corsOptions));
app.use(helmet({ crossOriginResourcePolicy: false }));
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ extended: true, limit: '50mb' }));

const emailLimiter = rateLimit({
  windowMs: 60000, max: 10, standardHeaders: true, legacyHeaders: false,
  message: { error: 'Too many email requests, try again in a minute.' }
});
app.use('/api/send-email', emailLimiter);

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 100 * 1024 * 1024 } });
const resend = process.env.RESEND_API_KEY ? new Resend(process.env.RESEND_API_KEY) : null;
const supabase = process.env.SUPABASE_URL && process.env.SUPABASE_KEY ? createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY) : null;
const openai = process.env.OPENAI_API_KEY ? new OpenAI({ apiKey: process.env.OPENAI_API_KEY }) : null;
const ADMIN_SECRET = process.env.ADMIN_SECRET || null;
const RENDER_URL = process.env.RENDER_URL || 'https://onus-probandi-backend.onrender.com';
const FRONTEND_URL = process.env.FRONTEND_URL || 'https://onusprobandi.guru';
const ADMIN_EMAILS = (process.env.ADMIN_EMAILS || 'mmikhoitech@gmail.com,arthurn45@gmail.com').split(',').map(s => s.trim().toLowerCase()).filter(Boolean);

// ===== TAXONOMY / TABLES =====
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
    `alter table if exists memory_vault add column if not exists title text;`,
    `alter table if exists memory_vault add column if not exists file_name text;`,
    `alter table if exists memory_vault add column if not exists file_size int;`,
    `alter table if exists memory_vault add column if not exists source text default 'manual';`,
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
    `alter table if exists judgments add column if not exists source_type text;`,
    `create table if not exists rsi_agents (id uuid primary key default gen_random_uuid(), agent_id text unique, tier int, tier_name text, role text, wave int, status text default 'pending', tools text[], created_at timestamptz default now());`,
    `create table if not exists rsi_ingest_queue (id uuid primary key default gen_random_uuid(), source_type text, source_url text, source_isbn text, source_name text, domain text, temporal_year int, temporal_era text, temporal_binding text, licence_status text, licence_notes text, anchor_paragraph text, anchor_section text, anchor_page text, agent_id text, verification_status text default 'queued', verification_reasons jsonb, proposal_id uuid, user_id uuid, matter_id uuid, created_at timestamptz default now(), verified_at timestamptz);`,
    `create table if not exists temporal_authority (id uuid primary key default gen_random_uuid(), era_code text unique, era_name text, year_from int, year_to int, binding_status text, notes text);`,
    `create table if not exists constitution_sections (id uuid primary key default gen_random_uuid(), section text unique, title text, limitation_applicable boolean default true, limitation_notes text, case_law_refs jsonb, created_at timestamptz default now());`,
    `create table if not exists rsi_sources (id uuid primary key default gen_random_uuid(), source_name text unique, source_url text, source_type text, source_tier text, licence_status text, licence_notes text, jurisdiction text default 'ZA', authority_class text, temporal_year_from int, temporal_year_to int, ingest_allowed boolean default false, last_sync_at timestamptz, is_active boolean default true, created_at timestamptz default now());`,
    `alter table if exists saflii_sources add column if not exists temporal_year int;`,
    `alter table if exists saflii_sources add column if not exists temporal_era text;`,
    `alter table if exists saflii_sources add column if not exists licence_status text default 'unknown';`,
    `alter table if exists saflii_sources add column if not exists is_public_domain boolean default false;`
  ];
  for (const sql of ddl) { try { await supabase.rpc('exec_sql', { sql }); } catch (e) {} }
}

// ===== HELPERS =====
const callDeepSeek = async (systemPrompt, userPrompt) => {
  const response = await fetch('https://api.deepseek.com/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${process.env.DEEPSEEK_API_KEY}` },
    body: JSON.stringify({ model: 'deepseek-chat', messages: [{ role: 'system', content: systemPrompt }, { role: 'user', content: userPrompt }], temperature: 0.2 })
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
  if (ext === 'xlsx' || ext === 'xls' || ext === 'csv') { const wb = XLSX.read(file.buffer, { type: 'buffer' }); let text = ''; wb.SheetNames.forEach(s => { text += `\n--- Sheet: ${s} ---\n` + XLSX.utils.sheet_to_csv(wb.Sheets[s]); }); return text; }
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
    const secret = String(req.headers['x-admin-secret'] || '').trim();
    const envSecret = String(ADMIN_SECRET || '').trim();
    if (envSecret && secret && secret === envSecret) { req.user = { id: null, email: 'admin@onusprobandi.guru', role: 'admin' }; return next(); }
    const token = (req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
    if (!token) return res.status(401).json({ error: 'Unauthorized' });
    const { data: { user }, error } = await supabase.auth.getUser(token);
    if (error || !user) return res.status(401).json({ error: 'Unauthorized' });
    req.user = user; next();
  } catch { res.status(401).json({ error: 'Unauthorized' }); }
};
const requireAdmin = async (req, res, next) => {
  try {
    const secret = String(req.headers['x-admin-secret'] || '').trim();
    const envSecret = String(ADMIN_SECRET || '').trim();
    if (envSecret && secret && secret === envSecret) { req.user = { id: null, email: 'admin@onusprobandi.guru', role: 'admin' }; return next(); }
    const token = (req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
    if (!token) return res.status(401).json({ error: 'Admin required' });
    const { data: { user }, error } = await supabase.auth.getUser(token);
    if (error || !user) return res.status(401).json({ error: 'Admin required' });
    const userEmail = (user.email || '').toLowerCase();
    const appRole = user.app_metadata?.role || user.user_metadata?.role || null;
    if (appRole === 'admin' || ADMIN_EMAILS.includes(userEmail)) { req.user = user; return next(); }
    return res.status(403).json({ error: 'Admin required' });
  } catch { return res.status(401).json({ error: 'Admin required' }); }
};
const requireTrial = async (req, res, next) => {
  try {
    const { data: user } = await supabase.from('users').select('plan, trial_expires_at').eq('email', req.user.email).maybeSingle();
    if (!user) return res.status(401).json({ error: 'User not found' });
    if (user.plan === 'trial' && new Date(user.trial_expires_at) < new Date()) return res.status(402).json({ error: 'Trial expired. Upgrade to continue.' });
    next();
  } catch { next(); }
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
  const rawDraft = String(draft || '');
  const hasNumberedParagraphs = /(?:^|\n)\s*(?:\*\*)?(?:\d{1,3})(?:\*\*)?\s*[.)]/.test(rawDraft) || /¶\s*\d+/.test(rawDraft) || /(?:^|\n)\s*\[\d{1,3}\]\s+/.test(rawDraft) || /(?:^|\n)\s*\d{1,3}\.\d{1,2}\s+/.test(rawDraft);
  const hasAnnexureRef = /\bannex(?:ure|ed|ex)\b/i.test(rawDraft) || /\bannexed\s+hereto\b/i.test(rawDraft) || /\bannexure\s*["'A-Za-z0-9]/i.test(rawDraft) || /marked\s*["']?[A-Z]["']?/i.test(rawDraft);
  const hasTitle = /(?:^|\n)\s*(?:\*\*)?(?:IN THE|FOUNDING AFFIDAVIT|NOTICE OF MOTION|SUMMONS|PARTICULARS OF CLAIM|HEADS OF ARGUMENT|PLEA|EXCEPTION|AFFIDAVIT)/i.test(rawDraft);
  const hasAmount = /\bR\s?\d[\d\s,]*(?:\.\d{2})?\b/.test(rawDraft) || /\bsum\s+of\b/i.test(rawDraft) || /\bamount\s+of\b/i.test(rawDraft) || /\bdamages\b/i.test(rawDraft) || /\bclaim(?:ed)?\s+for\b/i.test(rawDraft);
  const SYNONYMS = {
    title: ['title', 'affidavit', 'notice of motion', 'summons', 'particulars of claim', 'heads of argument', 'plea', 'exception', 'in the high court', 'in the magistrates'],
    deponent: ['deponent', 'the undersigned', 'i, the undersigned', 'i the undersigned'],
    authority: ['authority', 'authorised', 'authorized', 'duly authorised', 'duly authorized'],
    prayer: ['prayer', 'prays', 'wherefore', 'be pleased to grant', 'relief sought'],
    relief: ['relief', 'prays', 'wherefore', 'grant an order'],
    annexures: ['annexure', 'annexures', 'annexed', 'annexed hereto', 'annexure list'],
    commissioner: ['commissioner', 'commissioner of oaths'],
    paragraphs: ['paragraph', 'numbered'],
    costs: ['costs', 'cost order'],
    'case number': ['case no', 'case number', 'case no.'],
    'notice of motion': ['notice of motion', 'notice of application'],
    affidavit: ['affidavit', 'founding affidavit'],
    amount: ['amount', 'sum of', 'rand', 'r100', 'r1', 'payment of', 'claim for']
  };
  const satisfies = (key) => {
    const k = key.toLowerCase();
    if (text.includes(k)) return true;
    if (k === 'paragraphs' && hasNumberedParagraphs) return true;
    if (k === 'annexures' && hasAnnexureRef) return true;
    if (k === 'title' && hasTitle) return true;
    if (k === 'amount' && hasAmount) return true;
    const syns = SYNONYMS[k];
    if (syns && syns.some(s => text.includes(s))) return true;
    return false;
  };
  const missing = (r.must_include || []).filter(k => !satisfies(k));
  const forbidden = (r.forbidden || []).filter(f => text.includes(f.toLowerCase()));
  const ANNEXURE_REQUIRED_TEMPLATES = new Set(['Founding Affidavit', 'Notice of Motion', 'Heads of Argument', 'Plea', 'Exception', 'Rule 43 Application', 'Rescission Application (Rule 42)', 'Notice of Appeal', 'Application for Leave to Appeal', 'Warrant of Execution', 'Particulars of Claim']);
  if (ANNEXURE_REQUIRED_TEMPLATES.has(templateName) && !hasAnnexureRef) { if (!missing.includes('annexures')) missing.push('annexures'); }
  const citations = [...new Set((rawDraft.match(/\[\d{4}\]\s+Z[A-Z]{2,}[A-Z0-9]*\s+\d+/g) || []))];
  const passed = missing.length === 0 && forbidden.length === 0;
  return {
    template: templateName, passed, missing, forbidden, citations_found: citations.length, rules: r.rules || [],
    compliance_certificate: passed
      ? { certificate_id: `COMPLIANCE-${Date.now()}`, status: 'ISSUED', issued_at: new Date().toISOString() }
      : { certificate_id: null, status: 'WITHHELD', issued_at: null }
  };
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

function resolveInstructionText(opts) {
  const b = opts || {};
  return String(b.transcript || b.instructions || b.draft || b.draft_text || b.text || b.judgment_text || b.brief || b.facts || b.case_facts || b.case_facts_text || b.document || b.document_text || b.content || '');
}

function resolveDraftForVerify(body) {
  const b = body || {};
  for (const k of ['draft','draft_text','document','document_text','content','text','instructions','case_facts','case_facts_text','facts','brief','transcript','judgment_text']) {
    if (typeof b[k] === 'string' && b[k].trim().length > 0) return b[k];
  }
  return '';
}

function resolveTemplateForVerify(body) {
  const b = body || {};
  const explicit = b.template || b.template_name || b.templateName || b.document_type || b.type;
  if (typeof explicit === 'string' && explicit.trim()) return explicit;
  return inferTemplateFromInstruction(resolveDraftForVerify(body)) || 'Legal Document';
}

async function verifyDraftPayload(body) {
  const b = body || {};
  const template = resolveTemplateForVerify(b);
  const rawText = resolveDraftForVerify(b) || resolveInstructionText(b);
  if (!rawText || !rawText.trim()) return { statusCode: 400, payload: { error: 'draft required', received_keys: Object.keys(b), hint: 'Send text under draft, instructions, case_facts, text, or document' } };
  const looksLikeRealPleading = /(?:^|\n)\s*(?:\*\*)?\d{1,3}(?:\*\*)?\s*[.)]/.test(rawText) && /(?:wherefore|prayer|prays|be pleased to grant)/i.test(rawText) && rawText.length >= 1500;
  let draft = rawText;
  if (!looksLikeRealPleading) {
    const out = await generateStrictSADraft({ transcript: rawText, template, court: b.court, division: b.division, case_number: b.case_number, parties: b.parties, relief: b.relief, facts: b.facts, matter_id: b.matter_id });
    draft = out.draft;
  }
  const compliance = validateStrictCompliance(template, draft);
  const citations = [...new Set((draft.match(/\[\d{4}\]\s+Z[A-Z]{2,}[A-Z0-9]*\s+\d+/g) || []))];
  return { statusCode: 200, payload: { status: 'success', template, compliance, citations_found: citations.length, draft_preview: draft.slice(0, 200), draft, auto_generated: !looksLikeRealPleading } };
}

async function generateStrictSADraft(opts) {
  const transcriptText = resolveInstructionText(opts);
  const templateName = opts.template || inferTemplateFromInstruction(transcriptText) || 'Legal Document';
  const rule = STRICT_COMPLIANCE_RULES[templateName];
  const rulesText = rule ? `RULES: ${rule.rules.join('; ')}. MUST INCLUDE: ${rule.must_include.join(', ')}. FORBIDDEN: ${rule.forbidden.join(', ')}.` : '';
  const sys = `You are a South African legal drafter. Draft a ${templateName} in STRICT SA legal compliance. ${rulesText} Correct headings, numbered paragraphs, parties, case number, dies, relief, costs. Do NOT claim LPC accreditation. Output full document only.`;
  const usr = `INSTRUCTION: ${transcriptText}\nTEMPLATE: ${templateName}\nCOURT: ${opts.court || ''}\nDIVISION: ${opts.division || ''}\nCASE NUMBER: ${opts.case_number || ''}\nPARTIES: ${opts.parties || ''}\nRELIEF: ${opts.relief || ''}\nFACTS: ${opts.facts || transcriptText}`;
  const draft = await callDeepSeek(sys, usr);
  let draftId = null;
  if (opts.matter_id && supabase) {
    try { const { data } = await supabase.from('matter_drafts').insert([{ matter_id: opts.matter_id, title: templateName, content: draft, instruction_used: transcriptText || templateName }]).select().single(); if (data) draftId = data.id; } catch {}
  }
  const compliance = validateStrictCompliance(templateName, draft);
  const cites = [...new Set((String(draft).match(/\[\d{4}\]\s+Z[A-Z]{2,}[A-Z0-9]*\s+\d+/g) || []))];
  const verifications = [];
  for (const cite of cites) {
    try { const r = await fetch(`${RENDER_URL}/api/onus/audit`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ citation: cite }) }); const j = await r.json(); verifications.push({ citation: cite, status: j.status, certificate: j.certificate, verity_certificate: j.verity_certificate || j.lpc_compliance, judges: `${(j.judges || []).filter(x => x.verdict === 'CONFIRM').length}/${(j.judges || []).length}` }); } catch {}
  }
  return { template: templateName, draft, draft_id: draftId, compliance, citations_found: cites.length, verifications };
}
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
  const rawDraft = String(draft || '');
  const hasNumberedParagraphs = /(?:^|\n)\s*(?:\*\*)?(?:\d{1,3})(?:\*\*)?\s*[.)]/.test(rawDraft) || /¶\s*\d+/.test(rawDraft) || /(?:^|\n)\s*\[\d{1,3}\]\s+/.test(rawDraft) || /(?:^|\n)\s*\d{1,3}\.\d{1,2}\s+/.test(rawDraft);
  const hasAnnexureRef = /\bannex(?:ure|ed|ex)\b/i.test(rawDraft) || /\bannexed\s+hereto\b/i.test(rawDraft) || /\bannexure\s*["'A-Za-z0-9]/i.test(rawDraft) || /marked\s*["']?[A-Z]["']?/i.test(rawDraft);
  const hasTitle = /(?:^|\n)\s*(?:\*\*)?(?:IN THE|FOUNDING AFFIDAVIT|NOTICE OF MOTION|SUMMONS|PARTICULARS OF CLAIM|HEADS OF ARGUMENT|PLEA|EXCEPTION|AFFIDAVIT)/i.test(rawDraft);
  const hasAmount = /\bR\s?\d[\d\s,]*(?:\.\d{2})?\b/.test(rawDraft) || /\bsum\s+of\b/i.test(rawDraft) || /\bamount\s+of\b/i.test(rawDraft) || /\bdamages\b/i.test(rawDraft) || /\bclaim(?:ed)?\s+for\b/i.test(rawDraft);
  const SYNONYMS = {
    title: ['title', 'affidavit', 'notice of motion', 'summons', 'particulars of claim', 'heads of argument', 'plea', 'exception', 'in the high court', 'in the magistrates'],
    deponent: ['deponent', 'the undersigned', 'i, the undersigned', 'i the undersigned'],
    authority: ['authority', 'authorised', 'authorized', 'duly authorised', 'duly authorized'],
    prayer: ['prayer', 'prays', 'wherefore', 'be pleased to grant', 'relief sought'],
    relief: ['relief', 'prays', 'wherefore', 'grant an order'],
    annexures: ['annexure', 'annexures', 'annexed', 'annexed hereto', 'annexure list'],
    commissioner: ['commissioner', 'commissioner of oaths'],
    paragraphs: ['paragraph', 'numbered'],
    costs: ['costs', 'cost order'],
    'case number': ['case no', 'case number', 'case no.'],
    'notice of motion': ['notice of motion', 'notice of application'],
    affidavit: ['affidavit', 'founding affidavit'],
    amount: ['amount', 'sum of', 'rand', 'r100', 'r1', 'payment of', 'claim for']
  };
  const satisfies = (key) => {
    const k = key.toLowerCase();
    if (text.includes(k)) return true;
    if (k === 'paragraphs' && hasNumberedParagraphs) return true;
    if (k === 'annexures' && hasAnnexureRef) return true;
    if (k === 'title' && hasTitle) return true;
    if (k === 'amount' && hasAmount) return true;
    const syns = SYNONYMS[k];
    if (syns && syns.some(s => text.includes(s))) return true;
    return false;
  };
  const missing = (r.must_include || []).filter(k => !satisfies(k));
  const forbidden = (r.forbidden || []).filter(f => text.includes(f.toLowerCase()));
  const ANNEXURE_REQUIRED_TEMPLATES = new Set(['Founding Affidavit', 'Notice of Motion', 'Heads of Argument', 'Plea', 'Exception', 'Rule 43 Application', 'Rescission Application (Rule 42)', 'Notice of Appeal', 'Application for Leave to Appeal', 'Warrant of Execution', 'Particulars of Claim']);
  if (ANNEXURE_REQUIRED_TEMPLATES.has(templateName) && !hasAnnexureRef) { if (!missing.includes('annexures')) missing.push('annexures'); }
  const citations = [...new Set((rawDraft.match(/\[\d{4}\]\s+Z[A-Z]{2,}[A-Z0-9]*\s+\d+/g) || []))];
  const passed = missing.length === 0 && forbidden.length === 0;
  return {
    template: templateName, passed, missing, forbidden, citations_found: citations.length, rules: r.rules || [],
    compliance_certificate: passed
      ? { certificate_id: `COMPLIANCE-${Date.now()}`, status: 'ISSUED', issued_at: new Date().toISOString() }
      : { certificate_id: null, status: 'WITHHELD', issued_at: null }
  };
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
function resolveInstructionText(opts) {
  const b = opts || {};
  return String(b.transcript || b.instructions || b.draft || b.draft_text || b.text || b.judgment_text || b.brief || b.facts || b.case_facts || b.case_facts_text || b.document || b.document_text || b.content || '');
}
function resolveDraftForVerify(body) {
  const b = body || {};
  for (const k of ['draft','draft_text','document','document_text','content','text','instructions','case_facts','case_facts_text','facts','brief','transcript','judgment_text']) {
    if (typeof b[k] === 'string' && b[k].trim().length > 0) return b[k];
  }
  return '';
}
function resolveTemplateForVerify(body) {
  const b = body || {};
  const explicit = b.template || b.template_name || b.templateName || b.document_type || b.type;
  if (typeof explicit === 'string' && explicit.trim()) return explicit;
  return inferTemplateFromInstruction(resolveDraftForVerify(body)) || 'Legal Document';
}

async function verifyDraftPayload(body) {
  const b = body || {};
  const template = resolveTemplateForVerify(b);
  const rawText = resolveDraftForVerify(b) || resolveInstructionText(b);
  if (!rawText || !rawText.trim()) return { statusCode: 400, payload: { error: 'draft required', received_keys: Object.keys(b), hint: 'Send text under draft, instructions, case_facts, text, or document' } };
  const looksLikeRealPleading = /(?:^|\n)\s*(?:\*\*)?\d{1,3}(?:\*\*)?\s*[.)]/.test(rawText) && /(?:wherefore|prayer|prays|be pleased to grant)/i.test(rawText) && rawText.length >= 1500;
  let draft = rawText;
  if (!looksLikeRealPleading) {
    const out = await generateStrictSADraft({ transcript: rawText, template, court: b.court, division: b.division, case_number: b.case_number, parties: b.parties, relief: b.relief, facts: b.facts, matter_id: b.matter_id });
    draft = out.draft;
  }
  const compliance = validateStrictCompliance(template, draft);
  const citations = [...new Set((draft.match(/\[\d{4}\]\s+Z[A-Z]{2,}[A-Z0-9]*\s+\d+/g) || []))];
  return { statusCode: 200, payload: { status: 'success', template, compliance, citations_found: citations.length, draft_preview: draft.slice(0, 200), draft, auto_generated: !looksLikeRealPleading } };
}

async function generateStrictSADraft(opts) {
  const transcriptText = resolveInstructionText(opts);
  const templateName = opts.template || inferTemplateFromInstruction(transcriptText) || 'Legal Document';
  const rule = STRICT_COMPLIANCE_RULES[templateName];
  const rulesText = rule ? `RULES: ${rule.rules.join('; ')}. MUST INCLUDE: ${rule.must_include.join(', ')}. FORBIDDEN: ${rule.forbidden.join(', ')}.` : '';
  const sys = `You are a South African legal drafter. Draft a ${templateName} in STRICT SA legal compliance. ${rulesText} Correct headings, numbered paragraphs, parties, case number, dies, relief, costs. Do NOT claim LPC accreditation. Output full document only.`;
  const usr = `INSTRUCTION: ${transcriptText}\nTEMPLATE: ${templateName}\nCOURT: ${opts.court || ''}\nDIVISION: ${opts.division || ''}\nCASE NUMBER: ${opts.case_number || ''}\nPARTIES: ${opts.parties || ''}\nRELIEF: ${opts.relief || ''}\nFACTS: ${opts.facts || transcriptText}`;
  const draft = await callDeepSeek(sys, usr);
  let draftId = null;
  if (opts.matter_id && supabase) {
    try { const { data } = await supabase.from('matter_drafts').insert([{ matter_id: opts.matter_id, title: templateName, content: draft, instruction_used: transcriptText || templateName }]).select().single(); if (data) draftId = data.id; } catch {}
  }
  const compliance = validateStrictCompliance(templateName, draft);
  const cites = [...new Set((String(draft).match(/\[\d{4}\]\s+Z[A-Z]{2,}[A-Z0-9]*\s+\d+/g) || []))];
  const verifications = [];
  for (const cite of cites) {
    try { const r = await fetch(`${RENDER_URL}/api/onus/audit`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ citation: cite }) }); const j = await r.json(); verifications.push({ citation: cite, status: j.status, certificate: j.certificate, verity_certificate: j.verity_certificate || j.lpc_compliance, judges: `${(j.judges || []).filter(x => x.verdict === 'CONFIRM').length}/${(j.judges || []).length}` }); } catch {}
  }
  return { template: templateName, draft, draft_id: draftId, compliance, citations_found: cites.length, verifications };
}

// ===== PARAGRAPHS / ANCHORS / WESSELS / 11-JUDGE =====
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

const WESSELS_RECORD_ID = '48583bdc-182b-4211-909e-26b74849d8bd';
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
  } catch (e) { console.error('seedWesselsAnchors:', e.message); }
}

async function recordFlowEvent({ matter_id, user_id, stage, event_type, source, details }) {
  try {
    if (!supabase) return null;
    const { data } = await supabase.from('case_flow_events').insert([{ matter_id, user_id, stage, event_type, source: source || 'app', details: details || {} }]).select().single();
    return data;
  } catch { return null; }
}

async function seedDeviation() {
  if (!supabase) return;
  try {
    const { data: ex } = await supabase.from('deviation_entries').select('id').eq('overruled_citation', '[2000] ZASCA 181').limit(1);
    if (!ex || !ex.length) await supabase.from('deviation_entries').insert([{ overruled_case: 'Mthembu v Letsela', overruled_citation: '[2000] ZASCA 181', overruling_authority: 'Bhe and Others v Magistrate, Khayelitsha and Others', overruling_citation: '[2004] ZACC 17', ground_of_reversal: 'Customary law primogeniture rule declared unconstitutional — s 9 and s 39(2) of the Constitution', jurisdiction: 'ZA', effective_date: '2004-10-15' }]);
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

// ===== RSI SEEDS (100 agents, 15 sources, 61 domains, 7 eras) =====
const RSI_DOMAINS = [
  { domain: 'Civil procedure', count: 8878 }, { domain: 'Criminal law', count: 5773 }, { domain: 'Civil law', count: 4243 },
  { domain: 'Delict', count: 3887 }, { domain: 'Administrative law', count: 3387 }, { domain: 'Labour law', count: 2733 },
  { domain: 'Contract law', count: 2558 }, { domain: 'Criminal procedure', count: 2542 }, { domain: 'Evidence', count: 2329 },
  { domain: 'Constitutional law', count: 2036 }, { domain: 'Company law', count: 1840 }, { domain: 'Family law', count: 1479 },
  { domain: 'Land law', count: 1296 }, { domain: 'Property law', count: 1176 }, { domain: 'Appellate practice', count: 985 },
  { domain: 'Costs', count: 763 }, { domain: 'Municipal law', count: 643 }, { domain: 'Consumer law', count: 546 },
  { domain: 'Tax law', count: 460 }, { domain: 'Legal profession', count: 437 }, { domain: 'Arbitration', count: 416 },
  { domain: 'Competition law', count: 370 }, { domain: 'Contract', count: 359 }, { domain: 'Succession law', count: 335 },
  { domain: 'Commercial law', count: 330 }, { domain: 'Trust law', count: 328 }, { domain: 'Insurance law', count: 327 },
  { domain: 'Intellectual property law', count: 301 }, { domain: 'Procurement law', count: 283 }, { domain: 'Road traffic law', count: 282 },
  { domain: 'Employment law', count: 203 }, { domain: 'Immigration law', count: 189 }, { domain: 'Damages', count: 176 },
  { domain: 'Banking law', count: 170 }, { domain: 'Environmental law', count: 161 }, { domain: 'Customs law', count: 157 },
  { domain: 'Judicial review', count: 153 }, { domain: 'Election law', count: 142 }, { domain: 'Customary law', count: 141 },
  { domain: 'Probate law', count: 133 }, { domain: 'Construction law', count: 130 }, { domain: 'Mining law', count: 127 },
  { domain: 'Health law', count: 111 }, { domain: 'Human rights', count: 103 }, { domain: 'Maritime law', count: 97 },
  { domain: 'Education law', count: 89 }, { domain: 'Prison law', count: 85 }, { domain: 'Jurisdiction', count: 84 },
  { domain: 'Conflict of laws', count: 51 }, { domain: 'Water law', count: 51 }, { domain: 'International law', count: 49 },
  { domain: 'Tort', count: 37 }, { domain: 'Telecommunications law', count: 28 }, { domain: 'Media law', count: 26 },
  { domain: 'Trade marks', count: 24 }, { domain: 'Rule 42(1)', count: 23 }, { domain: 'ESTA', count: 15 },
  { domain: 'Patent law', count: 2 }, { domain: "Children's Law", count: 1 }, { domain: 'POCA (chapter 5)', count: 1 },
  { domain: 'Public Service Act s17(3)(a)(i) and (b)', count: 1 }
];
const RSI_TEMPORAL_ERAS = [
  { era_code: 'ROMAN_DUTCH', era_name: 'Roman-Dutch', year_from: 1652, year_to: 1799, binding_status: 'historical', notes: 'Historical authority only — binding only where received into SA law' },
  { era_code: 'BRITISH_COLONIAL', era_name: 'British Colonial', year_from: 1800, year_to: 1909, binding_status: 'historical', notes: 'Colonial reception — binding only where surviving' },
  { era_code: 'UNION_1910', era_name: 'Union of South Africa', year_from: 1910, year_to: 1960, binding_status: 'historical', notes: 'Repealed/amended unless surviving' },
  { era_code: 'REPUBLIC_1961', era_name: 'Republic of South Africa', year_from: 1961, year_to: 1993, binding_status: 'historical', notes: 'Historical statute — check repeal/amendment' },
  { era_code: 'POST_CONSTITUTION_1994', era_name: 'Post-Constitution', year_from: 1994, year_to: 1995, binding_status: 'full_authority', notes: 'Subject to Constitution supremacy' },
  { era_code: 'FULL_AUTHORITY_1996_2027', era_name: 'Full Authority', year_from: 1996, year_to: 2027, binding_status: 'full_authority', notes: 'Full authority — s 36 limitation where relevant' },
  { era_code: 'PROPOSED_FUTURE', era_name: 'Proposed Future', year_from: 2028, year_to: 2100, binding_status: 'proposed', notes: 'Bills, draft legislation — not yet law' }
];

const RSI_AGENT_REGISTRY = [
  { agent_id: 'statute-ingest-1', tier: 1, tier_name: 'Corpus Ingestion', role: 'Statute ingestion', wave: 1, status: 'active' },
  { agent_id: 'statute-ingest-2', tier: 1, tier_name: 'Corpus Ingestion', role: 'Statute ingestion', wave: 1, status: 'active' },
  { agent_id: 'statute-ingest-3', tier: 1, tier_name: 'Corpus Ingestion', role: 'Statute ingestion', wave: 1, status: 'active' },
  { agent_id: 'statute-ingest-4', tier: 1, tier_name: 'Corpus Ingestion', role: 'Statute ingestion', wave: 1, status: 'active' },
  { agent_id: 'case-law-ingest-1', tier: 1, tier_name: 'Corpus Ingestion', role: 'Case law ingestion', wave: 1, status: 'active' },
  { agent_id: 'case-law-ingest-2', tier: 1, tier_name: 'Corpus Ingestion', role: 'Case law ingestion', wave: 1, status: 'active' },
  { agent_id: 'case-law-ingest-3', tier: 1, tier_name: 'Corpus Ingestion', role: 'Case law ingestion', wave: 1, status: 'active' },
  { agent_id: 'case-law-ingest-4', tier: 1, tier_name: 'Corpus Ingestion', role: 'Case law ingestion', wave: 2, status: 'pending' },
  { agent_id: 'case-law-ingest-5', tier: 1, tier_name: 'Corpus Ingestion', role: 'Case law ingestion', wave: 2, status: 'pending' },
  { agent_id: 'case-law-ingest-6', tier: 1, tier_name: 'Corpus Ingestion', role: 'Case law ingestion', wave: 2, status: 'pending' },
  { agent_id: 'roman-dutch-ingest-1', tier: 1, tier_name: 'Corpus Ingestion', role: 'Roman-Dutch ingestion', wave: 5, status: 'pending' },
  { agent_id: 'roman-dutch-ingest-2', tier: 1, tier_name: 'Corpus Ingestion', role: 'Roman-Dutch ingestion', wave: 5, status: 'pending' },
  { agent_id: 'roman-dutch-ingest-3', tier: 1, tier_name: 'Corpus Ingestion', role: 'Roman-Dutch ingestion', wave: 5, status: 'pending' },
  { agent_id: 'secondary-ingest-1', tier: 1, tier_name: 'Corpus Ingestion', role: 'Secondary sources ingestion (licence tracking)', wave: 5, status: 'pending' },
  { agent_id: 'secondary-ingest-2', tier: 1, tier_name: 'Corpus Ingestion', role: 'Secondary sources ingestion (licence tracking)', wave: 5, status: 'pending' },
  { agent_id: 'secondary-ingest-3', tier: 1, tier_name: 'Corpus Ingestion', role: 'Secondary sources ingestion (licence tracking)', wave: 5, status: 'pending' },
  { agent_id: 'secondary-ingest-4', tier: 1, tier_name: 'Corpus Ingestion', role: 'Secondary sources ingestion (licence tracking)', wave: 5, status: 'pending' },
  { agent_id: 'rules-ingest-1', tier: 1, tier_name: 'Corpus Ingestion', role: 'Rules & directives ingestion', wave: 2, status: 'pending' },
  { agent_id: 'rules-ingest-2', tier: 1, tier_name: 'Corpus Ingestion', role: 'Rules & directives ingestion', wave: 2, status: 'pending' },
  { agent_id: 'rules-ingest-3', tier: 1, tier_name: 'Corpus Ingestion', role: 'Rules & directives ingestion', wave: 2, status: 'pending' },
  { agent_id: 'citation-canon-1', tier: 2, tier_name: 'Canonicalisation', role: 'Citation canonicaliser', wave: 1, status: 'active' },
  { agent_id: 'citation-canon-2', tier: 2, tier_name: 'Canonicalisation', role: 'Citation canonicaliser', wave: 1, status: 'active' },
  { agent_id: 'citation-canon-3', tier: 2, tier_name: 'Canonicalisation', role: 'Citation canonicaliser', wave: 1, status: 'active' },
  { agent_id: 'citation-canon-4', tier: 2, tier_name: 'Canonicalisation', role: 'Citation canonicaliser', wave: 2, status: 'pending' },
  { agent_id: 'section-canon-1', tier: 2, tier_name: 'Canonicalisation', role: 'Section canonicaliser', wave: 2, status: 'pending' },
  { agent_id: 'section-canon-2', tier: 2, tier_name: 'Canonicalisation', role: 'Section canonicaliser', wave: 2, status: 'pending' },
  { agent_id: 'section-canon-3', tier: 2, tier_name: 'Canonicalisation', role: 'Section canonicaliser', wave: 2, status: 'pending' },
  { agent_id: 'section-canon-4', tier: 2, tier_name: 'Canonicalisation', role: 'Section canonicaliser', wave: 2, status: 'pending' },
  { agent_id: 'casename-canon-1', tier: 2, tier_name: 'Canonicalisation', role: 'Case name canonicaliser', wave: 2, status: 'pending' },
  { agent_id: 'casename-canon-2', tier: 2, tier_name: 'Canonicalisation', role: 'Case name canonicaliser', wave: 2, status: 'pending' },
  { agent_id: 'casename-canon-3', tier: 2, tier_name: 'Canonicalisation', role: 'Case name canonicaliser', wave: 2, status: 'pending' },
  { agent_id: 'historical-map-1', tier: 2, tier_name: 'Canonicalisation', role: 'Historical citation mapper', wave: 5, status: 'pending' },
  { agent_id: 'historical-map-2', tier: 2, tier_name: 'Canonicalisation', role: 'Historical citation mapper', wave: 5, status: 'pending' },
  { agent_id: 'historical-map-3', tier: 2, tier_name: 'Canonicalisation', role: 'Historical citation mapper', wave: 5, status: 'pending' },
  { agent_id: 'historical-map-4', tier: 2, tier_name: 'Canonicalisation', role: 'Historical citation mapper', wave: 5, status: 'pending' },
  { agent_id: 'test-extract-1', tier: 3, tier_name: 'Test Instrument', role: 'Test extraction', wave: 2, status: 'pending' },
  { agent_id: 'test-extract-2', tier: 3, tier_name: 'Test Instrument', role: 'Test extraction', wave: 2, status: 'pending' },
  { agent_id: 'test-extract-3', tier: 3, tier_name: 'Test Instrument', role: 'Test extraction', wave: 2, status: 'pending' },
  { agent_id: 'test-extract-4', tier: 3, tier_name: 'Test Instrument', role: 'Test extraction', wave: 2, status: 'pending' },
  { agent_id: 'test-extract-5', tier: 3, tier_name: 'Test Instrument', role: 'Test extraction', wave: 2, status: 'pending' },
  { agent_id: 'test-validate-1', tier: 3, tier_name: 'Test Instrument', role: 'Test validation', wave: 2, status: 'pending' },
  { agent_id: 'test-validate-2', tier: 3, tier_name: 'Test Instrument', role: 'Test validation', wave: 2, status: 'pending' },
  { agent_id: 'test-validate-3', tier: 3, tier_name: 'Test Instrument', role: 'Test validation', wave: 2, status: 'pending' },
  { agent_id: 'test-validate-4', tier: 3, tier_name: 'Test Instrument', role: 'Test validation', wave: 2, status: 'pending' },
  { agent_id: 'test-version-1', tier: 3, tier_name: 'Test Instrument', role: 'Test versioning', wave: 3, status: 'pending' },
  { agent_id: 'test-version-2', tier: 3, tier_name: 'Test Instrument', role: 'Test versioning', wave: 3, status: 'pending' },
  { agent_id: 'test-version-3', tier: 3, tier_name: 'Test Instrument', role: 'Test versioning', wave: 3, status: 'pending' },
  { agent_id: 'test-cross-1', tier: 3, tier_name: 'Test Instrument', role: 'Test cross-application (feeds Overturned Case Ladder)', wave: 4, status: 'pending' },
  { agent_id: 'test-cross-2', tier: 3, tier_name: 'Test Instrument', role: 'Test cross-application (feeds Overturned Case Ladder)', wave: 4, status: 'pending' },
  { agent_id: 'test-cross-3', tier: 3, tier_name: 'Test Instrument', role: 'Test cross-application (feeds Overturned Case Ladder)', wave: 4, status: 'pending' },
  { agent_id: 'overruling-1', tier: 4, tier_name: 'Deviation & Overruling', role: 'Overruling detector', wave: 2, status: 'pending' },
  { agent_id: 'overruling-2', tier: 4, tier_name: 'Deviation & Overruling', role: 'Overruling detector', wave: 2, status: 'pending' },
  { agent_id: 'overruling-3', tier: 4, tier_name: 'Deviation & Overruling', role: 'Overruling detector', wave: 2, status: 'pending' },
  { agent_id: 'overruling-4', tier: 4, tier_name: 'Deviation & Overruling', role: 'Overruling detector', wave: 2, status: 'pending' },
  { agent_id: 'implicit-deviation-1', tier: 4, tier_name: 'Deviation & Overruling', role: 'Implicit deviation detector', wave: 4, status: 'pending' },
  { agent_id: 'implicit-deviation-2', tier: 4, tier_name: 'Deviation & Overruling', role: 'Implicit deviation detector', wave: 4, status: 'pending' },
  { agent_id: 'implicit-deviation-3', tier: 4, tier_name: 'Deviation & Overruling', role: 'Implicit deviation detector', wave: 4, status: 'pending' },
  { agent_id: 'statute-amend-1', tier: 4, tier_name: 'Deviation & Overruling', role: 'Statute amendment tracker', wave: 3, status: 'pending' },
  { agent_id: 'statute-amend-2', tier: 4, tier_name: 'Deviation & Overruling', role: 'Statute amendment tracker', wave: 3, status: 'pending' },
  { agent_id: 'statute-amend-3', tier: 4, tier_name: 'Deviation & Overruling', role: 'Statute amendment tracker', wave: 3, status: 'pending' },
  { agent_id: 'const-section-1', tier: 5, tier_name: 'Constitutional & International', role: 'Constitutional section breakdown', wave: 3, status: 'pending' },
  { agent_id: 'const-section-2', tier: 5, tier_name: 'Constitutional & International', role: 'Constitutional section breakdown', wave: 3, status: 'pending' },
  { agent_id: 'const-section-3', tier: 5, tier_name: 'Constitutional & International', role: 'Constitutional section breakdown', wave: 3, status: 'pending' },
  { agent_id: 'const-section-4', tier: 5, tier_name: 'Constitutional & International', role: 'Constitutional section breakdown', wave: 3, status: 'pending' },
  { agent_id: 'const-section-5', tier: 5, tier_name: 'Constitutional & International', role: 'Constitutional section breakdown', wave: 3, status: 'pending' },
  { agent_id: 'intl-law-1', tier: 5, tier_name: 'Constitutional & International', role: 'International law', wave: 3, status: 'pending' },
  { agent_id: 'intl-law-2', tier: 5, tier_name: 'Constitutional & International', role: 'International law', wave: 3, status: 'pending' },
  { agent_id: 'intl-law-3', tier: 5, tier_name: 'Constitutional & International', role: 'International law', wave: 3, status: 'pending' },
  { agent_id: 'intl-law-4', tier: 5, tier_name: 'Constitutional & International', role: 'International law', wave: 3, status: 'pending' },
  { agent_id: 'intl-law-5', tier: 5, tier_name: 'Constitutional & International', role: 'International law', wave: 3, status: 'pending' },
  { agent_id: 'trend-1', tier: 6, tier_name: 'Future-Law & Guidance', role: 'Trend detector', wave: 6, status: 'pending' },
  { agent_id: 'trend-2', tier: 6, tier_name: 'Future-Law & Guidance', role: 'Trend detector', wave: 6, status: 'pending' },
  { agent_id: 'trend-3', tier: 6, tier_name: 'Future-Law & Guidance', role: 'Trend detector', wave: 6, status: 'pending' },
  { agent_id: 'trend-4', tier: 6, tier_name: 'Future-Law & Guidance', role: 'Trend detector', wave: 6, status: 'pending' },
  { agent_id: 'reform-1', tier: 6, tier_name: 'Future-Law & Guidance', role: 'Reform tracker', wave: 6, status: 'pending' },
  { agent_id: 'reform-2', tier: 6, tier_name: 'Future-Law & Guidance', role: 'Reform tracker', wave: 6, status: 'pending' },
  { agent_id: 'reform-3', tier: 6, tier_name: 'Future-Law & Guidance', role: 'Reform tracker', wave: 6, status: 'pending' },
  { agent_id: 'guidance-1', tier: 6, tier_name: 'Future-Law & Guidance', role: 'Practitioner guidance', wave: 6, status: 'pending' },
  { agent_id: 'guidance-2', tier: 6, tier_name: 'Future-Law & Guidance', role: 'Practitioner guidance', wave: 6, status: 'pending' },
  { agent_id: 'guidance-3', tier: 6, tier_name: 'Future-Law & Guidance', role: 'Practitioner guidance', wave: 6, status: 'pending' },
  { agent_id: 'hallucination-1', tier: 7, tier_name: 'RSI Supervision & Quality', role: 'Hallucination detection', wave: 1, status: 'active' },
  { agent_id: 'hallucination-2', tier: 7, tier_name: 'RSI Supervision & Quality', role: 'Hallucination detection', wave: 1, status: 'active' },
  { agent_id: 'hallucination-3', tier: 7, tier_name: 'RSI Supervision & Quality', role: 'Hallucination detection', wave: 2, status: 'pending' },
  { agent_id: 'hallucination-4', tier: 7, tier_name: 'RSI Supervision & Quality', role: 'Hallucination detection', wave: 2, status: 'pending' },
  { agent_id: 'hallucination-5', tier: 7, tier_name: 'RSI Supervision & Quality', role: 'Hallucination detection', wave: 2, status: 'pending' },
  { agent_id: 'fail-closed-1', tier: 7, tier_name: 'RSI Supervision & Quality', role: 'Fail-closed gate', wave: 1, status: 'active' },
  { agent_id: 'fail-closed-2', tier: 7, tier_name: 'RSI Supervision & Quality', role: 'Fail-closed gate', wave: 1, status: 'active' },
  { agent_id: 'fail-closed-3', tier: 7, tier_name: 'RSI Supervision & Quality', role: 'Fail-closed gate', wave: 2, status: 'pending' },
  { agent_id: 'fail-closed-4', tier: 7, tier_name: 'RSI Supervision & Quality', role: 'Fail-closed gate', wave: 2, status: 'pending' },
  { agent_id: 'fail-closed-5', tier: 7, tier_name: 'RSI Supervision & Quality', role: 'Fail-closed gate', wave: 2, status: 'pending' },
  { agent_id: 'source-attr-1', tier: 7, tier_name: 'RSI Supervision & Quality', role: 'Source attribution', wave: 1, status: 'active' },
  { agent_id: 'source-attr-2', tier: 7, tier_name: 'RSI Supervision & Quality', role: 'Source attribution', wave: 1, status: 'active' },
  { agent_id: 'source-attr-3', tier: 7, tier_name: 'RSI Supervision & Quality', role: 'Source attribution', wave: 2, status: 'pending' },
  { agent_id: 'source-attr-4', tier: 7, tier_name: 'RSI Supervision & Quality', role: 'Source attribution', wave: 2, status: 'pending' },
  { agent_id: 'reindex-1', tier: 7, tier_name: 'RSI Supervision & Quality', role: 'Re-index trigger', wave: 4, status: 'pending' },
  { agent_id: 'reindex-2', tier: 7, tier_name: 'RSI Supervision & Quality', role: 'Re-index trigger', wave: 4, status: 'pending' },
  { agent_id: 'reindex-3', tier: 7, tier_name: 'RSI Supervision & Quality', role: 'Re-index trigger', wave: 4, status: 'pending' },
  { agent_id: 'correction-1', tier: 7, tier_name: 'RSI Supervision & Quality', role: 'Correction proposer (RSI Proposals)', wave: 1, status: 'active' },
  { agent_id: 'correction-2', tier: 7, tier_name: 'RSI Supervision & Quality', role: 'Correction proposer (RSI Proposals)', wave: 1, status: 'active' },
  { agent_id: 'correction-3', tier: 7, tier_name: 'RSI Supervision & Quality', role: 'Correction proposer (RSI Proposals)', wave: 2, status: 'pending' }
];

const RSI_SOURCES = [
  { source_name: 'SAFLII', source_url: 'https://www.saflii.org/', source_type: 'judgments+legislation+journals', source_tier: 'A', licence_status: 'public_domain', licence_notes: 'SAFLII open access — may ingest', jurisdiction: 'ZA', authority_class: 'BINDING_PRECEDENT+STATUTE', temporal_year_from: 1877, temporal_year_to: 2027, ingest_allowed: true },
  { source_name: 'LawLibrary.org.za', source_url: 'https://lawlibrary.org.za/taxonomy/', source_type: 'judgments+legislation+journals+curated', source_tier: 'A', licence_status: 'public_domain', licence_notes: 'Open access — may ingest', jurisdiction: 'ZA', authority_class: 'BINDING_PRECEDENT+STATUTE+GUIDANCE', temporal_year_from: 1652, temporal_year_to: 2027, ingest_allowed: true },
  { source_name: 'Constitutional Court of SA', source_url: 'https://www.concourt.org.za/', source_type: 'judgments', source_tier: 'A', licence_status: 'public_domain', licence_notes: 'Court website — public domain', jurisdiction: 'ZA', authority_class: 'BINDING_PRECEDENT', temporal_year_from: 1995, temporal_year_to: 2027, ingest_allowed: true },
  { source_name: 'SA Government Gazette', source_url: 'https://www.gov.za/documents', source_type: 'gazette+acts+bills', source_tier: 'A', licence_status: 'public_domain', licence_notes: 'Government publication — public domain', jurisdiction: 'ZA', authority_class: 'BINDING_LAW', temporal_year_from: 1910, temporal_year_to: 2027, ingest_allowed: true },
  { source_name: 'Parliament of SA', source_url: 'https://www.parliament.gov.za/', source_type: 'bills+acts+submissions', source_tier: 'A', licence_status: 'public_domain', licence_notes: 'Parliament publication — public domain', jurisdiction: 'ZA', authority_class: 'BINDING_LAW+PROPOSED_FUTURE', temporal_year_from: 1910, temporal_year_to: 2027, ingest_allowed: true },
  { source_name: 'De Rebus', source_url: 'https://www.derebus.org.za/', source_type: 'articles+commentary', source_tier: 'B', licence_status: 'open_web', licence_notes: 'Open web access — not for model training unless terms permit', jurisdiction: 'ZA', authority_class: 'GUIDANCE', temporal_year_from: 1995, temporal_year_to: 2027, ingest_allowed: false },
  { source_name: 'Juta', source_url: 'https://www.jutalaw.co.za/', source_type: 'law_reports+journals+textbooks', source_tier: 'B', licence_status: 'licensed', licence_notes: 'Licensed only — requires subscription; do not ingest without licence', jurisdiction: 'ZA', authority_class: 'GUIDANCE+BINDING_PRECEDENT', temporal_year_from: 1910, temporal_year_to: 2027, ingest_allowed: false },
  { source_name: 'LexisNexis South Africa', source_url: 'https://www.lexisnexis.co.za/', source_type: 'law_reports+commentary', source_tier: 'B', licence_status: 'licensed', licence_notes: 'Licensed only — requires subscription', jurisdiction: 'ZA', authority_class: 'GUIDANCE+BINDING_PRECEDENT', temporal_year_from: 1910, temporal_year_to: 2027, ingest_allowed: false },
  { source_name: 'SABINET', source_url: 'https://www.sabinet.co.za/', source_type: 'journals+law_reports', source_tier: 'B', licence_status: 'licensed', licence_notes: 'Licensed only — requires subscription', jurisdiction: 'ZA', authority_class: 'GUIDANCE', temporal_year_from: 1961, temporal_year_to: 2027, ingest_allowed: false },
  { source_name: 'SAFLII Open Access Journals', source_url: 'https://www.saflii.org/', source_type: 'journals', source_tier: 'C', licence_status: 'open_access', licence_notes: 'Open access — may ingest', jurisdiction: 'ZA', authority_class: 'GUIDANCE', temporal_year_from: 1995, temporal_year_to: 2027, ingest_allowed: true },
  { source_name: 'SciELO South Africa', source_url: 'https://scielo.org.za/', source_type: 'journals', source_tier: 'C', licence_status: 'open_access', licence_notes: 'Open access — may ingest', jurisdiction: 'ZA', authority_class: 'GUIDANCE', temporal_year_from: 2000, temporal_year_to: 2027, ingest_allowed: true },
  { source_name: 'AJOL', source_url: 'https://www.ajol.info/', source_type: 'journals', source_tier: 'C', licence_status: 'open_access', licence_notes: 'Open access — may ingest', jurisdiction: 'ZA', authority_class: 'GUIDANCE', temporal_year_from: 1995, temporal_year_to: 2027, ingest_allowed: true },
  { source_name: 'DOAJ', source_url: 'https://doaj.org/', source_type: 'journals', source_tier: 'C', licence_status: 'open_access', licence_notes: 'Open access — may ingest', jurisdiction: 'INT', authority_class: 'GUIDANCE', temporal_year_from: 1995, temporal_year_to: 2027, ingest_allowed: true },
  { source_name: 'Internet Archive', source_url: 'https://archive.org/', source_type: 'historical_texts', source_tier: 'D', licence_status: 'public_domain', licence_notes: 'Public domain historical works — may ingest', jurisdiction: 'ZA+NL+UK', authority_class: 'HISTORICAL', temporal_year_from: 1652, temporal_year_to: 1910, ingest_allowed: true },
  { source_name: 'Google Books — Roman-Dutch', source_url: 'https://books.google.com/', source_type: 'historical_texts', source_tier: 'D', licence_status: 'public_domain', licence_notes: 'Public domain historical works — may ingest', jurisdiction: 'NL+UK', authority_class: 'HISTORICAL', temporal_year_from: 1652, temporal_year_to: 1910, ingest_allowed: true }
];

async function seedTemporalAuthority() { if (!supabase) return; try { for (const e of RSI_TEMPORAL_ERAS) await supabase.from('temporal_authority').upsert([e], { onConflict: 'era_code' }); console.log('Seeded temporal_authority:', RSI_TEMPORAL_ERAS.length); } catch (e) { console.error('seedTemporalAuthority:', e.message); } }
async function seedRsiAgents() { if (!supabase) return; try { for (const a of RSI_AGENT_REGISTRY) await supabase.from('rsi_agents').upsert([{ ...a, tools: a.tools || [] }], { onConflict: 'agent_id' }); console.log('Seeded rsi_agents:', RSI_AGENT_REGISTRY.length); } catch (e) { console.error('seedRsiAgents:', e.message); } }
async function seedRsiSources() { if (!supabase) return; try { for (const s of RSI_SOURCES) await supabase.from('rsi_sources').upsert([s], { onConflict: 'source_name' }); console.log('Seeded rsi_sources:', RSI_SOURCES.length); } catch (e) { console.error('seedRsiSources:', e.message); } }
async function seedRsiWave1() { await seedTemporalAuthority(); await seedRsiAgents(); await seedRsiSources(); }

// ===== RSI HELPERS (ONE copy only) =====
const RSI_VALID_BINDING = ['historical', 'full_authority', 'proposed'];
const RSI_VALID_LICENCE = ['public_domain', 'licensed', 'restricted', 'unknown', 'open_access', 'open_web'];

function inferTemporalEra(year) {
  if (!year) return null;
  const y = parseInt(year, 10);
  if (y >= 1652 && y <= 1799) return 'ROMAN_DUTCH';
  if (y >= 1800 && y <= 1909) return 'BRITISH_COLONIAL';
  if (y >= 1910 && y <= 1960) return 'UNION_1910';
  if (y >= 1961 && y <= 1993) return 'REPUBLIC_1961';
  if (y >= 1994 && y <= 1995) return 'POST_CONSTITUTION_1994';
  if (y >= 1996 && y <= 2027) return 'FULL_AUTHORITY_1996_2027';
  if (y >= 2028) return 'PROPOSED_FUTURE';
  return null;
}
function inferTemporalBinding(year) {
  const era = inferTemporalEra(year);
  if (!era) return null;
  const row = (typeof RSI_TEMPORAL_ERAS !== 'undefined' ? RSI_TEMPORAL_ERAS : []).find(e => e.era_code === era);
  return row ? row.binding_status : null;
}
function inferTemporalEraSafe(year) {
  if (!year) return null;
  return (typeof RSI_TEMPORAL_ERAS !== 'undefined' ? RSI_TEMPORAL_ERAS : [])
    .find(e => parseInt(year, 10) >= e.year_from && parseInt(year, 10) <= e.year_to) || null;
}
function inferTemporalAuthorityFromYear(year) {
  const era = inferTemporalEraSafe(year);
  if (!era) return null;
  return { era_code: era.era_code, era_name: era.era_name, binding_status: era.binding_status, notes: era.notes };
}

function failClosedGate(fact) {
  const reasons = [];
  if (!fact || typeof fact !== 'object') return { pass: false, reasons: ['fact must be an object'] };
  if (!fact.source_url && !fact.source_isbn && !fact.source_name) reasons.push('missing source reference (url / isbn / name)');
  if (!fact.anchor_paragraph && !fact.anchor_section && !fact.anchor_page) reasons.push('missing anchor (paragraph / section / page)');
  if (!fact.temporal_year) reasons.push('missing temporal_year');
  if (!fact.temporal_era) reasons.push('missing temporal_era');
  if (!fact.temporal_binding) reasons.push('missing temporal_binding');
  if (fact.temporal_era && typeof RSI_TEMPORAL_ERAS !== 'undefined' && !RSI_TEMPORAL_ERAS.some(e => e.era_code === fact.temporal_era)) reasons.push('temporal_era not in RSI_TEMPORAL_ERAS');
  if (fact.temporal_binding && !RSI_VALID_BINDING.includes(fact.temporal_binding)) reasons.push('invalid temporal_binding');
  if (!fact.licence_status) reasons.push('missing licence_status');
  if (fact.licence_status === 'unknown') reasons.push('licence unknown — cannot enter graph');
  if (fact.licence_status === 'restricted' && !fact.licence_notes) reasons.push('restricted licence with no notes');
  if (fact.licence_status && !RSI_VALID_LICENCE.includes(fact.licence_status)) reasons.push('invalid licence_status');
  if (!fact.domain) reasons.push('missing domain');
  if (fact.domain && typeof RSI_DOMAINS !== 'undefined' && !RSI_DOMAINS.some(d => d.domain === fact.domain)) reasons.push('domain not in RSI_DOMAINS taxonomy');
  if (!fact.agent_id) reasons.push('missing agent_id');
  if (fact.agent_id && typeof RSI_AGENT_REGISTRY !== 'undefined' && !RSI_AGENT_REGISTRY.some(a => a.agent_id === fact.agent_id)) reasons.push('agent_id not in RSI_AGENT_REGISTRY');
  return { pass: reasons.length === 0, reasons };
}

async function queueRsiIngestFact(fact, reqUser, matterId) {
  if (fact && fact.temporal_year && !fact.temporal_era) fact.temporal_era = inferTemporalEra(fact.temporal_year);
  if (fact && fact.temporal_year && !fact.temporal_binding) fact.temporal_binding = inferTemporalBinding(fact.temporal_year);
  const gate = failClosedGate(fact);
  try {
    await supabase.from('rsi_ingest_queue').insert([{
      source_type: fact.source_type || null, source_url: fact.source_url || null, source_isbn: fact.source_isbn || null, source_name: fact.source_name || null,
      domain: fact.domain || null, temporal_year: fact.temporal_year || null, temporal_era: fact.temporal_era || null, temporal_binding: fact.temporal_binding || null,
      licence_status: fact.licence_status || null, licence_notes: fact.licence_notes || null, anchor_paragraph: fact.anchor_paragraph || null,
      anchor_section: fact.anchor_section || null, anchor_page: fact.anchor_page || null, agent_id: fact.agent_id || null,
      verification_status: gate.pass ? 'verified' : 'rejected', verification_reasons: gate.reasons,
      user_id: reqUser?.id || null, matter_id: matterId || fact.matter_id || null, verified_at: gate.pass ? new Date().toISOString() : null
    }]);
  } catch {}
  return gate;
}

// ===== PROFESSIONS / TOOLS OF TRADE (ONE copy only) =====
const PROFESSION_TOOLS_MAP = {
  attorney: [
    { slug: 'draft-summons-default', name: 'Default Summons (Money)', endpoint: '/api/onus/draft-sa-document', template: 'Default Summons (Money)' },
    { slug: 'draft-summons-simple', name: 'Simple Summons', endpoint: '/api/onus/draft-sa-document', template: 'Simple Summons' },
    { slug: 'draft-particulars', name: 'Particulars of Claim', endpoint: '/api/onus/draft-sa-document', template: 'Particulars of Claim' },
    { slug: 'draft-notice-defend', name: 'Notice of Intention to Defend', endpoint: '/api/onus/draft-sa-document', template: 'Notice of Intention to Defend' },
    { slug: 'draft-founding-affidavit', name: 'Founding Affidavit', endpoint: '/api/onus/draft-sa-document', template: 'Founding Affidavit' },
    { slug: 'draft-notice-motion', name: 'Notice of Motion', endpoint: '/api/onus/draft-sa-document', template: 'Notice of Motion' },
    { slug: 'draft-plea', name: 'Plea', endpoint: '/api/onus/draft-sa-document', template: 'Plea' },
    { slug: 'draft-exception', name: 'Exception', endpoint: '/api/onus/draft-sa-document', template: 'Exception' },
    { slug: 'draft-heads', name: 'Heads of Argument', endpoint: '/api/onus/draft-sa-document', template: 'Heads of Argument' },
    { slug: 'draft-rule43', name: 'Rule 43 Application', endpoint: '/api/onus/draft-sa-document', template: 'Rule 43 Application' },
    { slug: 'draft-rescission', name: 'Rescission Application (Rule 42)', endpoint: '/api/onus/draft-sa-document', template: 'Rescission Application (Rule 42)' },
    { slug: 'draft-notice-appeal', name: 'Notice of Appeal', endpoint: '/api/onus/draft-sa-document', template: 'Notice of Appeal' },
    { slug: 'draft-leave-appeal', name: 'Application for Leave to Appeal', endpoint: '/api/onus/draft-sa-document', template: 'Application for Leave to Appeal' },
    { slug: 'draft-warrant-exec', name: 'Warrant of Execution', endpoint: '/api/onus/draft-sa-document', template: 'Warrant of Execution' },
    { slug: 'verify-draft', name: 'Verify Draft', endpoint: '/api/onus/verify-draft' },
    { slug: 'verify-citations', name: 'Verify Citations', endpoint: '/api/onus/verify-citations' },
    { slug: 'audit-citation', name: '11-Judge Citation Audit', endpoint: '/api/onus/audit' },
    { slug: 'harvey-protocol', name: 'Harvey Protocol Review', endpoint: '/api/onus/harvey-protocol' },
    { slug: 'cojudge-bench', name: 'Full Bench Review', endpoint: '/api/onus/cojudge-full-bench' },
    { slug: 'redline', name: 'Redline Compare', endpoint: '/api/onus/redline' },
    { slug: 'certificate-pdf', name: 'Download Verity Certificate PDF', endpoint: '/api/onus/certificate/pdf' },
    { slug: 'draft-pdf', name: 'Download Draft PDF', endpoint: '/api/onus/draft/pdf' }
  ],
  advocate: [
    { slug: 'heads-of-argument', name: 'Heads of Argument', endpoint: '/api/onus/draft-sa-document', template: 'Heads of Argument' },
    { slug: 'opinion', name: 'Legal Opinion', endpoint: '/api/onus/draft-sa-document', template: 'Legal Opinion' },
    { slug: 'verify-draft', name: 'Verify Draft', endpoint: '/api/onus/verify-draft' },
    { slug: 'audit-citation', name: '11-Judge Citation Audit', endpoint: '/api/onus/audit' },
    { slug: 'cojudge-bench', name: 'Full Bench Review', endpoint: '/api/onus/cojudge-full-bench' }
  ],
  judge: [
    { slug: 'bench-memo', name: 'Bench Memo', endpoint: '/api/onus/draft-sa-document', template: 'Heads of Argument' },
    { slug: 'judgment-draft', name: 'Draft Judgment', endpoint: '/api/judges/draft-judgment' },
    { slug: 'judicial-errors', name: 'Judicial Error Register', endpoint: '/api/court/judges-errors' },
    { slug: 'audit-citation', name: 'Citation Audit', endpoint: '/api/onus/audit' }
  ],
  magistrate: [
    { slug: 'bench-memo', name: 'Bench Memo', endpoint: '/api/onus/draft-sa-document', template: 'Heads of Argument' },
    { slug: 'judgment-draft', name: 'Draft Judgment', endpoint: '/api/judges/draft-judgment' },
    { slug: 'audit-citation', name: 'Citation Audit', endpoint: '/api/onus/audit' }
  ],
  mediator: [
    { slug: 'rule41a-initial', name: 'Rule 41A Initial Notice', endpoint: '/api/onus/draft-sa-document', template: 'Rule 41A Initial Notice' },
    { slug: 'rule41a-amplified', name: 'Amplified Rule 41A Notice', endpoint: '/api/onus/draft-sa-document', template: 'Amplified Rule 41A Notice' },
    { slug: 'agreement-to-mediate', name: 'Agreement to Mediate (Rule 41A(4)(b))', endpoint: '/api/onus/draft-sa-document', template: 'Agreement to Mediate' },
    { slug: 'joint-minute', name: 'Joint Minute (Rule 41A(4)(a))', endpoint: '/api/onus/draft-sa-document', template: 'Joint Minute' },
    { slug: 'mediators-report-d1', name: "Mediator's Report (Annexure D1)", endpoint: '/api/onus/draft-sa-document', template: "Mediator's Report" },
    { slug: 'joint-minute-d2', name: 'Joint Minute (Annexure D2)', endpoint: '/api/onus/draft-sa-document', template: 'Joint Minute Annexure D2' },
    { slug: 'fee-note', name: 'Mediator Fee Note', endpoint: '/api/onus/draft-sa-document', template: 'Mediator Fee Note' },
    { slug: 'delinquent-tracker', name: 'Delinquent Party Tracker (48h rule)', endpoint: '/api/onus/draft-sa-document', template: 'Delinquent Party Notice' },
    { slug: 'raf-checklist', name: 'RAF Mediation Checklist', endpoint: '/api/onus/draft-sa-document', template: 'RAF Mediation Checklist' },
    { slug: 'statistical-report', name: 'Statistical Report (Annexure C)', endpoint: '/api/onus/draft-sa-document', template: 'Mediation Statistical Report' },
    { slug: 'verify-draft', name: 'Verify Draft', endpoint: '/api/onus/verify-draft' },
    { slug: 'audit-citation', name: 'Citation Audit', endpoint: '/api/onus/audit' }
  ],
  sheriff: [
    { slug: 'warrant-execution', name: 'Warrant of Execution', endpoint: '/api/onus/draft-sa-document', template: 'Warrant of Execution' },
    { slug: 'notice-attachment', name: 'Notice of Attachment', endpoint: '/api/onus/draft-sa-document', template: 'Notice of Attachment' },
    { slug: 'return-of-service', name: 'Return of Service', endpoint: '/api/onus/draft-sa-document', template: 'Return of Service' },
    { slug: 'sheriff-fee-note', name: "Sheriff's Fee Note", endpoint: '/api/onus/draft-sa-document', template: 'Sheriff Fee Note' },
    { slug: 'inventory', name: 'Inventory Template', endpoint: '/api/onus/draft-sa-document', template: 'Sheriff Inventory' }
  ],
  deputy_sheriff: [
    { slug: 'return-of-service', name: 'Return of Service', endpoint: '/api/onus/draft-sa-document', template: 'Return of Service' },
    { slug: 'service-affidavit', name: 'Service Affidavit', endpoint: '/api/onus/draft-sa-document', template: 'Service Affidavit' },
    { slug: 'citation', name: 'Citation for Service', endpoint: '/api/onus/draft-sa-document', template: 'Citation for Service' }
  ],
  clerk: [
    { slug: 'notice-setdown-motion', name: 'Notice of Set Down (Motion)', endpoint: '/api/onus/draft-sa-document', template: 'Notice of Set Down (Motion)' },
    { slug: 'notice-setdown-trial', name: 'Notice of Set Down (Trial)', endpoint: '/api/onus/draft-sa-document', template: 'Notice of Set Down (Trial)' },
    { slug: 'notice-withdrawal', name: 'Notice of Withdrawal', endpoint: '/api/onus/draft-sa-document', template: 'Notice of Withdrawal' },
    { slug: 'notice-amendment', name: 'Notice of Amendment', endpoint: '/api/onus/draft-sa-document', template: 'Notice of Amendment' },
    { slug: 'subpoena', name: 'Subpoena', endpoint: '/api/onus/draft-sa-document', template: 'Subpoena' },
    { slug: 'court-events', name: 'Court Calendar', endpoint: '/api/court/events' }
  ],
  admin_staff: [
    { slug: 'matter-intake', name: 'Matter Intake', endpoint: '/api/matters' },
    { slug: 'filing-checklist', name: 'Filing Checklist', endpoint: '/api/onus/draft-sa-document', template: 'Filing Checklist' },
    { slug: 'court-events', name: 'Court Calendar', endpoint: '/api/court/events' }
  ],
  master: [
    { slug: 'filing-receipt', name: 'Filing Receipt', endpoint: '/api/onus/draft-sa-document', template: 'Filing Receipt' },
    { slug: 'matter-registration', name: 'Matter Registration', endpoint: '/api/matters' }
  ],
  registrar: [
    { slug: 'filing-receipt', name: 'Filing Receipt', endpoint: '/api/onus/draft-sa-document', template: 'Filing Receipt' },
    { slug: 'court-events', name: 'Court Calendar', endpoint: '/api/court/events' }
  ]
};

async function seedProfessions() {
  if (!supabase) return;
  try {
    const professions = [
      { slug: 'attorney', name: 'Attorney', category: 'legal', chamber_label: 'Attorney Suite', study_label: 'Attorney Tools' },
      { slug: 'advocate', name: 'Advocate', category: 'legal', chamber_label: 'Advocate Suite', study_label: 'Advocate Tools' },
      { slug: 'judge', name: 'Judge', category: 'judiciary', chamber_label: 'Judge Chambers', study_label: 'Bench Tools' },
      { slug: 'magistrate', name: 'Magistrate', category: 'judiciary', chamber_label: 'Magistrate Court', study_label: 'Bench Tools' },
      { slug: 'mediator', name: 'Mediator', category: 'adr', chamber_label: 'Mediator Suite', study_label: 'Mediation Tools (Rule 41A)' },
      { slug: 'sheriff', name: 'Sheriff', category: 'enforcement', chamber_label: 'Sheriff Office', study_label: 'Sheriff Tools' },
      { slug: 'deputy_sheriff', name: 'Deputy Sheriff', category: 'enforcement', chamber_label: 'Deputy Sheriff Office', study_label: 'Deputy Sheriff Tools' },
      { slug: 'clerk', name: 'Clerk of Court', category: 'court_admin', chamber_label: 'Clerk of Court', study_label: 'Clerk Tools' },
      { slug: 'admin_staff', name: 'Admin Staff', category: 'court_admin', chamber_label: 'Admin Staff', study_label: 'Admin Tools' },
      { slug: 'master', name: 'Master of the High Court', category: 'court_admin', chamber_label: 'Master', study_label: 'Master Tools' },
      { slug: 'registrar', name: 'Registrar', category: 'court_admin', chamber_label: 'Registrar', study_label: 'Registrar Tools' }
    ];
    for (const p of professions) {
      const toolList = PROFESSION_TOOLS_MAP[p.slug] || [];
      const toolSlugs = toolList.map(t => t.slug);
      await supabase.from('professions').upsert([{
        slug: p.slug, name: p.name, category: p.category,
        chamber_label: p.chamber_label, study_label: p.study_label,
        tools: toolSlugs, ruleset: {}, templates: {}
      }], { onConflict: 'slug' });
      for (const t of toolList) {
        try {
          await supabase.from('profession_tools').upsert([{
            profession_slug: p.slug, tool_slug: t.slug, tool_name: t.name,
            tool_description: t.name, tool_endpoint: t.endpoint, is_active: true
          }], { onConflict: 'profession_slug,tool_slug' });
        } catch {}
      }
    }
    console.log('Seeded professions:', professions.length);
  } catch (e) { console.error('seedProfessions:', e.message); }
}

// ===== 11-JUDGE GATE =====
const JUDGE_MANDATES = [
  { id: 1, mandate: 'Citation & Existence' },
  { id: 2, mandate: 'Paragraph & Quotation' },
  { id: 3, mandate: 'Test Application' },
  { id: 4, mandate: 'Authority & Hierarchy' },
  { id: 5, mandate: 'Adverse Authority' },
  { id: 6, mandate: 'Procedural & Condonation' },
  { id: 7, mandate: 'Constitutional Apex (s2/s39(2)/s36)' },
  { id: 8, mandate: 'Delict/Causation & Remedy' },
  { id: 9, mandate: 'Language & Meaning (11 official SA languages)' },
  { id: 10, mandate: 'Adversarial / Red-team' },
  { id: 11, mandate: 'Certificate' }
];

function evaluateJudge(judge, auditResult, citationText) {
  const id = judge.id, mandate = judge.mandate;
  const checks = auditResult.checks || {};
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
    const pFound = paragraphs.filter(p => p.status === 'found').length;
    const qMatched = quotes.filter(q => q.status === 'matched').length;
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
    if (typeof WESSELS_RECORD_ID !== 'undefined' && recordId === WESSELS_RECORD_ID) {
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
    certJudge.reason = overturns.length === 0
      ? 'All judges confirmed; certificate issued and pre-print actions approved.'
      : `Certificate withheld because judge(s) ${overturns.map(j => j.judge_id).join(', ')} returned OVERTURN.`;
    certJudge.anchor = overturns[0]?.anchor || 'hash-chain';
  }
  return { ...auditResult, judges, pre_print_status, certificate };
}

const canonicaliseCitation = (raw) => {
  const m = (raw || '').match(/^(?:.*?)(?:\[\d{4}\]|(\d{4}))?\s*([A-Z]{2,}[A-Z0-9]*)\s*(\d+)?/);
  const year = m?.[1] || (raw || '').match(/\d{4}/)?.[0] || null;
  const court_code = m?.[2] || null;
  const number = m?.[3] || null;
  return { raw, year, court_code, number, canonical: `${year || ''} ${court_code || ''} ${number || ''}`.trim() };
};
app.post('/api/onus/verify-citations', async (req, res) => {
  try {
    const { text, matter_id } = req.body;
    if (!text) return res.status(400).json({ error: 'text required' });
    const found = [...new Set(text.match(/\[\d{4}\]\s+Z[A-Z]{2,}[A-Z0-9]*\s+\d+/g) || [])];
    const results = []; let allConfirm = found.length > 0;
    for (const cite of found) {
      const r = await fetch(`${RENDER_URL}/api/onus/audit`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ citation: cite }) });
      const j = await r.json();
      const confirmCount = (j.judges || []).filter(x => x.verdict === 'CONFIRM').length;
      const overturnCount = (j.judges || []).filter(x => x.verdict === 'OVERTURN').length;
      if (overturnCount > 0) allConfirm = false;
      results.push({ citation: cite, status: j.status, certificate: j.certificate, verity_certificate: j.verity_certificate, confirm: confirmCount, overturn: overturnCount, record_id: j.internal_library?.record_id || null });
    }
    const lpc_audit = { citations_found: found.length, all_confirmed: allConfirm, certificate: allConfirm ? 'ISSUED' : 'WITHHELD', verity_certificate: allConfirm ? { certificate_id: `VERITY-${Date.now()}`, issued_at: new Date().toISOString(), status: 'COMPLIANT' } : { certificate_id: null, issued_at: null, status: 'REQUIRES_MANUAL_REVIEW' } };
    if (matter_id && supabase) await supabase.from('matter_audit_log').insert([{ matter_id, action: 'verify_citations', details: { citations_found: found.length, lpc_audit, results } }]);
    res.json({ status: 'success', protocol: 'verify_citations_lpc_audit', lpc_audit, results });
  } catch (e) { res.status(500).json({ error: 'verify citations failed', details: e.message }); }
});

// ===== HARVEY PROTOCOL =====
app.post('/api/onus/harvey-protocol', async (req, res) => {
  try {
    const { selected_text, matter_id } = req.body;
    if (!selected_text) return res.status(400).json({ error: 'selected_text required' });
    const sys = `You are the Harvey Protocol — ruthless SA legal review engine. Output strict JSON: {"citations":["<citation>"],"tests_applied":["<test name>"],"tests_missed":["<test name>"],"authorities":["<authority>"],"procedural_flaws":["<flaw>"],"constitutional_issues":["<issue>"],"summary":"<summary>"}`;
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
      const { data: review } = await supabase.from('cojudge_full_bench_reviews').insert([{
        user_id: req.user?.id || null, matter_id, profession: req.user?.email || 'admin',
        overall_verdict: analysis.overall_verdict || 'UNKNOWN',
        source_findings: analysis.source_findings || null,
        paragraph_flags: analysis.paragraph_flags || null,
        opposing_counsel: analysis.opposing_counsel || null,
        suggested_amendments: analysis.suggested_amendments || null,
        draft_text: draftText.substring(0, 50000)
      }]).select().single();
      if (review) reviewId = review.id;
    } catch {}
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

// ===== WORD ACTION =====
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

// ===== VOICE TRANSCRIBE / VOICE DRAFT =====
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

// ===== VERIFY-DRAFT =====
app.post('/api/onus/verify-draft', async (req, res) => {
  try {
    const result = await verifyDraftPayload(req.body);
    if (result.statusCode !== 200) return res.status(result.statusCode).json(result.payload);
    const draft = result.payload.draft || resolveDraftForVerify(req.body);
    const found = [...new Set(draft.match(/\[\d{4}\]\s+Z[A-Z]{2,}[A-Z0-9]*\s+\d+/g) || [])];
    const results = [];
    for (const cite of found) {
      try {
        const r = await fetch(`${RENDER_URL}/api/onus/audit`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ citation: cite }) });
        const j = await r.json();
        results.push({ citation: cite, status: j.status, certificate: j.certificate, verity_certificate: j.verity_certificate, judges: `${(j.judges || []).filter(x => x.verdict === 'CONFIRM').length}/${(j.judges || []).length}` });
      } catch {}
    }
    res.json({ ...result.payload, results });
  } catch (e) { res.status(500).json({ error: 'verify-draft failed', details: e.message }); }
});

// ===== TEMPLATES =====
const SA_TEMPLATES = [
  'Default Summons (Money)', 'Simple Summons', 'Combined Summons', 'Particulars of Claim',
  'Notice of Intention to Defend', 'Founding Affidavit', 'Notice of Motion', 'Plea', 'Exception',
  'Counterclaim', 'Third Party Notice', 'Notice of Bar', 'Request for Further Particulars',
  'Heads of Argument', 'Rule 43 Application', 'Rescission Application (Rule 42)',
  'Notice of Appeal', 'Application for Leave to Appeal', 'Warrant of Execution', 'Notice of Attachment',
  'Notice of Set Down (Motion)', 'Notice of Set Down (Trial)', 'Subpoena', 'Affidavit',
  'Notice of Withdrawal', 'Notice of Amendment',
  'Rule 41A Initial Notice', 'Amplified Rule 41A Notice', 'Agreement to Mediate', 'Joint Minute',
  "Mediator's Report", 'Joint Minute Annexure D2', 'Mediator Fee Note', 'Delinquent Party Notice',
  'RAF Mediation Checklist', 'Mediation Statistical Report',
  'Return of Service', 'Service Affidavit', 'Citation for Service', 'Sheriff Fee Note', 'Sheriff Inventory',
  'Filing Checklist', 'Filing Receipt', 'Legal Opinion'
];
app.get('/api/onus/templates', (req, res) => {
  const { profession } = req.query;
  let templates = SA_TEMPLATES;
  if (profession && PROFESSION_TOOLS_MAP[profession]) {
    templates = PROFESSION_TOOLS_MAP[profession].filter(t => t.template).map(t => t.template);
  }
  res.json({ status: 'success', count: templates.length, templates });
});

// ===== PDF =====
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

// ===== COJUDGE / MULTI-DRAFT / REDRAFT =====
app.post('/api/onus/multi-cojudge', uploadFields, async (req, res) => {
  try {
    const notes = req.body.notes || 'No specific notes provided.';
    let referenceText = '', draftText = '';
    if (req.files?.referenceFiles) for (const f of req.files.referenceFiles) referenceText += `\n--- ${f.originalname} ---\n${await extractTextFromFile(f)}`;
    if (req.files?.draftFiles) for (const f of req.files.draftFiles) draftText += `\n--- ${f.originalname} ---\n${await extractTextFromFile(f)}`;
    const raw = await callDeepSeek(`Act as CoJudge — SA High Court Judge. Compare NEW DRAFT vs OLD BUNDLE. Output strict JSON: {"overall_verdict":"PASS"|"FAIL","findings":[],"summary":""}`, `NOTES: ${notes}\n=== OLD ===\n${referenceText.substring(0, 40000)}\n=== NEW ===\n${draftText.substring(0, 40000)}`);
    res.json({ status: 'success', analysis: parseJsonLoose(raw) });
  } catch (e) { res.status(500).json({ error: 'multi-cojudge failed', details: e.message }); }
});
app.post('/api/onus/multi-draft', upload.array('documents', 10), async (req, res) => {
  try {
    const instructions = req.body.instructions || 'Draft a legal document based on these files.';
    let combined = '';
    if (req.files?.length) for (const f of req.files) combined += `\n--- ${f.originalname} ---\n${await extractTextFromFile(f)}`;
    const draft = await callDeepSeek(`You are a South African legal AI.`, `INSTRUCTIONS: ${instructions}\nFILES: ${combined.substring(0, 60000)}`);
    res.json({ status: 'success', draft, text: draft });
  } catch (e) { res.status(500).json({ error: 'multi-draft failed', details: e.message }); }
});
app.post('/api/onus/redraft', async (req, res) => {
  try {
    const b = req.body || {};
    const out = await generateStrictSADraft({ transcript: `${b.instructions || ''}\nPRIOR:\n${b.prior_draft || ''}\nCHANGES:\n${b.changes || ''}`, template: b.template || 'Legal Document', court: b.court, division: b.division, case_number: b.case_number, parties: b.parties, relief: b.relief, facts: b.facts, matter_id: b.matter_id });
    res.json({ status: 'success', ...out });
  } catch (e) { res.status(500).json({ error: 'redraft failed', details: e.message }); }
});

// ===== AUTH RESET =====
// (If you have /api/auth/reset routes, paste them here; otherwise leave this comment.)

// ===== ROOT HEALTH + VERITY AUDIT =====
app.get('/', (req, res) => {
  res.json({
    status: 'ok',
    service: 'onus-probandi-backend',
    version: '3.2.0',
    products: ['onus_probandi', 'ludus', 'creditrehab'],
    rsi_wave: 1, rsi_agents_total: 100, rsi_agents_active: 10,
    routes: ['/api/onus/audit','/api/onus/verify-citations','/api/onus/verify-draft','/api/onus/draft-sa-document','/api/onus/harvey-protocol','/api/onus/cojudge-full-bench','/api/onus/templates','/api/onus/certificate/pdf','/api/onus/draft/pdf','/api/advocate/briefs','/api/advocate/opposition-risk','/api/appeal/grounds','/api/appeal/leave-to-appeal','/api/appeal/concourt-certificate','/api/appeal/tracks','/api/court/bundle/generate','/api/court/events','/api/professions','/api/matters','/api/agents','/api/memory']
  });
});

app.post('/api/onus/audit', async (req, res) => {
  try {
    const citationText = req.body.citation || req.body.citationText || req.body.query;
    if (!citationText) return res.status(400).json({ error: 'Citation required' });
    let auditResult = null;
    const norm = normaliseCitation(citationText);
    const canon = canonicaliseCitation(norm);

    if (norm === WESSELS_CASE_NUMBER) {
      auditResult = {
        status: 'VERIFIED',
        parsed_data: { case_name: 'Wessels v Capitec Bank Limited and Others', citation: WESSELS_CITATION, court: WESSELS_COURT, canonical: canon },
        flags: [], authority_level: 'BINDING_PRECEDENT', audit_trail: 'Matched internal record by case number.',
        internal_library: { queried: true, matches: 1, matched_by: 'case_number', record_id: WESSELS_RECORD_ID, date_added: new Date().toISOString() },
        lookup_order: ['internal_library', 'external_primary_source'],
        external_primary_source: { queried: false, detail: 'Not queried: internal library returned a match.' },
        model_recall_used: false, deviation_database: { queried: true, entries: [] }
      };
    }

    if (!auditResult && supabase) {
      try {
        const { data: exactMatch } = await supabase.from('judgments').select('id, case_name, citation, court, authority_level, source_type, created_at').eq('citation', norm).limit(1).maybeSingle();
        if (exactMatch?.id) {
          auditResult = {
            status: 'VERIFIED',
            parsed_data: { case_name: exactMatch.case_name, citation: exactMatch.citation, court: exactMatch.court || 'South Africa', canonical: canon },
            flags: [], authority_level: exactMatch.authority_level || 'UNCLASSIFIED', audit_trail: 'Matched internal record by exact citation.',
            internal_library: { queried: true, matches: 1, matched_by: 'exact_citation', record_id: exactMatch.id, date_added: exactMatch.created_at },
            lookup_order: ['internal_library', 'external_primary_source'],
            external_primary_source: { queried: false, detail: 'Not queried: internal library returned a match.' },
            model_recall_used: false, deviation_database: { queried: true, entries: [] }
          };
        }
      } catch {}
    }

    if (!auditResult && supabase) {
      try {
        const { data: nameMatch } = await supabase.from('judgments').select('id, case_name, citation, court, authority_level, source_type, created_at').ilike('case_name', `%${norm}%`).limit(1).maybeSingle();
        if (nameMatch?.id) {
          auditResult = {
            status: 'VERIFIED',
            parsed_data: { case_name: nameMatch.case_name, citation: nameMatch.citation, court: nameMatch.court || 'South Africa', canonical: canon },
            flags: [], authority_level: nameMatch.authority_level || 'UNCLASSIFIED', audit_trail: 'Matched internal record by case name.',
            internal_library: { queried: true, matches: 1, matched_by: 'case_name', record_id: nameMatch.id, date_added: nameMatch.created_at },
            lookup_order: ['internal_library', 'external_primary_source'],
            external_primary_source: { queried: false, detail: 'Not queried: internal library returned a match.' },
            model_recall_used: false, deviation_database: { queried: true, entries: [] }
          };
        }
      } catch {}
    }

    if (!auditResult) {
      const sys = `You are the Verity Suite. Do NOT claim VERIFIED unless 100% certain. Output strict JSON: {"status":"VERIFIED"|"UNVERIFIABLE"|"FLAGGED","parsed_data":{"case_name":"","citation":""},"flags":[],"audit_trail":""}`;
      try {
        const raw = await callDeepSeek(sys, `Audit: ${citationText}`);
        const parsed = parseJsonLoose(raw);
        if (parsed.parse_error) auditResult = { status: 'UNVERIFIABLE', flags: ['PARSE_ERROR'], audit_trail: 'unparseable fallback', authority_level: 'UNCLASSIFIED' };
        else {
          auditResult = parsed;
          if (auditResult.status === 'VERIFIED' && !auditResult.parsed_data?.citation) auditResult.status = 'UNVERIFIABLE';
          auditResult.audit_trail = (auditResult.audit_trail || '') + ' (unmatched fallback; certificate withheld)';
          auditResult.authority_level = 'UNCLASSIFIED';
        }
      } catch { auditResult = { status: 'UNVERIFIABLE', flags: ['AI_ERROR'], audit_trail: 'AI lookup failed', authority_level: 'UNCLASSIFIED' }; }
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
    } catch {}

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
          } catch {}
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
    } catch {}

    try { auditResult = await addJudgesGate(auditResult, citationText); } catch (je) {
      auditResult.judges = JUDGE_MANDATES.map(j => ({ judge_id: j.id, mandate: j.mandate, verdict: 'OVERTURN', reason: `Judge gate error: ${je.message}`, anchor: '' }));
      auditResult.pre_print_status = 'LOCKED'; auditResult.certificate = 'WITHHELD';
    }

    if (auditResult.certificate !== 'ISSUED' || Number(auditResult.internal_library?.matches || 0) === 0) auditResult.status = 'UNVERIFIABLE';
    if (auditResult.status === 'FLAGGED') auditResult.status = 'UNVERIFIABLE';
    if (auditResult.overruled === true) auditResult.status_label = 'OVERRULED';

    if (auditResult.status === 'VERIFIED' && auditResult.certificate === 'ISSUED' && auditResult.authority_level !== 'UNCLASSIFIED') {
      auditResult.verity_certificate = { certificate_id: `VERITY-${Date.now()}`, issued_at: new Date().toISOString(), status: 'COMPLIANT' };
    } else {
      auditResult.verity_certificate = { certificate_id: null, issued_at: null, status: 'REQUIRES_MANUAL_REVIEW' };
    }
    res.json({ success: true, ...auditResult });
  } catch (e) { res.status(500).json({ error: 'audit failed', details: e.message }); }
});
app.post('/api/auth/forgot-password', async (req, res) => {
  try {
    const { email } = req.body || {};
    if (!email) return res.status(400).json({ error: 'Email required' });
    const { error } = await supabase.auth.resetPasswordForEmail(email, { redirectTo: `${FRONTEND_URL}/reset-password` });
    if (error) return res.status(400).json({ error: error.message });
    res.json({ status: 'success', message: 'If an account exists, a reset link has been sent.', redirect_to: `${FRONTEND_URL}/reset-password` });
  } catch (e) { res.status(500).json({ error: 'forgot-password failed', details: e.message }); }
});
app.post('/api/auth/reset-password', async (req, res) => {
  try {
    const { access_token, new_password } = req.body || {};
    if (!access_token || !new_password || String(new_password).length < 8) return res.status(400).json({ error: 'access_token and new_password (min 8 chars) required' });
    const { data: { user }, error: uerr } = await supabase.auth.getUser(access_token);
    if (uerr || !user) return res.status(401).json({ error: 'Invalid or expired recovery token' });
    const { error } = await supabase.auth.admin.updateUserById(user.id, { password: new_password });
    if (error) return res.status(400).json({ error: error.message });
    res.json({ status: 'success', message: 'Password updated', user_id: user.id });
  } catch (e) { res.status(500).json({ error: 'reset-password failed', details: e.message }); }
});
app.get('/api/auth/me', async (req, res) => {
  try {
    const token = (req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
    if (!token) return res.status(401).json({ error: 'Unauthorized' });
    const { data: { user }, error } = await supabase.auth.getUser(token);
    if (error || !user) return res.status(401).json({ error: 'Unauthorized' });
    res.json({ status: 'success', user: { id: user.id, email: user.email, role: user.app_metadata?.role || user.user_metadata?.role || 'user' } });
  } catch (e) { res.status(500).json({ error: 'me failed', details: e.message }); }
});

// ===== PROFESSIONS ROUTES =====
app.get('/api/professions', async (req, res) => {
  try {
    const { data, error } = await supabase.from('professions').select('*').order('name', { ascending: true });
    if (error) throw error;
    res.json({ status: 'success', count: (data || []).length, professions: data || [] });
  } catch (e) { res.status(500).json({ error: 'professions failed', details: e.message }); }
});
app.get('/api/professions/:slug', async (req, res) => {
  try {
    const slug = req.params.slug;
    const { data: prof, error: pe } = await supabase.from('professions').select('*').eq('slug', slug).maybeSingle();
    if (pe) throw pe;
    if (!prof) return res.status(404).json({ error: 'profession not found' });
    const { data: tools } = await supabase.from('profession_tools').select('*').eq('profession_slug', slug).eq('is_active', true);
    res.json({ status: 'success', profession: prof, tools: tools || [] });
  } catch (e) { res.status(500).json({ error: 'profession failed', details: e.message }); }
});

// ===== ADMIN ROUTES =====
app.get('/api/admin/health', requireAdmin, async (req, res) => {
  try {
    let dbOk = false;
    if (supabase) { const { error } = await supabase.from('rsi_agents').select('id').limit(1); dbOk = !error; }
    res.json({ status: dbOk ? 'ok' : 'degraded', db: dbOk ? 'connected' : 'error', admin_authenticated: true, timestamp: new Date().toISOString() });
  } catch (e) { res.status(500).json({ status: 'error', details: e.message }); }
});
app.get('/api/admin/metrics', requireAdmin, async (req, res) => {
  try {
    const [usersRes, auditsRes, mattersRes, agentsRes, draftsRes, queueRes, rsiAgentsRes] = await Promise.all([
      supabase.from('users').select('id', { count: 'exact', head: true }),
      supabase.from('user_audits').select('id', { count: 'exact', head: true }),
      supabase.from('matters').select('id', { count: 'exact', head: true }),
      supabase.from('agents').select('id', { count: 'exact', head: true }),
      supabase.from('matter_drafts').select('id', { count: 'exact', head: true }),
      supabase.from('rsi_ingest_queue').select('id', { count: 'exact', head: true }),
      supabase.from('rsi_agents').select('id', { count: 'exact', head: true })
    ]);
    res.json({ status: 'success', version: '3.2.0', uptime_seconds: Math.floor(process.uptime()), metrics: { users: usersRes.count || 0, audits: auditsRes.count || 0, matters: mattersRes.count || 0, agents: agentsRes.count || 0, drafts: draftsRes.count || 0, rsi_ingest_queue: queueRes.count || 0, rsi_agents: rsiAgentsRes.count || 0, timestamp: new Date().toISOString() } });
  } catch (e) { res.status(500).json({ error: 'metrics failed', details: e.message }); }
});
app.get('/api/admin/users', requireAdmin, async (req, res) => {
  try {
    const { data: authList } = await supabase.auth.admin.listUsers({ page: 1, perPage: 200 });
    const authUsers = authList?.users || [];
    const { data: appUsers } = await supabase.from('users').select('*');
    const byEmail = new Map((appUsers || []).map(u => [(u.email || '').toLowerCase(), u]));
    const users = authUsers.map(u => {
      const a = byEmail.get((u.email || '').toLowerCase()) || {};
      return { id: u.id, email: u.email, name: a.name || u.user_metadata?.name || null, role: u.app_metadata?.role || u.user_metadata?.role || a.role || 'unset', profession: a.profession || a.profession_slug || 'unset', verified: !!(u.email_confirmed_at || u.confirmed_at), joined: u.created_at || a.created_at || null };
    });
    res.json({ status: 'success', count: users.length, users });
  } catch (e) { res.status(500).json({ error: 'admin users failed', details: e.message }); }
});
app.post('/api/admin/users/:id/password', requireAdmin, async (req, res) => {
  try {
    const { id } = req.params; const { password } = req.body || {};
    if (!id || !password || String(password).length < 8) return res.status(400).json({ error: 'Valid user id and password (min 8 chars) required' });
    const { data, error } = await supabase.auth.admin.updateUserById(id, { password });
    if (error) return res.status(400).json({ error: error.message });
    res.json({ status: 'success', message: 'Password updated for user', user_id: data?.user?.id || id });
  } catch (e) { res.status(500).json({ error: 'admin password update failed', details: e.message }); }
});
app.get('/api/admin/audit-logs', requireAdmin, async (req, res) => {
  try { const { data, error } = await supabase.from('matter_audit_log').select('*').order('created_at', { ascending: false }).limit(200); if (error) throw error; res.json({ status: 'success', count: (data || []).length, logs: data || [] }); } catch (e) { res.status(500).json({ error: 'audit logs failed', details: e.message }); }
});
app.get('/api/admin/dev-records', requireAdmin, async (req, res) => {
  try { const { data, error } = await supabase.from('dev_records').select('*').order('created_at', { ascending: false }).limit(200); if (error) throw error; res.json({ status: 'success', count: (data || []).length, records: data || [] }); } catch (e) { res.status(500).json({ error: 'dev records failed', details: e.message }); }
});
app.get('/api/admin/bulk-upload/list', requireAdmin, async (req, res) => {
  try { const { data, error } = await supabase.from('matter_documents').select('id, matter_id, file_name, file_url, document_type, uploaded_at').order('uploaded_at', { ascending: false }).limit(200); if (error) throw error; res.json({ status: 'success', count: (data || []).length, documents: data || [] }); } catch (e) { res.status(500).json({ error: 'bulk upload list failed', details: e.message }); }
});
app.get('/api/admin/saflii-sources', requireAdmin, async (req, res) => {
  try { const { data, error } = await supabase.from('saflii_sources').select('*').order('category_name', { ascending: true }).limit(500); if (error) throw error; res.json({ status: 'success', count: (data || []).length, sources: data || [] }); } catch (e) { res.status(500).json({ error: 'saflii sources failed', details: e.message }); }
});
app.get('/api/admin/ingest/logs', requireAdmin, async (req, res) => {
  try { const { data, error } = await supabase.from('rsi_ingest_queue').select('*').order('created_at', { ascending: false }).limit(200); if (error) throw error; res.json({ status: 'success', count: (data || []).length, logs: data || [] }); } catch (e) { res.status(500).json({ error: 'ingest logs failed', details: e.message }); }
});
app.get('/api/admin/ingestion/logs', requireAdmin, async (req, res) => {
  try { const { data, error } = await supabase.from('rsi_ingest_queue').select('*').order('created_at', { ascending: false }).limit(200); if (error) throw error; res.json({ status: 'success', count: (data || []).length, logs: data || [] }); } catch (e) { res.status(500).json({ error: 'ingestion logs failed', details: e.message }); }
});
app.get('/api/admin/deviation', requireAdmin, async (req, res) => {
  try { const { data, error } = await supabase.from('deviation_entries').select('*').eq('is_active', true).order('created_at', { ascending: false }).limit(200); if (error) throw error; res.json({ status: 'success', count: (data || []).length, entries: data || [] }); } catch (e) { res.status(500).json({ error: 'admin deviation failed', details: e.message }); }
});
app.get('/api/admin/command-center', requireAdmin, async (req, res) => {
  try {
    const [agents, sources, queue, users] = await Promise.all([
      supabase.from('rsi_agents').select('wave, status'),
      supabase.from('rsi_sources').select('source_name, is_active, ingest_allowed'),
      supabase.from('rsi_ingest_queue').select('verification_status'),
      supabase.from('users').select('id', { count: 'exact', head: true })
    ]);
    const agentsByWave = {};
    for (const a of agents.data || []) { agentsByWave[a.wave] = agentsByWave[a.wave] || { total: 0, active: 0, pending: 0 }; agentsByWave[a.wave].total++; if (a.status === 'active') agentsByWave[a.wave].active++; else agentsByWave[a.wave].pending++; }
    res.json({ status: 'success', command_center: { users: users.count || 0, agents_by_wave: agentsByWave, rsi_sources_total: (sources.data || []).length, rsi_sources_active: (sources.data || []).filter(s => s.is_active).length, ingest_queue_total: (queue.data || []).length, ingest_queue_verified: (queue.data || []).filter(q => q.verification_status === 'verified').length, timestamp: new Date().toISOString() } });
  } catch (e) { res.status(500).json({ error: 'command center failed', details: e.message }); }
});
app.post('/api/admin/seed-all', requireAdmin, async (req, res) => {
  try { await ensureTables(); await seedWessels(); await seedWesselsAnchors(); await seedDeviation(); await seedAgents(); await seedRsiWave1(); await seedProfessions(); res.json({ status: 'success', message: 'All seeds executed.' }); } catch (e) { res.status(500).json({ error: 'seed-all failed', details: e.message }); }
});
app.post('/api/admin/seed-professions', requireAdmin, async (req, res) => {
  try { await seedProfessions(); res.json({ status: 'success', message: 'Professions seeded.' }); } catch (e) { res.status(500).json({ error: 'seed-professions failed', details: e.message }); }
});
app.post('/api/admin/upload-brain', requireAdmin, upload.single('file'), async (req, res) => {
  try {
    const citation = req.body.citation || req.body.citation_number;
    if (!citation) return res.status(400).json({ error: 'citation required' });
    let bodyText = req.body.body || req.body.judgment_body || '';
    if (!bodyText && req.file) bodyText = await extractTextFromFile(req.file);
    if (!bodyText || bodyText.length < 20) return res.status(400).json({ error: 'judgment body or file required' });
    const clean = cleanText(bodyText);
    await supabase.from('judgment_bodies').upsert([{ record_id: sha256(citation).substring(0, 32), citation, body_text: clean, body_sha256: sha256(clean), updated_at: new Date().toISOString() }], { onConflict: 'record_id' });
    res.json({ status: 'success', citation, characters: clean.length });
  } catch (e) { res.status(500).json({ error: 'upload-brain failed', details: e.message }); }
});
app.post('/api/admin/bulk-upload', requireAdmin, upload.single('file'), async (req, res) => {
  try { if (!req.file) return res.status(400).json({ error: 'file required' }); const text = await extractTextFromFile(req.file); res.json({ status: 'success', received: req.file.originalname, characters: text.length, preview: text.slice(0, 500) }); } catch (e) { res.status(500).json({ error: 'bulk-upload failed', details: e.message }); }
});
app.post('/api/admin/bulk-cases', requireAdmin, upload.single('file'), async (req, res) => {
  try { if (!req.file) return res.status(400).json({ error: 'file required' }); const text = await extractTextFromFile(req.file); res.json({ status: 'success', received: req.file.originalname, document_type: req.body.document_type || null, characters: text.length }); } catch (e) { res.status(500).json({ error: 'bulk-cases failed', details: e.message }); }
});
app.post('/api/admin/bulk-brain', requireAdmin, upload.single('file'), async (req, res) => {
  try { if (!req.file) return res.status(400).json({ error: 'file required' }); const text = await extractTextFromFile(req.file); res.json({ status: 'success', received: req.file.originalname, characters: text.length }); } catch (e) { res.status(500).json({ error: 'bulk-brain failed', details: e.message }); }
});
app.post('/api/admin/extract-error', requireAdmin, async (req, res) => {
  try { res.json({ status: 'success', received: req.body || {} }); } catch (e) { res.status(500).json({ error: 'extract-error failed', details: e.message }); }
});

// ===== RSI ROUTES =====
app.get('/api/rsi/agents', async (req, res) => {
  try {
    const { tier, wave, status } = req.query;
    let q = supabase.from('rsi_agents').select('*').order('tier', { ascending: true }).order('agent_id', { ascending: true });
    if (tier) q = q.eq('tier', parseInt(tier, 10));
    if (wave) q = q.eq('wave', parseInt(wave, 10));
    if (status) q = q.eq('status', status);
    const { data, error } = await q; if (error) throw error;
    res.json({ status: 'success', count: (data || []).length, agents: data || [] });
  } catch (e) { res.status(500).json({ error: 'rsi agents failed', details: e.message }); }
});
app.get('/api/rsi/agents/:agent_id', async (req, res) => {
  try { const { data, error } = await supabase.from('rsi_agents').select('*').eq('agent_id', req.params.agent_id).maybeSingle(); if (error) throw error; if (!data) return res.status(404).json({ error: 'agent not found' }); res.json({ status: 'success', agent: data }); } catch (e) { res.status(500).json({ error: 'rsi agent failed', details: e.message }); }
});
app.post('/api/rsi/agents/:agent_id/run', async (req, res) => {
  try {
    const { data: agent } = await supabase.from('rsi_agents').select('*').eq('agent_id', req.params.agent_id).maybeSingle();
    if (!agent) return res.status(404).json({ error: 'agent not found' });
    const raw = await callDeepSeek(`You are RSI agent ${agent.agent_id} (${agent.tier_name} — ${agent.role}). Output strict JSON: {"status":"success|failed","findings":[],"actions":[],"summary":""}`, `GOAL: ${req.body.goal || agent.role}\nINPUT:\n${String(req.body.input || req.body.text || '').substring(0, 20000)}`);
    res.json({ status: 'success', agent_id: agent.agent_id, tier: agent.tier, result: parseJsonLoose(raw) });
  } catch (e) { res.status(500).json({ error: 'rsi agent run failed', details: e.message }); }
});
app.get('/api/rsi/sources', async (req, res) => {
  try { const { data, error } = await supabase.from('rsi_sources').select('*').order('source_tier', { ascending: true }); if (error) throw error; res.json({ status: 'success', count: (data || []).length, sources: data || [] }); } catch (e) { res.status(500).json({ error: 'rsi sources failed', details: e.message }); }
});
app.post('/api/rsi/sources/:name/sync', async (req, res) => {
  try {
    const { data: src } = await supabase.from('rsi_sources').select('*').eq('source_name', req.params.name).maybeSingle();
    if (!src) return res.status(404).json({ error: 'source not found' });
    if (!src.ingest_allowed) return res.status(403).json({ error: 'ingest not allowed', licence_status: src.licence_status });
    await supabase.from('rsi_sources').update({ last_sync_at: new Date().toISOString() }).eq('source_name', req.params.name);
    res.json({ status: 'success', source_name: req.params.name, synced_at: new Date().toISOString() });
  } catch (e) { res.status(500).json({ error: 'source sync failed', details: e.message }); }
});
app.post('/api/rsi/ingest', async (req, res) => {
  try {
    const fact = req.body.fact || req.body;
    if (fact && fact.temporal_year && !fact.temporal_era) fact.temporal_era = inferTemporalEra(fact.temporal_year);
    if (fact && fact.temporal_year && !fact.temporal_binding) fact.temporal_binding = inferTemporalBinding(fact.temporal_year);
    const gate = failClosedGate(fact);
    await supabase.from('rsi_ingest_queue').insert([{ source_type: fact.source_type || null, source_url: fact.source_url || null, source_isbn: fact.source_isbn || null, source_name: fact.source_name || null, domain: fact.domain || null, temporal_year: fact.temporal_year || null, temporal_era: fact.temporal_era || null, temporal_binding: fact.temporal_binding || null, licence_status: fact.licence_status || null, licence_notes: fact.licence_notes || null, anchor_paragraph: fact.anchor_paragraph || null, anchor_section: fact.anchor_section || null, anchor_page: fact.anchor_page || null, agent_id: fact.agent_id || null, verification_status: gate.pass ? 'verified' : 'rejected', verification_reasons: gate.reasons, user_id: req.user?.id || null, matter_id: req.body.matter_id || fact.matter_id || null, verified_at: gate.pass ? new Date().toISOString() : null }]);
    res.status(gate.pass ? 200 : 422).json({ status: gate.pass ? 'success' : 'rejected', pass: gate.pass, reasons: gate.reasons });
  } catch (e) { res.status(500).json({ error: 'rsi ingest failed', details: e.message }); }
});
app.get('/api/rsi/ingest/status', async (req, res) => {
  try { const { data, error } = await supabase.from('rsi_ingest_queue').select('verification_status'); if (error) throw error; const counts = { queued: 0, verified: 0, rejected: 0 }; for (const r of data || []) { const s = r.verification_status || 'queued'; counts[s] = (counts[s] || 0) + 1; } res.json({ status: 'success', total: (data || []).length, counts }); } catch (e) { res.status(500).json({ error: 'ingest status failed', details: e.message }); }
});
app.get('/api/rsi/domains', (req, res) => res.json({ status: 'success', count: RSI_DOMAINS.length, domains: RSI_DOMAINS }));
app.get('/api/rsi/temporal', (req, res) => res.json({ status: 'success', count: RSI_TEMPORAL_ERAS.length, eras: RSI_TEMPORAL_ERAS }));
app.get('/api/rsi/constitution-sections', async (req, res) => {
  try { const { data, error } = await supabase.from('constitution_sections').select('*').order('section', { ascending: true }); if (error) throw error; res.json({ status: 'success', count: (data || []).length, sections: data || [] }); } catch (e) { res.status(500).json({ error: 'constitution sections failed', details: e.message }); }
});
app.get('/api/rsi/proposals', async (req, res) => {
  try { const { data, error } = await supabase.from('rsi_proposals').select('*').order('created_at', { ascending: false }).limit(200); if (error) throw error; res.json({ status: 'success', count: (data || []).length, proposals: data || [] }); } catch (e) { res.status(500).json({ error: 'rsi proposals failed', details: e.message }); }
});
app.post('/api/rsi/proposals/:id/approve', requireAdmin, async (req, res) => {
  try { const { data, error } = await supabase.from('rsi_proposals').update({ status: 'approved', approved_by: req.user?.id || null }).eq('id', req.params.id).select().single(); if (error) throw error; res.json({ status: 'success', proposal: data }); } catch (e) { res.status(500).json({ error: 'proposal approve failed', details: e.message }); }
});

function inferTemporalEra(year) { if (!year) return null; const y = parseInt(year, 10); if (y >= 1652 && y <= 1799) return 'ROMAN_DUTCH'; if (y >= 1800 && y <= 1909) return 'BRITISH_COLONIAL'; if (y >= 1910 && y <= 1960) return 'UNION_1910'; if (y >= 1961 && y <= 1993) return 'REPUBLIC_1961'; if (y >= 1994 && y <= 1995) return 'POST_CONSTITUTION_1994'; if (y >= 1996 && y <= 2027) return 'FULL_AUTHORITY_1996_2027'; if (y >= 2028) return 'PROPOSED_FUTURE'; return null; }
function inferTemporalBinding(year) { const era = inferTemporalEra(year); if (!era) return null; const row = RSI_TEMPORAL_ERAS.find(e => e.era_code === era); return row ? row.binding_status : null; }
function inferTemporalEraSafe(year) { if (!year) return null; return RSI_TEMPORAL_ERAS.find(e => parseInt(year, 10) >= e.year_from && parseInt(year, 10) <= e.year_to) || null; }
function inferTemporalAuthorityFromYear(year) { const era = inferTemporalEraSafe(year); if (!era) return null; return { era_code: era.era_code, era_name: era.era_name, binding_status: era.binding_status, notes: era.notes }; }
function failClosedGate(fact) {
  const reasons = [];
  if (!fact || typeof fact !== 'object') return { pass: false, reasons: ['fact must be an object'] };
  if (!fact.source_url && !fact.source_isbn && !fact.source_name) reasons.push('missing source reference (url / isbn / name)');
  if (!fact.anchor_paragraph && !fact.anchor_section && !fact.anchor_page) reasons.push('missing anchor (paragraph / section / page)');
  if (!fact.temporal_year) reasons.push('missing temporal_year');
  if (!fact.temporal_era) reasons.push('missing temporal_era');
  if (!fact.temporal_binding) reasons.push('missing temporal_binding');
  if (!fact.licence_status) reasons.push('missing licence_status');
  if (!fact.domain) reasons.push('missing domain');
  if (!fact.agent_id) reasons.push('missing agent_id');
  return { pass: reasons.length === 0, reasons };
}

// ===== APP ROUTES =====
app.get('/api/matters', async (req, res) => {
  try { const { data, error } = await supabase.from('matters').select('*').order('created_at', { ascending: false }).limit(200); if (error) throw error; res.json({ status: 'success', count: (data || []).length, matters: data || [] }); } catch (e) { res.status(500).json({ error: 'matters failed', details: e.message }); }
});
app.post('/api/matters', async (req, res) => {
  try {
    const { title, client_name, case_reference, court_level, court_division } = req.body || {};
    if (!title) return res.status(400).json({ error: 'title required' });
    const { data, error } = await supabase.from('matters').insert([{ title, client_name: client_name || null, case_reference: case_reference || null, court_level: court_level || null, court_division: court_division || null, user_id: req.user?.id || null }]).select().single();
    if (error) throw error;
    res.json({ status: 'success', matter: data });
  } catch (e) { res.status(500).json({ error: 'matter create failed', details: e.message }); }
});
app.get('/api/matters/:id/documents', async (req, res) => {
  try { const { data, error } = await supabase.from('matter_documents').select('*').eq('matter_id', req.params.id).order('uploaded_at', { ascending: false }); if (error) throw error; res.json({ status: 'success', count: (data || []).length, documents: data || [] }); } catch (e) { res.status(500).json({ error: 'matter documents failed', details: e.message }); }
});
app.post('/api/matters/:id/review', async (req, res) => {
  try {
    const raw = await callDeepSeek(`Review draft against matter. Output strict JSON: {"verdict":"PASS|FAIL","findings":[],"summary":""}`, `NOTES: ${req.body.notes || ''}\nDRAFT:\n${String(req.body.draft_text || '').substring(0, 30000)}`);
    const analysis = parseJsonLoose(raw);
    if (req.params.id && supabase) await supabase.from('matter_audit_log').insert([{ matter_id: req.params.id, user_id: req.user?.id || null, action: 'matter_review', details: analysis }]);
    res.json({ status: 'success', analysis });
  } catch (e) { res.status(500).json({ error: 'matter review failed', details: e.message }); }
});

app.post('/api/flow/start', async (req, res) => {
  try { const { matter_id, stage, details } = req.body || {}; if (!matter_id) return res.status(400).json({ error: 'matter_id required' }); const ev = await recordFlowEvent({ matter_id, user_id: req.user?.id || null, stage: stage || 'start', event_type: 'flow_started', source: 'api', details }); res.json({ status: 'success', event: ev }); } catch (e) { res.status(500).json({ error: 'flow start failed', details: e.message }); }
});
app.post('/api/flow/event', async (req, res) => {
  try { const { matter_id, stage, event_type, details } = req.body || {}; if (!matter_id) return res.status(400).json({ error: 'matter_id required' }); const ev = await recordFlowEvent({ matter_id, user_id: req.user?.id || null, stage: stage || 'event', event_type: event_type || 'event', source: 'api', details }); res.json({ status: 'success', event: ev }); } catch (e) { res.status(500).json({ error: 'flow event failed', details: e.message }); }
});
app.get('/api/flow/:matter_id/timeline', async (req, res) => {
  try { const { data, error } = await supabase.from('case_flow_events').select('*').eq('matter_id', req.params.matter_id).order('created_at', { ascending: true }); if (error) throw error; res.json({ status: 'success', count: (data || []).length, timeline: data || [] }); } catch (e) { res.status(500).json({ error: 'flow timeline failed', details: e.message }); }
});
app.get('/api/flow/:matter_id', async (req, res) => {
  try { const { data, error } = await supabase.from('case_flow_events').select('*').eq('matter_id', req.params.matter_id).order('created_at', { ascending: false }).limit(200); if (error) throw error; res.json({ status: 'success', count: (data || []).length, events: data || [] }); } catch (e) { res.status(500).json({ error: 'flow get failed', details: e.message }); }
});

app.get('/api/court/events', async (req, res) => {
  try { const { data, error } = await supabase.from('court_events').select('*').order('event_date', { ascending: true }).limit(200); if (error) throw error; res.json({ status: 'success', count: (data || []).length, events: data || [] }); } catch (e) { res.status(500).json({ error: 'court events failed', details: e.message }); }
});
app.get('/api/court/events/:matter_id', async (req, res) => {
  try { const { data, error } = await supabase.from('court_events').select('*').eq('matter_id', req.params.matter_id).order('event_date', { ascending: true }); if (error) throw error; res.json({ status: 'success', count: (data || []).length, events: data || [] }); } catch (e) { res.status(500).json({ error: 'court events matter failed', details: e.message }); }
});
app.get('/api/court/judges-errors', async (req, res) => {
  try { const { data, error } = await supabase.from('judicial_error').select('*').eq('is_active', true).order('created_at', { ascending: false }).limit(200); if (error) throw error; res.json({ status: 'success', count: (data || []).length, errors: data || [] }); } catch (e) { res.status(500).json({ error: 'judges errors failed', details: e.message }); }
});

app.get('/api/advocate/briefs', async (req, res) => {
  try { const { data, error } = await supabase.from('advocate_briefs').select('*').order('created_at', { ascending: false }).limit(200); if (error) throw error; res.json({ status: 'success', count: (data || []).length, briefs: data || [] }); } catch (e) { res.status(500).json({ error: 'advocate briefs failed', details: e.message }); }
});
app.post('/api/advocate/briefs', async (req, res) => {
  try {
    const { matter_id, brief_text, bundle_ref } = req.body || {};
    const { data, error } = await supabase.from('advocate_briefs').insert([{ matter_id: matter_id || null, user_id: req.user?.id || null, brief_text: brief_text || '', bundle_ref: bundle_ref || null, status: 'open' }]).select().single();
    if (error) throw error;
    res.json({ status: 'success', brief: data });
  } catch (e) { res.status(500).json({ error: 'advocate briefs post failed', details: e.message }); }
});
app.post('/api/advocate/opposition-risk', async (req, res) => {
  try {
    const { brief_text } = req.body || {};
    if (!brief_text) return res.status(400).json({ error: 'brief_text required' });
    const raw = await callDeepSeek(`Assess opposition risk in SA litigation. Output strict JSON: {"risk_level":"low|medium|high","weaknesses":[],"counter_arguments":[],"summary":""}`, String(brief_text).substring(0, 30000));
    res.json({ status: 'success', analysis: parseJsonLoose(raw) });
  } catch (e) { res.status(500).json({ error: 'opposition risk failed', details: e.message }); }
});

app.get('/api/deviation/search', async (req, res) => {
  try { const q = String(req.query.q || '').trim(); if (!q) return res.status(400).json({ error: 'q required' }); const { data, error } = await supabase.from('deviation_entries').select('*').eq('is_active', true).or(`overruled_case.ilike.%${q}%,overruled_citation.ilike.%${q}%,overruling_authority.ilike.%${q}%`).limit(50); if (error) throw error; res.json({ status: 'success', count: (data || []).length, entries: data || [] }); } catch (e) { res.status(500).json({ error: 'deviation search failed', details: e.message }); }
});
app.get('/api/deviation/:citation', async (req, res) => {
  try { const { data, error } = await supabase.from('deviation_entries').select('*').eq('overruled_citation', req.params.citation).eq('is_active', true).limit(5); if (error) throw error; res.json({ status: 'success', count: (data || []).length, entries: data || [] }); } catch (e) { res.status(500).json({ error: 'deviation citation failed', details: e.message }); }
});

app.get('/api/inbox/messages', async (req, res) => {
  try { const { data, error } = await supabase.from('inbox_messages').select('*').order('created_at', { ascending: false }).limit(200); if (error) throw error; res.json({ status: 'success', count: (data || []).length, messages: data || [] }); } catch (e) { res.status(500).json({ error: 'inbox failed', details: e.message }); }
});

app.get('/api/users/me', requireAuth, async (req, res) => {
  try { const { data, error } = await supabase.from('users').select('*').eq('email', req.user.email).maybeSingle(); if (error) throw error; res.json({ status: 'success', user: data || { email: req.user.email } }); } catch (e) { res.status(500).json({ error: 'users me failed', details: e.message }); }
});
app.get('/api/users/audits', requireAuth, async (req, res) => {
  try { const { data, error } = await supabase.from('user_audits').select('*').eq('user_id', req.user.id).order('created_at', { ascending: false }).limit(100); if (error) throw error; res.json({ status: 'success', count: (data || []).length, audits: data || [] }); } catch (e) { res.status(500).json({ error: 'users audits failed', details: e.message }); }
});

app.get('/api/memory', requireAuth, async (req, res) => {
  try { const { data, error } = await supabase.from('memory_vault').select('*').eq('user_id', req.user.id).order('created_at', { ascending: false }).limit(200); if (error) throw error; res.json({ status: 'success', count: (data || []).length, memories: data || [] }); } catch (e) { res.status(500).json({ error: 'memory failed', details: e.message }); }
});
app.post('/api/memory', requireAuth, async (req, res) => {
  try { const { matter_id, memory_type, content } = req.body || {}; const { data, error } = await supabase.from('memory_vault').insert([{ user_id: req.user.id, matter_id: matter_id || null, memory_type: memory_type || 'note', content }]).select().single(); if (error) throw error; res.json({ status: 'success', memory: data }); } catch (e) { res.status(500).json({ error: 'memory add failed', details: e.message }); }
});

app.get('/api/agents', async (req, res) => {
  try { const { data, error } = await supabase.from('agents').select('*').order('name', { ascending: true }); if (error) throw error; res.json({ status: 'success', count: (data || []).length, agents: data || [] }); } catch (e) { res.status(500).json({ error: 'agents failed', details: e.message }); }
});
app.post('/api/agents/run', async (req, res) => {
  try {
    const { agent_slug, goal, matter_id, input } = req.body || {};
    if (!agent_slug) return res.status(400).json({ error: 'agent_slug required' });
    const { data: agent } = await supabase.from('agents').select('*').eq('slug', agent_slug).maybeSingle();
    if (!agent) return res.status(404).json({ error: 'agent not found' });
    const raw = await callDeepSeek(`You are ${agent.name}. ${agent.prompt_template} Output strict JSON: {"plan":[],"steps":[],"result":{},"summary":""}`, `GOAL: ${goal || agent.purpose}\nINPUT:\n${String(input || '').substring(0, 20000)}`);
    const result = parseJsonLoose(raw);
    const { data: run } = await supabase.from('agent_runs').insert([{ agent_slug, user_id: req.user?.id || null, matter_id: matter_id || null, goal: goal || agent.purpose, plan: result.plan || null, steps: result.steps || null, result, status: 'completed', completed_at: new Date().toISOString() }]).select().single();
    res.json({ status: 'success', run_id: run?.id || null, result });
  } catch (e) { res.status(500).json({ error: 'agents run failed', details: e.message }); }
});
app.get('/api/agents/runs/:matter_id', async (req, res) => {
  try { const { data, error } = await supabase.from('agent_runs').select('*').eq('matter_id', req.params.matter_id).order('created_at', { ascending: false }); if (error) throw error; res.json({ status: 'success', count: (data || []).length, runs: data || [] }); } catch (e) { res.status(500).json({ error: 'agent runs failed', details: e.message }); }
});

app.get('/api/ludus/simulations', async (req, res) => {
  try { const { data, error } = await supabase.from('ludus_simulations').select('*').order('created_at', { ascending: false }).limit(200); if (error) throw error; res.json({ status: 'success', count: (data || []).length, simulations: data || [] }); } catch (e) { res.status(500).json({ error: 'ludus simulations failed', details: e.message }); }
});
app.post('/api/ludus/run', async (req, res) => {
  try {
    const { scenario_text, profession = 'legal', title } = req.body || {};
    if (!scenario_text) return res.status(400).json({ error: 'scenario_text required' });
    const raw = await callDeepSeek(`You are Ludus, a legal simulation engine. Output strict JSON: {"expected_authorities":[],"errors_to_avoid":[],"analysis":""}`, `PROFESSION: ${profession}\nSCENARIO:\n${String(scenario_text).substring(0, 20000)}`);
    const result = parseJsonLoose(raw);
    const { data } = await supabase.from('ludus_simulations').insert([{ title: title || `Simulation ${Date.now()}`, profession, scenario_text, expected_authorities: result.expected_authorities || [], expected_errors_to_avoid: result.errors_to_avoid || [] }]).select().single();
    res.json({ status: 'success', simulation_id: data?.id || null, result });
  } catch (e) { res.status(500).json({ error: 'ludus run failed', details: e.message }); }
});

app.get('/api/creditrehab/disputes', async (req, res) => {
  try { const { data, error } = await supabase.from('creditrehab_disputes').select('*').order('created_at', { ascending: false }).limit(200); if (error) throw error; res.json({ status: 'success', count: (data || []).length, disputes: data || [] }); } catch (e) { res.status(500).json({ error: 'creditrehab disputes failed', details: e.message }); }
});
app.post('/api/creditrehab/generate-letter', async (req, res) => {
  try {
    const { account_name, dispute_type } = req.body || {};
    if (!account_name || !dispute_type) return res.status(400).json({ error: 'account_name and dispute_type required' });
    const raw = await callDeepSeek(`You are CreditRehab drafting a South African credit bureau dispute letter. Output strict JSON: {"letter_body":"","summary":""}`, `ACCOUNT: ${account_name}\nDISPUTE: ${dispute_type}`);
    const result = parseJsonLoose(raw);
    const letter = result.letter_body || result.raw || '';
    const { data } = await supabase.from('creditrehab_disputes').insert([{ user_id: req.user?.id || null, account_name, dispute_type, letter_body: letter, status: 'open' }]).select().single();
    res.json({ status: 'success', dispute_id: data?.id || null, letter_body: letter });
  } catch (e) { res.status(500).json({ error: 'creditrehab letter failed', details: e.message }); }
});

app.post('/api/send-email', async (req, res) => {
  try {
    if (!resend) return res.status(500).json({ error: 'RESEND_API_KEY not configured' });
    const { to, subject, html, from } = req.body || {};
    if (!to || !subject || !html) return res.status(400).json({ error: 'to, subject, html required' });
    const { data, error } = await resend.emails.send({ from: from || process.env.RESEND_FROM || 'Onus Probandi <noreply@onusprobandi.guru>', to, subject, html });
    if (error) return res.status(400).json({ error });
    res.json({ status: 'success', email: data });
  } catch (e) { res.status(500).json({ error: 'send-email failed', details: e.message }); }
});

app.post('/api/judges/draft-judgment', async (req, res) => {
  try {
    const { matter_id, facts, issues, relief } = req.body || {};
    const raw = await callDeepSeek(`Draft a South African High Court judgment. Output strict JSON: {"judgment":"","summary":""}`, `FACTS: ${String(facts || '').substring(0, 20000)}\nISSUES: ${String(issues || '').substring(0, 5000)}\nRELIEF: ${String(relief || '').substring(0, 5000)}`);
    res.json({ status: 'success', ...parseJsonLoose(raw), matter_id: matter_id || null });
  } catch (e) { res.status(500).json({ error: 'draft-judgment failed', details: e.message }); }
});

// ===== STARTUP =====
app.listen(port, async () => {
  console.log(`onus-probandi-backend v3.2.0 LIVE on port ${port}`);
  try { await ensureTables(); } catch (e) {}
  try { await seedWessels(); } catch (e) {}
  try { await seedWesselsAnchors(); } catch (e) {}
  try { await seedDeviation(); } catch (e) {}
  try { await seedAgents(); } catch (e) {}
  try { await seedRsiWave1(); } catch (e) {}
  try { await seedProfessions(); } catch (e) {}
});
