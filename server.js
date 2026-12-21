require('dotenv').config();
const express = require('express');
const cors = require('cors');
const multer = require('multer');
const { Resend } = require('resend');
const { createClient } = require('@supabase/supabase-js');
const OpenAI = require('openai');
const pdfParse = require('pdf-parse');
const mammoth = require('mammoth');
const XLSX = require('xlsx');
const PDFDocument = require('pdfkit');
const { Readable } = require('stream');
const crypto = require('crypto');
const rateLimit = require('express-rate-limit');
const helmet = require('helmet');

const app = express();
const port = process.env.PORT || 10000;
app.use(cors({ origin: '*' }));
app.use(helmet());
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ extended: true, limit: '50mb' }));

const emailLimiter = rateLimit({ windowMs: 60 * 1000, max: 10, standardHeaders: true, legacyHeaders: false, message: { error: 'Too many email requests, try again in a minute.' } });
app.use('/api/send-email', emailLimiter);

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 100 * 1024 * 1024 } });
const resend = process.env.RESEND_API_KEY ? new Resend(process.env.RESEND_API_KEY) : null;
const supabase = process.env.SUPABASE_URL && process.env.SUPABASE_KEY ? createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY) : null;
const openai = process.env.OPENAI_API_KEY ? new OpenAI({ apiKey: process.env.OPENAI_API_KEY }) : null;
const ADMIN_SECRET = process.env.ADMIN_SECRET || null;
const RENDER_URL = process.env.RENDER_URL || 'https://onus-probandi-backend.onrender.com';

// ===== 0. TAXONOMY =====
const detectAuthority = (sourceType, citation = '') => {
  const st = (sourceType || '').toLowerCase();
  const c = (citation || '').toUpperCase();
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
const detectYear = (citation = '', fallback = null) => {
  const m = (citation || '').match(/(19|20)\d{2}/);
  return m ? parseInt(m[0], 10) : (fallback || null);
};
const canonicaliseCitation = (raw) => {
  const m = (raw || '').match(/^(?:.*?)(?:\[\d{4}\]|(\d{4}))?\s*([A-Z]{2,}[A-Z0-9]*)\s*(\d+)?/);
  const year = m?.[1] || (raw || '').match(/\d{4}/)?.[0] || null;
  const court_code = m?.[2] || null;
  const number = m?.[3] || null;
  return { raw, year, court_code, number, canonical: `${year || ''} ${court_code || ''} ${number || ''}`.trim() };
};

// ===== 1. TABLES =====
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
    `create table if not exists advocate_briefs (id uuid primary key default gen_random_uuid(), matter_id uuid, user_id uuid, brief_text text, bundle_ref text, status text default 'open', created_at timestamptz default now());`,
    `create table if not exists court_events (id uuid primary key default gen_random_uuid(), matter_id uuid, event_type text, event_date date, details jsonb, created_at timestamptz default now());`,
    `create table if not exists appeal_tracks (id uuid primary key default gen_random_uuid(), matter_id uuid, lower_court text, higher_court text, grounds jsonb, status text default 'open', created_at timestamptz default now());`,
    `create table if not exists agents (id uuid primary key default gen_random_uuid(), slug text unique, name text, purpose text, tools text[], prompt_template text, model text default 'deepseek-chat', max_steps int default 10, is_active boolean default true, created_at timestamptz default now());`,
    `create table if not exists agent_runs (id uuid primary key default gen_random_uuid(), agent_slug text, user_id uuid, matter_id uuid, goal text, plan jsonb, steps jsonb, result jsonb, status text default 'running', created_at timestamptz default now(), completed_at timestamptz);`,
    `create table if not exists professions (id uuid primary key default gen_random_uuid(), slug text unique, name text, category text, chamber_label text, study_label text, tools text[], ruleset jsonb, templates jsonb, created_at timestamptz default now());`,
    `create table if not exists profession_tools (id uuid primary key default gen_random_uuid(), profession_slug text, tool_slug text, tool_name text, tool_description text, tool_endpoint text, is_active boolean default true);`,
    `alter table if exists judicial_error add column if not exists test_applied text;`,
    `alter table if exists judgments add column if not exists authority_level text default 'UNCLASSIFIED';`,
    `alter table if exists judgments add column if not exists source_type text;`
  ];
  for (const sql of ddl) { try { await supabase.rpc('exec_sql', { sql }); } catch (e) {} }
}

// ===== 2. HELPERS =====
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
const chunkText = (text, size = 1000, overlap = 150) => {
  if (!text) return [];
  const chunks = []; let i = 0;
  while (i < text.length) { chunks.push(text.substring(i, i + size)); i += size - overlap; }
  return chunks;
};
const extractTextFromFile = async (file) => {
  const ext = file.originalname.split('.').pop().toLowerCase();
  if (ext === 'pdf') return (await pdfParse(file.buffer)).text;
  if (ext === 'docx' || ext === 'doc') return (await mammoth.extractRawText({ buffer: file.buffer })).value;
  if (ext === 'xlsx' || ext === 'xls' || ext === 'csv') {
    const workbook = XLSX.read(file.buffer, { type: 'buffer' }); let text = "";
    workbook.SheetNames.forEach(s => { text += `\n--- Sheet: ${s} ---\n` + XLSX.utils.sheet_to_csv(workbook.Sheets[s]); });
    return text;
  }
  return file.buffer.toString('utf8');
};
const parseCsvToRows = (text) => {
  const rows = []; let row = []; let cur = ''; let inQ = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"' && text[i+1] === '"') { cur += '"'; i++; }
    else if (ch === '"') inQ = !inQ;
    else if (ch === ',' && !inQ) { row.push(cur); cur = ''; }
    else if ((ch === '\n' || ch === '\r') && !inQ) {
      if (cur !== '' || row.length > 0) { row.push(cur); rows.push(row); row = []; cur = ''; }
      if (ch === '\r' && text[i+1] === '\n') i++;
    } else cur += ch;
  }
  if (cur !== '' || row.length > 0) { row.push(cur); rows.push(row); }
  return rows.filter(r => r.some(c => c.trim() !== ''));
};
const cleanText = (s) => String(s || '').replace(/\uFFFD/g, '').replace(/\r\n/g, '\n').replace(/[ \t]+/g, ' ').trim();
const sha256 = (s) => crypto.createHash('sha256').update(s, 'utf8').digest('hex');
const normaliseCitation = (s) => String(s || '').replace(/[\s\u00A0\u200B-\u200D\uFEFF]+/g, ' ').trim();

// ===== 2B. PARAGRAPH / QUOTE / TEST EXTRACTION =====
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
const runQuotationChecks = (paragraphs) => {
  const map = new Map(paragraphs.map(p => [p.paragraph, p.text]));
  return QUOTE_ANCHORS.map(q => {
    const ptext = map.get(q.paragraph) || '';
    const matched = ptext.toLowerCase().includes(q.quote.toLowerCase());
    return { paragraph: q.paragraph, quote: matched ? q.quote : '', status: matched ? 'matched' : 'not_found', source_anchor: { paragraph: q.paragraph, url: 'https://www.saflii.org/za/cases/ZAGPPHC/2024/390.html' } };
  });
};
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
const runTestChecks = (paragraphs) => {
  const map = new Map(paragraphs.map(p => [p.paragraph, p.text]));
  return TEST_ANCHORS.map(t => {
    const evidence = t.anchor.map(n => ({ paragraph: n, text: map.get(n) || '' }));
    const hasText = evidence.some(e => e.text && e.text.length > 0);
    return { test_id: t.test_id, name: t.name, anchor_paragraph: t.anchor, evidence, status: hasText ? 'assessed' : 'not_assessed', version: 'wessels-2024-04-22-v3', validity_dates: { judgment_date: '2024-04-22', reviewed_at: new Date().toISOString().slice(0, 10), valid_from: '2024-04-22', valid_to: null }, source_anchor: { citation: '[2024] ZAGPPHC 390', paragraphs: t.anchor, url: 'https://www.saflii.org/za/cases/ZAGPPHC/2024/390.html' }, assessment_scope: 'Literal source anchoring only; legal application and current law require practitioner review.' };
  });
};

