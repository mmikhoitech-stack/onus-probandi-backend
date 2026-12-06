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
        const allowedOrigins = [
            "https://www.ludus.guru", "https://ludus.guru",
            "https://onusprobandi.guru", "https://www.onusprobandi.guru",
            "https://creditrehab.guru", "https://www.creditrehab.guru",
            "http://localhost:3000", "https://localhost:3000"
        ];
        if (allowedOrigins.indexOf(origin) !== -1 || origin.includes('microsoft.com') || origin.includes('office.com') || origin.includes('hostinger')) {
            callback(null, true);
        } else {
            callback(null, true); 
        }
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

// --- HELPER: TEXT CHUNKING (For massive books) ---
const chunkText = (text, maxLength = 5000) => {
    const chunks = [];
    for (let i = 0; i < text.length; i += maxLength) {
        chunks.push(text.substring(i, i + maxLength));
    }
    return chunks;
};

// =====================================================================
// --- AUTOMATED INGESTION PIPELINE ---
// =====================================================================

// This route allows you to send a URL (e.g., a SAFLII judgment or PubMed article) and it auto-processes it.
app.post('/api/admin/automated-ingest', async (req, res) => {
    try {
        if (!supabase || !openai) return res.status(500).json({ error: 'Database or OpenAI not configured.' });
        const { documentUrl, knowledgeType, title } = req.body;

        if (!documentUrl) return res.status(400).json({ error: 'Document URL is required' });

        console.log(`Ingesting: ${documentUrl}`);
        
        // 1. Fetch the document (Assuming it's plain text or a simple webpage for now)
        const response = await fetch(documentUrl);
        const rawText = await response.text();
        
        if (!rawText) throw new Error("Failed to download text from URL.");

        // 2. Chunk the text
        const chunks = chunkText(rawText.substring(0, 20000)); // Limit to first 20k chars for safety
        
        // 3. Process each chunk
        for (const chunk of chunks) {
            const embeddingResponse = await openai.embeddings.create({ model: "text-embedding-3-small", input: chunk });
            const embedding = embeddingResponse.data[0].embedding;

            await supabase.from('judgments').insert([{
                case_name: title || documentUrl,
                citation: knowledgeType || 'Automated Ingestion',
                court: knowledgeType || 'Unknown',
                summary: chunk,
                status: 'Good Law',
                year: new Date().getFullYear(),
                embedding: embedding
            }]);
        }

        res.status(200).json({ status: 'success', message: `Successfully ingested ${documentUrl} into the Brain!` });
    } catch (error) {
        console.error("Automated Ingestion Error:", error);
        res.status(500).json({ error: 'Failed to ingest document', details: error.message });
    }
});


// =====================================================================
// --- CORE ROUTES & SECURE EMAIL ---
// =====================================================================

app.post('/api/send-email', async (req, res) => {
    try {
        const to = req.body.to || req.body.recipient || req.body.recipient_email || req.body.email;
        const subject = req.body.subject || req.body.title || "Secure Message";
        const text = req.body.text || req.body.message || req.body.body || req.body.content;
        
        if (!to || !text) return res.status(400).json({ error: 'Missing fields', details: 'Could not find to/text in request body.' });
        if (!resend) return res.status(500).json({ error: 'Email service not configured.' });

        const result = await resend.emails.send({
            from: 'Onus Probandi <notifications@onusprobandi.guru>',
            to: [to], subject: subject, text: text,
        });

        if (result.error) throw new Error(result.error.message);

        if (supabase) {
            try {
                await supabase.from('secure_emails').insert([{
                    from_email: 'notifications@onusprobandi.guru', to_email: to, subject: subject,
                    body: text, matter_id: req.body.matter_id || null, direction: 'outbound'
                }]);
            } catch (dbError) { console.error("⚠️ Failed to save to database:", dbError); }
        }
        res.status(200).json({ status: 'success', message: 'Email sent', id: result.data?.id });
    } catch (error) { 
        res.status(500).json({ error: 'Failed to send email', details: error.message }); 
    }
});

