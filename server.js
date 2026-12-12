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
    origin: function (origin, callback) {
        if (!origin) return callback(null, true);
        callback(null, true); // Allow all for launch
    },
    methods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization", "X-Requested-With"]
}));

app.use(express.json({ limit: '50mb' }));

// --- SETUP CLIENTS ---
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 50 * 1024 * 1024 } });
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
                temperature: 0.2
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

// --- HELPER: TEXT CHUNKING ---
const chunkText = (text, maxLength = 5000) => {
    const chunks = [];
    for (let i = 0; i < text.length; i += maxLength) {
        chunks.push(text.substring(i, i + maxLength));
    }
    return chunks;
};

// =====================================================================
// --- THE CATCH-ALL JUDICIAL ERROR EXTRACTOR ---
// =====================================================================

const handleExtraction = async (req, res) => {
    try {
        if (!supabase) return res.status(500).json({ error: 'Database not configured' });
        if (!req.file) return res.status(400).json({ error: 'No document uploaded' });

        const ext = req.file.originalname.split('.').pop().toLowerCase();
        let rawText = "";
        if (ext === 'pdf') rawText = (await pdfParse(req.file.buffer)).text;
        else if (ext === 'docx') rawText = (await mammoth.extractRawText({ buffer: req.file.buffer })).value;
        else return res.status(400).json({ error: 'Unsupported file type.' });

        const systemPrompt = `You are the Onus Probandi Judicial Error Extractor. 
        Analyze this South African court judgment. You must ONLY extract an error if the judgment explicitly overturns, sets aside, or criticizes a lower court.
        If no error is found, return exactly: {"status": "no_error_found"}.
        If an error IS found, return STRICT JSON:
        {
          "status": "error_found",
          "data": {
            "error_type": "[procedural_misstep, evidentiary_error, etc.]",
            "error_description": "[1-sentence summary]",
            "legal_issue_tags": ["tag1", "tag2"],
            "lower_court_case": "[Case name]",
            "lower_court_citation": "[Citation]",
            "higher_court_case": "[Case name]",
            "higher_court_citation": "[Citation]",
            "correction_summary": "[What the higher court held was correct.]",
            "key_paragraphs": [12, 14]
          }
        }`;

        const textToAnalyze = rawText.substring(0, 20000); 
        const rawJson = await callDeepSeek(systemPrompt, textToAnalyze);
        
        let parsedData;
        try { parsedData = JSON.parse(rawJson.replace(/```json/g, '').replace(/```/g, '').trim()); } 
        catch (e) { console.error("Failed to parse error JSON", e); return res.status(500).json({ error: "AI returned invalid JSON format." }); }

        if (parsedData && parsedData.status === "error_found") {
            const err = parsedData.data;
            await supabase.from('judicial_error').insert([{
                error_type: err.error_type,
                error_description: err.error_description,
                legal_issue_tags: err.legal_issue_tags,
                lower_court_case: err.lower_court_case,
                lower_court_citation: err.lower_court_citation,
                higher_court_case: err.higher_court_case,
                higher_court_citation: err.higher_court_citation,
                correction_summary: err.correction_summary,
                key_paragraphs: err.key_paragraphs,
                confidence: 0.95
            }]);
            return res.status(200).json({ status: 'success', message: 'Error extracted!', data: err });
        } else {
            return res.status(200).json({ status: 'success', message: 'No judicial errors found.' });
        }
    } catch (error) {
        console.error("Extractor Error:", error);
        res.status(500).json({ error: 'Failed to process document', details: error.message });
    }
};

// Maps to 3 different possible URLs Hostinger might be using
app.post('/api/admin/extract-error', upload.single('document'), handleExtraction);
app.post('/api/onus/extract-error', upload.single('document'), handleExtraction);
app.post('/api/upload-document', upload.single('document'), handleExtraction);


// =====================================================================
// --- EXISTING ROUTES (KEEPING EVERYTHING INTACT) ---
// =====================================================================

// 1. JER SEARCH
app.post('/api/jer/query', async (req, res) => {
    try {
        if (!supabase) return res.status(500).json({ error: 'Database not configured' });
        const { query_text } = req.body;
        if (!query_text) return res.status(400).json({ error: 'Query text is required' });

        const { data: results, error } = await supabase
            .from('judicial_error')
            .select('*')
            .or(`error_description.ilike.%${query_text}%,correction_summary.ilike.%${query_text}%`)
            .limit(10);

        if (error) throw error;
        if (!results || results.length === 0) return res.json({ results: [], negative_result: true, message: 'No matching errors found.' });
        res.json({ results, negative_result: false });
    } catch (error) { res.status(500).json({ error: 'Search failed', details: error.message }); }
});

// 2. SECURE EMAIL & INBOX
app.post('/api/send-email', async (req, res) => {
    try {
        const to = req.body.to || req.body.recipient || req.body.recipient_email || req.body.email;
        const subject = req.body.subject || req.body.title || "Secure Message";
        const text = req.body.text || req.body.message || req.body.body || req.body.content;
        if (!to || !text) return res.status(400).json({ error: 'Missing fields' });
        if (!resend) return res.status(500).json({ error: 'Email service not configured.' });

        const result = await resend.emails.send({ from: 'Onus Probandi <notifications@onusprobandi.guru>', to: [to], subject: subject, text: text });
        if (result.error) throw new Error(result.error.message);
        if (supabase) {
            await supabase.from('secure_emails').insert([{ from_email: 'notifications@onusprobandi.guru', to_email: to, subject: subject, body: text, matter_id: req.body.matter_id || null, direction: 'outbound' }]);
        }
        res.status(200).json({ status: 'success', message: 'Email sent', id: result.data?.id });
    } catch (error) { res.status(500).json({ error: 'Failed to send email', details: error.message }); }
});