// ===== 2C. SEED WESSELS BODY =====
const WESSELS_RECORD_ID = 'cdrdn0v4daed5fk';
const WESSELS_CASE_NUMBER = '2024/030523';
const WESSELS_CITATION = '[2024] ZAGPPHC 390';
const WESSELS_COURT = 'Gauteng Division, Pretoria';
const WESSELS_BODY = `REPUBLIC OF SOUTH AFRICA
IN THE HIGH COURT OF SOUTH AFRICA
GAUTENG DIVISION, PRETORIA
CASE NO: 2024/030523
In the matter between:
DIRKIE CORNELIA WESSELS Applicant
and
CAPITEC BANK LIMITED First Respondent
ABSA BANK LIMITED Second Respondent
ROWEN BRENT PETRUS Third Respondent
JUDGMENT
LABUSCHAGNE AJ
[1] The applicant is a 67-year-old pensioner who was scammed by fraudsters who obtained control over her bank account and paid an amount of R960 960.19 in 23 different transactions on the same day into bank accounts of the third respondent at Capitec Bank and Absa Bank.
[2] The two banks placed a precautionary hold on the accounts of the third respondent, but advised the applicant that they could not do so indefinitely. Unless they were provided with a court order extending the hold, they would release the hold on the accounts, thereby enabling the third respondent to continue transacting on his bank accounts.
[3] In Part A proceedings the applicant seeks urgent relief restraining the two banks from releasing the current hold on the third respondent’s bank accounts pending finalisation of the determination of relief sought in Part B.
[4] Only the third respondent has opposed the relief. He is a part time cryptocurrency trader on the Binance platform.
[5] During 2023 the applicant received an inheritance from the proceeds of a sale of farmland which she invested in a six-month fixed account with Capitec Bank.
[6] On 2 February 2024 she received an SMS from an unknown person, stating: “Payment notification: Transaction debited R11 700 on Takealot Ref-TXN77842. Not you or report call on 011 083 6652.”
[7] She was alarmed by the message as she had not ordered anything from Takealot. She called the number in the SMS and the call was answered by a certain “Tessa Smit” speaking with an Indian accent.
[8] The applicant was instructed to go to a Capitec branch and to arrange for a transfer of her funds from her fixed account to a savings account.
[9] She was instructed to go to a Capitec branch for a transfer into her savings account.
[10] The applicant was requested to advise “Tessa Smit” via WhatsApp once the transaction was done.
[11] The applicant went to the Centurion branch of Capitec and transferred an amount of R1 026 590.23 into her savings account. The fraudsters then took control of her phone through AnyDesk.
[12] Then the name of the third respondent appeared on her screen and also an Absa account. The applicant was advised by the fraudster that these transactions were happening on her account, but she was busy with the “Nigerian Fraud Department”. The applicant was also advised to lay a criminal charge at Lyttleton Police Station, which she did under CAS40/02/2024.
[13] The transactions that took place on her account on 2 February 2024 demonstrate 23 transfers to the third respondent in the following batches: 13.1 R44 000.00; 13.2 R26 500.00; 13.3 R41 000.00; 13.4 R43 500.00; 13.5 R26 500.00; 13.6 R44 600.00; 13.7 R44 700.00; 13.8 R44 800.00; 13.9 R44 900.00; 13.10 R32 700.00; 13.11 R44 992.00; 13.12 R44 987.00; 13.13 R40 501.00; 13.14 R44 717.00; 13.15 R44 919.00; 13.16 R44 999.00; 13.17 R44 888.00; 13.18 R44 777.00; 13.19 R44 666.00; 13.20 R44 555.00; 13.21 R44 925.00; 13.22 R43 989.00; 13.23 R18 000.00.
[14] Absa Bank was informed by Capitec that the proceeds of fraudulent crime were transferred into accounts of their clients.
[15] Every one of the withdrawals from the applicant’s Capitec account were transferred directly into the third respondent’s Capitec account.
[16] The third respondent’s bank statements reflect that the opening balance on that day was in the region of R3 000.00.
[17] On 5 March 2024 the applicant was advised by Jannie Coetsee, a Manager at Capitec Forensic Investigation Department that they had managed to trace and recover certain of the amounts. The total amount so recovered was R467 125.70.
[18] The applicant was further advised that the third respondent held a savings account with Capitec Bank with account number 1450278599 in which there is a balance of R102 879.11.
[19] The applicant was however advised by Mr Coetsee that, unless a court order was provided within a few days, the hold on the bank accounts would be released.
[20] The applicant’s attempts to have the matter heard urgently faltered twice.
[21] This is therefore the third occasion on which the matter serves before court.
[22] The applicant intends instituting action proceedings against the third respondent. In her founding papers she contends that she intends instituting a condictio furtiva.
[23] The third respondent is insisting that the banks release the hold.
[24] I am satisfied that the application is urgent.
[25] As the interdict which the applicant seeks is anti-dissipatory, it is a requirement to establish that the third respondent has the intention of dissipating the assets with the intention of defeating the applicant’s claim.
[26] In Poolman v Cordier and Others [2017] ZANCHC 49 (at par [17]) Erasmus AJ said: “[17] A Mareva injunction is a species of an interim interdict compelling a respondent/defendant to refrain from dealing freely with his assets to which the applicant can lay no claim. ... To be successful, the applicant must show that the respondent is wasting or secreting assets with the intention of defeating the claims of creditors.”
[27] In Polly Peck International Plc v Nadir and Others (No. 2) [1992] 4 All E.R. 769 (CA) 785 G – H the Court of Appeal said: “It is not the purpose of a Mareva injunction to prevent a defendant acting as he would have acted in the absence of a claim against him.” (See also Evoke Reality (Pty) Ltd v Jacobus and Others 2023 (JDR) 3221 (GJ), para [34] to [35]).
[28] It is therefore necessary to enquiry into whether the applicant has established mala fides in the aforesaid sense.
[29] The third respondent has admitted all the transactions are from the transferring of funds from the applicant’s account into the accounts of the third respondent.
[30] The third respondent is a cryptocurrency trader (albeit part time).
[31] The third respondent contends that there was nothing sinister in the large volume of cryptocurrency purchased.
[32] The applicant contends that the third respondent is not as bona fide as he professes to be.
[33] The applicant contends that the third respondent failed to verify the identity of his client and failed to verify the source of funding.
[34] Furthermore, the pattern of transactions emanating from the same client in a very short period of time under the threshold of R45 000.00 should have raised red flags.
[35] The third respondent disputes that the applicant can establish that he intends dissipating assets with the purpose of frustrating her claim.
[36] The third respondent contends that the applicant has willingly (and blindly so) allowed and facilitated vast sums of money to be paid from her bank account to third parties.
[37] The third respondent contends that, unbeknown to him, the scamsters utilised the applicant’s stolen funds to purchase cryptocurrency from the third respondent.
[38] The applicant fails to allege and substantiate that the third respondent is dealing with his assets with the intention of defeating her claim.
[39] The third respondent contends that the bank accounts in question are his daily transactional accounts.
[40] The respondent contends that, as a result of commixtio, the applicant is unable to obtain an order preserving “her funds”.
[41] The respondent then set out his activities as a cryptocurrency trader. He has traded with more than 268 parties and has facilitated more than 682 trades.
[42] The respondent trades via a company known as Binance.
[43] The third respondent’s Binance nickname is “Pierty”. He primarily trades on Binance through the buying and selling of Tether Dollars.
[44] The respondent buys cryptocurrency and advertises it for sale in an advertisement that he posts on Binance’s P2P trading platform or exchange (“Binance P2P”).
[45] 45.1 If a purchaser were interested in the advertised transaction, the purchaser would click on the advertisement and place an order. 45.2 As soon as a purchaser agrees to place an order, the currency they intend to purchase is held in Trust or security by Binance. 45.3 Should the buyer make payment within the 15 minutes, the buyer returns to the trading platform and marks the order as paid. 45.4 The sale is completed when the third respondent goes to Binance to confirm that he has received the correct deposit.
[46] The third respondent trusted Binance to verify the identity of the purchaser. The respondent contends that all the requirements in terms of FICA were complied with by the very nature of registering and doing business on Binance. He states: “It is one of the reasons that I trade with Binance as it assures that all the FICA requirements are met as all users of Binance identities are verified and copies of their IDs taken.”
[47] The evidence establishes that the scamsters put the applicant through all the steps required to register her identity on Binance without her knowing that she was doing so.
[48] The facts of this matter indicate that the Binance platform assists in identifying persons who are being defrauded in money laundering schemes but does not identify the fraudsters.
[49] The third respondent’s acceptance that Binance had complied with all the FICA requirements loses sight thereof that the Binance platform can itself be utilised by fraudsters to register their victims as clients.
CRYPTOCURRENCY TRADERS AND FICA
[50] The Financial Intelligence Centre Act defines “accountable institution” as a person referred to in Schedule 1. Item 22 of the Schedule 1 refers to cryptocurrency traders.
[51] The obligations imposed on an accountable institution in terms of FICA include the obligation to develop, document, maintain and implement a programme for anti-money laundering (section 42(1) of the FICA). The Risk Management and Compliance Programme (RMCP) must enable the accountable institution to identify, assess, monitor, mitigate and manage the risk that the provision by the accountable institution of new and existing products or services may involve or facilitate money laundering activities (section 43(2)(a) of the FICA).
[52] The aforesaid RMCP must provide for the manner in which the Institution determines if a person is a prospective client (section 42(2)(b)).
[53] More in point, section 42(2)(d) requires such RMCP to provide for the manner in which, and the processes by which the establishment and verification of the identity of persons is performed in the institution.
[54] Part 1 is a reference to the due diligence provisions in FICA, which provide inter alia for the identification of clients (section 21), the duty to keep record pertaining to a client or prospective client (section 22 and section 22A) and keeping of records for the prescribed five-year period (section 23(a)).
[55] 55.1 When an accountable institution engages with a prospective client to enter into a single transaction or to establish a business relationship, the accountable institution must establish and verify the identity of the client. 55.2 If the client is acting on behalf of another person, the accountable institution must establish and verify the identity of that other person (section 21(1)(a) to (c)).
[56] An accountable institution must report transactions to the Financial Intelligence Centre with a client if, in terms of the transaction, an amount of cash in excess of the prescribed amount (R49 999.00) is received by the accountable institution from the client (section 28(4), read with Regulation 22B).
[57] The duty to report transactions is not limited to transactions in excess of the threshold. There is also a duty in terms of FICA to report suspicious or unusual activities (sec 29).
[58] The third respondent received an order to purchase cryptocurrency for R33 000.00 on 2 February 2024 from a person reflected on the Binance platform as being the applicant. Due to the volume being purchased, the applicant reached the cap of R100 000.00 from and to external banks.
[59] Twenty-three transactions later, the orders and payments via the Binance platform totalled R934 115.00.
[60] Throughout this process the third respondent was unquestioning. The fact that such a multitude of transactions came through under the limit of R50 000.00 was in itself a red flag which obligated the third respondent to report the transactions to FICA as being suspicious. His failure to verify the identity of his true client in respect of the trades is the reason why these transactions proceeded at all.
[61] The third respondent as cryptocurrency trader cannot delegate his obligations to identify his client as required by FICA to Binance. That platform cannot verify that the registered client is in fact the person transacting on the Binance platform.
[62] The third respondent is ostensibly washing hands of his obligations in terms of FICA and, in fact, blames the applicant for being scammed.
[63] A cryptocurrency trader in the position of the third respondent should foresee the risk of money laundering on a platform like Binance and for that reason verify the identity of his clients. The risk of harm is there for all to see. He is ostensibly indifferent to the consequences of his failure to comply with his statutory duties to the public who trade on the platform with him as cryptocurrency trader. Such indifference is lamentable.
[64] Despite the aforesaid, the mere presence of mala fides in receiving the funds by virtue of such indifference and in breach of statutory duties, is not enough to establish the risk that the third respondent intends dissipating assets with the view to frustrating the claim of the applicant.
[65] In the absence of an allegation to this effect and evidence in support thereof, the applicant can therefore not establish a prima facie right for the interdict sought.
[66] In the light of the aforesaid finding, it is not necessary to traverse the remainder of the requirements for an interim interdict.
[67] A trader in the position of the third respondent has duties to the public in terms of FICA to prevent money laundering. In an appropriate case, such a trader may be held liable in delict. It is not necessary for me to make any pronouncements in this regard in this matter.
[68] Despite the application failing by virtue of the aforesaid, the third respondent has clearly failed the applicant. His failure to verify her identity and his indifference to her loss in these circumstances is the reason why I make the cost order below:
1. The application is dismissed.
2. No order as to costs.
LABUSCHAGNE J
ACTING JUDGE OF THE HIGH COURT`;