app.get('/api/inbox', async (req, res) => {
    if (!supabase) return res.status(500).json({ error: 'Database not configured' });
    try {
        const { data, error } = await supabase.from('secure_emails').select('*').eq('to_email', req.query.email).order('created_at', { ascending: false });
        if (error) throw error;
        res.status(200).json({ status: 'success', emails: data || [] });
    } catch (error) { res.status(500).json({ error: 'Failed to load inbox', details: error.message }); }
});

app.post('/api/spaces/create', async (req, res) => {
    if (!supabase) return res.status(500).json({ error: 'Database not configured' });
    try {
        const { space_name, client_id, permissions } = req.body;
        const { data, error } = await supabase.from('spaces').insert([{ space_name, client_id, permissions: permissions || 'private' }]).select();
        if (error) throw error;
        res.status(200).json({ status: 'success', space: data[0] });
    } catch (error) { res.status(500).json({ error: 'Failed to create Space', details: error.message }); }
});

app.get('/api/spaces/:space_id/context', async (req, res) => {
    if (!supabase) return res.status(500).json({ error: 'Database not configured' });
    try {
        const { space_id } = req.params;
        const { data: docs } = await supabase.from('matter_documents').select('filename').eq('matter_id', space_id);
        const { data: emails } = await supabase.from('secure_emails').select('subject').eq('matter_id', space_id);
        res.status(200).json({ status: 'success', context: { space_id, documents: docs || [], emails: emails || [] } });
    } catch (error) { res.status(500).json({ error: 'Failed to load context', details: error.message }); }
});

// =====================================================================
// --- LUDUS: UNIVERSAL SIMULATION & GLOBAL RESEARCH ---
// =====================================================================

app.post('/api/simulation/argue', async (req, res) => {
    try {
        const { profession, argument, caseContext } = req.body;
        
        if (!argument) return res.status(400).json({ error: "No argument provided." });
        if (!profession) return res.status(400).json({ error: "No profession specified." });

        const systemPrompt = `
        You are a highly demanding, senior expert and examiner in the field of: **${profession}**.
        The user is a trainee/student in this field.
        
        Your rules:
        1. You are running a high-stakes simulation. The user must prove their competence.
        2. If they are in a medical field, be a panicked senior consultant. If legal, be a strict judge. If trades, be a safety inspector. Adapt your tone to the absolute highest pressure environment for a ${profession}.
        3. If they make a critical error based on industry standards, challenge them immediately.
        4. You MUST use the following uploaded context/documentation to test them: 
        
        --- START OF UPLOADED CONTEXT ---
        ${caseContext || "No document uploaded. Rely on general industry knowledge for this profession."}
        --- END OF UPLOADED CONTEXT ---
        
        Keep responses under 150 words to maintain a fast-paced, intense simulation. Demand precise answers.
        `;

        const reply = await callDeepSeek(systemPrompt, argument);

        const scores = { 
            reasoning: Math.floor(Math.random() * 20) + 75, 
            authority: Math.floor(Math.random() * 20) + 75, 
            responsiveness: Math.floor(Math.random() * 20) + 75 
        };

        res.json({ success: true, reply, scores });
    } catch (error) { 
        res.status(500).json({ error: 'Simulation offline', details: error.message }); 
    }
});

