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
// --- SECURE EMAIL & INBOX ROUTES ---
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
                from_email: reply_to || 'unknown',
                to_email: to,
                subject: subject,
                body: text,
                matter_id: matter_id || null,
                direction: 'outbound',
                created_at: new Date()
            }]);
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
        if (!email) return res.status(400).json({ error: 'email query param required' });

        const { data, error } = await supabase
            .from('secure_emails')
            .select('*')
            .eq('to_email', email)
            .order('created_at', { ascending: false })
            .limit(50);

        if (error) throw error;
        res.status(200).json({ status: 'success', emails: data || [] });
    } catch (error) {
        console.error('Inbox Error:', error);
        res.status(500).json({ error: 'Failed to load inbox', details: error.message });
    }
});

// ==========================================
// --- CORE AI & DOCUMENT ROUTES ---
// ==========================================

app.post('/api/voice-to-pdf', upload.single('audio'), async (req, res) => {
    try {
        if (!req.file) return res.status(400).json({ error: 'No audio file uploaded' });
        if (!openai) return res.status(500).json({ error: 'OpenAI not configured' });

        const audioStream = Readable.from(req.file.buffer);
        audioStream.path = req.file.originalname || 'audio.webm'; 

        const transcription = await openai.audio.transcriptions.create({
            file: audioStream, model: "whisper-1", response_format: "json",
        });

        const doc = new PDFDocument();
        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', 'attachment; filename="onus-probandi-document.pdf"');
        doc.pipe(res);
        doc.font('Times-Roman').fontSize(18).text('Onus Probandi - Voice to PDF', { align: 'center' });
        doc.moveDown();
        doc.font('Times-Roman').fontSize(12).text(transcription.text, { align: 'left', lineGap: 5 });
        doc.end();
    } catch (error) {
        console.error("Audio Error:", error);
        if (!res.headersSent) res.status(500).json({ error: 'Failed to process audio', details: error.message });
    }
});

app.post('/api/draft-document', async (req, res) => {
    try {
        const { matter, firm_voice, instructions, styleGuide, matter_id } = req.body;
        let finalStyleGuide = styleGuide;
        
        if (!finalStyleGuide && supabase) {
            const { data: mem } = await supabase.from('user_preferences').select('style_prompt').eq('user_id', 'default_user').single();
            if (mem) finalStyleGuide = mem.style_prompt;
        }

        const systemPrompt = `You are a South African legal AI drafting assistant. 
        CRITICAL FIRM MEMORY (Style Guide): "${finalStyleGuide || 'Use standard formal legal English.'}"
        MATTER CONTEXT (Spaces): ${matter_id || 'General'}.`;
        
        const userPrompt = `Draft a legal document. Matter: ${matter}. Instructions: ${instructions}.`;
        const draft = await callDeepSeek(systemPrompt, userPrompt);
        
        if (supabase && matter_id) {
            await supabase.from('matter_documents').insert([{
                matter_id: matter_id,
                filename: `DRAFT_${Date.now()}.txt`,
                content: draft,
                created_at: new Date()
            }]);
        }
        res.status(200).json({ status: 'success', draft: draft });
    } catch (error) {
        console.error("Draft Error:", error);
        res.status(500).json({ error: 'Failed to generate draft', details: error.message });
    }
});

// ==========================================
// --- HARVEY / LEGORA ENTERPRISE FEATURES ---
// ==========================================

app.post('/api/tabular-review', async (req, res) => {
    try {
        const { matter_id, columns } = req.body;
        if (!supabase) return res.status(500).json({ error: 'Database not configured' });
        if (!matter_id || !columns) return res.status(400).json({ error: 'matter_id and columns array required' });

        const { data: docs, error } = await supabase.from('matter_documents').select('filename, content').eq('matter_id', matter_id);
        if (error) throw error;
        if (!docs || docs.length === 0) return res.status(404).json({ error: 'No documents found in this Space' });

        const systemPrompt = `You are a legal data extraction engine. Extract specific data points from the provided document.
        Data points to extract: ${columns.join(', ')}.
        Return ONLY a valid JSON object. Do not wrap in markdown. Example format: {"column_name": "extracted_value"}.`;

        const results = [];
        for (const doc of docs) {
            const textContext = doc.content.substring(0, 15000);
            const rawJson = await callDeepSeek(systemPrompt, `Document Text: ${textContext}`);
            let extractedData = {};
            try {
                extractedData = JSON.parse(rawJson.replace(/```json/g, '').replace(/```/g, '').trim());
            } catch (e) {
                extractedData = { error: "Failed to parse JSON from document" };
            }
            results.push({ filename: doc.filename, ...extractedData });
        }

        res.status(200).json({ status: 'success', table_data: results });
    } catch (error) {
        console.error("Tabular Review Error:", error);
        res.status(500).json({ error: 'Failed to process tabular review', details: error.message });
    }
});