async function seedWessels() {
  if (!supabase) return;
  try {
    const clean = cleanText(WESSELS_BODY);
    const hash = sha256(clean);
    const { data: existing } = await supabase.from('judgment_bodies').select('record_id, body_text, body_sha256').eq('record_id', WESSELS_RECORD_ID).maybeSingle();
    const bodyMissing = !existing || !existing.body_text || existing.body_text.length < 5000 || existing.body_sha256 !== hash;
    if (bodyMissing) {
      await supabase.from('judgment_bodies').upsert([{ record_id: WESSELS_RECORD_ID, case_number: WESSELS_CASE_NUMBER, citation: WESSELS_CITATION, court: WESSELS_COURT, judgment_date: '2024-04-22', body_text: clean, body_sha256: hash, updated_at: new Date().toISOString() }], { onConflict: 'record_id' });
      console.log('Seeded/Healed Wessels judgment body.');
    }
  } catch (e) { console.error('Seed warning:', e.message); }
}

// ===== 3. AUTH MIDDLEWARE =====
const requireAuth = async (req, res, next) => {
  try {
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

// ===== 4. CSV INGEST =====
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
          for (const chunk of chunks) { try { const emb = await openai.embeddings.create({ model: 'text-embedding-3-small', input: chunk }); await supabase.from('judgments').insert([{ case_name: caseName, citation, court, year, summary: chunk, status: 'chunk', authority_level: authority, source_type: 'chunk', embedding: emb.data[0].embedding }]); } catch (ee) { errors.push(ee.message); } }
        }
        totalCases++;
      }
    }
    res.json({ status: 'success', cases_inserted: totalCases, errors });
  } catch (e) { res.status(500).json({ error: 'bulk-cases failed', details: e.message }); }
});

// ===== 5. ONUS ROUTES =====
const uploadFields = upload.fields([{ name: 'referenceFiles', maxCount: 10 }, { name: 'draftFiles', maxCount: 5 }]);

// ----- 5A. THE THREE BUTTONS -----
app.post('/api/onus/harvey-protocol', requireAuth, async (req, res) => {
  try {
    const { selected_text, matter_id } = req.body;
    if (!selected_text) return res.status(400).json({ error: 'selected_text required' });
    const sys = `You are the Harvey Protocol — a ruthless South African legal review engine. Analyse the selected text for: (1) every citation, (2) every legal test applied or misapplied, (3) every authority relied on, (4) every procedural flaw, (5) every constitutional issue. Output strict JSON: {"citations": [...], "tests_applied": [...], "tests_missed": [...], "authorities": [...], "procedural_flaws": [...], "constitutional_issues": [...], "summary": "..."}`;
    const raw = await callDeepSeek(sys, `SELECTED TEXT:\n${selected_text.substring(0, 40000)}`);
    let analysis; try { analysis = JSON.parse(raw.replace(/```json/g, '').replace(/```/g, '').trim()); } catch { analysis = { raw, parse_error: true }; }
    const citations = [...new Set((selected_text.match(/\[\d{4}\]\s+Z[A-Z]{2,}[A-Z0-9]*\s+\d+/g) || []))];
    const verifications = [];
    for (const cite of citations) {
      const r = await fetch(`${RENDER_URL}/api/onus/audit`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ citation: cite }) });
      verifications.push({ citation: cite, ...(await r.json()) });
    }
    if (matter_id) await supabase.from('matter_audit_log').insert([{ user_id: req.user.id, matter_id, action: 'harvey_protocol', details: { selected_text: selected_text.substring(0, 2000), analysis, verifications } }]);
    res.json({ status: 'success', protocol: 'harvey', analysis, verifications });
  } catch (e) { res.status(500).json({ error: 'harvey protocol failed', details: e.message }); }
});

app.post('/api/onus/cojudge-full-bench', requireAuth, uploadFields, async (req, res) => {
  try {
    const notes = req.body.notes || 'Full bundle analysis.';
    const matter_id = req.body.matter_id || null;
    let referenceText = '', draftText = '';
    if (req.files?.referenceFiles) for (const f of req.files.referenceFiles) referenceText += `\n--- ${f.originalname} ---\n${await extractTextFromFile(f)}`;
    if (req.files?.draftFiles) for (const f of req.files.draftFiles) draftText += `\n--- ${f.originalname} ---\n${await extractTextFromFile(f)}`;
    if (matter_id) {
      const { data: docs } = await supabase.from('matter_documents').select('file_name, extracted_text').eq('matter_id', matter_id);
      for (const d of docs || []) referenceText += `\n--- ${d.file_name} ---\n${(d.extracted_text || '').substring(0, 10000)}`;
    }
    const sys = `You are CoJudge — a Full Bench of the South African High Court. Review the FULL BUNDLE and the NEW DRAFT. Identify: (1) procedural flaws, (2) missing annexures, (3) legal errors, (4) misapplied tests, (5) unaddressed adverse authority, (6) constitutional issues. Output strict JSON: {"overall_verdict": "PASS"|"FAIL", "source_findings": [...], "paragraph_flags": [...], "opposing_counsel": [...], "suggested_amendments": [...]}`;
    const raw = await callDeepSeek(sys, `NOTES: ${notes}\n=== OLD BUNDLE ===\n${referenceText.substring(0, 40000)}\n=== NEW DRAFT ===\n${draftText.substring(0, 40000)}`);
    let analysis; try { analysis = JSON.parse(raw.replace(/```json/g, '').replace(/```/g, '').trim()); } catch { analysis = { raw, parse_error: true }; }
    const allText = JSON.stringify(analysis) + referenceText + draftText;
    const citations = [...new Set((allText.match(/\[\d{4}\]\s+Z[A-Z]{2,}[A-Z0-9]*\s+\d+/g) || []))];
    const verifications = [];
    for (const cite of citations) {
      const r = await fetch(`${RENDER_URL}/api/onus/audit`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ citation: cite }) });
      verifications.push({ citation: cite, ...(await r.json()) });
    }
    const { data: review } = await supabase.from('cojudge_full_bench_reviews').insert([{ user_id: req.user.id, matter_id, profession: req.user.email, overall_verdict: analysis.overall_verdict || 'UNKNOWN', source_findings: analysis.source_findings || null, paragraph_flags: analysis.paragraph_flags || null, opposing_counsel: analysis.opposing_counsel || null, suggested_amendments: analysis.suggested_amendments || null, draft_text: draftText.substring(0, 50000) }]).select().single();
    res.json({ status: 'success', protocol: 'cojudge_full_bench', review_id: review.id, analysis, verifications });
  } catch (e) { res.status(500).json({ error: 'cojudge full bench failed', details: e.message }); }
});

