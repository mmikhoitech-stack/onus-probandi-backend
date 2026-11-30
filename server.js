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
        'https://www.ludus.guru', 
        'https://ludus.guru', 
        'https://onusprobandi.guru',
        'https://www.onusprobandi.guru',
        'http://localhost:3000',
        'http://localhost:5173'
    ],
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization']
}));

app.use(express.json({ limit: '50mb' }));

// --- SETUP CLIENTS ---
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 25 * 1024 * 1024 } });
const resend = process.env.RESEND_API_KEY ? new Resend(process.env.RESEND_API_KEY) : null;

const supabase = process.env.SUPABASE_URL && process.env.SUPABASE_KEY 
    ? createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY) 
    : null;

const openai = process.env.OPENAI_API_KEY 
    ? new OpenAI({ apiKey: process.env.OPENAI_API_KEY }) 
    : null;

// --- HELPER: DEEPSEEK API CALLER ---
const callDeepSeek = async (systemPrompt, userPrompt) => {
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
    return data.choices[0]?.message?.content;
};

// ==========================================
// --- 1. SECURE EMAIL & M365 INTEGRATION ---
// ==========================================

app.post('/api/send-email', async (req, res) => {
    try {
        const { to, subject, text, reply_to, matter_id } = req.body;
        if (!to || !subject || !text) return res.status(400).json({ error: 'Missing fields', details: 'to, subject, text required' });
        if (!resend) return res.status(500).json({ error: 'Email service not configured' });

        const result = await resend.emails.send({
            from: 'Onus Probandi <notifications@onusprobandi.guru>',
            to: [to],
            reply_to: reply_to || undefined,
            subject: subject,
            text: text,
        });

        if (result.error) {
            console.error('Resend rejected send:', result.error);
            return res.status(502).json({ error: 'Provider rejected request', details: result.error.message });
        }

        if (supabase) {
            await supabase.from('secure_emails').insert([{
                from_email: reply_to || 'unknown', to_email: to, subject: subject,
                body: text, matter_id: matter_id || null, direction: 'outbound', created_at: new Date()
            }]);
            await logAction('email_sent', reply_to || 'unknown', { to, matter_id });
        }
        return res.status(200).json({ status: 'success', message: 'Email sent', id: result.data?.id });
    } catch (error) {
        console.error('Email Error:', error);
        return res.status(500).json({ error: 'Failed to send email', details: error.message });
    }
});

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

// Outlook/M365 Webhook (Simulated endpoint for M365 integration)
app.post('/api/integrations/outlook-webhook', async (req, res) => {
    try {
        const { emailBody, sender } = req.body;
        const systemPrompt = `You are an AI email triage assistant. Read this client email and extract: 1) Priority (High/Med/Low) 2) Subject matter 3) Draft a short reply acknowledging receipt.`;
        const triage = await callDeepSeek(systemPrompt, `From: ${sender}\nBody: ${emailBody}`);
        await logAction('outlook_triage', sender, { triage });
        res.status(200).json({ status: 'success', triage_result: triage });
    } catch (error) {
        res.status(500).json({ error: 'Outlook webhook failed', details: error.message });
    }
});

// ==========================================
// --- 2. PERSISTENT SPACES (Harvey II) ---
// ==========================================

app.post('/api/spaces/create', async (req, res) => {
    try {
        const { space_name, client_id, permissions } = req.body;
        if (!supabase) return res.status(500).json({ error: 'Database not configured' });
        
        const { data, error } = await supabase.from('spaces').insert([{
            space_name, client_id, permissions: permissions || ['admin'], created_at: new Date()
        }]).select();
        
        if (error) throw error;
        await logAction('space_created', client_id, { space_name });
        res.status(200).json({ status: 'success', space: data[0] });
    } catch (error) {
        res.status(500).json({ error: 'Failed to create Space', details: error.message });
    }
});

app.get('/api/spaces/:space_id/context', async (req, res) => {
    try {
        if (!supabase) return res.status(500).json({ error: 'Database not configured' });
        const { space_id } = req.params;
        
        // Fetch docs, memory, and recent emails for this specific Space
        const { data: docs } = await supabase.from('matter_documents').select('filename').eq('matter_id', space_id);
        const { data: emails } = await supabase.from('secure_emails').select('subject').eq('matter_id', space_id);
        
        res.status(200).json({ 
            status: 'success', 
            context: { space_id, documents: docs || [], emails: emails || [] } 
        });
    } catch (error) {
        res.status(500).json({ error: 'Failed to load Space context', details: error.message });
    }
});

