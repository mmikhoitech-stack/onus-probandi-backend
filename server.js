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

app.use(cors({ origin: '*' }));
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ extended: true, limit: '50mb' })); 

// INCREASED FILE SIZE LIMIT to 100MB for large bundles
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
    return file.buffer.toString('utf8');
};

// =====================================================================
// --- 1. THE NEW MULTI-FILE DRAFTING ROUTE ---
// =====================================================================
app.post('/api/onus/multi-draft', upload.array('documents', 10), async (req, res) => {
    try {
        const instructions = req.body.instructions || req.body.facts || "Draft a legal document based on these files.";
        let combinedText = "";

        if (req.files && req.files.length > 0) {
            for (const file of req.files) {
                const text = await extractTextFromFile(file);
                combinedText += `\n\n--- FILE: ${file.originalname} ---\n\n${text}`;
            }
        }

        const systemPrompt = `You are a South African legal AI. You have been provided with a bundle of documents. 
        Analyze the bundle and draft the requested document (e.g., Rescission Application, Summons, Contract, etc.).
        Use the exact facts and annexures from the uploaded files.`;

        const userPrompt = `INSTRUCTIONS: ${instructions}\n\nDOCUMENT BUNDLE: ${combinedText.substring(0, 60000)}`;

        const draft = await callDeepSeek(systemPrompt, userPrompt);
        res.status(200).json({ status: 'success', draft, text: draft });
    } catch (error) { res.status(500).json({ error: 'Multi-draft failed', details: error.message }); }
});

// =====================================================================
// --- 2. THE NEW MULTI-FILE COJUDGE ROUTE ---
// =====================================================================
app.post('/api/onus/multi-cojudge', upload.array('documents', 10), async (req, res) => {
    try {
        let combinedText = "";
        if (req.files && req.files.length > 0) {
            for (const file of req.files) {
                const text = await extractTextFromFile(file);
                combinedText += `\n\n--- FILE: ${file.originalname} ---\n\n${text}`;
            }
        }

        const systemPrompt = `Act as CoJudge, a tired and ruthless High Court Judge. 
        You have been served with a massive bundle of documents. 
        Analyze the bundle and identify the top 3 procedural loopholes, missed facts, or weaknesses in the opposing party's case.
        Be direct, analytical, and brutal.`;

        const analysis = await callDeepSeek(systemPrompt, combinedText.substring(0, 60000));
        res.status(200).json({ status: 'success', analysis });
    } catch (error) { res.status(500).json({ error: 'Multi-cojudge failed', details: error.message }); }
});

// =====================================================================
// --- 3. THE LEGAL BRAIN INGESTION ---
// =====================================================================
const handleBrainUpload = async (req, res) => {
    try {
        if (!req.file) return res.status(400).json({ error: 'No document uploaded' });
        const knowledgeType = req.body.knowledgeType || req.body.document_type || "General";
        const textContent = await extractTextFromFile(req.file);

        const chunks = chunkText(textContent);
        let successCount = 0;
        for (const chunk of chunks) {
            const embeddingResponse = await openai.embeddings.create({ model: "text-embedding-3-small", input: chunk });
            const embedding = embeddingResponse.data[0].embedding;
            
            if (knowledgeType === 'Court Judgment' || knowledgeType === 'Case Law' || knowledgeType === 'SAFLII Case Law') {
                const { error } = await supabase.from('judgments').insert([{ case_name: req.file.originalname, citation: knowledgeType, court: knowledgeType, summary: chunk, status: 'Good Law', year: new Date().getFullYear(), embedding: embedding }]);
                if (!error) successCount++;
            } else {
                const { error } = await supabase.from('legal_knowledge').insert([{ source_type: knowledgeType, title: req.file.originalname, section: 'General', content: chunk, embedding: embedding }]);
                if (!error) successCount++;
            }
        }
        if (successCount === 0) return res.status(500).json({ error: 'Failed to save to Supabase.' });
        res.status(200).json({ status: 'success', message: `Successfully fed ${successCount} chunks into the Brain!` });
    } catch (error) { res.status(500).json({ error: 'Failed', details: error.message }); }
};
app.post('/api/admin/upload-brain', upload.single('document'), handleBrainUpload);
app.post('/api/onus/upload-brain', upload.single('document'), handleBrainUpload);
app.post('/api/upload-brain', upload.single('document'), handleBrainUpload);

