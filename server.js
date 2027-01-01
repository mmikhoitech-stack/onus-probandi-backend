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
  allowedHeaders: ['Content-Type', 'Authorization', 'x-admin-secret', 'apikey'],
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

// ===== RSI HELPERS =====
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
  const row = RSI_TEMPORAL_ERAS.find(e => e.era_code === era);
  return row ? row.binding_status : null;
}
function inferTemporalEraSafe(year) {
  if (!year) return null;
  return RSI_TEMPORAL_ERAS.find(e => parseInt(year, 10) >= e.year_from && parseInt(year, 10) <= e.year_to) || null;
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
  if (fact.source_name && Array.isArray(typeof RSI_SOURCES !== 'undefined' ? RSI_SOURCES : null) && !RSI_SOURCES.some(s => s.source_name === fact.source_name)) reasons.push('source_name not in RSI_SOURCES registry');
  if (!fact.anchor_paragraph && !fact.anchor_section && !fact.anchor_page) reasons.push('missing anchor (paragraph / section / page)');
  if (!fact.temporal_year) reasons.push('missing temporal_year');
  if (!fact.temporal_era) reasons.push('missing temporal_era');
  if (!fact.temporal_binding) reasons.push('missing temporal_binding');
  if (fact.temporal_era && Array.isArray(typeof RSI_TEMPORAL_ERAS !== 'undefined' ? RSI_TEMPORAL_ERAS : null) && !RSI_TEMPORAL_ERAS.some(e => e.era_code === fact.temporal_era)) reasons.push('temporal_era not in RSI_TEMPORAL_ERAS');
  if (fact.temporal_binding && !RSI_VALID_BINDING.includes(fact.temporal_binding)) reasons.push('invalid temporal_binding');
  if (!fact.licence_status) reasons.push('missing licence_status');
  if (fact.licence_status === 'unknown') reasons.push('licence unknown — cannot enter graph');
  if (fact.licence_status === 'restricted' && !fact.licence_notes) reasons.push('restricted licence with no notes');
  if (fact.licence_status && !RSI_VALID_LICENCE.includes(fact.licence_status)) reasons.push('invalid licence_status');
  if (!fact.domain) reasons.push('missing domain');
  if (fact.domain && Array.isArray(typeof RSI_DOMAINS !== 'undefined' ? RSI_DOMAINS : null) && !RSI_DOMAINS.some(d => d.domain === fact.domain)) reasons.push('domain not in RSI_DOMAINS taxonomy');
  if (!fact.agent_id) reasons.push('missing agent_id');
  if (fact.agent_id && Array.isArray(typeof RSI_AGENT_REGISTRY !== 'undefined' ? RSI_AGENT_REGISTRY : null) && !RSI_AGENT_REGISTRY.some(a => a.agent_id === fact.agent_id)) reasons.push('agent_id not in RSI_AGENT_REGISTRY');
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
  } catch (e) {}
  return gate;
}

// ===== AUTH =====
const ADMIN_EMAILS = (process.env.ADMIN_EMAILS || 'mmikhoitech@gmail.com,arthurn45@gmail.com')
  .split(',').map(s => s.trim().toLowerCase()).filter(Boolean);

const requireAuth = async (req, res, next) => {
  try {
    const secret = req.headers['x-admin-secret'];
    if (ADMIN_SECRET && secret === ADMIN_SECRET) {
      req.user = { id: null, email: 'admin@onusprobandi.guru', role: 'admin' };
      return next();
    }
    const auth = req.headers.authorization || '';
    const token = auth.replace('Bearer ', '').trim();
    if (!token) return res.status(401).json({ error: 'Unauthorized' });
    const { data: { user }, error } = await supabase.auth.getUser(token);
    if (error || !user) return res.status(401).json({ error: 'Unauthorized' });
    req.user = user;
    next();
  } catch (e) { res.status(401).json({ error: 'Unauthorized' }); }
};