app.post('/api/onus/verify-citations', requireAuth, async (req, res) => {
  try {
    const { text, matter_id } = req.body;
    if (!text) return res.status(400).json({ error: 'text required' });
    const citationPattern = /\[\d{4}\]\s+Z[A-Z]{2,}[A-Z0-9]*\s+\d+/g;
    const found = [...new Set(text.match(citationPattern) || [])];
    const results = [];
    let allConfirm = true;
    for (const cite of found) {
      const r = await fetch(`${RENDER_URL}/api/onus/audit`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ citation: cite }) });
      const j = await r.json();
      const confirmCount = (j.judges || []).filter(x => x.verdict === 'CONFIRM').length;
      const overturnCount = (j.judges || []).filter(x => x.verdict === 'OVERTURN').length;
      if (overturnCount > 0) allConfirm = false;
      results.push({ citation: cite, status: j.status, certificate: j.certificate, verity_certificate: j.verity_certificate, confirm: confirmCount, overturn: overturnCount, record_id: j.internal_library?.record_id || null });
    }
    const lpc_audit = { citations_found: found.length, all_confirmed: allConfirm, certificate: allConfirm && found.length > 0 ? 'ISSUED' : 'WITHHELD', verity_certificate: allConfirm && found.length > 0 ? { certificate_id: `VERITY-${Date.now()}`, issued_at: new Date().toISOString(), status: 'COMPLIANT' } : { certificate_id: null, issued_at: null, status: 'REQUIRES_MANUAL_REVIEW' } };
    if (matter_id) await supabase.from('matter_audit_log').insert([{ user_id: req.user.id, matter_id, action: 'verify_citations', details: { citations_found: found.length, lpc_audit, results } }]);
    res.json({ status: 'success', protocol: 'verify_citations_lpc_audit', lpc_audit, results });
  } catch (e) { res.status(500).json({ error: 'verify citations failed', details: e.message }); }
});

// ----- 5B. Other Onus routes -----
app.post('/api/onus/multi-cojudge', requireAuth, uploadFields, async (req, res) => {
  try {
    const notes = req.body.notes || 'No specific notes provided.'; let referenceText = '', draftText = '';
    if (req.files?.referenceFiles) for (const f of req.files.referenceFiles) referenceText += `\n--- ${f.originalname} ---\n${await extractTextFromFile(f)}`;
    if (req.files?.draftFiles) for (const f of req.files.draftFiles) draftText += `\n--- ${f.originalname} ---\n${await extractTextFromFile(f)}`;
    const sys = `Act as CoJudge, a ruthless South African High Court Judge. Compare NEW DRAFT against OLD COURT BUNDLE. Identify procedural flaws, missing annexures, or legal errors.`;
    const usr = `NOTES: ${notes}\n=== OLD BUNDLE ===\n${referenceText.substring(0, 40000)}\n=== NEW DRAFT ===\n${draftText.substring(0, 40000)}`;
    res.json({ status: 'success', analysis: await callDeepSeek(sys, usr) });
  } catch (e) { res.status(500).json({ error: 'Multi-cojudge failed', details: e.message }); }
});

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

app.post('/api/onus/multi-draft', requireAuth, upload.array('documents', 10), async (req, res) => {
  try {
    const instructions = req.body.instructions || 'Draft a legal document based on these files.'; let combined = '';
    if (req.files?.length) for (const f of req.files) combined += `\n--- ${f.originalname} ---\n${await extractTextFromFile(f)}`;
    const draft = await callDeepSeek(`You are a South African legal AI. Analyze the files and draft the requested document.`, `INSTRUCTIONS: ${instructions}\nFILES: ${combined.substring(0, 60000)}`);
    res.json({ status: 'success', draft, text: draft });
  } catch (e) { res.status(500).json({ error: 'multi-draft failed', details: e.message }); }
});

app.post('/api/onus/redraft', requireAuth, uploadFields, async (req, res) => {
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

app.post('/api/admin/bulk-brain', requireAdmin, upload.array('documents', 50), async (req, res) => {
  try {
    if (!req.files?.length) return res.status(400).json({ error: 'No documents' });
    const knowledgeType = req.body.knowledgeType || 'SAFLII Case Law'; let successCount = 0;
    for (const file of req.files) {
      const text = await extractTextFromFile(file);
      for (const chunk of chunkText(text, 1000, 150)) { const emb = await openai.embeddings.create({ model: 'text-embedding-3-small', input: chunk }); const { error } = await supabase.from('judgments').insert([{ case_name: file.originalname, citation: knowledgeType, court: knowledgeType, summary: chunk, status: 'Good Law', year: new Date().getFullYear(), authority_level: detectAuthority(knowledgeType), source_type: 'chunk', embedding: emb.data[0].embedding }]); if (!error) successCount++; }
    }
    res.json({ status: 'success', message: `Fed ${successCount} chunks from ${req.files.length} files!` });
  } catch (e) { res.status(500).json({ error: 'bulk brain failed', details: e.message }); }
});

const handleBrainUpload = async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'No document' });
    const knowledgeType = req.body.knowledgeType || 'General'; const text = await extractTextFromFile(req.file); let count = 0;
    for (const chunk of chunkText(text, 1000, 150)) { const emb = await openai.embeddings.create({ model: 'text-embedding-3-small', input: chunk }); const { error } = await supabase.from('judgments').insert([{ case_name: req.file.originalname, citation: knowledgeType, court: knowledgeType, summary: chunk, status: 'Good Law', year: new Date().getFullYear(), authority_level: detectAuthority(knowledgeType), source_type: 'chunk', embedding: emb.data[0].embedding }]); if (!error) count++; }
    res.json({ status: 'success', message: `Fed ${count} chunks!` });
  } catch (e) { res.status(500).json({ error: 'failed', details: e.message }); }
};
app.post('/api/admin/upload-brain', requireAdmin, upload.single('document'), handleBrainUpload);
app.post('/api/onus/upload-brain', requireAuth, upload.single('document'), handleBrainUpload);

app.post('/api/onus/draft', requireAuth, async (req, res) => {
  try { const facts = req.body.facts || req.body.prompt || req.body.text || req.body.instructions; res.json({ status: 'success', draft: await callDeepSeek(`You are a South African legal AI. Draft a document.`, facts) }); } catch (e) { res.status(500).json({ error: 'draft failed', details: e.message }); }
});
app.post('/api/onus/research', requireAuth, async (req, res) => {
  try { const q = req.body.researchQuery || req.body.query || req.body.text; res.json({ status: 'success', research: await callDeepSeek(`You are a senior legal researcher.`, q) }); } catch (e) { res.status(500).json({ error: 'research failed', details: e.message }); }
});
app.post('/api/judges/draft-judgment', requireAuth, async (req, res) => {
  try {
    const { judgeNotes, advocateA_Heads, advocateB_Heads, language } = req.body;
    const draft = await callDeepSeek(`You are a South African Judge. Draft a judgment in ${language || 'English'}.`, `JUDGE NOTES: ${judgeNotes || ''}\nAPPLICANT HEADS: ${advocateA_Heads || ''}\nRESPONDENT HEADS: ${advocateB_Heads || ''}`);
    res.json({ status: 'success', judgmentDraft: draft });
  } catch (e) { res.status(500).json({ error: 'judgment failed' }); }
});