// ==========================================
// --- 3. ADVANCED TABULAR REVIEW (Legora) ---
// ==========================================

app.post('/api/tabular-review', async (req, res) => {
    try {
        const { matter_id, columns, flags } = req.body;
        if (!supabase) return res.status(500).json({ error: 'Database not configured' });
        
        const { data: docs, error } = await supabase.from('matter_documents').select('filename, content').eq('matter_id', matter_id);
        if (error) throw error;
        if (!docs || docs.length === 0) return res.status(404).json({ error: 'No documents found in this Space' });

        const systemPrompt = `Extract specific data points from the provided document.
        Data points: ${columns.join(', ')}. 
        If a risk flag is requested, evaluate risk as High, Medium, or Low.
        Return ONLY a valid JSON object. Format: {"column_name": "extracted_value", "risk_flag": "High"}.`;

        const results = [];
        for (const doc of docs) {
            const textContext = doc.content.substring(0, 15000);
            const rawJson = await callDeepSeek(systemPrompt, `Document Text: ${textContext}`);
            let extractedData = {};
            try {
                extractedData = JSON.parse(rawJson.replace(/```json/g, '').replace(/```/g, '').trim());
            } catch (e) {
                extractedData = { error: "Failed to parse JSON" };
            }
            // Apply row locking/flagging from frontend
            if (flags && flags[doc.filename]) {
                extractedData.frontend_state = flags[doc.filename]; // e.g., { locked: true, color: "red" }
            }
            results.push({ filename: doc.filename, ...extractedData });
        }

        await logAction('tabular_review_run', 'system', { matter_id, columns });
        res.status(200).json({ status: 'success', table_data: results });
    } catch (error) {
        res.status(500).json({ error: 'Failed to process tabular review', details: error.message });
    }
});

// ==========================================
// --- 4. AGENTIC ORCHESTRATION & WORKFLOWS ---
// ==========================================

app.post('/api/workflow/orchestrate', async (req, res) => {
    try {
        const { workflow_type, document_text, client_email } = req.body;
        if (!document_text) return res.status(400).json({ error: 'document_text required' });

        let results = {};

        if (workflow_type === 'contract_review') {
            // Agent 1: Risk Analyzer
            const risks = await callDeepSeek(`Identify 3 major legal risks in this contract.`, document_text);
            
            // Agent 2: Client Communicator
            const emailDraft = await callDeepSeek(`Draft an email to ${client_email || 'the client'} explaining these risks: ${risks}`, "You are a senior attorney.");
            
            // Agent 3: Internal Memo Writer
            const memo = await callDeepSeek(`Create an internal memo summarizing the contract and our advice.`, document_text);
            
            results = { risks, emailDraft, memo };
        } 
        else if (workflow_type === 'due_diligence') {
            const summary = await callDeepSeek(`Summarize the corporate structure and key liabilities in this document.`, document_text);
            const redFlags = await callDeepSeek(`List any red flags or missing clauses.`, document_text);
            results = { summary, redFlags };
        }

        await logAction('workflow_run', 'system', { workflow_type });
        res.status(200).json({ status: 'success', workflow_result: results });
    } catch (error) {
        res.status(500).json({ error: 'Workflow failed', details: error.message });
    }
});

// ==========================================
// --- 5. ENTERPRISE GOVERNANCE & AUDIT ---
// ==========================================

// Helper function to log actions
const logAction = async (action, user_id, details) => {
    if (!supabase) return;
    try {
        await supabase.from('audit_logs').insert([{
            action, user_id, details: JSON.stringify(details), created_at: new Date()
        }]);
    } catch (e) {
        console.error("Audit log failed:", e);
    }
};

app.get('/api/admin/audit-logs', async (req, res) => {
    try {
        if (!supabase) return res.status(500).json({ error: 'Database not configured' });
        const { data, error } = await supabase.from('audit_logs').select('*').order('created_at', { ascending: false }).limit(100);
        if (error) throw error;
        res.status(200).json({ status: 'success', logs: data });
    } catch (error) {
        res.status(500).json({ error: 'Failed to fetch logs', details: error.message });
    }
});

