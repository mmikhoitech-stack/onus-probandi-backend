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

// --- CORS CONFIGURATION (Updated for CreditRehab) ---
app.use(cors({
    origin: [
        "https://www.ludus.guru",
        "https://ludus.guru",
        "https://onusprobandi.guru",
        "https://www.onusprobandi.guru",
        "https://creditrehab.guru",
        "https://www.creditrehab.guru",
        "http://localhost:3000",
        "http://localhost:5173"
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

// --- HELPER: SAVE TO DATABASE ---
async function saveToDatabase(suite, inputData, letter) {
    if (!supabase) return;
    try {
        await supabase.from('creditrehab_matters').insert([{
            suite: suite,
            input_data: inputData,
            generated_letter: letter,
            status: 'draft'
        }]);
        console.log(`Saved ${suite} to database.`);
    } catch (err) {
        console.error("DB Save Error:", err);
    }
}

// =========================================================================
// EXISTING ROUTES (ONUS PROBANDI / LUDUS)
// =========================================================================

// 1. SECURE EMAIL & MSG INTEGRATION
app.post('/api/send-email', async (req, res) => {
    try {
        const { to, subject, text, reply_to, matter_id } = req.body;
        if (!to || !subject || !text) return res.status(400).json({ error: 'Missing fields.', details: 'to, subject, text required' });
        if (!resend) return res.status(500).json({ error: 'Email service not configured.' });

        const result = await resend.emails.send({
            from: 'Onus Probandi <notifications@onusprobandi.guru>',
            to: [to],
            reply_to: reply_to || undefined,
            subject: subject,
            text: text,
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

// 2. INBOX
app.get('/api/inbox', async (req, res) => {
    try {
        if (!supabase) return res.status(500).json({ error: 'Database not configured' });
        const { email } = req.query;
        const { data, error } = await supabase.from('secure_emails').select('*').eq('to_email', email).order('created_at', { ascending: false }).limit(50);
        if (error) throw error;
        res.status(200).json({ status: 'success', emails: data || [] });
    } catch (error) {
        res.status(500).json({ error: 'Failed to load inbox', details: error.message });
    }
});

// 3. OUTLOOK/WEBHOOK (Simulated for R105)
app.post('/api/integrations/outlook-webhook', async (req, res) => {
    try {
        const { emailBody, sender } = req.body;
        const systemPrompt = `You are an AI email triage assistant. Read this client email and extract: 1) Priority (High/Med/Low) 2) Subject matter 3) Draft a short reply acknowledging receipt.`;
        const triage = await callDeepSeek(systemPrompt, `From: ${sender}\nBody: ${emailBody}`);
        res.status(200).json({ status: 'success', triage_result: triage });
    } catch (error) {
        res.status(500).json({ error: 'Outlook webhook failed', details: error.message });
    }
});

// 4. PERSISTENT SPACES
app.post('/api/spaces/create', async (req, res) => {
    try {
        const { space_name, client_id, permissions } = req.body;
        if (!supabase) return res.status(500).json({ error: 'Database not configured' });
        const { data, error } = await supabase.from('spaces').insert([{ space_name, client_id, permissions: permissions || 'admin', created_at: new Date() }]).select();
        if (error) throw error;
        res.status(200).json({ status: 'success', space: data[0] });
    } catch (error) {
        res.status(500).json({ error: 'Failed to create Space', details: error.message });
    }
});

app.get('/api/spaces/:space_id/context', async (req, res) => {
    try {
        if (!supabase) return res.status(500).json({ error: 'Database not configured' });
        const { space_id } = req.params;
        const { data: docs } = await supabase.from('matter_documents').select('filename').eq('matter_id', space_id);
        const { data: emails } = await supabase.from('secure_emails').select('subject').eq('matter_id', space_id);
        res.status(200).json({ status: 'success', context: { space_id, documents: docs || [], emails: emails || [] } });
    } catch (error) {
        res.status(500).json({ error: 'Failed to load context', details: error.message });
    }
});

// 5. ADVANCED TABULAR REVIEW
app.post('/api/tabular-review', async (req, res) => {
    try {
        const { matter_id, columns, flags } = req.body;
        if (!supabase) return res.status(500).json({ error: 'Database not configured' });
        const { data: docs, error } = await supabase.from('matter_documents').select('filename, content').eq('matter_id', matter_id);
        if (error) throw error;
        if (!docs || docs.length === 0) return res.status(404).json({ error: 'No documents found' });

        const systemPrompt = `Extract specific data points from the provided document. Data points: ${columns.join(', ')}. Return ONLY a valid JSON object.`;
        const results = [];
        
        for (const doc of docs) {
            const textContent = doc.content.substring(0, 15000);
            const rawJson = await callDeepSeek(systemPrompt, `Document text: ${textContent}`);
            let extractedData = {};
            try {
                extractedData = JSON.parse(rawJson.replace(/```json/g, '').replace(/```/g, '').trim());
            } catch (e) {
                extractedData = { error: "Failed to parse JSON" };
            }
            results.push({ filename: doc.filename, ...extractedData });
        }
        res.status(200).json({ status: 'success', data: results });
    } catch (error) {
        res.status(500).json({ error: 'Tabular review failed', details: error.message });
    }
});

// =========================================================================
// CREDITREHAB MASTER ROUTER (25 SUITES)
// =========================================================================
app.post('/api/dispute/draft', async (req, res) => {
    const { suite, userData } = req.body;
    try {
        switch (suite) {
            // Core Credit
            case 'credit-bureau': return await handleCreditBureau(req, res, userData);
            case 'credit-ombud': return await handleCreditOmbud(req, res, userData);
            case 'ncr': return await handleNCR(req, res, userData);
            case 'nct': return await handleNCT(req, res, userData);
            case 'popia': return await handlePOPIA(req, res, userData);
            case 'specialised': return await handleSpecialised(req, res, userData);
            case 'community-edu': return await handleCommunityEdu(req, res, userData);
            case 'pensions': return await handlePensions(req, res, userData);
            case 'labour': return await handleLabour(req, res, userData);
            
            // The Two Separate Debt Engines
            case 'credit-restoration': return await handleRehabilitation(req, res, userData);
            case 'rehab-debt-review': return await handleDebtReviewExit(req, res, userData);
            
            // Financial Ombudsman (NFO & FAIS)
            case 'banking': return await handleBanking(req, res, userData);
            case 'insurance-life': return await handleInsuranceLife(req, res, userData);
            case 'insurance-non-life': return await handleInsuranceNonLife(req, res, userData);
            case 'fais': return await handleFAIS(req, res, userData);

            // Daily Life & Services
            case 'rental-housing': return await handleRentalHousing(req, res, userData);
            case 'medical-schemes': return await handleMedicalSchemes(req, res, userData);
            case 'cgso': return await handleCGSO(req, res, userData);
            case 'motor-miosa': return await handleMotorMIOSA(req, res, userData);
            case 'telecoms-icasa': return await handleTelecomsICASA(req, res, userData);
            case 'home-building': return await handleHomeBuilding(req, res, userData);
            case 'csos': return await handleCSOS(req, res, userData);

            // Professional & Admin
            case 'tax-ombud': return await handleTaxOmbud(req, res, userData);
            case 'legal-services': return await handleLegalServices(req, res, userData);
            case 'health-standards': return await handleHealthStandards(req, res, userData);

            default:
                return res.status(400).json({ error: 'Invalid suite selected.' });
        }
    } catch (error) {
        console.error(`Suite Error [${suite}]:`, error);
        return res.status(500).json({ error: 'Suite processing failed.', details: error.message });
    }
});

// =========================================================================
// CREDITREHAB SUITE CONTROLLERS (The Legal Brains)
// =========================================================================

// 1. CREDIT BUREAU
async function handleCreditBureau(req, res, data) {
    const { full_name, id_number, account_number, error_description } = data;
    const systemPrompt = `GOVERNING LAW: NCA Section 72(3). FORUM: NFO Credit Division. TASK: Draft a formal Section 72(3) Dispute Letter. Bureau has 20 business days. DO NOT cite POPIA or CPA.`;
    const letter = await callDeepSeek(systemPrompt, `Consumer: ${full_name} (ID: ${id_number})\nAccount: ${account_number}\nError: ${error_description}`);
    await saveToDatabase('credit-bureau', data, letter);
    res.json({ status: 'success', suite: 'credit-bureau', letter });
}

// 2. CREDIT OMBUD (Non-Bank)
async function handleCreditOmbud(req, res, data) {
    const { full_name, id_number, provider_name, dispute_details } = data;
    const systemPrompt = `GOVERNING LAW: NCA / FSOS framework. FORUM: NFO Credit Division (Non-Bank). TASK: Draft a formal complaint against a non-bank credit provider.`;
    const letter = await callDeepSeek(systemPrompt, `Consumer: ${full_name} (ID: ${id_number})\nProvider: ${provider_name}\nDetails: ${dispute_details}`);
    await saveToDatabase('credit-ombud', data, letter);
    res.json({ status: 'success', suite: 'credit-ombud', letter });
}

// 3. NCR (Regulator)
async function handleNCR(req, res, data) {
    const { full_name, id_number, provider_name, contravention_details } = data;
    const systemPrompt = `GOVERNING LAW: NCA Section 136. FORUM: National Credit Regulator. TASK: Draft a formal complaint regarding systemic NCA contraventions.`;
    const letter = await callDeepSeek(systemPrompt, `Consumer: ${full_name} (ID: ${id_number})\nProvider: ${provider_name}\nDetails: ${contravention_details}`);
    await saveToDatabase('ncr', data, letter);
    res.json({ status: 'success', suite: 'ncr', letter });
}

// 4. NCT (Tribunal)
async function handleNCT(req, res, data) {
    const { full_name, id_number, ncr_ref, matter_details } = data;
    const systemPrompt = `GOVERNING LAW: NCA/CPA. FORUM: National Consumer Tribunal. TASK: Draft an application for leave to refer a matter directly. Must reference NCR non-referral.`;
    const letter = await callDeepSeek(systemPrompt, `Consumer: ${full_name} (ID: ${id_number})\nNCR Ref: ${ncr_ref}\nDetails: ${matter_details}`);
    await saveToDatabase('nct', data, letter);
    res.json({ status: 'success', suite: 'nct', letter });
}

// 5. POPIA
async function handlePOPIA(req, res, data) {
    const { full_name, id_number, data_controller, breach_details } = data;
    const systemPrompt = `GOVERNING LAW: POPIA. FORUM: Information Regulator. TASK: Draft a formal data privacy complaint. DO NOT mention blacklisting removal (that is NCA).`;
    const letter = await callDeepSeek(systemPrompt, `Consumer: ${full_name} (ID: ${id_number})\nController: ${data_controller}\nDetails: ${breach_details}`);
    await saveToDatabase('popia', data, letter);
    res.json({ status: 'success', suite: 'popia', letter });
}

// 6. SPECIALISED COMMERCIAL
async function handleSpecialised(req, res, data) {
    const { full_name, opposing_party, claim_amount, legal_basis } = data;
    const systemPrompt = `GOVERNING LAW: Case-specific common law/statute. FORUM: High Court. TASK: Draft a formal Letter of Demand before summons.`;
    const letter = await callDeepSeek(systemPrompt, `Claimant: ${full_name}\nOpponent: ${opposing_party}\nAmount: ${claim_amount}\nBasis: ${legal_basis}`);
    await saveToDatabase('specialised', data, letter);
    res.json({ status: 'success', suite: 'specialised', letter });
}

// 7. COMMUNITY EDU
async function handleCommunityEdu(req, res, data) {
    const { full_name, topic } = data;
    const systemPrompt = `TASK: Generate consumer rights educational material. DO NOT generate legal complaints or letters.`;
    const guide = await callDeepSeek(systemPrompt, `Consumer: ${full_name}\nTopic: ${topic}`);
    await saveToDatabase('community-edu', data, guide);
    res.json({ status: 'success', suite: 'community-edu', letter: guide });
}

// 8. PENSIONS
async function handlePensions(req, res, data) {
    const { full_name, id_number, fund_name, complaint_details } = data;
    const systemPrompt = `GOVERNING LAW: Pension Funds Act. FORUM: Pension Funds Adjudicator (OPFA). TASK: Draft a complaint to the OPFA. Must state a prior complaint was lodged with the fund.`;
    const letter = await callDeepSeek(systemPrompt, `Consumer: ${full_name} (ID: ${id_number})\nFund: ${fund_name}\nDetails: ${complaint_details}`);
    await saveToDatabase('pensions', data, letter);
    res.json({ status: 'success', suite: 'pensions', letter });
}

// 9. LABOUR
async function handleLabour(req, res, data) {
    const { full_name, id_number, employer_name, dismissal_date, dispute_details } = data;
    const systemPrompt = `GOVERNING LAW: LRA. FORUM: CCMA. TASK: Draft a referral using Form LRA 7.11. 30-day deadline applies.`;
    const letter = await callDeepSeek(systemPrompt, `Employee: ${full_name} (ID: ${id_number})\nEmployer: ${employer_name}\nDate: ${dismissal_date}\nDetails: ${dispute_details}`);
    await saveToDatabase('labour', data, letter);
    res.json({ status: 'success', suite: 'labour', letter });
}

// 10. CREDIT PROFILE REHABILITATION (The Standalone Instrument)
async function handleRehabilitation(req, res, data) {
    const { full_name, id_number, expired_listings } = data;
    const systemPrompt = `GOVERNING LAW: NCA Regulation 17 (Retention) & Section 71A (Judgment removal). FORUM: Credit Bureaus. TASK: Draft a Data Expiry Enforcement Demand. STRICT RULE: DO NOT cite Section 71(5). DO NOT mention debt review. Enforce legal data expiry.`;
    const letter = await callDeepSeek(systemPrompt, `Consumer: ${full_name} (ID: ${id_number})\nExpired Listings: ${expired_listings}`);
    await saveToDatabase('credit-restoration', data, letter);
    res.json({ status: 'success', suite: 'credit-restoration', letter });
}

// 11. DEBT REVIEW EXIT (Section 71(5))
async function handleDebtReviewExit(req, res, data) {
    const { full_name, id_number, counsellor_name, months_in_review } = data;
    const systemPrompt = `GOVERNING LAW: NCA Section 71(5). FORUM: Debt Counsellor / NCR. TASK: Draft a demand for the issuance and filing of the Form 19 Clearance Certificate. STRICT RULE: DO NOT cite Regulation 17. DO NOT audit unrelated listings.`;
    const letter = await callDeepSeek(systemPrompt, `Consumer: ${full_name} (ID: ${id_number})\nCounsellor: ${counsellor_name}\nMonths in review: ${months_in_review}`);
    await saveToDatabase('rehab-debt-review', data, letter);
    res.json({ status: 'success', suite: 'rehab-debt-review', letter });
}

// 12. BANKING (NFO)
async function handleBanking(req, res, data) {
    const { full_name, id_number, bank_name, account_number, dispute_details } = data;
    const systemPrompt = `GOVERNING LAW: NCA / FSR Act. FORUM: NFO Banking Division. TASK: Draft a formal banking complaint. Must state the bank has been given a chance to resolve it internally.`;
    const letter = await callDeepSeek(systemPrompt, `Consumer: ${full_name} (ID: ${id_number})\nBank: ${bank_name}\nAccount: ${account_number}\nDetails: ${dispute_details}`);
    await saveToDatabase('banking', data, letter);
    res.json({ status: 'success', suite: 'banking', letter });
}

// 13. LIFE INSURANCE (NFO)
async function handleInsuranceLife(req, res, data) {
    const { full_name, id_number, insurer_name, policy_number, claim_details } = data;
    const systemPrompt = `GOVERNING LAW: Long-term Insurance Act. FORUM: NFO Life Division. TASK: Draft a formal insurance complaint regarding fairness and equity.`;
    const letter = await callDeepSeek(systemPrompt, `Consumer: ${full_name} (ID: ${id_number})\nInsurer: ${insurer_name}\nPolicy: ${policy_number}\nDetails: ${claim_details}`);
    await saveToDatabase('insurance-life', data, letter);
    res.json({ status: 'success', suite: 'insurance-life', letter });
}

// 14. NON-LIFE INSURANCE (NFO)
async function handleInsuranceNonLife(req, res, data) {
    const { full_name, id_number, insurer_name, policy_number, claim_details } = data;
    const systemPrompt = `GOVERNING LAW: Short-term Insurance Act. FORUM: NFO Non-Life Division. TASK: Draft a formal insurance complaint regarding a claim rejection.`;
    const letter = await callDeepSeek(systemPrompt, `Consumer: ${full_name} (ID: ${id_number})\nInsurer: ${insurer_name}\nPolicy: ${policy_number}\nDetails: ${claim_details}`);
    await saveToDatabase('insurance-non-life', data, letter);
    res.json({ status: 'success', suite: 'insurance-non-life', letter });
}

// 15. FAIS OMBUD
async function handleFAIS(req, res, data) {
    const { full_name, id_number, provider_name, advisor_name, advice_details } = data;
    const systemPrompt = `GOVERNING LAW: FAIS Act. FORUM: FAIS Ombud. TASK: Draft a complaint regarding poor financial advice. Must state 6 weeks have passed since provider complaint.`;
    const letter = await callDeepSeek(systemPrompt, `Consumer: ${full_name} (ID: ${id_number})\nProvider: ${provider_name}\nAdvisor: ${advisor_name}\nDetails: ${advice_details}`);
    await saveToDatabase('fais', data, letter);
    res.json({ status: 'success', suite: 'fais', letter });
}

// 16. RENTAL HOUSING
async function handleRentalHousing(req, res, data) {
    const { full_name, id_number, landlord_name, property_address, dispute_details } = data;
    const systemPrompt = `GOVERNING LAW: Rental Housing Act. FORUM: Provincial Rental Housing Tribunal. TASK: Draft a formal application to the Tribunal.`;
    const letter = await callDeepSeek(systemPrompt, `Tenant: ${full_name} (ID: ${id_number})\nLandlord: ${landlord_name}\nAddress: ${property_address}\nDetails: ${dispute_details}`);
    await saveToDatabase('rental-housing', data, letter);
    res.json({ status: 'success', suite: 'rental-housing', letter });
}

// 17. MEDICAL SCHEMES
async function handleMedicalSchemes(req, res, data) {
    const { full_name, id_number, scheme_name, membership_number, claim_details } = data;
    const systemPrompt = `GOVERNING LAW: Medical Schemes Act. FORUM: Council for Medical Schemes. TASK: Draft a formal complaint to CMS. Must state internal dispute process was exhausted.`;
    const letter = await callDeepSeek(systemPrompt, `Consumer: ${full_name} (ID: ${id_number})\nScheme: ${scheme_name}\nMember No: ${membership_number}\nDetails: ${claim_details}`);
    await saveToDatabase('medical-schemes', data, letter);
    res.json({ status: 'success', suite: 'medical-schemes', letter });
}

// 18. CGSO
async function handleCGSO(req, res, data) {
    const { full_name, id_number, supplier_name, goods_details } = data;
    const systemPrompt = `GOVERNING LAW: CPA / CGS Code. FORUM: CGSO. TASK: Draft a formal complaint regarding faulty goods/poor service. Must state 15 business days have passed since supplier complaint.`;
    const letter = await callDeepSeek(systemPrompt, `Consumer: ${full_name} (ID: ${id_number})\nSupplier: ${supplier_name}\nDetails: ${goods_details}`);
    await saveToDatabase('cgso', data, letter);
    res.json({ status: 'success', suite: 'cgso', letter });
}

// 19. MOTOR MIOSA
async function handleMotorMIOSA(req, res, data) {
    const { full_name, id_number, dealer_name, vehicle_details, dispute_details } = data;
    const systemPrompt = `GOVERNING LAW: CPA / Automotive Code. FORUM: MIOSA. TASK: Draft an Assistance Request Form (ARF) for the Motor Industry Ombudsman.`;
    const letter = await callDeepSeek(systemPrompt, `Consumer: ${full_name} (ID: ${id_number})\nDealer: ${dealer_name}\nVehicle: ${vehicle_details}\nDetails: ${dispute_details}`);
    await saveToDatabase('motor-miosa', data, letter);
    res.json({ status: 'success', suite: 'motor-miosa', letter });
}

// 20. TELECOMS ICASA
async function handleTelecomsICASA(req, res, data) {
    const { full_name, id_number, provider_name, ref_number, dispute_details } = data;
    const systemPrompt = `GOVERNING LAW: ECA / ICASA Act. FORUM: ICASA. TASK: Draft a formal complaint regarding telecoms billing/network. Must include provider reference number.`;
    const letter = await callDeepSeek(systemPrompt, `Consumer: ${full_name} (ID: ${id_number})\nProvider: ${provider_name}\nRef: ${ref_number}\nDetails: ${dispute_details}`);
    await saveToDatabase('telecoms-icasa', data, letter);
    res.json({ status: 'success', suite: 'telecoms-icasa', letter });
}

// 21. HOME BUILDING NHBRC
async function handleHomeBuilding(req, res, data) {
    const { full_name, id_number, builder_name, property_address, defect_details } = data;
    const systemPrompt = `GOVERNING LAW: Housing Consumers Protection Measures Act. FORUM: NHBRC. TASK: Draft a complaint regarding defective building work. Must state written notice was given to the builder.`;
    const letter = await callDeepSeek(systemPrompt, `Consumer: ${full_name} (ID: ${id_number})\nBuilder: ${builder_name}\nAddress: ${property_address}\nDetails: ${defect_details}`);
    await saveToDatabase('home-building', data, letter);
    res.json({ status: 'success', suite: 'home-building', letter });
}

// 22. CSOS
async function handleCSOS(req, res, data) {
    const { full_name, id_number, scheme_name, unit_number, dispute_details } = data;
    const systemPrompt = `GOVERNING LAW: CSOS Act. FORUM: CSOS. TASK: Draft a formal complaint for a community scheme dispute. Must state internal scheme process was attempted.`;
    const letter = await callDeepSeek(systemPrompt, `Consumer: ${full_name} (ID: ${id_number})\nScheme: ${scheme_name}\nUnit: ${unit_number}\nDetails: ${dispute_details}`);
    await saveToDatabase('csos', data, letter);
    res.json({ status: 'success', suite: 'csos', letter });
}

// 23. TAX OMBUD
async function handleTaxOmbud(req, res, data) {
    const { full_name, tax_number, sars_ref, dispute_details } = data;
    const systemPrompt = `GOVERNING LAW: Tax Administration Act. FORUM: Tax Ombud. TASK: Draft a complaint regarding SARS administrative failure. Must state SARS internal complaints (21+21 days) were exhausted.`;
    const letter = await callDeepSeek(systemPrompt, `Taxpayer: ${full_name} (Tax No: ${tax_number})\nSARS Ref: ${sars_ref}\nDetails: ${dispute_details}`);
    await saveToDatabase('tax-ombud', data, letter);
    res.json({ status: 'success', suite: 'tax-ombud', letter });
}

// 24. LEGAL SERVICES OLSO
async function handleLegalServices(req, res, data) {
    const { full_name, id_number, attorney_name, firm_name, misconduct_details } = data;
    const systemPrompt = `GOVERNING LAW: Legal Practice Act. FORUM: Legal Services Ombud (OLSO). TASK: Draft a formal complaint against an attorney/advocate.`;
    const letter = await callDeepSeek(systemPrompt, `Consumer: ${full_name} (ID: ${id_number})\nAttorney: ${attorney_name}\nFirm: ${firm_name}\nDetails: ${misconduct_details}`);
    await saveToDatabase('legal-services', data, letter);
    res.json({ status: 'success', suite: 'legal-services', letter });
}

// 25. HEALTH STANDARDS
async function handleHealthStandards(req, res, data) {
    const { full_name, id_number, facility_name, incident_details } = data;
    const systemPrompt = `GOVERNING LAW: National Health Act. FORUM: Health Ombud. TASK: Draft a complaint regarding clinical standards/patient safety. Must state facility was complained to first.`;
    const letter = await callDeepSeek(systemPrompt, `Patient: ${full_name} (ID: ${id_number})\nFacility: ${facility_name}\nDetails: ${incident_details}`);
    await saveToDatabase('health-standards', data, letter);
    res.json({ status: 'success', suite: 'health-standards', letter });
}

// =========================================================================
// START SERVER
// =========================================================================
app.listen(port, () => {
    console.log(`Server running on port ${port}`);
    console.log(`One Engine running for Ludus, Onus Probandi, and CreditRehab.`);
});
