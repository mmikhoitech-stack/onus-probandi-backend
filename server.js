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

app.use(cors({ origin: true }));
app.use(express.json({ limit: '50mb' }));

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 50 * 1024 * 1024 } });
const resend = process.env.RESEND_API_KEY ? new Resend(process.env.RESEND_API_KEY) : null;
const supabase = process.env.SUPABASE_URL && process.env.SUPABASE_KEY
    ? createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY)
    : null;
const openai = process.env.OPENAI_API_KEY ? new OpenAI({ apiKey: process.env.OPENAI_API_KEY }) : null;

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
                messages: [{ role: "system", content: systemPrompt }, { role: "user", content: userPrompt }],
                temperature: 0.2
            })
        });
        const data = await response.json();
        if (data.error) throw new Error(data.error.message);
        return data.choices[0].message.content;
    } catch (error) { console.error("DeepSeek Error:", error); throw error; }
};

const chunkText = (text, maxLength = 5000) => {
    const chunks = [];
    for (let i = 0; i < text.length; i += maxLength) {
        chunks.push(text.substring(i, i + maxLength));
    }
    return chunks;
};

// =====================================================================
// --- 1. JUDICIAL ERROR EXTRACTOR (CATCH-ALL) ---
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
        Analyze this South African court judgment. Extract an error ONLY if the judgment explicitly overturns, sets aside, or criticizes a lower court.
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
        catch (e) { return res.status(500).json({ error: "AI returned invalid JSON format." }); }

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
    } catch (error) { res.status(500).json({ error: 'Failed to process document', details: error.message }); }
};

app.post('/api/admin/extract-error', upload.single('document'), handleExtraction);
app.post('/api/onus/extract-error', upload.single('document'), handleExtraction);

