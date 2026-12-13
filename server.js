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

const app = express();
const port = process.env.PORT || 10000;

app.use(cors({ origin: '*' }));
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ extended: true, limit: '50mb' })); 

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 100 * 1024 * 1024 } });
const resend = process.env.RESEND_API_KEY ? new Resend(process.env.RESEND_API_KEY) : null;
const supabase = process.env.SUPABASE_URL && process.env.SUPABASE_KEY ? createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY) : null;
const openai = process.env.OPENAI_API_KEY ? new OpenAI({ apiKey: process.env.OPENAI_API_KEY }) : null;

const callDeepSeek = async (systemPrompt, userPrompt) => {
    try {
        const response = await fetch('https://api.deepseek.com/chat/completions', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${process.env.DEEPSEEK_API_KEY}` },
            body: JSON.stringify({ model: "deepseek-chat", messages: [{ role: "system", content: systemPrompt }, { role: "user", content: userPrompt }], temperature: 0.2 })
        });
        const data = await response.json();
        if (data.error) throw new Error(data.error.message);
        return data.choices[0].message.content;
    } catch (error) { throw error; }
};

const chunkText = (text, maxLength = 5000) => {
    const chunks = [];
    for (let i = 0; i < text.length; i += maxLength) chunks.push(text.substring(i, i + maxLength));
    return chunks;
};

const extractTextFromFile = async (file) => {
    const ext = file.originalname.split('.').pop().toLowerCase();
    if (ext === 'pdf') return (await pdfParse(file.buffer)).text;
    if (ext === 'docx' || ext === 'doc') return (await mammoth.extractRawText({ buffer: file.buffer })).value;
    if (ext === 'xlsx' || ext === 'xls') {
        const workbook = XLSX.read(file.buffer, { type: 'buffer' });
        let text = "";
        workbook.SheetNames.forEach(sheetName => {
            const worksheet = workbook.Sheets[sheetName];
            text += `\n--- Sheet: ${sheetName} ---\n` + XLSX.utils.sheet_to_csv(worksheet);
        });
        return text;
    } 
    return file.buffer.toString('utf8');
};

// =====================================================================
// --- 1. THE 3-STEP COJUDGE (Old Bundle + New Draft) ---
// =====================================================================
const uploadFields = upload.fields([
    { name: 'referenceFiles', maxCount: 10 }, 
    { name: 'draftFiles', maxCount: 5 }
]);

app.post('/api/onus/multi-cojudge', uploadFields, async (req, res) => {
    try {
        const notes = req.body.notes || "No specific notes provided.";
        let referenceText = "";
        let draftText = "";

        if (req.files && req.files['referenceFiles']) {
            for (const file of req.files['referenceFiles']) {
                const text = await extractTextFromFile(file);
                referenceText += `\n\n--- FILE: ${file.originalname} ---\n\n${text}`;
            }
        }

        if (req.files && req.files['draftFiles']) {
            for (const file of req.files['draftFiles']) {
                const text = await extractTextFromFile(file);
                draftText += `\n\n--- FILE: ${file.originalname} ---\n\n${text}`;
            }
        }

        const systemPrompt = `Act as CoJudge, a ruthless South African High Court Judge. 
        You have the OLD COURT BUNDLE and the NEW DRAFT.
        Analyze the NEW DRAFT against the OLD BUNDLE. Identify procedural flaws, missing annexures, or legal errors.
        Be brutal. Rely strictly on the provided text.`;

        const userPrompt = `NOTES: ${notes}\n\n=== OLD BUNDLE ===\n${referenceText.substring(0, 40000)}\n\n=== NEW DRAFT ===\n${draftText.substring(0, 40000)}`;

        const analysis = await callDeepSeek(systemPrompt, userPrompt);
        res.status(200).json({ status: 'success', analysis });
    } catch (error) { res.status(500).json({ error: 'Multi-cojudge failed', details: error.message }); }
});

// =====================================================================
// --- 2. THE LIBRARY ---
// =====================================================================
app.get('/api/onus/library', async (req, res) => {
    try {
        const { data, error } = await supabase
            .from('judgments')
            .select('id, case_name, citation, court, year, status, created_at')
            .order('created_at', { ascending: false })
            .limit(100);

        if (error) throw error;
        res.status(200).json({ status: 'success', library: data || [] });
    } catch (error) {
        res.status(500).json({ error: 'Failed to fetch library', details: error.message });
    }
});

// =====================================================================
// --- 3. MULTI-FILE DRAFTING ---
// =====================================================================
app.post('/api/onus/multi-draft', upload.array('documents', 10), async (req, res) => {
    try {
        const instructions = req.body.instructions || "Draft a legal document based on these files.";
        let combinedText = "";

        if (req.files && req.files.length > 0) {
            for (const file of req.files) {
                const text = await extractTextFromFile(file);
                combinedText += `\n\n--- FILE: ${file.originalname} ---\n\n${text}`;
            }
        }

        const systemPrompt = `You are a South African legal AI. Analyze the files and draft the requested document.`;
        const userPrompt = `INSTRUCTIONS: ${instructions}\n\nREFERENCE FILES: ${combinedText.substring(0, 60000)}`;

        const draft = await callDeepSeek(systemPrompt, userPrompt);
        res.status(200).json({ status: 'success', draft, text: draft });
    } catch (error) { res.status(500).json({ error: 'Multi-draft failed', details: error.message }); }
});

// =====================================================================
// --- 4. THE REDRAFT ROUTE (NEW) ---
// =====================================================================
const uploadRedraft = upload.fields([
    { name: 'draftFiles', maxCount: 5 },
    { name: 'referenceFiles', maxCount: 10 }
]);

app.post('/api/onus/redraft', uploadRedraft, async (req, res) => {
    try {
        const notes = req.body.notes || "Rewrite the draft to fix all errors.";
        let draftText = "";
        let referenceText = "";

        if (req.files && req.files['draftFiles']) {
            for (const file of req.files['draftFiles']) {
                const text = await extractTextFromFile(file);
                draftText += `\n\n--- FILE: ${file.originalname} ---\n\n${text}`;
            }
        }

        if (req.files && req.files['referenceFiles']) {
            for (const file of req.files['referenceFiles']) {
                const text = await extractTextFromFile(file);
                referenceText += `\n\n--- FILE: ${file.originalname} ---\n\n${text}`;
            }
        }

        const systemPrompt = `You are a South African legal AI. 
        You have been provided with a NEW DRAFT and a JUDGE'S CRITIQUE (notes).
        Your task is to REWRITE the new draft entirely, correcting every single flaw identified in the Judge's Critique. 
        Incorporate the facts from the Old Court Bundle where necessary.
        Output the full, corrected legal document.`;

        const userPrompt = `JUDGE'S CRITIQUE: ${notes}\n\n=== OLD BUNDLE ===\n${referenceText.substring(0, 30000)}\n\n=== NEW DRAFT ===\n${draftText.substring(0, 40000)}`;

        const redraft = await callDeepSeek(systemPrompt, userPrompt);
        res.status(200).json({ status: 'success', draft: redraft, text: redraft });
    } catch (error) { res.status(500).json({ error: 'Redraft failed', details: error.message }); }
});