// =====================================================================
// --- 4. STANDARD ROUTES (CATCH-ALLS FOR SINGLE TEXT) ---
// =====================================================================
const handleDraft = async (req, res) => {
    try {
        const facts = req.body.facts || req.body.prompt || req.body.text || req.body.instructions;
        if (!facts) return res.status(400).json({ error: 'No instructions provided' });
        const draft = await callDeepSeek(`You are a South African legal AI. Draft a document based on these facts:`, facts);
        res.status(200).json({ status: 'success', draft, text: draft });
    } catch (error) { res.status(500).json({ error: 'Draft failed', details: error.message }); }
};
app.post('/api/onus/draft', handleDraft);
app.post('/api/draft-document', handleDraft);

const handleCoJudge = async (req, res) => {
    try {
        const bundleText = req.body.bundleText || req.body.text || req.body.caseBundle;
        if (!bundleText) return res.status(400).json({ error: 'Bundle text required' });
        const analysis = await callDeepSeek(`Act as CoJudge, a tired High Court Judge. Identify a crucial procedural point missed in this bundle. Be ruthless.`, bundleText);
        res.status(200).json({ status: 'success', analysis });
    } catch (error) { res.status(500).json({ error: 'CoJudge failed', details: error.message }); }
};
app.post('/api/onus/cojudge', handleCoJudge);
app.post('/api/analyze-bundle', handleCoJudge);

const handleResearch = async (req, res) => {
    try {
        const query = req.body.researchQuery || req.body.query || req.body.text;
        const research = await callDeepSeek(`You are a senior legal researcher. Answer the query.`, query);
        res.status(200).json({ status: 'success', research });
    } catch (error) { res.status(500).json({ error: 'Research failed', details: error.message }); }
};
app.post('/api/onus/research', handleResearch);
app.post('/api/research', handleResearch);

const handleIntake = async (req, res) => {
    try {
        const requestText = req.body.requestText || req.body.text || req.body.prompt;
        const intake = await callDeepSeek(`You are a legal intake assistant. Analyze this request.`, requestText);
        res.status(200).json({ status: 'success', intake });
    } catch (error) { res.status(500).json({ error: 'Intake failed', details: error.message }); }
};
app.post('/api/onus/intake', handleIntake);
app.post('/api/process-intake', handleIntake);

// =====================================================================
// --- 5. JUDGES' CHAMBERS ---
// =====================================================================
app.post('/api/judges/draft-judgment', async (req, res) => {
    try {
        const { judgeNotes, advocateA_Heads, advocateB_Heads, language, courtLevel } = req.body;
        if (!judgeNotes) return res.status(400).json({ error: 'Notes required' });
        const systemPrompt = `You are assisting a SA ${courtLevel || 'High Court'} Judge. Draft a formal judgment. Translate into ${language || 'English'}.`;
        const userPrompt = `Notes: ${judgeNotes}\nHeads A: ${advocateA_Heads}\nHeads B: ${advocateB_Heads}`;
        const judgmentDraft = await callDeepSeek(systemPrompt, userPrompt);
        res.status(200).json({ status: 'success', judgmentDraft });
    } catch (error) { res.status(500).json({ error: 'Draft failed', details: error.message }); }
});

// =====================================================================
// --- 6. VERITY AUDIT (WITH LPC) ---
// =====================================================================
app.post('/api/onus/audit', async (req, res) => {
    try {
        const citationText = req.body.citation || req.body.citationText; 
        if (!citationText) return res.status(400).json({ error: 'Citation required' });

        const embeddingResponse = await openai.embeddings.create({ model: "text-embedding-3-small", input: citationText });
        const queryEmbedding = embeddingResponse.data[0].embedding;
        const { data: matchedDocs } = await supabase.rpc('match_judgments', { query_embedding: queryEmbedding, match_threshold: 0.3, match_count: 1 });

        let auditResult = matchedDocs && matchedDocs.length > 0 
            ? { status: "VERIFIED", parsed_data: { case_name: matchedDocs[0].case_name, citation: citationText }, flags: [], audit_trail: "Verified against Brain." }
            : { status: "FLAGGED", flags: ["UNVERIFIABLE"], audit_trail: "Not found in Brain." };

        auditResult.lpc_compliance = {
            certificate_id: `LPC-2026-${Date.now()}`,
            issued_at: new Date().toISOString(),
            status: auditResult.status === "VERIFIED" ? "COMPLIANT" : "REQUIRES_MANUAL_REVIEW"
        };

        res.status(200).json({ success: true, ...auditResult });
    } catch (error) { res.status(500).json({ error: 'Audit failed', details: error.message }); }
});

// =====================================================================
// --- 7. VOICE TO PDF & EMAIL ---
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