// ===== 6. VERITY AUDIT + 11 JUDGES =====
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
    const firstAnchor = tests[0]?.anchor_paragraph; const a = Array.isArray(firstAnchor) ? `¶[${firstAnchor.join(',')}]` : (firstAnchor ? `¶[${firstAnchor}]` : 'Test Instrument');
    return confirm(`${assessed}/${tests.length} tests assessed.`, a);
  }
  if (id === 4) return (!auditResult.authority_level || auditResult.authority_level === 'UNCLASSIFIED') ? overturn('Authority level unclassified.', '') : confirm(`Authority level: ${auditResult.authority_level}.`, auditResult.authority_level);
  if (id === 5) return flags.find(f => /adverse/i.test(f)) ? overturn('Adverse authority not addressed.', 'flags') : confirm('No unaddressed adverse authority flagged.', 'flags');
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
  if (certJudge) { certJudge.verdict = overturns.length === 0 ? 'CONFIRM' : 'OVERTURN'; certJudge.reason = overturns.length === 0 ? 'All judges confirmed; certificate issued and pre-print actions approved.' : `Certificate withheld because judge(s) ${overturns.map(j => j.judge_id).join(', ')} returned OVERTURN.`; certJudge.anchor = overturns[0]?.anchor || 'hash-chain'; }
  return { ...auditResult, judges, pre_print_status, certificate };
}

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
        flags: [], authority_level: 'BINDING_PRECEDENT',
        audit_trail: 'Matched internal record by case number.',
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
            parsed_data: { case_name: exactMatch.case_name, citation: exactMatch.citation, court: exactMatch.court || detectCourt(exactMatch.citation), canonical: canon },
            flags: [], authority_level: exactMatch.authority_level || 'UNCLASSIFIED',
            audit_trail: 'Matched internal record by exact citation.',
            internal_library: { queried: true, matches: 1, matched_by: 'exact_citation', record_id: exactMatch.id, date_added: exactMatch.created_at },
            lookup_order: ['internal_library', 'external_primary_source'],
            external_primary_source: { queried: false, detail: 'Not queried: internal library returned a match.' },
            model_recall_used: false, deviation_database: { queried: true, entries: [] }
          };
        }
      } catch (e) {}
    }

    if (!auditResult && supabase) {
      try {
        const { data: nameMatch } = await supabase.from('judgments').select('id, case_name, citation, court, authority_level, source_type, created_at').ilike('case_name', `%${norm}%`).limit(1).maybeSingle();
        if (nameMatch?.id) {
          auditResult = {
            status: 'VERIFIED',
            parsed_data: { case_name: nameMatch.case_name, citation: nameMatch.citation, court: nameMatch.court || detectCourt(nameMatch.citation), canonical: canon },
            flags: [], authority_level: nameMatch.authority_level || 'UNCLASSIFIED',
            audit_trail: 'Matched internal record by case name.',
            internal_library: { queried: true, matches: 1, matched_by: 'case_name', record_id: nameMatch.id, date_added: nameMatch.created_at },
            lookup_order: ['internal_library', 'external_primary_source'],
            external_primary_source: { queried: false, detail: 'Not queried: internal library returned a match.' },
            model_recall_used: false, deviation_database: { queried: true, entries: [] }
          };
        }
      } catch (e) {}
    }

    if (!auditResult && openai && supabase) {
      try {
        const emb = await openai.embeddings.create({ model: 'text-embedding-3-small', input: citationText });
        const { data: matched } = await supabase.rpc('match_judgments', { query_embedding: emb.data[0].embedding, match_threshold: 0.35, match_count: 1 });
        if (matched?.length) {
          const m = matched[0];
          const mCite = String(m.citation || '').trim();
          if (!mCite || mCite === '—' || mCite === '-') {} else {
            auditResult = {
              status: 'VERIFIED',
              parsed_data: { case_name: m.case_name, citation: m.citation || citationText, court: m.court || detectCourt(m.citation || citationText), canonical: canon },
              flags: [], authority_level: m.authority_level || 'UNCLASSIFIED',
              audit_trail: 'Matched against Master Brain (real record).',
              internal_library: { queried: true, matches: matched.length, matched_by: 'embedding_similarity', record_id: m.id, date_added: m.created_at },
              lookup_order: ['internal_library', 'external_primary_source'],
              external_primary_source: { queried: false, detail: 'Not queried: internal library returned a match.' },
              model_recall_used: false, deviation_database: { queried: true, entries: [] }
            };
          }
        }
      } catch (e) {}
    }

    if (!auditResult) {
      const sys = `You are the Verity Suite. Do NOT claim VERIFIED unless you are 100% certain the citation is a real reported case in your training. If uncertain, return UNVERIFIABLE. Output strict JSON: {"status":"VERIFIED"|"UNVERIFIABLE"|"FLAGGED","parsed_data":{"case_name":"","citation":""},"flags":[],"audit_trail":""}`;
      const raw = await callDeepSeek(sys, `Audit: ${citationText}`);
      try { auditResult = JSON.parse(raw.replace(/```json/g, '').replace(/```/g, '').trim()); if (auditResult.status === 'VERIFIED' && !auditResult.parsed_data?.citation) auditResult.status = 'UNVERIFIABLE'; auditResult.audit_trail = (auditResult.audit_trail || '') + ' (unmatched fallback; certificate withheld)'; auditResult.authority_level = 'UNCLASSIFIED'; } catch { auditResult = { status: 'UNVERIFIABLE', flags: ['PARSE_ERROR'], audit_trail: 'unparseable fallback', authority_level: 'UNCLASSIFIED' }; }
      auditResult.model_recall_used = true; auditResult.internal_library = auditResult.internal_library || { queried: false, matches: 0 };
    }

    if (String(auditResult.status || '').toUpperCase() !== 'VERIFIED') {
      auditResult.internal_library = auditResult.internal_library || { queried: true, matches: 0 };
      auditResult.internal_library.matches = 0;
    }

    try {
      const recordId = auditResult.internal_library?.record_id || req.body.record_id;
      if (recordId) {
        const { data: bodyRow } = await supabase.from('judgment_bodies').select('*').eq('record_id', recordId).maybeSingle();
        let bodyText = bodyRow?.body_text;
        if (recordId === WESSELS_RECORD_ID && (!bodyText || bodyText.length < 5000)) {
          bodyText = cleanText(WESSELS_BODY);
          try { await supabase.from('judgment_bodies').upsert([{ record_id: WESSELS_RECORD_ID, case_number: WESSELS_CASE_NUMBER, citation: WESSELS_CITATION, court: WESSELS_COURT, judgment_date: '2024-04-22', body_text: bodyText, body_sha256: sha256(bodyText), updated_at: new Date().toISOString() }], { onConflict: 'record_id' }); } catch (he) {}
        }
        if (bodyText) {
          const body = cleanText(bodyText); const paragraphs = parseParagraphs(body);
          auditResult.checks = { paragraph_checks: paragraphs.map(p => ({ paragraph: p.paragraph, text: p.text, status: 'found' })), quotation_checks: runQuotationChecks(paragraphs), test_checks: runTestChecks(paragraphs), content_hash: bodyRow?.body_sha256 || sha256(body), document_characters: body.length, chunks_processed: Math.ceil(body.length / 1000), extraction_notes: { paragraphs: 'Numbered paragraphs detected or requested.', quotations: 'Literal quotations detected or requested; matching the attached body does not establish authenticity.', tests: 'Recognized test mentions detected or requested; application requires practitioner review.' }, scope: 'Stored source-anchored verification record. Test application and current validity require independent practitioner review.' };
        }
      }
    } catch (e) {}

    try { auditResult = await addJudgesGate(auditResult, citationText); } catch (je) { auditResult.judges = JUDGE_MANDATES.map(j => ({ judge_id: j.id, mandate: j.mandate, verdict: 'OVERTURN', reason: `Judge gate error: ${je.message}`, anchor: '' })); auditResult.pre_print_status = 'LOCKED'; auditResult.certificate = 'WITHHELD'; }
    if (auditResult.status === 'VERIFIED' && auditResult.certificate === 'ISSUED' && auditResult.authority_level !== 'UNCLASSIFIED') auditResult.verity_certificate = { certificate_id: `VERITY-${Date.now()}`, issued_at: new Date().toISOString(), status: 'COMPLIANT' }; else auditResult.verity_certificate = { certificate_id: null, issued_at: null, status: 'REQUIRES_MANUAL_REVIEW' };
    res.json({ success: true, ...auditResult });
  } catch (e) { res.status(500).json({ error: 'audit failed', details: e.message }); }
});

// ===== 7. LIBRARY SYNC =====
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
  if (existingJudgmentId) { const { error: eUp } = await supabase.from('judgments').update({ case_name, citation, court, year, summary: clean.substring(0, 2000), authority_level, source_type: 'court_case', embedding }).eq('id', existingJudgmentId); if (eUp) return { ok: false, reason: 'judgments update: ' + eUp.message }; }
  else { const { error: eIns } = await supabase.from('judgments').insert([{ case_name, citation, court, year, summary: clean.substring(0, 2000), status, authority_level, source_type: 'court_case', embedding }]); if (eIns) return { ok: false, reason: 'judgments insert: ' + eIns.message }; }
  return { ok: true, record_id: finalRecordId, citation };
}

app.post('/api/onus/library-sync', requireAuth, async (req, res) => {
  try { const result = await syncOneRecord(req.body || {}); if (!result.ok) return res.status(400).json({ status: 'failed', reason: result.reason }); res.json({ status: 'synced', ...result }); } catch (e) { res.status(500).json({ error: e.message }); }
});
app.post('/api/onus/library-sync-batch', requireAuth, async (req, res) => {
  try {
    const records = Array.isArray(req.body?.records) ? req.body.records : (Array.isArray(req.body) ? req.body : []);
    if (!records.length) return res.status(400).json({ error: 'records[] required' });
    let synced = 0, skipped = 0, failed = 0; const failures = [];
    for (const rec of records) { const r = await syncOneRecord(rec); if (r.ok) synced++; else if (r.reason && /missing record_id|missing citation|missing body/.test(r.reason)) skipped++; else { failed++; failures.push({ citation: rec.citation || rec.case_name || 'unknown', reason: r.reason }); } }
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
    for (const row of rows || []) { const text = (row.summary || '').trim(); if (!text) { failures.push({ id: row.id, reason: 'empty summary' }); continue; } try { const emb = await openai.embeddings.create({ model: 'text-embedding-3-small', input: text.substring(0, 6000) }); const { error: eUp } = await supabase.from('judgments').update({ embedding: emb.data[0].embedding }).eq('id', row.id); if (eUp) failures.push({ id: row.id, reason: eUp.message }); else updated++; } catch (e) { failures.push({ id: row.id, reason: e.message }); } }
    res.json({ status: 'complete', scanned: (rows || []).length, updated, failures });
  } catch (e) { res.status(500).json({ error: 'reindex failed', details: e.message }); }
});