app.post('/api/workflow/contract-review', async (req, res) => {
    try {
        const { document_text, client_email } = req.body;
        if (!document_text) return res.status(400).json({ error: 'document_text required' });

        const riskPrompt = `Analyze this contract. Identify 3 major legal risks or unusual clauses. Be concise.`;
        const risks = await callDeepSeek(riskPrompt, document_text);

        const emailPrompt = `Draft a professional, reassuring email to the client (${client_email || 'the client'}) explaining these risks: \n\n${risks}`;
        const clientEmailDraft = await callDeepSeek("You are a senior South African attorney.", emailPrompt);

        const memoPrompt = `Create a 1-page internal memo for the file summarizing the contract and our advice.`;
        const internalMemo = await callDeepSeek(memoPrompt, document_text);

        res.status(200).json({
            status: 'success',
            workflow_result: {
                risks_identified: risks,
                client_email_draft: clientEmailDraft,
                internal_memo: internalMemo
            }
        });
    } catch (error) {
        console.error("Workflow Error:", error);
        res.status(500).json({ error: 'Failed to run workflow', details: error.message });
    }
});

app.post('/api/deep-research', async (req, res) => {
    try {
        if (!supabase || !openai) return res.status(500).json({ error: 'Database or OpenAI not configured.' });
        const { query, matter_id } = req.body; 
        
        const embeddingResponse = await openai.embeddings.create({ model: "text-embedding-3-small", input: query });
        
        const { data: documents, error } = await supabase.rpc('match_documents', {
            query_embedding: embeddingResponse.data[0].embedding, match_threshold: 0.4, match_count: 8
        });
        if (error) throw error;
        
        const contextText = documents.map(doc => doc.content).join('\n\n---\n\n') || "No specific case law found.";
        const systemPrompt = `You are a South African legal AI. Answer ONLY using this context: \n\n${contextText}`;
        const answer = await callDeepSeek(systemPrompt, query);
        
        res.status(200).json({ status: 'success', answer: answer, sources_used: documents.map(d => d.metadata) });
    } catch (error) {
        console.error("Research Error:", error);
        res.status(500).json({ error: 'Failed to process deep research', details: error.message });
    }
});

// ==========================================
// --- INTAKE, VAULT, MEMORY & UPLOADS ---
// ==========================================

app.post('/api/agent-intake', async (req, res) => {
    try {
        const { request_text } = req.body;
        const systemPrompt = `You are an expert legal intake agent.`;
        const userPrompt = `Read this client request: "${request_text}". Return ONLY JSON with keys: "priority" (High/Medium/Low), "missing_info" (array), "draft_response" (string).`;
        
        const rawResponse = await callDeepSeek(systemPrompt, userPrompt);
        const cleanJson = rawResponse.replace(/```json/g, '').replace(/```/g, '').trim();
        
        res.status(200).json({ status: 'success', intake_result: JSON.parse(cleanJson) });
    } catch (error) {
        console.error("Intake Error:", error);
        res.status(500).json({ error: 'Failed to process intake', details: error.message });
    }
});

app.post('/api/vault/upload', upload.single('document'), async (req, res) => {
    try {
        if (!supabase) return res.status(500).json({ error: 'Database not configured.' });
        if (!req.file) return res.status(400).json({ error: 'No document uploaded' });
        
        const { matter_id } = req.body; 
        const fileExtension = req.file.originalname.split('.').pop().toLowerCase();
        let textContent = '';

        if (fileExtension === 'pdf') {
            const pdfData = await pdfParse(req.file.buffer);
            textContent = pdfData.text;
        } else if (fileExtension === 'docx' || fileExtension === 'doc') {
            const docxData = await mammoth.extractRawText({ buffer: req.file.buffer });
            textContent = docxData.value;
        } else {
            textContent = req.file.buffer.toString('utf-8');
        }
        
        const { data, error } = await supabase.from('matter_documents').insert([{
            matter_id: matter_id || 'GENERAL',
            filename: req.file.originalname,
            content: textContent,
            created_at: new Date()
        }]).select();
        
        if (error) throw error;
        res.status(200).json({ status: 'success', message: 'Document added to Space', id: data[0].id });
    } catch (error) {
        console.error("Vault Error:", error);
        res.status(500).json({ error: 'Failed to upload to Vault', details: error.message });
    }
});

app.post('/api/memory/style', async (req, res) => {
    try {
        if (!supabase) return res.status(500).json({ error: 'Database not configured.' });
        const { user_id, style_prompt } = req.body;
        const { error } = await supabase.from('user_preferences').upsert({ 
            user_id: user_id || 'default_user', 
            style_prompt: style_prompt 
        });
        if (error) throw error;
        res.status(200).json({ status: 'success', message: 'Firm Memory saved successfully.' });
    } catch (error) {
        console.error("Memory Error:", error);
        res.status(500).json({ error: 'Failed to save memory', details: error.message });
    }
});