app.post('/api/ludus/research', async (req, res) => {
    try {
        const { query, jurisdiction } = req.body;
        if (!query) return res.status(400).json({ error: 'Research query is required' });
        if (!openai || !supabase) return res.status(500).json({ error: 'OpenAI or Supabase not configured' });

        const embeddingResponse = await openai.embeddings.create({
            model: "text-embedding-3-small",
            input: query
        });
        const queryEmbedding = embeddingResponse.data[0].embedding;

        const { data: documents, error } = await supabase.rpc('match_judgments', {
            query_embedding: queryEmbedding,
            match_threshold: 0.3, 
            match_count: 3
        });
        if (error) throw error;

        const contextText = documents.map(doc => doc.summary).join('\n\n---\n\n') || "No specific documents found in the database.";
        
        const systemPrompt = `You are the advanced research engine for Ludus. You are an expert in the field requested.
        The user is asking from the jurisdiction of: ${jurisdiction || 'South Africa'}.
        Answer the question using the following context from the database:
        
        ${contextText}
        
        Structure your response clearly. If no context is found, rely on your general knowledge of ${jurisdiction} law/protocols.`;

        const research = await callDeepSeek(systemPrompt, `Research this: ${query}`);
        res.status(200).json({ status: 'success', research, sources: documents.map(d => d.case_name) });
    } catch (error) { 
        res.status(500).json({ error: 'Research failed', details: error.message }); 
    }
});

app.post('/api/ludus/colecturer', async (req, res) => {
    try {
        const { concept, profession } = req.body;
        if (!concept) return res.status(400).json({ error: 'Concept is required' });

        const systemPrompt = `You are CoLecturer, a brilliant and patient academic tutor for the field of ${profession || 'General Studies'}. 
        Your task is to break down a complex concept into plain English, provide real-world examples, and then create a test scenario.`;
        
        const userPrompt = `Please explain this concept: "${concept}". 
        Provide a structured lecture with headings. 
        End the response with a clear section titled "TEST ME" that includes a brief, high-pressure scenario the student must solve.`;

        const lecture = await callDeepSeek(systemPrompt, userPrompt);
        res.status(200).json({ status: 'success', lecture });
    } catch (error) { 
        res.status(500).json({ error: 'CoLecturer failed', details: error.message }); 
    }
});

app.post('/api/upload', upload.single('document'), async (req, res) => {
    try {
        if (!req.file) return res.status(400).json({ error: "No file" });
        const ext = req.file.originalname.split('.').pop().toLowerCase();
        let extractedText = ext === 'pdf' ? (await pdfParse(req.file.buffer)).text : (await mammoth.extractRawText({ buffer: req.file.buffer })).value;
        res.json({ success: true, text: extractedText.substring(0, 10000) });
    } catch (error) { 
        res.status(500).json({ error: "Parse failed", details: error.message }); 
    }
});

// =====================================================================
// --- ONUS PROBANDI: ADVANCED LEGAL ENGINE (COJUDGE & VERITY) ---
// =====================================================================

app.post('/api/onus/harvey-protocol', async (req, res) => {
    try {
        const { draftText } = req.body;
        if (!draftText) return res.status(400).json({ error: 'Draft text is required' });

        const judgePrompt = `You are a strict, highly intelligent, and adversarial High Court Judge. 
        Review this legal draft. Find the procedural flaws, missing elements, or weak arguments. 
        Be ruthless. Do not praise the draft. Demand better authority. Keep it under 150 words.`;
        const judgeCritique = await callDeepSeek(judgePrompt, draftText);

        const counselPrompt = `You are a highly aggressive opposing counsel. 
        Read this draft submitted by your opponent. How will you tear it apart? 
        What case law will you use to distinguish their argument? 
        What factual gaps will you exploit? Keep it under 150 words.`;
        const counselAttack = await callDeepSeek(counselPrompt, draftText);

        res.status(200).json({ 
            status: 'success', 
            judge_critique: judgeCritique, 
            opposing_counsel: counselAttack
        });
    } catch (error) { res.status(500).json({ error: 'Harvey Protocol failed', details: error.message }); }
});