// =====================================================================
// --- 5. BULK ADMIN BRAIN INGESTION ---
// =====================================================================
app.post('/api/admin/bulk-brain', upload.array('documents', 50), async (req, res) => {
    try {
        if (!req.files || req.files.length === 0) return res.status(400).json({ error: 'No documents uploaded' });
        const knowledgeType = req.body.knowledgeType || "SAFLII Case Law";
        let successCount = 0;

        for (const file of req.files) {
            const textContent = await extractTextFromFile(file);
            const chunks = chunkText(textContent);

            for (const chunk of chunks) {
                const embeddingResponse = await openai.embeddings.create({ model: "text-embedding-3-small", input: chunk });
                const embedding = embeddingResponse.data[0].embedding;
                
                const { error } = await supabase.from('judgments').insert([{ 
                    case_name: file.originalname, citation: knowledgeType, court: knowledgeType, 
                    summary: chunk, status: 'Good Law', year: new Date().getFullYear(), embedding: embedding 
                }]);
                if (!error) successCount++;
            }
        }
        res.status(200).json({ status: 'success', message: `Fed ${successCount} chunks from ${req.files.length} files!` });
    } catch (error) { res.status(500).json({ error: 'Bulk upload failed', details: error.message }); }
});

// =====================================================================
// --- 6. SINGLE BRAIN UPLOAD ---
// =====================================================================
const handleBrainUpload = async (req, res) => {
    try {
        if (!req.file) return res.status(400).json({ error: 'No document uploaded' });
        const knowledgeType = req.body.knowledgeType || "General";
        const textContent = await extractTextFromFile(req.file);

        const chunks = chunkText(textContent);
        let successCount = 0;
        for (const chunk of chunks) {
            const embeddingResponse = await openai.embeddings.create({ model: "text-embedding-3-small", input: chunk });
            const embedding = embeddingResponse.data[0].embedding;
            const { error } = await supabase.from('judgments').insert([{ case_name: req.file.originalname, citation: knowledgeType, court: knowledgeType, summary: chunk, status: 'Good Law', year: new Date().getFullYear(), embedding: embedding }]);
            if (!error) successCount++;
        }
        res.status(200).json({ status: 'success', message: `Fed ${successCount} chunks!` });
    } catch (error) { res.status(500).json({ error: 'Failed', details: error.message }); }
};
app.post('/api/admin/upload-brain', upload.single('document'), handleBrainUpload);
app.post('/api/onus/upload-brain', upload.single('document'), handleBrainUpload);

// =====================================================================
// --- 7. STANDARD ROUTES ---
// =====================================================================
app.post('/api/onus/draft', async (req, res) => {
    try {
        const facts = req.body.facts || req.body.prompt || req.body.text || req.body.instructions;
        const draft = await callDeepSeek(`You are a South African legal AI. Draft a document.`, facts);
        res.status(200).json({ status: 'success', draft, text: draft });
    } catch (error) { res.status(500).json({ error: 'Draft failed', details: error.message }); }
});