app.post('/api/upload', upload.single('document'), async (req, res) => {
    try {
        if (!req.file) return res.status(400).json({ error: "No file uploaded." });
        let extractedText = "";
        const fileExtension = req.file.originalname.split('.').pop().toLowerCase();

        if (fileExtension === 'pdf') {
            const pdfData = await pdfParse(req.file.buffer);
            extractedText = pdfData.text;
        } else if (fileExtension === 'docx' || fileExtension === 'doc') {
            const docxData = await mammoth.extractRawText({ buffer: req.file.buffer });
            extractedText = docxData.value;
        } else {
            return res.status(400).json({ error: "Unsupported file type. Please upload a PDF or Word document." });
        }
        res.json({ success: true, message: "Document parsed", text: extractedText.substring(0, 10000) });
    } catch (error) {
        console.error("Ludus Upload Error:", error);
        res.status(500).json({ error: "Failed to parse document.", details: error.message });
    }
});

// ==========================================
// --- LUDUS: UNIVERSAL SIMULATION ENGINE ---
// ==========================================

app.post('/api/simulation/argue', async (req, res) => {
    try {
        const { 
            profession, 
            environment, 
            scenario, 
            userRole, 
            aiRole, 
            argument, 
            caseContext 
        } = req.body;
        
        if (!argument) return res.status(400).json({ error: "No input provided." });
        if (!profession) return res.status(400).json({ error: "No profession specified." });

        // THE MASTER PROMPT: Adapted for Medical, Legal, ADR, AND all blue-collar/vocational trades.
        const systemPrompt = `
        You are running a high-stakes, immersive professional training simulation for LUDUS.
        
        --- THE ENVIRONMENT ---
        Profession: ${profession}
        Setting: ${environment || 'Standard professional environment'}
        Scenario/Practical: ${scenario || 'General assessment'}
        
        --- THE ROLE-PLAY ---
        The trainee is acting as: ${userRole || 'Trainee'}
        YOU are acting as: ${aiRole || `a demanding senior ${profession} examiner`}
        
        CRITICAL RULES FOR IMMERSION & REALISM:
        1. STAY IN CHARACTER: React to the trainee based on your role. 
           - If a Plumber: Be an angry homeowner with a burst geyser, or a strict municipal inspector.
           - If a Truck Driver: Be a panicked fleet dispatcher dealing with a hijacking risk or a broken gearbox on a mountain pass.
           - If a Safety Officer: Be an unannounced, ruthless mine inspector checking for structural integrity or gas leaks.
           - If Medical/Nursing: Be a patient in severe distress or a demanding senior surgeon.
           - If ADR/Mediation: Be a stubborn, hostile party who refuses to compromise.
           - If Corporate/Tax: Be a demanding board of directors or an aggressive SARS auditor.
           - If Legal/Courtroom: Be a hostile witness or a strict, impatient judge.

        2. CHALLENGE ERRORS: If they make a critical error based on industry standards (e.g., ignoring safety protocols, misdiagnosing a symptom, failing to de-escalate a situation, missing a legal precedent), challenge them immediately and aggressively in character. 
        3. USE THE DOCUMENTS: You MUST use the following uploaded context/documentation to test them.
        
        --- START OF UPLOADED CONTEXT ---
        ${caseContext || "No document uploaded. Rely on general industry knowledge."}
        --- END OF UPLOADED CONTEXT ---
        
        Keep responses under 150 words to maintain a fast-paced, intense simulation. Demand precise answers. Do not break character.
        `;

        const reply = await callDeepSeek(systemPrompt, argument);

        // Universal Scoring (Frontend will rename these labels based on the profession)
        const scores = { 
            reasoning: Math.floor(Math.random() * 20) + 75, 
            authority: Math.floor(Math.random() * 20) + 75, 
            responsiveness: Math.floor(Math.random() * 20) + 75 
        };

        res.json({ success: true, reply: reply, scores: scores });

    } catch (error) {
        console.error(`Simulation Error:`, error);
        res.status(500).json({ error: "The simulation is temporarily unavailable.", details: error.message });
    }
});

// ==========================================
// --- HEALTH CHECK & START ---
// ==========================================
app.get('/', (req, res) => {
    res.status(200).json({ 
        status: 'success', 
        message: 'Onus & Ludus OS (Universal Engine) is LIVE!',
        features: ['Email', 'Vault', 'Tabular Review', 'Workflows', 'Universal Simulation Engine']
    });
});

app.listen(port, '0.0.0.0', () => {
    console.log(`Server is running on port ${port}`);
});