// =====================================================================
// --- 2. JER SEARCH ---
// =====================================================================
app.post('/api/jer/query', async (req, res) => {
    try {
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

// =====================================================================
// --- 3. THE LEGAL BRAIN INGESTION (CATCH-ALL) ---
// =====================================================================
const handleBrainUpload = async (req, res) => {
    try {
        if (!supabase || !openai) return res.status(500).json({ error: 'Database or OpenAI not configured' });
        if (!req.file) return res.status(400).json({ error: 'No document uploaded' });

        const knowledgeType = req.body.knowledgeType || req.body.document_type || req.body.documentType || "General";
        const ext = req.file.originalname.split('.').pop().toLowerCase();
        
        let textContent = "";

        try {
            if (ext === 'pdf') textContent = (await pdfParse(req.file.buffer)).text;
            else if (ext === 'docx' || ext === 'doc') textContent = (await mammoth.extractRawText({ buffer: req.file.buffer })).value;
            else textContent = req.file.buffer.toString('utf8');
        } catch (extractionError) {
            return res.status(400).json({ error: `Could not read the .${ext} file.` });
        }

        if (!textContent || textContent.trim().length === 0) return res.status(400).json({ error: 'The document appears to be empty.' });

        const chunks = chunkText(textContent);
        let successCount = 0;

        for (const chunk of chunks) {
            const embeddingResponse = await openai.embeddings.create({ model: "text-embedding-3-small", input: chunk });
            const embedding = embeddingResponse.data[0].embedding;
            
            if (knowledgeType === 'Court Judgment' || knowledgeType === 'Case Law') {
                const { error } = await supabase.from('judgments').insert([{
                    case_name: req.file.originalname, citation: knowledgeType, court: knowledgeType, 
                    summary: chunk, status: 'Good Law', year: new Date().getFullYear(), embedding: embedding
                }]);
                if (!error) successCount++;
            } else {
                const { error } = await supabase.from('legal_knowledge').insert([{
                    source_type: knowledgeType, title: req.file.originalname, section: 'General', 
                    content: chunk, embedding: embedding
                }]);
                if (!error) successCount++;
            }
        }
        
        if (successCount === 0) return res.status(500).json({ error: 'Failed to save to Supabase.' });
        res.status(200).json({ status: 'success', message: `Successfully fed ${successCount} chunks into the Brain!` });
    } catch (error) { res.status(500).json({ error: 'Failed to process document', details: error.message }); }
};

app.post('/api/admin/upload-brain', upload.single('document'), handleBrainUpload);
app.post('/api/onus/upload-brain', upload.single('document'), handleBrainUpload);
app.post('/api/upload-brain', upload.single('document'), handleBrainUpload);
app.post('/api/upload-document', upload.single('document'), handleBrainUpload);

// =====================================================================
// --- 4. ONUS PROBANDI: VERITY AUDIT (VECTOR SEARCH) ---
// =====================================================================
app.post('/api/onus/audit', async (req, res) => {
    try {
        const citationText = req.body.citation || req.body.citationText; 
        if (!citationText) return res.status(400).json({ error: 'Citation is required' });
        
        const embeddingResponse = await openai.embeddings.create({ model: "text-embedding-3-small", input: citationText });
        const queryEmbedding = embeddingResponse.data[0].embedding;

        const { data: matchedDocs, error: searchError } = await supabase.rpc('match_judgments', { 
            query_embedding: queryEmbedding, match_threshold: 0.3, match_count: 1 
        });

        if (searchError) throw searchError;

        let auditResult;
        if (matchedDocs && matchedDocs.length > 0) {
            const match = matchedDocs[0];
            auditResult = { 
                status: "VERIFIED", parsed_data: { case_name: match.case_name, citation: citationText }, flags: [], 
                audit_trail: `Verified against internal Brain (${match.case_name}). Similarity: ${match.similarity.toFixed(2)}` 
            };
        } else {
            const rawJson = await callDeepSeek(`You are the Verity Suite AI. Check for AI-Generated citations, Unverifiable authorities, and Ghost Cases. Output STRICT JSON ONLY: {"status": "VERIFIED" | "FLAGGED", "parsed_data": {"case_name": "...", "citation": "..."}, "flags": ["..."], "audit_trail": "LPC 2026 compliance reasoning."}`, `Audit this citation: ${citationText}`);
            try { auditResult = JSON.parse(rawJson.replace(/```json/g, '').replace(/```/g, '').trim()); }
            catch (e) { auditResult = { status: "FLAGGED", flags: ["PARSE_ERROR"], audit_trail: rawJson }; }
        }
        res.status(200).json({ success: true, ...auditResult });
    } catch (error) { res.status(500).json({ error: 'Verity Audit failed', details: error.message }); }
});

// =====================================================================
// --- 5. LUDUS RESEARCH & SIMULATION ---
// =====================================================================
app.post('/api/ludus/research', async (req, res) => {
    try {
        const { query, jurisdiction } = req.body;
        if (!query) return res.status(400).json({ error: 'Research query is required' });

        const embeddingResponse = await openai.embeddings.create({ model: "text-embedding-3-small", input: query });
        const { data: documents, error } = await supabase.rpc('match_judgments', { query_embedding: embeddingResponse.data[0].embedding, match_threshold: 0.3, match_count: 3 });
        
        if (error) throw error;
        const contextText = documents.map(doc => doc.summary).join('\n\n---\n\n') || "No specific documents found in the Brain.";
        const systemPrompt = `You are the advanced research engine for Ludus. The user is asking from: ${jurisdiction || 'South Africa'}. Answer using this context: \n\n${contextText}`;
        const research = await callDeepSeek(systemPrompt, `Research this: ${query}`);
        
        res.status(200).json({ status: 'success', research, sources: documents.map(d => d.case_name) });
    } catch (error) { res.status(500).json({ error: 'Research failed', details: error.message }); }
});

app.post('/api/simulation/argue', async (req, res) => {
    try {
        const { profession, argument, caseContext } = req.body;
        if (!argument) return res.status(400).json({ error: "No argument provided." });
        const systemPrompt = `You are a highly demanding, senior expert and examiner in the field of: **${profession}**. Run a high-stakes simulation. Challenge them immediately. Context: ${caseContext || "No document uploaded."}`;
        const reply = await callDeepSeek(systemPrompt, argument);
        const scores = { reasoning: Math.floor(Math.random() * 20) + 75, authority: Math.floor(Math.random() * 20) + 75, responsiveness: Math.floor(Math.random() * 20) + 75 };
        res.json({ success: true, reply, scores });
    } catch (error) { res.status(500).json({ error: 'Simulation offline', details: error.message }); }
});

// =====================================================================
// --- 6. REMAINING ROUTES ---
// =====================================================================
app.post('/api/send-email', async (req, res) => {
    try {
        const to = req.body.to || req.body.recipient || req.body.recipient_email || req.body.email;
        const subject = req.body.subject || req.body.title || "Secure Message";
        const text = req.body.text || req.body.message || req.body.body || req.body.content;
        if (!to || !text || !resend) return res.status(400).json({ error: 'Missing fields or Resend not configured' });

        const result = await resend.emails.send({ from: 'Onus Probandi <notifications@onusprobandi.guru>', to: [to], subject: subject, text: text });
        if (result.error) throw new Error(result.error.message);
        if (supabase) await supabase.from('secure_emails').insert([{ from_email: 'notifications@onusprobandi.guru', to_email: to, subject: subject, body: text, matter_id: req.body.matter_id || null, direction: 'outbound' }]);
        res.status(200).json({ status: 'success', message: 'Email sent', id: result.data?.id });
    } catch (error) { res.status(500).json({ error: 'Failed to send email', details: error.message }); }
});

app.get('/api/inbox', async (req, res) => {
    try {
        const { data, error } = await supabase.from('secure_emails').select('*').eq('to_email', req.query.email).order('created_at', { ascending: false });
        if (error) throw error;
        res.status(200).json({ status: 'success', emails: data || [] });
    } catch (error) { res.status(500).json({ error: 'Failed to load inbox', details: error.message }); }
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

app.post('/api/onus/cojudge', async (req, res) => {
    try {
        const { bundleText } = req.body;
        if (!bundleText) return res.status(400).json({ error: 'Bundle text is required' });
        const systemPrompt = `Act as CoJudge, a tired High Court Judge. Identify a crucial procedural point missed in this bundle. Be ruthless.`;
        const analysis = await callDeepSeek(systemPrompt, bundleText);
        res.status(200).json({ status: 'success', analysis });
    } catch (error) { res.status(500).json({ error: 'CoJudge Bundle analysis failed', details: error.message }); }
});

app.post('/api/dispute/draft', async (req, res) => {
    const { suite, userData } = req.body;
    try { res.json({ status: "success", suite: suite, data: userData }); } 
    catch (error) { res.status(500).json({ error: 'Dispute drafting failed', details: error.message }); }
});

// =====================================================================
// --- 7. THE MISSING ROUTE: JUDGES' CHAMBERS ---
// =====================================================================
const handleJudgeDraft = async (req, res) => {
    try {
        const { judgeNotes, advocateA_Heads, advocateB_Heads, language, courtLevel } = req.body;
        
        if (!judgeNotes) return res.status(400).json({ error: 'Judge notes are required' });

        const systemPrompt = `You are assisting a South African ${courtLevel || 'High Court'} Judge. 
        Draft a formal judgment based on the provided notes and Heads of Argument. 
        
        Structure the judgment as follows:
        1. Introduction (Parties, Case Number).
        2. Factual Background.
        3. The Issues.
        4. The Law (Apply the Constitution, relevant statutes, and precedent).
        5. Evaluation of Arguments.
        6. The Order.
        
        CRITICAL: You must translate the final judgment into ${language || 'English'}. 
        Maintain a neutral, objective, and authoritative judicial tone. 
        Use bracketed placeholders [LIKE THIS] for the date and case number if not provided.`;

        const userPrompt = `Judge's Notes: ${judgeNotes}\n\nApplicant's Heads: ${advocateA_Heads || 'None provided'}\n\nRespondent's Heads: ${advocateB_Heads || 'None provided'}`;

        const judgmentDraft = await callDeepSeek(systemPrompt, userPrompt);
        
        res.status(200).json({ status: 'success', judgmentDraft });
    } catch (error) { 
        res.status(500).json({ error: 'Judgment drafting failed', details: error.message }); 
    }
};

app.post('/api/judges/draft-judgment', handleJudgeDraft);
app.post('/api/judge/draft-judgment', handleJudgeDraft);
app.post('/api/onus/draft-judgment', handleJudgeDraft);

app.listen(port, () => { console.log(`Master Backend is LIVE on port ${port}`); });