const requireAdmin = async (req, res, next) => {
  try {
    const secret = req.headers['x-admin-secret'];
    if (ADMIN_SECRET && secret === ADMIN_SECRET) {
      req.user = { id: null, email: 'admin@onusprobandi.guru', role: 'admin' };
      return next();
    }
    const auth = req.headers.authorization || '';
    const token = auth.replace('Bearer ', '').trim();
    if (!token) return res.status(401).json({ error: 'Admin required' });
    const { data: { user }, error } = await supabase.auth.getUser(token);
    if (error || !user) return res.status(401).json({ error: 'Admin required' });
    const userEmail = (user.email || '').toLowerCase();
    const appRole = user.app_metadata?.role || user.user_metadata?.role || null;
    if (appRole === 'admin' || ADMIN_EMAILS.includes(userEmail)) {
      req.user = user;
      return next();
    }
    return res.status(403).json({ error: 'Admin required' });
  } catch (e) { return res.status(401).json({ error: 'Admin required' }); }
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
  const rawDraft = String(draft || '');

  const hasNumberedParagraphs =
    /(?:^|\n)\s*(?:\*\*)?(?:\d{1,3})(?:\*\*)?\s*[.)]/.test(rawDraft) ||
    /¶\s*\d+/.test(rawDraft) ||
    /(?:^|\n)\s*\[\d{1,3}\]\s+/.test(rawDraft) ||
    /(?:^|\n)\s*\d{1,3}\.\d{1,2}\s+/.test(rawDraft);

  const hasAnnexureRef =
    /\bannex(?:ure|ed|ex)\b/i.test(rawDraft) ||
    /\bannexed\s+hereto\b/i.test(rawDraft) ||
    /\bannexure\s*["'A-Za-z0-9]/i.test(rawDraft) ||
    /marked\s*["']?[A-Z]["']?/i.test(rawDraft);

  const hasTitle =
    /(?:^|\n)\s*(?:\*\*)?(?:IN THE|FOUNDING AFFIDAVIT|NOTICE OF MOTION|SUMMONS|PARTICULARS OF CLAIM|HEADS OF ARGUMENT|PLEA|EXCEPTION|AFFIDAVIT)/i.test(rawDraft);

  const hasAmount =
    /\bR\s?\d[\d\s,]*(?:\.\d{2})?\b/.test(rawDraft) ||
    /\bsum\s+of\b/i.test(rawDraft) ||
    /\bamount\s+of\b/i.test(rawDraft) ||
    /\bdamages\b/i.test(rawDraft) ||
    /\bclaim(?:ed)?\s+for\b/i.test(rawDraft);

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

  const ANNEXURE_REQUIRED_TEMPLATES = new Set([
    'Founding Affidavit', 'Notice of Motion', 'Heads of Argument', 'Plea', 'Exception',
    'Rule 43 Application', 'Rescission Application (Rule 42)', 'Notice of Appeal',
    'Application for Leave to Appeal', 'Warrant of Execution', 'Particulars of Claim'
  ]);

  if (ANNEXURE_REQUIRED_TEMPLATES.has(templateName) && !hasAnnexureRef) {
    if (!missing.includes('annexures')) missing.push('annexures');
  }

  const citations = [...new Set((rawDraft.match(/\[\d{4}\]\s+Z[A-Z]{2,}[A-Z0-9]*\s+\d+/g) || []))];
  const passed = missing.length === 0 && forbidden.length === 0;
  return {
    template: templateName,
    passed,
    missing,
    forbidden,
    citations_found: citations.length,
    rules: r.rules || [],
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
  return String(
    b.transcript || b.instructions || b.draft || b.draft_text || b.text ||
    b.judgment_text || b.brief || b.facts || b.case_facts || b.case_facts_text ||
    b.document || b.document_text || b.content || ''
  );
}

function resolveDraftForVerify(body) {
  const b = body || {};
  const candidates = [
    b.draft, b.draft_text, b.document, b.document_text, b.content, b.text,
    b.instructions, b.case_facts, b.case_facts_text, b.facts, b.brief,
    b.transcript, b.judgment_text
  ];
  for (const c of candidates) {
    if (typeof c === 'string' && c.trim().length > 0) return c;
  }
  return '';
}

function resolveTemplateForVerify(body) {
  const b = body || {};
  const explicit = b.template || b.template_name || b.templateName || b.document_type || b.type;
  if (typeof explicit === 'string' && explicit.trim()) return explicit;
  const inferred = inferTemplateFromInstruction(resolveDraftForVerify(b));
  return inferred || 'Legal Document';
}

function verifyDraftPayload(body) {
  const draft = resolveDraftForVerify(body);
  if (!draft) {
    return {
      statusCode: 400,
      payload: {
        error: 'draft required',
        received_keys: Object.keys(body || {}),
        hint: 'Send the draft text under one of: draft, draft_text, document, document_text, content, text, instructions, case_facts, facts, brief, transcript'
      }
    };
  }
  const template = resolveTemplateForVerify(body);
  const compliance = validateStrictCompliance(template, draft);
  const citations = [...new Set((draft.match(/\[\d{4}\]\s+Z[A-Z]{2,}[A-Z0-9]*\s+\d+/g) || []))];
  return {
    statusCode: 200,
    payload: {
      status: 'success',
      template,
      compliance,
      citations_found: citations.length,
      draft_preview: draft.slice(0, 200)
    }
  };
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
    try { const { data } = await supabase.from('matter_drafts').insert([{ matter_id: opts.matter_id, title: templateName, content: draft, instruction_used: transcriptText || templateName }]).select().single(); if (data) draftId = data.id; } catch (e) {}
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
}// ===== STRICT COMPLIANCE =====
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

  const hasNumberedParagraphs =
    /(?:^|\n)\s*(?:\*\*)?(?:\d{1,3})(?:\*\*)?\s*[.)]/.test(rawDraft) ||
    /¶\s*\d+/.test(rawDraft) ||
    /(?:^|\n)\s*\[\d{1,3}\]\s+/.test(rawDraft) ||
    /(?:^|\n)\s*\d{1,3}\.\d{1,2}\s+/.test(rawDraft);

  const hasAnnexureRef =
    /\bannex(?:ure|ed|ex)\b/i.test(rawDraft) ||
    /\bannexed\s+hereto\b/i.test(rawDraft) ||
    /\bannexure\s*["'A-Za-z0-9]/i.test(rawDraft) ||
    /marked\s*["']?[A-Z]["']?/i.test(rawDraft);

  const hasTitle =
    /(?:^|\n)\s*(?:\*\*)?(?:IN THE|FOUNDING AFFIDAVIT|NOTICE OF MOTION|SUMMONS|PARTICULARS OF CLAIM|HEADS OF ARGUMENT|PLEA|EXCEPTION|AFFIDAVIT)/i.test(rawDraft);

  const hasAmount =
    /\bR\s?\d[\d\s,]*(?:\.\d{2})?\b/.test(rawDraft) ||
    /\bsum\s+of\b/i.test(rawDraft) ||
    /\bamount\s+of\b/i.test(rawDraft) ||
    /\bdamages\b/i.test(rawDraft) ||
    /\bclaim(?:ed)?\s+for\b/i.test(rawDraft);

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

  const ANNEXURE_REQUIRED_TEMPLATES = new Set([
    'Founding Affidavit', 'Notice of Motion', 'Heads of Argument', 'Plea', 'Exception',
    'Rule 43 Application', 'Rescission Application (Rule 42)', 'Notice of Appeal',
    'Application for Leave to Appeal', 'Warrant of Execution', 'Particulars of Claim'
  ]);

  if (ANNEXURE_REQUIRED_TEMPLATES.has(templateName) && !hasAnnexureRef) {
    if (!missing.includes('annexures')) missing.push('annexures');
  }

  const citations = [...new Set((rawDraft.match(/\[\d{4}\]\s+Z[A-Z]{2,}[A-Z0-9]*\s+\d+/g) || []))];
  const passed = missing.length === 0 && forbidden.length === 0;
  return {
    template: templateName,
    passed,
    missing,
    forbidden,
    citations_found: citations.length,
    rules: r.rules || [],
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
  return String(
    b.transcript || b.instructions || b.draft || b.draft_text || b.text ||
    b.judgment_text || b.brief || b.facts || b.case_facts || b.case_facts_text ||
    b.document || b.document_text || b.content || ''
  );
}

function resolveDraftForVerify(body) {
  const b = body || {};
  const candidates = [
    b.draft, b.draft_text, b.document, b.document_text, b.content, b.text,
    b.instructions, b.case_facts, b.case_facts_text, b.facts, b.brief,
    b.transcript, b.judgment_text
  ];
  for (const c of candidates) {
    if (typeof c === 'string' && c.trim().length > 0) return c;
  }
  return '';
}

function resolveTemplateForVerify(body) {
  const b = body || {};
  const explicit = b.template || b.template_name || b.templateName || b.document_type || b.type;
  if (typeof explicit === 'string' && explicit.trim()) return explicit;
  const inferred = inferTemplateFromInstruction(resolveDraftForVerify(b));
  return inferred || 'Legal Document';
}

// FIX: Async verifyDraftPayload — auto-generates a strict SA draft if the frontend
// only sent instructions/case_facts instead of a pre-generated draft.
async function verifyDraftPayload(body) {
  const b = body || {};
  let draft = resolveDraftForVerify(b);
  const template = resolveTemplateForVerify(b);

  // Detect when the payload only contains instruction text (no actual draft)
  const sentOnlyInstructions = !b.draft && !b.draft_text && !b.document && !b.document_text &&
    !!(b.instructions || b.case_facts || b.case_facts_text);

  if (!draft || sentOnlyInstructions) {
    const out = await generateStrictSADraft({
      transcript: resolveInstructionText(b),
      template,
      court: b.court,
      division: b.division,
      case_number: b.case_number,
      parties: b.parties,
      relief: b.relief,
      facts: b.facts,
      matter_id: b.matter_id
    });
    draft = out.draft;
  }

  if (!draft || !draft.trim()) {
    return {
      statusCode: 400,
      payload: {
        error: 'draft required',
        received_keys: Object.keys(b),
        hint: 'Send the draft text under one of: draft, draft_text, document, document_text, content, text, instructions, case_facts, facts, brief, transcript'
      }
    };
  }

  const compliance = validateStrictCompliance(template, draft);
  const citations = [...new Set((draft.match(/\[\d{4}\]\s+Z[A-Z]{2,}[A-Z0-9]*\s+\d+/g) || []))];
  return {
    statusCode: 200,
    payload: {
      status: 'success',
      template,
      compliance,
      citations_found: citations.length,
      draft_preview: draft.slice(0, 200),
      draft
    }
  };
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
    try { const { data } = await supabase.from('matter_drafts').insert([{ matter_id: opts.matter_id, title: templateName, content: draft, instruction_used: transcriptText || templateName }]).select().single(); if (data) draftId = data.id; } catch (e) {}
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

// ... (keep your WESSELS, RSI, AUTH, and other routes unchanged) ...

// ===== VERIFY-DRAFT (FIXED: awaits async verifyDraftPayload + runs citations) =====
app.post('/api/onus/verify-draft', async (req, res) => {
  try {
    const result = await verifyDraftPayload(req.body); // <-- AWAIT added here
    if (result.statusCode !== 200) return res.status(result.statusCode).json(result.payload);
    const draft = result.payload.draft || resolveDraftForVerify(req.body);
    const template = result.payload.template || resolveTemplateForVerify(req.body);
    const found = [...new Set(draft.match(/\[\d{4}\]\s+Z[A-Z]{2,}[A-Z0-9]*\s+\d+/g) || [])];
    const results = [];
    for (const cite of found) {
      try {
        const r = await fetch(`${RENDER_URL}/api/onus/audit`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ citation: cite }) });
        const j = await r.json();
        results.push({ citation: cite, status: j.status, certificate: j.certificate, verity_certificate: j.verity_certificate, judges: `${(j.judges || []).filter(x => x.verdict === 'CONFIRM').length}/${(j.judges || []).length}` });
      } catch (e) {}
    }
    res.json({ ...result.payload, results });
  } catch (e) { res.status(500).json({ error: 'verify-draft failed', details: e.message }); }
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
    const analysis = await callDeepSeek(sys, usr);
    res.json({ status: 'success', analysis });
  } catch (e) { res.status(500).json({ error: 'multi-cojudge failed', details: e.message }); }
});

// ===== STARTUP =====
app.listen(port, async () => {
  console.log(`onus-probandi-backend v3.1.4 LIVE on port ${port}`);
  try { await ensureTables(); } catch (e) {}
  try { await seedWessels(); } catch (e) {}
  try { await seedWesselsAnchors(); } catch (e) {}
  try { await seedDeviation(); } catch (e) {}
  try { await seedAgents(); } catch (e) {}
  try { await seedRsiWave1(); } catch (e) {}
});