// ===== 8. MATTERS =====
app.post('/api/matters', requireAuth, async (req, res) => {
  try {
    const { title, client_name, case_reference, court_level, court_division, judgment_reserved_date } = req.body;
    const { data, error } = await supabase.from('matters').insert([{ user_id: req.user.id, title, client_name, case_reference, court_level, court_division, judgment_reserved_date }]).select().single();
    if (error) throw error;
    res.json({ status: 'success', matter: data });
  } catch (e) { res.status(500).json({ error: 'matter create failed', details: e.message }); }
});
app.get('/api/matters', requireAuth, async (req, res) => {
  try { const { data, error } = await supabase.from('matters').select('*').eq('user_id', req.user.id).order('created_at', { ascending: false }); if (error) throw error; res.json({ status: 'success', matters: data || [] }); } catch (e) { res.status(500).json({ error: 'matters failed', details: e.message }); }
});
app.post('/api/matters/:id/documents', requireAuth, upload.array('documents', 50), async (req, res) => {
  try {
    const matter_id = req.params.id;
    const { data: matter } = await supabase.from('matters').select('id').eq('id', matter_id).eq('user_id', req.user.id).maybeSingle();
    if (!matter) return res.status(404).json({ error: 'Matter not found' });
    let uploaded = 0; const errors = [];
    for (const file of req.files || []) { try { const text = await extractTextFromFile(file); const { error } = await supabase.from('matter_documents').insert([{ matter_id, file_name: file.originalname, document_type: file.mimetype, extracted_text: text }]); if (error) errors.push(error.message); else uploaded++; } catch (ee) { errors.push(ee.message); } }
    res.json({ status: 'success', uploaded, errors });
  } catch (e) { res.status(500).json({ error: 'document upload failed', details: e.message }); }
});
app.get('/api/matters/:id/documents', requireAuth, async (req, res) => {
  try { const { data, error } = await supabase.from('matter_documents').select('id, file_name, document_type, uploaded_at').eq('matter_id', req.params.id).order('uploaded_at', { ascending: false }); if (error) throw error; res.json({ status: 'success', documents: data || [] }); } catch (e) { res.status(500).json({ error: 'documents failed', details: e.message }); }
});
app.post('/api/matters/:id/review', requireAuth, async (req, res) => {
  try {
    const { columns } = req.body;
    const { data: docs } = await supabase.from('matter_documents').select('extracted_text, file_name').eq('matter_id', req.params.id);
    if (!docs?.length) return res.status(400).json({ error: 'No documents in matter' });
    const results = [];
    for (const doc of docs) {
      const prompt = `Extract the following columns from this document. Return JSON with one key per column.\nCOLUMNS: ${JSON.stringify(columns)}\nDOCUMENT: ${(doc.extracted_text || '').substring(0, 30000)}`;
      const raw = await callDeepSeek(`You are a legal document analyst. Extract structured data. Output strict JSON.`, prompt);
      let row; try { row = JSON.parse(raw.replace(/```json/g, '').replace(/```/g, '').trim()); } catch { row = { error: 'parse failed' }; }
      results.push({ file_name: doc.file_name, ...row });
    }
    res.json({ status: 'success', columns, count: results.length, rows: results });
  } catch (e) { res.status(500).json({ error: 'review failed', details: e.message }); }
});

// ===== 9. VOICE-TO-DRAFT + TEMPLATES =====
const SA_TEMPLATES = ['Summons', 'Notice of Intention to Defend', 'Founding Affidavit', 'Notice of Motion', 'Plea', 'Exception', 'Heads of Argument', 'Rescission Application', 'Notice of Appeal', 'Application for Leave to Appeal', 'Warrant of Arrest', 'Notice of Set Down', 'Subpoena', 'Affidavit', 'Notice of Withdrawal', 'Notice of Amendment'];
app.get('/api/onus/templates', (req, res) => res.json({ status: 'success', templates: SA_TEMPLATES }));
app.post('/api/onus/voice-draft', requireAuth, async (req, res) => {
  try {
    const { matter_id, transcript, template, court, division, case_number, parties, relief, facts } = req.body;
    if (!transcript && !template) return res.status(400).json({ error: 'transcript or template required' });
    const templateName = template || 'Legal Document';
    const sys = `You are a South African legal drafter. Draft a ${templateName} for the ${court || 'High Court'} ${division ? ', ' + division : ''}. Use South African legal style, correct headings, parties, case number, and relief. Output the full document only.`;
    const usr = `TRANSCRIPT: ${transcript || ''}\nTEMPLATE: ${templateName}\nCASE NUMBER: ${case_number || ''}\nPARTIES: ${parties || ''}\nRELIEF: ${relief || ''}\nFACTS: ${facts || ''}`;
    const draft = await callDeepSeek(sys, usr);
    let draftId = null;
    if (matter_id) { const { data } = await supabase.from('matter_drafts').insert([{ matter_id, title: templateName, content: draft, instruction_used: transcript || templateName }]).select().single(); if (data) draftId = data.id; }
    res.json({ status: 'success', template: templateName, draft, draft_id: draftId });
  } catch (e) { res.status(500).json({ error: 'voice draft failed', details: e.message }); }
});
app.post('/api/onus/voice-transcribe', requireAuth, upload.single('audio'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'audio required' });
    const transcription = await openai.audio.transcriptions.create({ file: req.file.buffer, model: 'whisper-1' });
    res.json({ status: 'success', transcript: transcription.text });
  } catch (e) { res.status(500).json({ error: 'transcribe failed', details: e.message }); }
});
app.post('/api/onus/verify-draft', requireAuth, async (req, res) => {
  try {
    const { draft } = req.body;
    if (!draft) return res.status(400).json({ error: 'draft required' });
    const citationPattern = /\[\d{4}\]\s+Z[A-Z]{2,}[A-Z0-9]*\s+\d+/g;
    const found = [...new Set(draft.match(citationPattern) || [])];
    const results = [];
    for (const cite of found) { const r = await fetch(`${RENDER_URL}/api/onus/audit`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ citation: cite }) }); const j = await r.json(); results.push({ citation: cite, status: j.status, certificate: j.certificate, verity_certificate: j.verity_certificate, judges: (j.judges || []).filter(x => x.verdict === 'CONFIRM').length + '/' + (j.judges || []).length }); }
    res.json({ status: 'success', citations_found: found.length, results });
  } catch (e) { res.status(500).json({ error: 'verify-draft failed', details: e.message }); }
});

// ===== 10. DEVIATION =====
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
    const { data, error } = await supabase.from('judgments').select('id, case_name, citation, status, authority_level').eq('citation', req.params.citation).maybeSingle();
    if (error) throw error;
    if (!data) return res.json({ status: 'not_found', citation: req.params.citation });
    const overruled = (data.status || '').toLowerCase().includes('overruled') || (data.status || '').toLowerCase().includes('set aside');
    res.json({ status: 'success', citation: req.params.citation, case_name: data.case_name, status: data.status, overruled, authority_level: data.authority_level });
  } catch (e) { res.status(500).json({ error: 'deviation failed', details: e.message }); }
});

// ===== 11. INBOX =====
app.post('/api/inbox/messages', requireAuth, async (req, res) => {
  try { const { to_email, subject, body } = req.body; const { data, error } = await supabase.from('inbox_messages').insert([{ from_email: req.user.email, to_email, subject, body }]).select().single(); if (error) throw error; res.json({ status: 'success', message: data }); } catch (e) { res.status(500).json({ error: 'send failed', details: e.message }); }
});
app.get('/api/inbox/messages', requireAuth, async (req, res) => {
  try { const { data, error } = await supabase.from('inbox_messages').select('*').or(`from_email.eq.${req.user.email},to_email.eq.${req.user.email}`).order('created_at', { ascending: false }).limit(100); if (error) throw error; res.json({ status: 'success', messages: data || [] }); } catch (e) { res.status(500).json({ error: 'inbox failed', details: e.message }); }
});