app.post('/api/onus/research', async (req, res) => {
    try {
        const query = req.body.researchQuery || req.body.query || req.body.text;
        const research = await callDeepSeek(`You are a senior legal researcher.`, query);
        res.status(200).json({ status: 'success', research });
    } catch (error) { res.status(500).json({ error: 'Research failed', details: error.message }); }
});

app.post('/api/judges/draft-judgment', async (req, res) => {
    try {
        const { judgeNotes, advocateA_Heads, advocateB_Heads, language } = req.body;
        const draft = await callDeepSeek(`You are a SA Judge. Draft a judgment in ${language || 'English'}.`, `Notes: ${judgeNotes}`);
        res.status(200).json({ status: 'success', judgmentDraft: draft });
    } catch (error) { res.status(500).json({ error: 'Failed' }); }
});

// =====================================================================
// --- 8. VERITY AUDIT (WITH LPC & FAMOUS CASE RECOGNITION) ---
// =====================================================================
app.post('/api/onus/audit', async (req, res) => {
    try {
        const citationText = req.body.citation || req.body.citationText; 
        if (!citationText) return res.status(400).json({ error: 'Citation required' });

        let auditResult = null;

        if (openai && supabase) {
            const embeddingResponse = await openai.embeddings.create({ model: "text-embedding-3-small", input: citationText });
            const queryEmbedding = embeddingResponse.data[0].embedding;
            const { data: matchedDocs } = await supabase.rpc('match_judgments', { query_embedding: queryEmbedding, match_threshold: 0.3, match_count: 1 });

            if (matchedDocs && matchedDocs.length > 0) {
                auditResult = { status: "VERIFIED", parsed_data: { case_name: matchedDocs[0].case_name, citation: citationText }, flags: [], audit_trail: "Verified against internal Brain." };
            }
        }

        if (!auditResult) {
            const systemPrompt = `You are the core AI engine for the "Verity Suite" on Onus Probandi. Execute a 4-stage pipeline: Parse, Canonicalise, Detect, Audit.
            
            CRITICAL INSTRUCTION: Use your internal training data. If the citation is a famous, genuine South African case (e.g., S v Makwanyane, EFF v Speaker, Grootboom, Carmichele, etc.), you MUST mark it as "VERIFIED". 
            
            If the case looks like an AI hallucination (fake citation patterns, fake judges, wrong year), mark it as "FLAGGED" or "UNVERIFIABLE".
            
            Output STRICT JSON ONLY: {"status": "VERIFIED" | "FLAGGED", "parsed_data": {"case_name": "...", "citation": "..."}, "flags": ["..."], "audit_trail": "LPC 2026 compliance reasoning here."}`;

            const rawJson = await callDeepSeek(systemPrompt, `Audit this citation: ${citationText}`);
            try { auditResult = JSON.parse(rawJson.replace(/```json/g, '').replace(/```/g, '').trim()); } 
            catch (e) { auditResult = { status: "FLAGGED", flags: ["PARSE_ERROR"], audit_trail: rawJson }; }
        }

        auditResult.lpc_compliance = { certificate_id: `LPC-2026-${Date.now()}`, issued_at: new Date().toISOString(), status: auditResult.status === "VERIFIED" ? "COMPLIANT" : "REQUIRES_MANUAL_REVIEW" };
        res.status(200).json({ success: true, ...auditResult });
    } catch (error) { res.status(500).json({ error: 'Audit failed', details: error.message }); }
});

// =====================================================================
// --- 9. VOICE & EMAIL ---
// =====================================================================
app.post('/api/voice-to-pdf', upload.single('audio'), async (req, res) => {
    try {
        if (!req.file || !openai) return res.status(400).json({ error: 'Audio missing' });
        const audioStream = Readable.from(req.file.buffer);
        const transcription = await openai.audio.transcriptions.create({ file: audioStream, model: "whisper-1" });
        const doc = new PDFDocument(); res.setHeader('Content-Type', 'application/pdf'); doc.pipe(res);
        doc.font('Times-Roman').fontSize(18).text('Onus Probandi').moveDown().fontSize(12).text(transcription.text);
        doc.end();
    } catch (error) { if (!res.headersSent) res.status(500).json({ error: 'Audio failed' }); }
});

app.post('/api/send-email', async (req, res) => {
    try {
        const to = req.body.to || req.body.recipient; const text = req.body.text || req.body.message;
        const result = await resend.emails.send({ from: 'Onus <notifications@onusprobandi.guru>', to: [to], subject: "Message", text: text });
        if (supabase) await supabase.from('secure_emails').insert([{ from_email: 'notifications@onusprobandi.guru', to_email: to, subject: "Message", body: text, direction: 'outbound' }]);
        res.status(200).json({ status: 'success' });
    } catch (error) { res.status(500).json({ error: 'Email failed' }); }
});

app.listen(port, () => { console.log(`Master Backend is LIVE on port ${port}`); });
