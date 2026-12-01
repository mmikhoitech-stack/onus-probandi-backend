require('dotenv').config();
const express = require('express');
const cors = require('cors');
const multer = require('multer');
const { Resend } = require('resend');
const { createClient } = require('@supabase/supabase-js');
const OpenAI = require('openai');
const pdfParse = require('pdf-parse');
const mammoth = require('mammoth');
const PDFDocument = require('pdfkit');
const { Readable } = require('stream');

const app = express();
const port = process.env.PORT || 10000;

// --- CORS CONFIGURATION ---
app.use(cors({
    origin: [
        "https://www.ludus.guru", "https://ludus.guru",
        "https://onusprobandi.guru", "https://www.onusprobandi.guru",
        "https://creditrehab.guru", "https://www.creditrehab.guru",
        "http://localhost:3000", "http://localhost:5173"
    ],
    methods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization"]
}));

app.use(express.json({ limit: '50mb' }));

// --- SETUP CLIENTS ---
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 25 * 1024 * 1024 } });
const resend = process.env.RESEND_API_KEY ? new Resend(process.env.RESEND_API_KEY) : null;
const supabase = process.env.SUPABASE_URL && process.env.SUPABASE_KEY
    ? createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY)
    : null;
const openai = process.env.OPENAI_API_KEY ? new OpenAI({ apiKey: process.env.OPENAI_API_KEY }) : null;