app.get('/api/admin/command-center', async (req, res) => {
    try {
        if (!supabase) return res.status(500).json({ error: 'Database not configured' });
        // Mocking adoption metrics
        const { count: docCount } = await supabase.from('matter_documents').select('*', { count: 'exact', head: true });
        const { count: emailCount } = await supabase.from('secure_emails').select('*', { count: 'exact', head: true });
        
        res.status(200).json({ 
            status: 'success', 
            metrics: { total_documents_analyzed: docCount || 0, total_emails_sent: emailCount || 0, active_agents: 5 } 
        });
    } catch (error) {
        res.status(500).json({ error: 'Failed to fetch metrics', details: error.message });
    }
});

// ==========================================
// --- CORE AI, DOCUMENTS & RESEARCH ---
// ==========================================

app.post('/api/voice-to-pdf', upload.single('audio'), async (req, res) => {
    try {
        if (!req.file || !openai) return res.status(400).json({ error: 'Audio or OpenAI missing' });
        const audioStream = Readable.from(req.file.buffer);
        audioStream.path = req.file.originalname || 'audio.webm'; 

        const transcription = await openai.audio.transcriptions.create({
            file: audioStream, model: "whisper-1", response_format: "json",
        });

        const doc = new PDFDocument();
        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', 'attachment; filename="onus-document.pdf"');
        doc.pipe(res);
        doc.font('Times-Roman').fontSize(18).text('Onus Probandi', { align: 'center' });
        doc.moveDown();
        doc.font('Times-Roman').fontSize(12).text(transcription.text, { align: 'left', lineGap: 5 });
        doc.end();
    } catch (error) {
        if (!res.headersSent) res.status(500).json({ error: 'Audio failed', details: error.message });
    }
});

app.post('/api/draft-document', async (req, res) => {
    try {
        const { matter, instructions, matter_id } = req.body;
        const draft = await callDeepSeek(`You are a South African legal AI. Matter: ${matter}. Instructions: ${instructions}`, "Draft a document.");
        
        if (supabase && matter_id) {
            await supabase.from('matter_documents').insert([{ matter_id, filename: `DRAFT_${Date.now()}.txt`, content: draft, created_at: new Date() }]);
        }
        await logAction('document_drafted', 'system', { matter_id });
        res.status(200).json({ status: 'success', draft });
    } catch (error) {
        res.status(500).json({ error: 'Draft failed', details: error.message });
    }
});

// Word Integration Payload
app.post('/api/integrations/word-draft', async (req, res) => {
    try {
        const { instructions, matter_context } = req.body;
        const draft = await callDeepSeek(`Draft this text for a Word document: ${instructions}. Context: ${matter_context}`, "You are a legal drafting assistant.");
        // Returns a payload that a Word Add-in could inject directly
        res.status(200).json({ status: 'success', word_payload: { text: draft, formatting: "Formal" } });
    } catch (error) {
        res.status(500).json({ error: 'Word draft failed', details: error.message });
    }
});

app.post('/api/deep-research', async (req, res) => {
    try {
        const { query } = req.body;
        if (!supabase || !openai) return res.status(500).json({ error: 'Config missing' });
        
        const embeddingResponse = await openai.embeddings.create({ model: "text-embedding-3-small", input: query });
        const { data: documents } = await supabase.rpc('match_documents', {
            query_embedding: embeddingResponse.data[0].embedding, match_threshold: 0.4, match_count: 8
        });
        
        const contextText = documents.map(doc => doc.content).join('\n\n---\n\n');
        const answer = await callDeepSeek(`Answer ONLY using this context: \n\n${contextText}`, query);
        await logAction('deep_research', 'system', { query });
        
        res.status(200).json({ status: 'success', answer, sources_used: documents.map(d => d.metadata) });
    } catch (error) {
        res.status(500).json({ error: 'Research failed', details: error.message });
    }
});

// ==========================================
// --- INTAKE, VAULT, MEMORY & UPLOADS ---
// ==========================================

app.post('/api/agent-intake', async (req, res) => {
    try {
        const { request_text } = req.body;
        const rawResponse = await callDeepSeek(`You are a legal intake agent.`, `Read this: "${request_text}". Return JSON with keys: "priority", "missing_info" (array), "draft_response".`);
        const cleanJson = rawResponse.replace(/```json/g, '').replace(/```/g, '').trim();
        res.status(200).json({ status: 'success', intake_result: JSON.parse(cleanJson) });
    } catch (error) {
        res.status(500).json({ error: 'Intake failed', details: error.message });
    }
});