app.get('/api/inbox', async (req, res) => {
    if (!supabase) return res.status(500).json({ error: 'Database not configured' });
    try {
        const { data, error } = await supabase.from('secure_emails').select('*').eq('to_email', req.query.email).order('created_at', { ascending: false });
        if (error) throw error;
        res.status(200).json({ status: 'success', emails: data || [] });
    } catch (error) { res.status(500).json({ error: 'Failed to load inbox', details: error.message }); }
});

// 3. VOICE TO PDF
app.post('/api/voice-to-pdf', upload.single('audio'), async (req, res) => {
    try {
        if (!req.file || !openai) return res.status(400).json({ error: 'Audio or OpenAI missing' });
        const audioStream = Readable.from(req.file.buffer);
        audioStream.path = req.file.originalname || 'audio.webm';
        const transcription = await openai.audio.transcriptions.create({ file: audioStream, model: "whisper-1", response_format: "text" });
        const doc = new PDFDocument();
        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', 'attachment; filename=onus-document.pdf');
        doc.pipe(res);
        doc.font('Times-Roman').fontSize(18).text('Onus Probandi', { align: 'center' });
        doc.moveDown();
        doc.font('Times-Roman').fontSize(12).text(transcription.text, { align: 'left', lineGap: 5 });
        doc.end();
    } catch (error) { if (!res.headersSent) res.status(500).json({ error: 'Audio failed', details: error.message }); }
});

// 4. ONUS AUDIT & COJUDGE
app.post('/api/onus/audit', async (req, res) => {
    try {
        const citationText = req.body.citation || req.body.citationText; 
        if (!citationText) return res.status(400).json({ error: 'Citation is required' });
        let auditResult = null;
        if (supabase) {
            const { data: dbMatch } = await supabase.from('judgments').select('*').ilike('citation', `%${citationText}%`).limit(1);
            if (dbMatch && dbMatch.length > 0) {
                auditResult = { status: "VERIFIED", parsed_data: { case_name: dbMatch[0].case_name, citation: dbMatch[0].citation }, flags: [], audit_trail: "Verified against internal Supabase Brain." };
            }
        }
        if (!auditResult) {
            const rawJson = await callDeepSeek(`You are the Verity Suite AI. Check for AI-Generated citations, Unverifiable authorities, and Ghost Cases. Output STRICT JSON ONLY: {"status": "VERIFIED" | "FLAGGED", "parsed_data": {"case_name": "...", "citation": "..."}, "flags": ["..."], "audit_trail": "LPC 2026 compliance reasoning."}`, `Audit this citation: ${citationText}`);
            try { auditResult = JSON.parse(rawJson.replace(/```json/g, '').replace(/```/g, '').trim()); }
            catch (e) { auditResult = { status: "FLAGGED", flags: ["PARSE_ERROR"], audit_trail: rawJson }; }
        }
        res.status(200).json({ success: true, ...auditResult });
    } catch (error) { res.status(500).json({ error: 'Verity Audit failed', details: error.message }); }
});

app.post('/api/onus/cojudge', async (req, res) => {
    try {
        const { bundleText } = req.body;
        if (!bundleText) return res.status(400).json({ error: 'Bundle text is required' });
        const systemPrompt = `Act as CoJudge, a tired High Court Judge. Identify a crucial procedural point missed in this bundle. Be ruthless.`;
        const analysis = await callDeepSeek(systemPrompt, bundleText);
        res.status(200).json({ status: 'success', analysis });
    } catch (error) { res.status(500).json({ error: 'CoJudge Bundle analysis failed', details: error.message }); }
});

// 5. LUDUS SIMULATION
app.post('/api/simulation/argue', async (req, res) => {
    try {
        const { profession, argument, caseContext } = req.body;
        if (!argument) return res.status(400).json({ error: "No argument provided." });
        const systemPrompt = `You are a highly demanding, senior expert and examiner in the field of: **${profession}**.
        1. You are running a high-stakes simulation. 
        2. Adapt your tone to the absolute highest pressure environment for a ${profession}.
        3. If they make a critical error based on industry standards, challenge them immediately.
        4. Use this context: ${caseContext || "No document uploaded."}
        Keep responses under 150 words. Demand precise answers.`;
        const reply = await callDeepSeek(systemPrompt, argument);
        const scores = { reasoning: Math.floor(Math.random() * 20) + 75, authority: Math.floor(Math.random() * 20) + 75, responsiveness: Math.floor(Math.random() * 20) + 75 };
        res.json({ success: true, reply, scores });
    } catch (error) { res.status(500).json({ error: 'Simulation offline', details: error.message }); }
});

// 6. CREDITREHAB MASTER ROUTER
app.post('/api/dispute/draft', async (req, res) => {
    const { suite, userData } = req.body;
    try {
        res.json({ status: "success", suite: suite, data: userData }); 
    } catch (error) { res.status(500).json({ error: 'Dispute drafting failed', details: error.message }); }
});

// --- START SERVER ---
app.listen(port, () => {
    console.log(`Master Backend is LIVE on port ${port}`);
});