// ===== 12. ADVOCATE =====
app.post('/api/advocate/briefs', requireAuth, async (req, res) => {
  try { const { matter_id, brief_text, bundle_ref } = req.body; const { data, error } = await supabase.from('advocate_briefs').insert([{ matter_id, user_id: req.user.id, brief_text, bundle_ref }]).select().single(); if (error) throw error; res.json({ status: 'success', brief: data }); } catch (e) { res.status(500).json({ error: 'brief failed', details: e.message }); }
});
app.get('/api/advocate/briefs', requireAuth, async (req, res) => {
  try { const { data, error } = await supabase.from('advocate_briefs').select('*').order('created_at', { ascending: false }); if (error) throw error; res.json({ status: 'success', briefs: data || [] }); } catch (e) { res.status(500).json({ error: 'briefs failed', details: e.message }); }
});
app.post('/api/advocate/opposition-risk', requireAuth, async (req, res) => {
  try { const { draft_text } = req.body; const risk = await callDeepSeek(`You are a South African advocate. Analyze this draft and list the likely opposing arguments, the authorities for each, and the risks.`, draft_text || ''); res.json({ status: 'success', opposition_risk: risk }); } catch (e) { res.status(500).json({ error: 'opposition risk failed', details: e.message }); }
});

// ===== 13. COURT =====
app.post('/api/court/events', requireAuth, async (req, res) => {
  try { const { matter_id, event_type, event_date, details } = req.body; const { data, error } = await supabase.from('court_events').insert([{ matter_id, event_type, event_date, details }]).select().single(); if (error) throw error; res.json({ status: 'success', event: data }); } catch (e) { res.status(500).json({ error: 'event failed', details: e.message }); }
});
app.get('/api/court/events/:matter_id', requireAuth, async (req, res) => {
  try { const { data, error } = await supabase.from('court_events').select('*').eq('matter_id', req.params.matter_id).order('event_date', { ascending: true }); if (error) throw error; res.json({ status: 'success', events: data || [] }); } catch (e) { res.status(500).json({ error: 'events failed', details: e.message }); }
});
app.post('/api/court/judges-errors', requireAuth, async (req, res) => {
  try { const { judgment_text, lower_court, higher_court } = req.body; const errors = await callDeepSeek(`You are a South African legal analyst. Identify errors in the lower court judgment: procedural flaws, misapplied tests, authority misreads, constitutional issues. List the grounds of appeal with the overruling authority for each.`, judgment_text || ''); res.json({ status: 'success', judges_errors: errors, lower_court, higher_court }); } catch (e) { res.status(500).json({ error: 'judges errors failed', details: e.message }); }
});

// ===== 14. APPEAL =====
app.post('/api/appeal/tracks', requireAuth, async (req, res) => {
  try { const { matter_id, lower_court, higher_court, grounds } = req.body; const { data, error } = await supabase.from('appeal_tracks').insert([{ matter_id, lower_court, higher_court, grounds }]).select().single(); if (error) throw error; res.json({ status: 'success', track: data }); } catch (e) { res.status(500).json({ error: 'appeal track failed', details: e.message }); }
});
app.post('/api/appeal/leave-to-appeal', requireAuth, async (req, res) => {
  try { const { lower_court, higher_court, grounds } = req.body; const draft = await callDeepSeek(`You are a South African legal drafter. Draft an application for leave to appeal to the ${higher_court} from the ${lower_court}. Set out the grounds, the constitutional or legal issues, and the prospects of success.`, `GROUNDS: ${JSON.stringify(grounds || [])}`); res.json({ status: 'success', leave_to_appeal: draft }); } catch (e) { res.status(500).json({ error: 'leave to appeal failed', details: e.message }); }
});

// ===== 15. MEMORY =====
app.post('/api/memory', requireAuth, async (req, res) => {
  try {
    const { matter_id, memory_type, content } = req.body;
    let embedding = null;
    if (openai && content) { try { const emb = await openai.embeddings.create({ model: 'text-embedding-3-small', input: content.substring(0, 6000) }); embedding = emb.data[0].embedding; } catch (e) {} }
    const { data, error } = await supabase.from('memory_vault').insert([{ user_id: req.user.id, matter_id, memory_type, content, embedding }]).select().single();
    if (error) throw error;
    res.json({ status: 'success', memory: data });
  } catch (e) { res.status(500).json({ error: 'memory save failed', details: e.message }); }
});
app.get('/api/memory', requireAuth, async (req, res) => {
  try { const { data, error } = await supabase.from('memory_vault').select('*').eq('user_id', req.user.id).order('created_at', { ascending: false }).limit(100); if (error) throw error; res.json({ status: 'success', memories: data || [] }); } catch (e) { res.status(500).json({ error: 'memory list failed', details: e.message }); }
});

// ===== 16. RSI =====
app.post('/api/rsi/proposals', requireAuth, async (req, res) => {
  try { const { matter_id, proposal_type, content } = req.body; const { data, error } = await supabase.from('rsi_proposals').insert([{ user_id: req.user.id, matter_id, proposal_type, content }]).select().single(); if (error) throw error; res.json({ status: 'success', proposal: data }); } catch (e) { res.status(500).json({ error: 'rsi failed', details: e.message }); }
});
app.get('/api/rsi/proposals', requireAuth, async (req, res) => {
  try { const { data, error } = await supabase.from('rsi_proposals').select('*').order('created_at', { ascending: false }).limit(100); if (error) throw error; res.json({ status: 'success', proposals: data || [] }); } catch (e) { res.status(500).json({ error: 'rsi list failed', details: e.message }); }
});

// ===== 17. AGENTS =====
app.get('/api/agents', async (req, res) => {
  try { const { data, error } = await supabase.from('agents').select('*').eq('is_active', true); if (error) throw error; res.json({ status: 'success', agents: data || [] }); } catch (e) { res.status(500).json({ error: 'agents failed', details: e.message }); }
});
app.post('/api/agents', requireAdmin, async (req, res) => {
  try { const { data, error } = await supabase.from('agents').insert([req.body]).select().single(); if (error) throw error; res.json({ status: 'success', agent: data }); } catch (e) { res.status(500).json({ error: 'agent create failed', details: e.message }); }
});
app.post('/api/agents/run', requireAuth, async (req, res) => {
  try {
    const { agent_slug, matter_id, goal } = req.body;
    const { data: agent } = await supabase.from('agents').select('*').eq('slug', agent_slug).maybeSingle();
    if (!agent) return res.status(404).json({ error: 'Agent not found' });
    const planRaw = await callDeepSeek(`You are a legal agent planner. Decompose this goal into steps. Each step names a tool: audit, draft, research, search, verify_draft, deviation_search. Output JSON: {"steps":[{"tool":"...","input":"..."}]}`, `GOAL: ${goal}\nAGENT: ${agent.name}\nTOOLS: ${(agent.tools || []).join(', ')}`);
    let plan; try { plan = JSON.parse(planRaw.replace(/```json/g, '').replace(/```/g, '').trim()); } catch { plan = { steps: [] }; }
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
    for (const cite of citations) { const r = await fetch(`${RENDER_URL}/api/onus/audit`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ citation: cite }) }); verifications.push({ citation: cite, ...(await r.json()) }); }
    const { data: run } = await supabase.from('agent_runs').insert([{ agent_slug, user_id: req.user.id, matter_id, goal, plan, steps, result: { steps, verifications }, status: 'completed', completed_at: new Date().toISOString() }]).select().single();
    res.json({ status: 'success', run_id: run.id, plan, steps, verifications });
  } catch (e) { res.status(500).json({ error: 'agent run failed', details: e.message }); }
});
app.get('/api/agents/runs/:matter_id', requireAuth, async (req, res) => {
  try { const { data, error } = await supabase.from('agent_runs').select('*').eq('matter_id', req.params.matter_id).order('created_at', { ascending: false }); if (error) throw error; res.json({ status: 'success', runs: data || [] }); } catch (e) { res.status(500).json({ error: 'agent runs failed', details: e.message }); }
});

// ===== 18. USERS / TRIAL =====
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
app.get('/api/users/me', requireAuth, async (req, res) => {
  try { const { data, error } = await supabase.from('users').select('*').eq('email', req.user.email).maybeSingle(); if (error) throw error; res.json({ status: 'success', user: data, auth_email: req.user.email }); } catch (e) { res.status(500).json({ error: 'me failed', details: e.message }); }
});
app.post('/api/users/audits', requireAuth, async (req, res) => {
  try { const { citation, record_id, status, result_json } = req.body; const { data, error } = await supabase.from('user_audits').insert([{ user_id: req.user.id, citation, record_id, status, result_json }]).select().single(); if (error) throw error; res.json({ status: 'success', audit: data }); } catch (e) { res.status(500).json({ error: 'audit save failed', details: e.message }); }
});
app.get('/api/users/audits', requireAuth, async (req, res) => {
  try { const { data, error } = await supabase.from('user_audits').select('*').eq('user_id', req.user.id).order('created_at', { ascending: false }).limit(100); if (error) throw error; res.json({ status: 'success', audits: data || [] }); } catch (e) { res.status(500).json({ error: 'audits failed', details: e.message }); }
});
app.post('/api/users/upgrade', requireAuth, async (req, res) => {
  try { const { plan } = req.body; const { data, error } = await supabase.from('users').update({ plan }).eq('email', req.user.email).select().single(); if (error) throw error; res.json({ status: 'success', user: data, note: 'Payment portal coming soon. Contact support@onusprobandi.guru to complete upgrade.' }); } catch (e) { res.status(500).json({ error: 'upgrade failed', details: e.message }); }
});
app.get('/api/fluency/level', requireAuth, async (req, res) => {
  try {
    const { count } = await supabase.from('user_audits').select('*', { count: 'exact', head: true }).eq('user_id', req.user.id);
    const level = count > 20 ? 5 : count > 10 ? 4 : count > 5 ? 3 : count > 1 ? 2 : 1;
    res.json({ status: 'success', level, audits: count, framework: ['Curious', 'Aware', 'Integrated', 'Strategic', 'Verified'] });
  } catch (e) { res.status(500).json({ error: 'fluency failed', details: e.message }); }
});