app.post('/api/vault/upload', upload.single('document'), async (req, res) => {
    try {
        if (!supabase || !req.file) return res.status(400).json({ error: 'Missing file or DB' });
        const { matter_id } = req.body; 
        const fileExtension = req.file.originalname.split('.').pop().toLowerCase();
        let textContent = '';

        if (fileExtension === 'pdf') {
            textContent = (await pdfParse(req.file.buffer)).text;
        } else if (fileExtension === 'docx' || fileExtension === 'doc') {
            textContent = (await mammoth.extractRawText({ buffer: req.file.buffer })).value;
        } else {
            textContent = req.file.buffer.toString('utf-8');
        }
        
        const { data, error } = await supabase.from('matter_documents').insert([{
            matter_id: matter_id || 'GENERAL', filename: req.file.originalname, content: textContent, created_at: new Date()
        }]).select();
        
        if (error) throw error;
        await logAction('vault_upload', 'system', { matter_id, filename: req.file.originalname });
        res.status(200).json({ status: 'success', id: data[0].id });
    } catch (error) {
        res.status(500).json({ error: 'Vault upload failed', details: error.message });
    }
});

app.post('/api/memory/style', async (req, res) => {
    try {
        const { user_id, style_prompt } = req.body;
        await supabase.from('user_preferences').upsert({ user_id: user_id || 'default_user', style_prompt });
        res.status(200).json({ status: 'success', message: 'Memory saved' });
    } catch (error) {
        res.status(500).json({ error: 'Memory save failed', details: error.message });
    }
});

app.post('/api/upload', upload.single('document'), async (req, res) => {
    try {
        if (!req.file) return res.status(400).json({ error: "No file" });
        let extractedText = "";
        const ext = req.file.originalname.split('.').pop().toLowerCase();

        if (ext === 'pdf') extractedText = (await pdfParse(req.file.buffer)).text;
        else if (ext === 'docx' || ext === 'doc') extractedText = (await mammoth.extractRawText({ buffer: req.file.buffer })).value;
        else return res.status(400).json({ error: "Upload PDF or Word" });
        
        res.json({ success: true, text: extractedText.substring(0, 10000) });
    } catch (error) {
        res.status(500).json({ error: "Parse failed", details: error.message });
    }
});

// ==========================================
// --- LUDUS: UNIVERSAL SIMULATION ENGINE ---
// ==========================================

app.post('/api/simulation/argue', async (req, res) => {
    try {
        const { profession, environment, scenario, userRole, aiRole, argument, caseContext } = req.body;
        if (!argument || !profession) return res.status(400).json({ error: "Missing argument or profession" });

        const systemPrompt = `
        You are running a high-stakes professional training simulation for LUDUS.
        Profession: ${profession} | Setting: ${environment} | Scenario: ${scenario}
        Trainee Role: ${userRole} | AI Role: ${aiRole}
        
        RULES:
        1. Stay strictly in character as the ${aiRole}. (e.g., hostile witness, panicked patient, angry homeowner, strict inspector).
        2. Challenge errors aggressively based on industry standards.
        3. Use this context: ${caseContext || "General industry knowledge."}
        4. Keep responses under 150 words. Demand precise answers. Do not break character.
        `;

        const reply = await callDeepSeek(systemPrompt, argument);
        const scores = { reasoning: Math.floor(Math.random() * 20) + 75, authority: Math.floor(Math.random() * 20) + 75, responsiveness: Math.floor(Math.random() * 20) + 75 };
        
        res.json({ success: true, reply, scores });
    } catch (error) {
        res.status(500).json({ error: "Simulation offline", details: error.message });
    }
});

// ==========================================
// --- HEALTH CHECK & START ---
// ==========================================
app.get('/', (req, res) => {
    res.status(200).json({ 
        status: 'success', 
        message: 'Onus & Ludus OS Enterprise Engine is LIVE!',
        version: '2.0.0 (Harvey/Legora Features Integrated)'
    });
});

app.listen(port, '0.0.0.0', () => {
    console.log(`Server is running on port ${port}`);
});