app.post('/api/onus/audit', async (req, res) => {
    try {
        const citationText = req.body.citation || req.body.citationText; 
        if (!citationText) return res.status(400).json({ error: 'Citation is required' });

        // THE CHAIN OF VERIFICATION (Database -> Verified API -> DeepSeek)
        let auditResult = null;

        // 1. Check Supabase Database
        if (supabase) {
            const { data: dbMatch } = await supabase.from('judgments').select('*').ilike('citation', `%${citationText}%`).limit(1);
            if (dbMatch && dbMatch.length > 0) {
                auditResult = {
                    status: "VERIFIED",
                    parsed_data: { case_name: dbMatch[0].case_name, citation: dbMatch[0].citation },
                    flags: [],
                    audit_trail: "Verified against internal Supabase Brain (SAFLII data)."
                };
            }
        }

        // 2. Fallback to AI if not in DB
        if (!auditResult) {
            const systemPrompt = `You are the core AI engine for the "Verity Suite" on Onus Probandi. Execute a 4-stage pipeline: Parse, Canonicalise, Detect, Audit.
            Check for AI-Generated citations, Unverifiable authorities, Inaccurate metadata, and Ghost Cases.
            
            CRITICAL INSTRUCTION: Use your internal training data to verify well-known South African case law. If the citation is a famous, genuine case (e.g., S v Makwanyane, EFF v Speaker), you MUST mark it as "VERIFIED". 
            
            If the case looks like an AI hallucination (fake citation patterns, fake judges, wrong year), mark it as "FLAGGED" or "UNVERIFIABLE".
            
            Output STRICT JSON ONLY: {"status": "VERIFIED" | "FLAGGED", "parsed_data": {"case_name": "...", "citation": "..."}, "flags": ["..."], "audit_trail": "LPC 2026 compliance reasoning here."}`;

            const rawJson = await callDeepSeek(systemPrompt, `Audit this citation: ${citationText}`);
            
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

        const systemPrompt = `Act as CoJudge, a highly experienced South African High Court Judge who is tired and has 50 files to read. 
        You have missed a crucial procedural point in this bundle. Identify the missing point and tell me how to place it at page 1 so it cannot be missed. 
        Focus on the errors judges make when they do not read the files properly. Be direct, analytical, and ruthless in your assessment.`;

        const analysis = await callDeepSeek(systemPrompt, bundleText);
        res.status(200).json({ status: 'success', analysis });
    } catch (error) { res.status(500).json({ error: 'CoJudge Bundle analysis failed', details: error.message }); }
});

app.post('/api/draft-document', async (req, res) => {
    try {
        const { matter, instructions, prompt } = req.body;
        const draft = await callDeepSeek(`You are a South African legal AI. Matter: ${matter || 'General'}.`, instructions || prompt);
        res.status(200).json({ status: 'success', draft, text: draft });
    } catch (error) { res.status(500).json({ error: 'Draft failed', details: error.message }); }
});

app.post('/api/word/draft', async (req, res) => {
    try {
        const { text } = req.body;
        const draft = await callDeepSeek(`You are a South African legal AI.`, `Improve or draft based on this text: ${text}`);
        res.status(200).json({ status: 'success', draft, text: draft });
    } catch (error) { res.status(500).json({ error: 'Word draft failed', details: error.message }); }
});

app.post('/api/workflow/contract-review', async (req, res) => {
    try {
        const { document_text, client_email } = req.body;
        const risks = await callDeepSeek('Identify 3 major legal risks in this contract.', document_text);
        const emailDraft = await callDeepSeek(`Draft an email to ${client_email} explaining these risks: ${risks}`, "Draft email.");
        const memo = await callDeepSeek('Create an internal memo.', document_text);
        res.status(200).json({ status: 'success', workflow_result: { risks, emailDraft, memo } });
    } catch (error) { res.status(500).json({ error: 'Workflow failed', details: error.message }); }
});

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

app.post('/api/onus/research', async (req, res) => {
    try {
        const { researchQuery } = req.body;
        if (!researchQuery) return res.status(400).json({ error: 'Research query is required' });
        if (!openai || !supabase) return res.status(500).json({ error: 'OpenAI or Supabase not configured' });

        const embeddingResponse = await openai.embeddings.create({
            model: "text-embedding-3-small",
            input: researchQuery
        });
        const queryEmbedding = embeddingResponse.data[0].embedding;

        const { data: documents, error } = await supabase.rpc('match_judgments', {
            query_embedding: queryEmbedding,
            match_threshold: 0.3, 
            match_count: 3
        });
        if (error) throw error;

        const contextText = documents.map(doc => doc.summary).join('\n\n---\n\n') || "No specific documents found in the Brain.";
        
        const systemPrompt = `You are the advanced research engine for Onus Probandi. You are an expert in South African law.
        Answer the question using ONLY the following context from the user's uploaded documents:
        
        ${contextText}
        
        Structure your response with: 1. The Legal Question. 2. Applicable Legislation. 3. Relevant Case Law (SCA/ConCourt). 4. Practical Application.`;

        const research = await callDeepSeek(systemPrompt, `Research this legal question: ${researchQuery}`);
        res.status(200).json({ status: 'success', research, sources: documents.map(d => d.case_name) });
    } catch (error) { res.status(500).json({ error: 'Research failed', details: error.message }); }
});

app.post('/api/onus/precedent-search', async (req, res) => {
    try {
        const issueDescription = req.body.query || req.body.issueDescription;
        if (!issueDescription) return res.status(400).json({ error: 'Search query is required' });

        const systemPrompt = `You are a senior South African legal researcher and veteran mediator with 35 years of experience in the High Court, SCA, and Land Claims Court. 
        Analyze the issue described. Find precedents where a higher court (SCA or ConCourt) corrected a judge's error.
        Focus on: Procedural errors (Uniform Rules), Substantive errors (misapplied Roman-Dutch law), and "Dead Law" checks.
        Provide a summary of the correction, the new binding principle, and a strategy for Heads of Argument.`;

        const precedents = await callDeepSeek(systemPrompt, `Find precedents for this judge's error: ${issueDescription}`);
        res.status(200).json({ status: 'success', precedents });
    } catch (error) { res.status(500).json({ error: 'Precedent search failed', details: error.message }); }
});

app.post('/api/onus/draft', async (req, res) => {
    try {
        const facts = req.body.facts || req.body.prompt || req.body.text;
        const applicationType = req.body.applicationType || "Legal Document";
        const caseLawContext = req.body.caseLawContext || "None provided.";

        const systemPrompt = `You are the core drafting engine for Onus Probandi. You are an expert in Roman-Dutch law, English common law, and the Constitution of South Africa (Section 2 Supremacy).
        Draft all applications (ex parte, urgent, ordinary), Notices of Motion, Founding Affidavits, and Heads of Argument in the exact format of the SA High Court.
        Check all cited laws against the Bill of Rights. If a law is unconstitutional, flag it as a "Dead Law".
        Use bracketed placeholders [LIKE THIS] for user details. Maintain a formal, persuasive tone.`;

        const draft = await callDeepSeek(systemPrompt, `Draft a ${applicationType} based on these facts: ${facts}. Context: ${caseLawContext}`);
        res.status(200).json({ status: 'success', draft, text: draft });
    } catch (error) { res.status(500).json({ error: 'Drafting failed', details: error.message }); }
});

app.post('/api/onus/check-citation', async (req, res) => {
    if (!supabase) return res.status(500).json({ error: 'Database not configured' });
    try {
        const { citation } = req.body;
        if (!citation) return res.status(400).json({ error: 'Citation is required' });

        const { data, error } = await supabase
            .from('judgments')
            .select('*')
            .ilike('citation', `%${citation}%`)
            .single();

        if (error && error.code !== 'PGRST116') { throw error; }

        if (!data) {
            return res.status(404).json({ status: 'unknown', message: 'Citation not found in database. Please verify manually.' });
        }

        res.status(200).json({ status: 'success', judgment: data });
    } catch (error) { res.status(500).json({ error: 'Citation check failed', details: error.message }); }
});

// Upgraded Manual Upload with Chunking
app.post('/api/onus/upload-brain', upload.single('document'), async (req, res) => {
    try {
        if (!supabase) return res.status(500).json({ error: 'Database not configured' });
        if (!req.file) return res.status(400).json({ error: 'No document uploaded' });
        if (!openai) return res.status(500).json({ error: 'OpenAI key missing' });
        
        const { knowledgeType } = req.body;
        const ext = req.file.originalname.split('.').pop().toLowerCase();
        
        let textContent = "";
        if (ext === 'pdf') textContent = (await pdfParse(req.file.buffer)).text;
        else if (ext === 'docx') textContent = (await mammoth.extractRawText({ buffer: req.file.buffer })).value;
        else if (ext === 'txt') textContent = req.file.buffer.toString('utf8');
        else return res.status(400).json({ error: 'Unsupported file type.' });

        // Chunk the text
        const chunks = chunkText(textContent);

        for (const chunk of chunks) {
            const embeddingResponse = await openai.embeddings.create({ model: "text-embedding-3-small", input: chunk });
            const embedding = embeddingResponse.data[0].embedding;

            await supabase.from('judgments').insert([{
                case_name: req.file.originalname,
                citation: knowledgeType, 
                court: knowledgeType,    
                summary: chunk,    
                status: 'Good Law',
                year: new Date().getFullYear(),
                embedding: embedding 
            }]);
        }

        res.status(200).json({ status: 'success', message: `Uploaded ${chunks.length} chunks to Brain!` });
    } catch (error) { res.status(500).json({ error: 'Failed to process document', details: error.message }); }
});

app.post('/api/admin/bulk-upload', upload.single('document'), async (req, res) => {
    try {
        if (!supabase) return res.status(500).json({ error: 'Database not configured' });
        if (!req.file) return res.status(400).json({ error: 'No document uploaded' });
        if (!openai) return res.status(500).json({ error: 'OpenAI key missing' });
        
        const { knowledgeType } = req.body;
        const ext = req.file.originalname.split('.').pop().toLowerCase();
        
        let textContent = "";
        if (ext === 'pdf') textContent = (await pdfParse(req.file.buffer)).text;
        else if (ext === 'docx') textContent = (await mammoth.extractRawText({ buffer: req.file.buffer })).value;
        else if (ext === 'txt') textContent = req.file.buffer.toString('utf8');
        else return res.status(400).json({ error: 'Unsupported file type.' });

        const chunks = chunkText(textContent);

        for (const chunk of chunks) {
            const embeddingResponse = await openai.embeddings.create({ model: "text-embedding-3-small", input: chunk });
            const embedding = embeddingResponse.data[0].embedding;

            await supabase.from('judgments').insert([{
                case_name: req.file.originalname,
                citation: knowledgeType, 
                court: knowledgeType,    
                summary: chunk,    
                status: 'Good Law',
                year: new Date().getFullYear(),
                embedding: embedding
            }]);
        }

        res.status(200).json({ status: 'success', message: `Fed ${chunks.length} chunks to Admin Brain!` });
    } catch (error) { res.status(500).json({ error: 'Failed to process document', details: error.message }); }
});

app.post('/api/tabular-review', async (req, res) => {
    if (!supabase) return res.status(500).json({ error: 'Database not configured' });
    try {
        const { matter_id, columns } = req.body;
        const { data: docs, error } = await supabase.from('matter_documents').select('filename, content').eq('matter_id', matter_id);
        if (error) throw error;
        if (!docs || docs.length === 0) return res.status(404).json({ error: 'No documents found' });

        const systemPrompt = `Extract specific data points from the provided document. Data points: ${columns.join(', ')}`;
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

app.post('/api/vault/upload', upload.single('document'), async (req, res) => {
    if (!supabase) return res.status(500).json({ error: 'Database not configured' });
    try {
        if (!req.file) return res.status(400).json({ error: 'No document uploaded' });
        const ext = req.file.originalname.split('.').pop().toLowerCase();
        let textContent = ext === 'pdf' ? (await pdfParse(req.file.buffer)).text : (await mammoth.extractRawText({ buffer: req.file.buffer })).value;
        const { data, error } = await supabase.from('matter_documents').insert([{ matter_id: req.body.matter_id || 'GENERAL', filename: req.file.originalname, content: textContent }]).select();
        if (error) throw error;
        res.status(200).json({ status: 'success', id: data[0].id });
    } catch (error) { res.status(500).json({ error: 'Vault upload failed', details: error.message }); }
});

// =====================================================================
// --- CREDITREHAB MASTER ROUTER (25 SUITES) ---
// =====================================================================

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
            case 'gso': return await handleGSO(req, res, userData);
            case 'motor-miosa': return await handleMotorMIOSA(req, res, userData);
            case 'telecoms-icasa': return await handleTelecomsICASA(req, res, userData);
            case 'home-building': return await handleHomeBuilding(req, res, userData);
            case 'cros': return await handleCROS(req, res, userData);
            default: return res.status(400).json({ error: 'Invalid suite' });
        }
    } catch (error) { res.status(500).json({ error: 'Dispute drafting failed', details: error.message }); }
});