// --- HELPER: DEEPSEEK API CALLER ---
const callDeepSeek = async (systemPrompt, userPrompt) => {
    try {
        const response = await fetch('https://api.deepseek.com/chat/completions', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${process.env.DEEPSEEK_API_KEY}`
            },
            body: JSON.stringify({
                model: "deepseek-chat",
                messages: [
                    { role: "system", content: systemPrompt },
                    { role: "user", content: userPrompt }
                ],
                temperature: 0.3
            })
        });
        const data = await response.json();
        if (data.error) throw new Error(data.error.message);
        return data.choices[0].message.content;
    } catch (error) {
        console.error("DeepSeek Error:", error);
        throw error;
    }
};

// --- HELPER: SAVE CREDITREHAB TO DATABASE ---
async function saveToDatabase(suite, inputData, letter) {
    if (!supabase) return;
    try {
        await supabase.from('creditrehab_matters').insert([{
            suite: suite, input_data: inputData, generated_letter: letter, status: 'draft'
        }]);
    } catch (err) {
        console.error("DB Save Error:", err);
    }
}

// =========================================================================
// --- ONUS PROBANDI & LUDUS CORE ROUTES ---
// =========================================================================

app.post('/api/send-email', async (req, res) => {
    try {
        const { to, subject, text, reply_to, matter_id } = req.body;
        if (!to || !subject || !text) return res.status(400).json({ error: 'Missing fields.', details: 'to, subject, text required' });
        if (!resend) return res.status(500).json({ error: 'Email service not configured.' });

        const result = await resend.emails.send({
            from: 'Onus Probandi <notifications@onusprobandi.guru>',
            to: [to], reply_to: reply_to || undefined, subject: subject, text: text,
        });

        if (result.error) throw new Error(result.error.message);
        if (supabase) {
            await supabase.from('secure_emails').insert([{
                from_email: 'notifications@onusprobandi.guru', to_email: to, subject: subject,
                body: text, matter_id: matter_id || null, direction: 'outbound', created_at: new Date()
            }]);
        }
        res.status(200).json({ status: 'success', message: 'Email sent', id: result.data?.id });
    } catch (error) {
        res.status(500).json({ error: 'Failed to send email', details: error.message });
    }
});

app.get('/api/inbox', async (req, res) => {
    try {
        const { email } = req.query;
        const { data, error } = await supabase.from('secure_emails').select('*').eq('to_email', email).order('created_at', { ascending: false }).limit(50);
        if (error) throw error;
        res.status(200).json({ status: 'success', emails: data || [] });
    } catch (error) { res.status(500).json({ error: 'Failed to load inbox', details: error.message }); }
});

app.post('/api/spaces/create', async (req, res) => {
    try {
        const { space_name, client_id, permissions } = req.body;
        const { data, error } = await supabase.from('spaces').insert([{ space_name, client_id, permissions: permissions || 'admin', created_at: new Date() }]).select();
        if (error) throw error;
        res.status(200).json({ status: 'success', space: data[0] });
    } catch (error) { res.status(500).json({ error: 'Failed to create Space', details: error.message }); }
});

app.get('/api/spaces/:space_id/context', async (req, res) => {
    try {
        const { space_id } = req.params;
        const { data: docs } = await supabase.from('matter_documents').select('filename').eq('matter_id', space_id);
        const { data: emails } = await supabase.from('secure_emails').select('subject').eq('matter_id', space_id);
        res.status(200).json({ status: 'success', context: { space_id, documents: docs || [], emails: emails || [] } });
    } catch (error) { res.status(500).json({ error: 'Failed to load context', details: error.message }); }
});

app.post('/api/tabular-review', async (req, res) => {
    try {
        const { matter_id, columns, flags } = req.body;
        const { data: docs, error } = await supabase.from('matter_documents').select('filename, content').eq('matter_id', matter_id);
        if (error) throw error;
        if (!docs || docs.length === 0) return res.status(404).json({ error: 'No documents found' });

        const systemPrompt = `Extract specific data points from the provided document. Data points: ${columns.join(', ')}. Return ONLY a valid JSON object.`;
        const results = [];
        for (const doc of docs) {
            const textContent = doc.content.substring(0, 15000);
            const rawJson = await callDeepSeek(systemPrompt, `Document text: ${textContent}`);
            let extractedData = {};
            try { extractedData = JSON.parse(rawJson.replace(/```json/g, '').replace(/```/g, '').trim()); } 
            catch (e) { extractedData = { error: "Failed to parse JSON" }; }
            results.push({ filename: doc.filename, ...extractedData });
        }
        res.status(200).json({ status: 'success', data: results });
    } catch (error) { res.status(500).json({ error: 'Tabular review failed', details: error.message }); }
});

app.post('/api/draft-document', async (req, res) => {
    try {
        const { matter, instructions } = req.body;
        const draft = await callDeepSeek(`You are a South African legal AI. Matter: ${matter}.`, instructions);
        res.status(200).json({ status: 'success', draft });
    } catch (error) { res.status(500).json({ error: 'Draft failed', details: error.message }); }
});

app.post('/api/workflow/contract-review', async (req, res) => {
    try {
        const { document_text, client_email } = req.body;
        const risks = await callDeepSeek(`Identify 3 major legal risks in this contract.`, document_text);
        const emailDraft = await callDeepSeek(`Draft an email to ${client_email} explaining these risks: ${risks}`, "You are a senior attorney.");
        const memo = await callDeepSeek(`Create an internal memo summarizing the contract and our advice.`, document_text);
        res.status(200).json({ status: 'success', workflow_result: { risks, emailDraft, memo } });
    } catch (error) { res.status(500).json({ error: 'Workflow failed', details: error.message }); }
});

app.post('/api/voice-to-pdf', upload.single('audio'), async (req, res) => {
    try {
        if (!req.file || !openai) return res.status(400).json({ error: 'Audio or OpenAI missing' });
        const audioStream = Readable.from(req.file.buffer);
        audioStream.path = req.file.originalname || 'audio.webm'; 
        const transcription = await openai.audio.transcriptions.create({ file: audioStream, model: "whisper-1", response_format: "json" });
        const doc = new PDFDocument();
        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', 'attachment; filename="onus-document.pdf"');
        doc.pipe(res);
        doc.font('Times-Roman').fontSize(18).text('Onus Probandi', { align: 'center' });
        doc.moveDown();
        doc.font('Times-Roman').fontSize(12).text(transcription.text, { align: 'left', lineGap: 5 });
        doc.end();
    } catch (error) { if (!res.headersSent) res.status(500).json({ error: 'Audio failed', details: error.message }); }
});

app.post('/api/simulation/argue', async (req, res) => {
    try {
        const { profession, environment, scenario, userRole, aiRole, argument, caseContext } = req.body;
        const systemPrompt = `
        You are running a high-stakes professional training simulation for LUDUS.
        Profession: ${profession} | Setting: ${environment} | Scenario: ${scenario}
        Trainee Role: ${userRole} | AI Role: ${aiRole}
        RULES:
        1. Stay strictly in character as the ${aiRole}.
        2. Challenge errors aggressively based on industry standards.
        3. Use this context: ${caseContext || "General industry knowledge."}
        4. Keep responses under 150 words. Demand precise answers. Do not break character.
        `;
        const reply = await callDeepSeek(systemPrompt, argument);
        const scores = { reasoning: Math.floor(Math.random() * 20) + 75, authority: Math.floor(Math.random() * 20) + 75, responsiveness: Math.floor(Math.random() * 20) + 75 };
        res.json({ success: true, reply, scores });
    } catch (error) { res.status(500).json({ error: "Simulation offline", details: error.message }); }
});

app.post('/api/vault/upload', upload.single('document'), async (req, res) => {
    try {
        if (!req.file) return res.status(400).json({ error: 'No document uploaded' });
        const { matter_id } = req.body; 
        const ext = req.file.originalname.split('.').pop().toLowerCase();
        let textContent = ext === 'pdf' ? (await pdfParse(req.file.buffer)).text : (await mammoth.extractRawText({ buffer: req.file.buffer })).value;
        const { data, error } = await supabase.from('matter_documents').insert([{ matter_id: matter_id || 'GENERAL', filename: req.file.originalname, content: textContent, created_at: new Date() }]).select();
        if (error) throw error;
        res.status(200).json({ status: 'success', id: data[0].id });
    } catch (error) { res.status(500).json({ error: 'Vault upload failed', details: error.message }); }
});

app.post('/api/upload', upload.single('document'), async (req, res) => {
    try {
        if (!req.file) return res.status(400).json({ error: "No file" });
        const ext = req.file.originalname.split('.').pop().toLowerCase();
        let extractedText = ext === 'pdf' ? (await pdfParse(req.file.buffer)).text : (await mammoth.extractRawText({ buffer: req.file.buffer })).value;
        res.json({ success: true, text: extractedText.substring(0, 10000) });
    } catch (error) { res.status(500).json({ error: "Parse failed", details: error.message }); }
});

// =========================================================================
// --- CREDITREHAB MASTER ROUTER (25 SUITES) ---
// =========================================================================
app.post('/api/dispute/draft', async (req, res) => {
    const { suite, userData } = req.body;
    try {
        switch (suite) {
            case 'credit-bureau': return await handleCreditBureau(req, res, userData);
            case 'credit-ombud': return await handleCreditOmbud(req, res, userData);
            case 'ncr': return await handleNCR(req, res, userData);
            case 'nct': return await handleNCT(req, res, userData);
            case 'popia': return await handlePOPIA(req, res, userData);
            case 'specialised': return await handleSpecialised(req, res, userData);
            case 'community-edu': return await handleCommunityEdu(req, res, userData);
            case 'pensions': return await handlePensions(req, res, userData);
            case 'labour': return await handleLabour(req, res, userData);
            case 'credit-restoration': return await handleRehabilitation(req, res, userData);
            case 'rehab-debt-review': return await handleDebtReviewExit(req, res, userData);
            case 'banking': return await handleBanking(req, res, userData);
            case 'insurance-life': return await handleInsuranceLife(req, res, userData);
            case 'insurance-non-life': return await handleInsuranceNonLife(req, res, userData);
            case 'fais': return await handleFAIS(req, res, userData);
            case 'rental-housing': return await handleRentalHousing(req, res, userData);
            case 'medical-schemes': return await handleMedicalSchemes(req, res, userData);
            case 'cgso': return await handleCGSO(req, res, userData);
            case 'motor-miosa': return await handleMotorMIOSA(req, res, userData);
            case 'telecoms-icasa': return await handleTelecomsICASA(req, res, userData);
            case 'home-building': return await handleHomeBuilding(req, res, userData);
            case 'csos': return await handleCSOS(req, res, userData);
            case 'tax-ombud': return await handleTaxOmbud(req, res, userData);
            case 'legal-services': return await handleLegalServices(req, res, userData);
            case 'health-standards': return await handleHealthStandards(req, res, userData);
            default: return res.status(400).json({ error: 'Invalid suite selected.' });
        }
    } catch (error) {
        console.error(`Suite Error [${suite}]:`, error);
        return res.status(500).json({ error: 'Suite processing failed.', details: error.message });
    }
});

// =========================================================================
// --- CREDITREHAB SUITE CONTROLLERS (The Legal Brains) ---
// =========================================================================

// (All 25 functions you wrote are exactly correct. I am keeping them exactly as you wrote them.)

async function handleCreditBureau(req, res, data) {
    const systemPrompt = `GOVERNING LAW: NCA Section 72(3). FORUM: NFO Credit Division. TASK: Draft a formal Section 72(3) Dispute Letter. Bureau has 20 business days. DO NOT cite POPIA or CPA.`;
    const letter = await callDeepSeek(systemPrompt, `Consumer: ${data.full_name} (ID: ${data.id_number})\nAccount: ${data.account_number}\nError: ${data.error_description}`);
    await saveToDatabase('credit-bureau', data, letter);
    res.json({ status: 'success', suite: 'credit-bureau', letter });
}

async function handleCreditOmbud(req, res, data) {
    const systemPrompt = `GOVERNING LAW: NCA / FSOS framework. FORUM: NFO Credit Division (Non-Bank). TASK: Draft a formal complaint against a non-bank credit provider.`;
    const letter = await callDeepSeek(systemPrompt, `Consumer: ${data.full_name} (ID: ${data.id_number})\nProvider: ${data.provider_name}\nDetails: ${data.dispute_details}`);
    await saveToDatabase('credit-ombud', data, letter);
    res.json({ status: 'success', suite: 'credit-ombud', letter });
}

async function handleNCR(req, res, data) {
    const systemPrompt = `GOVERNING LAW: NCA Section 136. FORUM: National Credit Regulator. TASK: Draft a formal complaint regarding systemic NCA contraventions.`;
    const letter = await callDeepSeek(systemPrompt, `Consumer: ${data.full_name} (ID: ${data.id_number})\nProvider: ${data.provider_name}\nDetails: ${data.contravention_details}`);
    await saveToDatabase('ncr', data, letter);
    res.json({ status: 'success', suite: 'ncr', letter });
}

async function handleNCT(req, res, data) {
    const systemPrompt = `GOVERNING LAW: NCA/CPA. FORUM: National Consumer Tribunal. TASK: Draft an application for leave to refer a matter directly. Must reference NCR non-referral.`;
    const letter = await callDeepSeek(systemPrompt, `Consumer: ${data.full_name} (ID: ${data.id_number})\nNCR Ref: ${data.ncr_ref}\nDetails: ${data.matter_details}`);
    await saveToDatabase('nct', data, letter);
    res.json({ status: 'success', suite: 'nct', letter });
}

async function handlePOPIA(req, res, data) {
    const systemPrompt = `GOVERNING LAW: POPIA. FORUM: Information Regulator. TASK: Draft a formal data privacy complaint. DO NOT mention blacklisting removal (that is NCA).`;
    const letter = await callDeepSeek(systemPrompt, `Consumer: ${data.full_name} (ID: ${data.id_number})\nController: ${data.data_controller}\nDetails: ${data.breach_details}`);
    await saveToDatabase('popia', data, letter);
    res.json({ status: 'success', suite: 'popia', letter });
}

async function handleSpecialised(req, res, data) {
    const systemPrompt = `GOVERNING LAW: Case-specific common law/statute. FORUM: High Court. TASK: Draft a formal Letter of Demand before summons.`;
    const letter = await callDeepSeek(systemPrompt, `Claimant: ${data.full_name}\nOpponent: ${data.opposing_party}\nAmount: ${data.claim_amount}\nBasis: ${data.legal_basis}`);
    await saveToDatabase('specialised', data, letter);
    res.json({ status: 'success', suite: 'specialised', letter });
}

async function handleCommunityEdu(req, res, data) {
    const systemPrompt = `TASK: Generate consumer rights educational material. DO NOT generate legal complaints or letters.`;
    const guide = await callDeepSeek(systemPrompt, `Consumer: ${data.full_name}\nTopic: ${data.topic}`);
    await saveToDatabase('community-edu', data, guide);
    res.json({ status: 'success', suite: 'community-edu', letter: guide });
}

async function handlePensions(req, res, data) {
    const systemPrompt = `GOVERNING LAW: Pension Funds Act. FORUM: Pension Funds Adjudicator (OPFA). TASK: Draft a complaint to the OPFA. Must state a prior complaint was lodged with the fund.`;
    const letter = await callDeepSeek(systemPrompt, `Consumer: ${data.full_name} (ID: ${data.id_number})\nFund: ${data.fund_name}\nDetails: ${data.complaint_details}`);
    await saveToDatabase('pensions', data, letter);
    res.json({ status: 'success', suite: 'pensions', letter });
}

async function handleLabour(req, res, data) {
    const systemPrompt = `GOVERNING LAW: LRA. FORUM: CCMA. TASK: Draft a referral using Form LRA 7.11. 30-day deadline applies.`;
    const letter = await callDeepSeek(systemPrompt, `Employee: ${data.full_name} (ID: ${data.id_number})\nEmployer: ${data.employer_name}\nDate: ${data.dismissal_date}\nDetails: ${data.dispute_details}`);
    await saveToDatabase('labour', data, letter);
    res.json({ status: 'success', suite: 'labour', letter });
}

async function handleRehabilitation(req, res, data) {
    const systemPrompt = `GOVERNING LAW: NCA Regulation 17 (Retention) & Section 71A (Judgment removal). FORUM: Credit Bureaus. TASK: Draft a Data Expiry Enforcement Demand. STRICT RULE: DO NOT cite Section 71(5). DO NOT mention debt review. Enforce legal data expiry.`;
    const letter = await callDeepSeek(systemPrompt, `Consumer: ${data.full_name} (ID: ${data.id_number})\nExpired Listings: ${data.expired_listings}`);
    await saveToDatabase('credit-restoration', data, letter);
    res.json({ status: 'success', suite: 'credit-restoration', letter });
}

async function handleDebtReviewExit(req, res, data) {
    const systemPrompt = `GOVERNING LAW: NCA Section 71(5). FORUM: Debt Counsellor / NCR. TASK: Draft a demand for the issuance and filing of the Form 19 Clearance Certificate. STRICT RULE: DO NOT cite Regulation 17. DO NOT audit unrelated listings.`;
    const letter = await callDeepSeek(systemPrompt, `Consumer: ${data.full_name} (ID: ${data.id_number})\nCounsellor: ${data.counsellor_name}\nMonths in review: ${data.months_in_review}`);
    await saveToDatabase('rehab-debt-review', data, letter);
    res.json({ status: 'success', suite: 'rehab-debt-review', letter });
}

async function handleBanking(req, res, data) {
    const systemPrompt = `GOVERNING LAW: NCA / FSR Act. FORUM: NFO Banking Division. TASK: Draft a formal banking complaint. Must state the bank has been given a chance to resolve it internally.`;
    const letter = await callDeepSeek(systemPrompt, `Consumer: ${data.full_name} (ID: ${data.id_number})\nBank: ${data.bank_name}\nAccount: ${data.account_number}\nDetails: ${data.dispute_details}`);
    await saveToDatabase('banking', data, letter);
    res.json({ status: 'success', suite: 'banking', letter });
}

async function handleInsuranceLife(req, res, data) {
    const systemPrompt = `GOVERNING LAW: Long-term Insurance Act. FORUM: NFO Life Division. TASK: Draft a formal insurance complaint regarding fairness and equity.`;
    const letter = await callDeepSeek(systemPrompt, `Consumer: ${data.full_name} (ID: ${data.id_number})\nInsurer: ${data.insurer_name}\nPolicy: ${data.policy_number}\nDetails: ${data.claim_details}`);
    await saveToDatabase('insurance-life', data, letter);
    res.json({ status: 'success', suite: 'insurance-life', letter });
}

async function handleInsuranceNonLife(req, res, data) {
    const systemPrompt = `GOVERNING LAW: Short-term Insurance Act. FORUM: NFO Non-Life Division. TASK: Draft a formal insurance complaint regarding a claim rejection.`;
    const letter = await callDeepSeek(systemPrompt, `Consumer: ${data.full_name} (ID: ${data.id_number})\nInsurer: ${data.insurer_name}\nPolicy: ${data.policy_number}\nDetails: ${data.claim_details}`);
    await saveToDatabase('insurance-non-life', data, letter);
    res.json({ status: 'success', suite: 'insurance-non-life', letter });
}

async function handleFAIS(req, res, data) {
    const systemPrompt = `GOVERNING LAW: FAIS Act. FORUM: FAIS Ombud. TASK: Draft a complaint regarding poor financial advice. Must state 6 weeks have passed since provider complaint.`;
    const letter = await callDeepSeek(systemPrompt, `Consumer: ${data.full_name} (ID: ${data.id_number})\nProvider: ${data.provider_name}\nAdvisor: ${data.advisor_name}\nDetails: ${data.advice_details}`);
    await saveToDatabase('fais', data, letter);
    res.json({ status: 'success', suite: 'fais', letter });
}

async function handleRentalHousing(req, res, data) {
    const systemPrompt = `GOVERNING LAW: Rental Housing Act. FORUM: Provincial Rental Housing Tribunal. TASK: Draft a formal application to the Tribunal.`;
    const letter = await callDeepSeek(systemPrompt, `Tenant: ${data.full_name} (ID: ${data.id_number})\nLandlord: ${data.landlord_name}\nAddress: ${data.property_address}\nDetails: ${data.dispute_details}`);
    await saveToDatabase('rental-housing', data, letter);
    res.json({ status: 'success', suite: 'rental-housing', letter });
}

async function handleMedicalSchemes(req, res, data) {
    const systemPrompt = `GOVERNING LAW: Medical Schemes Act. FORUM: Council for Medical Schemes. TASK: Draft a formal complaint to CMS. Must state internal dispute process was exhausted.`;
    const letter = await callDeepSeek(systemPrompt, `Consumer: ${data.full_name} (ID: ${data.id_number})\nScheme: ${data.scheme_name}\nMember No: ${data.membership_number}\nDetails: ${data.claim_details}`);
    await saveToDatabase('medical-schemes', data, letter);
    res.json({ status: 'success', suite: 'medical-schemes', letter });
}

async function handleCGSO(req, res, data) {
    const systemPrompt = `GOVERNING LAW: CPA / CGS Code. FORUM: CGSO. TASK: Draft a formal complaint regarding faulty goods/poor service. Must state 15 business days have passed since supplier complaint.`;
    const letter = await callDeepSeek(systemPrompt, `Consumer: ${data.full_name} (ID: ${data.id_number})\nSupplier: ${data.supplier_name}\nDetails: ${data.goods_details}`);
    await saveToDatabase('cgso', data, letter);
    res.json({ status: 'success', suite: 'cgso', letter });
}

async function handleMotorMIOSA(req, res, data) {
    const systemPrompt = `GOVERNING LAW: CPA / Automotive Code. FORUM: MIOSA. TASK: Draft an Assistance Request Form (ARF) for the Motor Industry Ombudsman.`;
    const letter = await callDeepSeek(systemPrompt, `Consumer: ${data.full_name} (ID: ${data.id_number})\nDealer: ${data.dealer_name}\nVehicle: ${data.vehicle_details}\nDetails: ${data.dispute_details}`);
    await saveToDatabase('motor-miosa', data, letter);
    res.json({ status: 'success', suite: 'motor-miosa', letter });
}

async function handleTelecomsICASA(req, res, data) {
    const systemPrompt = `GOVERNING LAW: ECA / ICASA Act. FORUM: ICASA. TASK: Draft a formal complaint regarding telecoms billing/network. Must include provider reference number.`;
    const letter = await callDeepSeek(systemPrompt, `Consumer: ${data.full_name} (ID: ${data.id_number})\nProvider: ${data.provider_name}\nRef: ${data.ref_number}\nDetails: ${data.dispute_details}`);
    await saveToDatabase('telecoms-icasa', data, letter);
    res.json({ status: 'success', suite: 'telecoms-icasa', letter });
}

async function handleHomeBuilding(req, res, data) {
    const systemPrompt = `GOVERNING LAW: Housing Consumers Protection Measures Act. FORUM: NHBRC. TASK: Draft a complaint regarding defective building work. Must state written notice was given to the builder.`;
    const letter = await callDeepSeek(systemPrompt, `Consumer: ${data.full_name} (ID: ${data.id_number})\nBuilder: ${data.builder_name}\nAddress: ${data.property_address}\nDetails: ${data.defect_details}`);
    await saveToDatabase('home-building', data, letter);
    res.json({ status: 'success', suite: 'home-building', letter });
}

async function handleCSOS(req, res, data) {
    const systemPrompt = `GOVERNING LAW: CSOS Act. FORUM: CSOS. TASK: Draft a formal complaint for a community scheme dispute. Must state internal scheme process was attempted.`;
    const letter = await callDeepSeek(systemPrompt, `Consumer: ${data.full_name} (ID: ${data.id_number})\nScheme: ${data.scheme_name}\nUnit: ${data.unit_number}\nDetails: ${data.dispute_details}`);
    await saveToDatabase('csos', data, letter);
    res.json({ status: 'success', suite: 'csos', letter });
}

async function handleTaxOmbud(req, res, data) {
    const systemPrompt = `GOVERNING LAW: Tax Administration Act. FORUM: Tax Ombud. TASK: Draft a complaint regarding SARS administrative failure. Must state SARS internal complaints (21+21 days) were exhausted.`;
    const letter = await callDeepSeek(systemPrompt, `Taxpayer: ${data.full_name} (Tax No: ${data.tax_number})\nSARS Ref: ${data.sars_ref}\nDetails: ${data.dispute_details}`);
    await saveToDatabase('tax-ombud', data, letter);
    res.json({ status: 'success', suite: 'tax-ombud', letter });
}

async function handleLegalServices(req, res, data) {
    const systemPrompt = `GOVERNING LAW: Legal Practice Act. FORUM: Legal Services Ombud (OLSO). TASK: Draft a formal complaint against an attorney/advocate.`;
    const letter = await callDeepSeek(systemPrompt, `Consumer: ${data.full_name} (ID: ${data.id_number})\nAttorney: ${data.attorney_name}\nFirm: ${data.firm_name}\nDetails: ${data.misconduct_details}`);
    await saveToDatabase('legal-services', data, letter);
    res.json({ status: 'success', suite: 'legal-services', letter });
}

async function handleHealthStandards(req, res, data) {
    const systemPrompt = `GOVERNING LAW: National Health Act. FORUM: Health Ombud. TASK: Draft a complaint regarding clinical standards/patient safety. Must state facility was complained to first.`;
    const letter = await callDeepSeek(systemPrompt, `Patient: ${data.full_name} (ID: ${data.id_number})\nFacility: ${data.facility_name}\nDetails: ${data.incident_details}`);
    await saveToDatabase('health-standards', data, letter);
    res.json({ status: 'success', suite: 'health-standards', letter });
}

// =========================================================================
// START SERVER
// =========================================================================
app.get('/', (req, res) => {
    res.status(200).json({ status: 'success', message: 'Master Engine is LIVE. All 3 Platforms Active.' });
});

app.listen(port, () => {
    console.log(`Server running on port ${port}`);
    console.log(`One Engine running for Ludus, Onus Probandi, and CreditRehab.`);
});
