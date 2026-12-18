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

const app = express();
const port = process.env.PORT || 10000;
app.use(cors({ origin: '*' }));
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ extended: true, limit: '50mb' }));

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 100 * 1024 * 1024 } });
const resend = process.env.RESEND_API_KEY ? new Resend(process.env.RESEND_API_KEY) : null;
const supabase = process.env.SUPABASE_URL && process.env.SUPABASE_KEY ? createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY) : null;
const openai = process.env.OPENAI_API_KEY ? new OpenAI({ apiKey: process.env.OPENAI_API_KEY }) : null;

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
  if (/ZA[A-Z]{2,}HC/.test(c)) return 'High Court';
  return 'Unclassified';
};
const detectYear = (citation = '', fallback = null) => {
  const m = (citation || '').match(/(19|20)\d{2}/);
  return m ? parseInt(m[0], 10) : (fallback || null);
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

// ===== 2B. PARAGRAPH / QUOTE / TEST EXTRACTION =====
const parseParagraphs = (body) => {
  const text = cleanText(body);
  const re = /\[(\d{1,3})\]\s*([\s\S]*?)(?=\[\d{1,3}\]\s*|$)/g;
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

// ===== 2C. SEED WESSELS BODY (so audit returns checks + judges out of the box) =====
const WESSELS_RECORD_ID = 'cdrdn0v4daed5fk';
const WESSELS_CASE_NUMBER = '2024/030523';
const WESSELS_CITATION = '[2024] ZAGPPHC 390';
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
LABUSCHAGNE AJ
ACTING JUDGE OF THE HIGH COURT`;

async function seedWessels() {
  if (!supabase) return;
  try {
    const { data: existing } = await supabase.from('judgment_bodies').select('record_id').eq('record_id', WESSELS_RECORD_ID).maybeSingle();
    if (!existing) {
      const clean = cleanText(WESSELS_BODY);
      await supabase.from('judgment_bodies').insert([{ record_id: WESSELS_RECORD_ID, case_number: WESSELS_CASE_NUMBER, citation: WESSELS_CITATION, court: 'Gauteng Division, Pretoria', judgment_date: '2024-04-22', body_text: clean, body_sha256: sha256(clean) }]);
      console.log('Seeded Wessels judgment body.');
    }
  } catch (e) { console.error('Seed warning:', e.message); }
}

// ===== 3. CSV INGEST =====
app.post('/api/admin/bulk-cases', upload.array('documents', 20), async (req, res) => {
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