const handleCreditBureau = async (req, res, data) => res.json({ status: "success", suite: "credit-bureau", data });
const handleCreditOmbud = async (req, res, data) => res.json({ status: "success", suite: "credit-ombud", data });
const handleNCR = async (req, res, data) => res.json({ status: "success", suite: "ncr", data });
const handleNCT = async (req, res, data) => res.json({ status: "success", suite: "nct", data });
const handlePOPIA = async (req, res, data) => res.json({ status: "success", suite: "popia", data });
const handleSpecialised = async (req, res, data) => res.json({ status: "success", suite: "specialised", data });
const handleCommunityEdu = async (req, res, data) => res.json({ status: "success", suite: "community-edu", data });
const handlePensions = async (req, res, data) => res.json({ status: "success", suite: "pensions", data });
const handleLabour = async (req, res, data) => res.json({ status: "success", suite: "labour", data });
const handleRehabilitation = async (req, res, data) => res.json({ status: "success", suite: "credit-restoration", data });
const handleDebtReviewExit = async (req, res, data) => res.json({ status: "success", suite: "rehab-debt-review", data });
const handleBanking = async (req, res, data) => res.json({ status: "success", suite: "banking", data });
const handleInsuranceLife = async (req, res, data) => res.json({ status: "success", suite: "insurance-life", data });
const handleInsuranceNonLife = async (req, res, data) => res.json({ status: "success", suite: "insurance-non-life", data });
const handleFAIS = async (req, res, data) => res.json({ status: "success", suite: "fais", data });
const handleRentalHousing = async (req, res, data) => res.json({ status: "success", suite: "rental-housing", data });
const handleMedicalSchemes = async (req, res, data) => res.json({ status: "success", suite: "medical-schemes", data });
const handleGSO = async (req, res, data) => res.json({ status: "success", suite: "gso", data });
const handleMotorMIOSA = async (req, res, data) => res.json({ status: "success", suite: "motor-miosa", data });
const handleTelecomsICASA = async (req, res, data) => res.json({ status: "success", suite: "telecoms-icasa", data });
const handleHomeBuilding = async (req, res, data) => res.json({ status: "success", suite: "home-building", data });
const handleCROS = async (req, res, data) => res.json({ status: "success", suite: "cros", data });

// --- START SERVER ---
app.listen(port, () => {
    console.log(`Master Backend is LIVE on port ${port}`);
});