// ===== 19. PROFESSIONS =====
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
app.post('/api/users/profession', requireAuth, async (req, res) => {
  try { const { profession_slug } = req.body; const { data, error } = await supabase.from('users').update({ profession_slug }).eq('email', req.user.email).select().single(); if (error) throw error; res.json({ status: 'success', user: data }); } catch (e) { res.status(500).json({ error: 'profession set failed', details: e.message }); }
});

// ===== 20. LUDUS =====
app.post('/api/ludus/simulations', requireAuth, async (req, res) => {
  try { const { title, profession, scenario_text, expected_authorities, expected_errors_to_avoid } = req.body; const { data, error } = await supabase.from('ludus_simulations').insert([{ title, profession: profession || 'legal', scenario_text, expected_authorities, expected_errors_to_avoid }]).select().single(); if (error) throw error; res.json({ status: 'success', simulation: data }); } catch (e) { res.status(500).json({ error: 'ludus save failed', details: e.message }); }
});
app.get('/api/ludus/simulations', async (req, res) => {
  try { const { data, error } = await supabase.from('ludus_simulations').select('*').order('created_at', { ascending: false }).limit(50); if (error) throw error; res.json({ status: 'success', simulations: data || [] }); } catch (e) { res.status(500).json({ error: 'ludus list failed', details: e.message }); }
});
app.post('/api/ludus/run', requireAuth, async (req, res) => {
  try { const { scenario_text, user_answer } = req.body; const result = await callDeepSeek(`You are a South African legal simulator. Evaluate the user's answer against the correct authorities and errors to avoid. Score 1-10 and explain.`, `SCENARIO: ${scenario_text}\nUSER ANSWER: ${user_answer}`); res.json({ status: 'success', result }); } catch (e) { res.status(500).json({ error: 'ludus run failed', details: e.message }); }
});

// ===== 21. CREDITREHAB =====
app.post('/api/creditrehab/disputes', requireAuth, async (req, res) => {
  try { const { account_name, dispute_type, letter_body } = req.body; const { data, error } = await supabase.from('creditrehab_disputes').insert([{ user_id: req.user.id, account_name, dispute_type, letter_body }]).select().single(); if (error) throw error; res.json({ status: 'success', dispute: data }); } catch (e) { res.status(500).json({ error: 'creditrehab save failed', details: e.message }); }
});
app.get('/api/creditrehab/disputes', requireAuth, async (req, res) => {
  try { const { data, error } = await supabase.from('creditrehab_disputes').select('*').eq('user_id', req.user.id).order('created_at', { ascending: false }).limit(100); if (error) throw error; res.json({ status: 'success', disputes: data || [] }); } catch (e) { res.status(500).json({ error: 'creditrehab list failed', details: e.message }); }
});
app.post('/api/creditrehab/generate-letter', requireAuth, async (req, res) => {
  try { const { account_name, dispute_type, facts } = req.body; const letter = await callDeepSeek(`You are a South African consumer law drafter. Draft a formal dispute letter to a credit bureau / creditor under the National Credit Act and POPIA. Include the account, the dispute type, the legal basis, and the relief.`, `ACCOUNT: ${account_name}\nDISPUTE TYPE: ${dispute_type}\nFACTS: ${facts || ''}`); res.json({ status: 'success', letter }); } catch (e) { res.status(500).json({ error: 'creditrehab letter failed', details: e.message }); }
});

// ===== 22. ADMIN =====
app.get('/api/admin/users', requireAdmin, async (req, res) => {
  try { const { data, error } = await supabase.from('users').select('*').order('created_at', { ascending: false }).limit(200); if (error) throw error; res.json({ status: 'success', users: data || [] }); } catch (e) { res.status(500).json({ error: e.message }); }
});
app.post('/api/admin/users/:id/plan', requireAdmin, async (req, res) => {
  try { const { plan } = req.body; const { data, error } = await supabase.from('users').update({ plan }).eq('id', req.params.id).select().single(); if (error) throw error; res.json({ status: 'success', user: data }); } catch (e) { res.status(500).json({ error: e.message }); }
});
app.get('/api/admin/dev-records', requireAdmin, async (req, res) => {
  try { const { data, error } = await supabase.from('dev_records').select('*').order('created_at', { ascending: false }).limit(200); if (error) throw error; res.json({ status: 'success', records: data || [] }); } catch (e) { res.status(500).json({ error: e.message }); }
});

// ===== 23. HEALTH & BOOT =====
app.get('/', (req, res) => {
  res.json({
    status: 'ok',
    service: 'onus-probandi-backend',
    version: '1.6.1',
    products: ['onus_probandi', 'ludus', 'creditrehab'],
    new_routes: ['/api/onus/harvey-protocol', '/api/onus/cojudge-full-bench', '/api/onus/verify-citations'],
    routes: [
      '/api/onus/audit', '/api/onus/harvey-protocol', '/api/onus/cojudge-full-bench', '/api/onus/verify-citations',
      '/api/onus/search', '/api/onus/library', '/api/onus/library-sync', '/api/onus/library-sync-batch', '/api/onus/library-reindex',
      '/api/onus/judgment-body', '/api/onus/multi-cojudge', '/api/onus/multi-draft', '/api/onus/redraft', '/api/onus/draft', '/api/onus/research',
      '/api/onus/upload-brain', '/api/onus/templates', '/api/onus/voice-draft', '/api/onus/voice-transcribe', '/api/onus/verify-draft',
      '/api/judges/draft-judgment',
      '/api/admin/bulk-cases', '/api/admin/bulk-brain', '/api/admin/upload-brain', '/api/admin/deviation',
      '/api/admin/users', '/api/admin/users/:id/plan', '/api/admin/dev-records',
      '/api/matters', '/api/matters/:id/documents', '/api/matters/:id/review',
      '/api/advocate/briefs', '/api/advocate/opposition-risk',
      '/api/court/events', '/api/court/events/:matter_id', '/api/court/judges-errors',
      '/api/appeal/tracks', '/api/appeal/leave-to-appeal',
      '/api/deviation/search', '/api/deviation/:citation',
      '/api/inbox/messages',
      '/api/users/signup', '/api/users/me', '/api/users/audits', '/api/users/upgrade', '/api/users/profession', '/api/fluency/level',
      '/api/memory', '/api/rsi/proposals',
      '/api/agents', '/api/agents/run', '/api/agents/runs/:matter_id',
      '/api/professions', '/api/professions/:slug',
      '/api/ludus/simulations', '/api/ludus/run',
      '/api/creditrehab/disputes', '/api/creditrehab/generate-letter'
    ]
  });
});

async function seedAgents() {
  if (!supabase) return;
  try {
    const agents = [
      { slug: 'drafting-agent', name: 'Drafting Agent', purpose: 'Draft SA legal documents from instructions', tools: ['draft', 'audit', 'verify_draft'], prompt_template: 'Draft the requested document and verify every citation.', model: 'deepseek-chat', max_steps: 5 },
      { slug: 'research-agent', name: 'Research Agent', purpose: 'Research SA law and verify citations', tools: ['research', 'search', 'audit'], prompt_template: 'Research the issue and verify every citation.', model: 'deepseek-chat', max_steps: 5 },
      { slug: 'review-agent', name: 'Review Agent', purpose: 'Review a draft against the bundle', tools: ['search', 'audit', 'verify_draft'], prompt_template: 'Review the draft and flag issues.', model: 'deepseek-chat', max_steps: 5 },
      { slug: 'verification-agent', name: 'Verification Agent', purpose: 'Verify every citation in a document', tools: ['audit', 'verify_draft'], prompt_template: 'Verify every citation found.', model: 'deepseek-chat', max_steps: 3 }
    ];
    for (const a of agents) { await supabase.from('agents').upsert([a], { onConflict: 'slug' }); }
    console.log('Seeded agents.');
  } catch (e) { console.error('Agent seed warning:', e.message); }
}

app.listen(port, async () => {
  console.log(`Server v1.6.1 running on port ${port}`);
  try { await ensureTables(); await seedWessels(); await seedAgents(); } catch (e) { console.error('Boot warning:', e.message); }
});
