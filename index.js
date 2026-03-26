require('dotenv').config();
const TelegramBot = require('node-telegram-bot-api');
const axios = require('axios');
const pdf = require('pdf-parse-new');
const Tesseract = require('tesseract.js');
const mammoth = require('mammoth');
const PdfPrinter = require('pdfmake');

const fonts = {
  Helvetica: {
    normal: 'Helvetica',
    bold: 'Helvetica-Bold',
    italics: 'Helvetica-Oblique',
    bolditalics: 'Helvetica-BoldOblique'
  }
};

const token = process.env.TELEGRAM_BOT_TOKEN;
const aiKey = process.env.GROQ_API_KEY || process.env.OPENROUTER_API_KEY;

if (!token || !aiKey) {
  console.error("Missing TELEGRAM_BOT_TOKEN or GROQ_API_KEY (or OPENROUTER_API_KEY) in environment variables.");
  process.exit(1);
}

const bot = new TelegramBot(token, { polling: true });

bot.on('polling_error', (error) => {
  console.error("Telegram connection error (Is Telegram blocked in your region?):", error.message);
});

// State Management
const sessions = new Map();

bot.onText(/\/start/, (msg) => {
  const chatId = msg.chat.id;
  sessions.set(chatId, { state: 'AWAITING_JD', jdText: '' });
  bot.sendMessage(chatId, "Welcome to the ATS Resume Bot!\n\nPlease send the Job Description (text) you want to optimize for:");
});

bot.on('message', async (msg) => {
  const chatId = msg.chat.id;
  if (!msg.text && !msg.document && !msg.photo) return; 
  if (msg.text === '/start') return; 

  const session = sessions.get(chatId) || { state: 'IDLE' };

  try {
    if (session.state === 'AWAITING_JD') {
      if (!msg.text) {
        return bot.sendMessage(chatId, "Please send the Job Description as text.");
      }
      session.jdText = msg.text;
      session.state = 'AWAITING_RESUME';
      sessions.set(chatId, session);
      return bot.sendMessage(chatId, "Job Description saved!\n\nNow, upload your Resume (PDF, DOCX, Image, or Text).");
    }

    if (session.state === 'AWAITING_RESUME') {
      let resumeText = '';

      if (msg.text) {
        resumeText = msg.text;
      } else if (msg.document || msg.photo) {
        bot.sendMessage(chatId, "⏳ Downloading and processing your file... This might take a moment.");
        let fileId;
        let mimeType;

        if (msg.photo) {
          fileId = msg.photo[msg.photo.length - 1].file_id;
          mimeType = 'image/jpeg';
        } else if (msg.document) {
          fileId = msg.document.file_id;
          mimeType = msg.document.mime_type;
        }

        const fileLink = await bot.getFileLink(fileId);
        const response = await axios.get(fileLink, { responseType: 'arraybuffer' });
        const buffer = Buffer.from(response.data);

        // Extract text based on file type
        if (mimeType === 'application/pdf') {
          const pdfData = await pdf(buffer);
          resumeText = pdfData.text;
        } else if (mimeType && mimeType.startsWith('image/')) {
          const result = await Tesseract.recognize(buffer, 'eng');
          resumeText = result.data.text;
        } else if (mimeType === 'text/plain') {
          resumeText = buffer.toString('utf-8');
        } else if (mimeType === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' || (msg.document && msg.document.file_name && msg.document.file_name.endsWith('.docx'))) {
          const result = await mammoth.extractRawText({ buffer: buffer });
          resumeText = result.value;
        } else {
          return bot.sendMessage(chatId, "❌ Unsupported file type. Please upload a PDF, DOCX, Image, or Text file.");
        }
      }

      if (!resumeText || resumeText.trim().length === 0) {
        return bot.sendMessage(chatId, "❌ Could not extract any text from the provided file. Please try again.");
      }

      bot.sendMessage(chatId, "✅ File processed! Sending to AI for evaluation and optimization...");

      // Send to AI
      const aiResponseText = await evaluateResume(session.jdText, resumeText);
      
      if (!aiResponseText) {
        return bot.sendMessage(chatId, "❌ Failed to get a response from the AI. Please try again.");
      }

      const parsedData = parseAIResponse(aiResponseText);

      if (!parsedData) {
        return bot.sendMessage(chatId, "❌ AI generated an invalid response. Please try again later.");
      }

      // Format Telegram Output into two messages
      const analysisText = formatAnalysis(parsedData);
      const formattedResumeText = formatResume(parsedData);
      
      const analysisChunks = splitMessage(analysisText, 4000);
      for (const chunk of analysisChunks) {
         await bot.sendMessage(chatId, chunk);
      }

      const resumeChunks = splitMessage(formattedResumeText, 4000);
      for (const chunk of resumeChunks) {
         await bot.sendMessage(chatId, chunk);
      }

      sessions.set(chatId, { 
        state: 'IDLE', 
        lastData: parsedData,
        jdText: session.jdText,
        resumeText: resumeText
      });
      
      const options = {
        reply_markup: {
          inline_keyboard: [
            [
              { text: '📄 Classic Template', callback_data: 'pdf_classic' },
              { text: '🎨 Modern Template', callback_data: 'pdf_modern' }
            ]
          ]
        }
      };
      bot.sendMessage(chatId, "Great! I've fully optimized your resume. Click below to generate a PDF! ✨\n\n💬 You can also simply reply here to ask any questions about your resume or my feedback!", options);
    } else if (session.state === 'IDLE' && msg.text) {
      if (session.lastData && session.jdText && session.resumeText) {
        bot.sendMessage(chatId, "🤔 Thinking...");
        const answer = await askQuestion(session, msg.text);
        bot.sendMessage(chatId, answer);
      } else {
        bot.sendMessage(chatId, "Welcome to the ATS Resume Bot! Type /start to analyze your resume.");
      }
    }
  } catch (err) {
    console.error(`Error processing message for ${chatId}:`, err);
    bot.sendMessage(chatId, "❌ An error occurred while processing your request. Please try again or type /start to restart.");
    sessions.set(chatId, { state: 'IDLE' });
  }
});

async function evaluateResume(jd, resume) {
  const prompt = `You are an ATS (Applicant Tracking System) evaluator and professional resume writer.

Your task is to strictly analyze the Job Description and Resume.

### OUTPUT FORMAT RULES (VERY IMPORTANT):
* Return ONLY valid JSON
* DO NOT include any explanation text
* DO NOT include markdown
* DO NOT include backticks
* DO NOT use double quotes inside your string values (use single quotes 'like this' instead to prevent JSON syntax errors)
* If output is invalid JSON, FIX it before returning
* All fields must be present
* If something is missing, return empty array or empty string

### REQUIRED OUTPUT STRUCTURE:
{
  "score": 0,
  "breakdown": {
    "skills": 0,
    "experience": 0,
    "projects": 0,
    "format": 0
  },
  "missing_skills": [],
  "weak_areas": [],
  "improvements": [],
  "optimized_resume": {
    "name": "Full Name",
    "title": "Professional Job Title",
    "summary": "",
    "skills": [],
    "experience": [],
    "projects": []
  }
}

### SCORING LOGIC (MANDATORY):
* Skills Match -> 40%
* Experience Relevance -> 25%
* Project Relevance -> 15%
* Keyword/ATS Optimization -> 10%
* Formatting/Clarity -> 10%

Score realistically and DETERMINISTICALLY:
* Use exact keyword counting to calculate the score. Ensure the score is 100% mathematically reproducible for the exact same text.
* 90-100 -> excellent match
* 70-89 -> good
* 50-69 -> moderate
* below 50 -> weak

### ANALYSIS RULES:
* Extract required skills from JD
* Compare with resume content
* Identify gaps precisely
* DO NOT hallucinate fake experience
* DO NOT invent companies or roles
* Improvements must be actionable and specific

### RESUME GENERATION RULES (CRITICAL):
* You MUST rewrite their actual resume content! Do NOT just give abstract tips like "Expand this section". 
* Generate real, fully-written, professional bullet points for their 'experience' and 'projects' arrays.
* Seamlessly inject the missing ATS keywords into the rewritten bullet points naturally.
* Make them sound like a senior expert, using strong action verbs. Estimate realistic metrics if none exist to make it look highly professional.
* The output 'optimized_resume' JSON must contain the final, copy-paste-ready text!
* You MUST extract the candidate's Full Name from their original resume if present.
* You MUST provide a professional 'title' for the resume (e.g. 'Software Engineer - AI Systems') that reflects the job being applied for.

### MANDATORY CONTENT INCLUSIONS:
To ensure this is a "resume recruiters will love", you MUST include the following specific projects and training directly in the 'optimized_resume' JSON output:

[Training/Experience to include]:
- Full Stack Development in React and Node: Intensive full-stack training focused on scalable UI design and secure backend architecture, with multiple end-to-end projects

[Projects to include with exact bullets]:
- DocVerse (A doctor appointment management system):
  * Built a role-based healthcare platform aligned with OWASP Top-10 security standards
  * Streamlined booking with MongoDB aggregations and indexing, achieving <50ms queries and zero double bookings
  * Integrated AI health triage and analytics, improving specialist accuracy by ~40% and admin efficiency by ~60%
- EventEase Lite (An event management platform):
  * Architected a scalable MERN event platform with 9-state booking flow, UPI payments, refunds, and schema validation
  * Strengthened multi-layer RBAC security with JWT and middleware hardening, reducing authorization defects by ~30%
  * Optimized React performance using memoization, lint-safe hooks, and optimistic updates, cutting re-renders by ~35%
- AI Virtual Therapy Assistant:
  * Created an AI-assisted CBT chatbot with structured dialogue flows, improving user understanding and clarity by 25%
  * Implemented intent recovery and fallback routing, reducing conversation failures and interruptions by 30%
  * Refined short-term context memory handling, improving response relevance and reducing repeated queries by 20%

### INPUT:

JOB DESCRIPTION:
${jd}

RESUME:
${resume}`;

  const payload = {
    model: 'llama-3.3-70b-versatile',
    temperature: 0.05,
    top_p: 0.1,
    response_format: { type: "json_object" },
    messages: [{ role: 'user', content: prompt }]
  };
  const config = {
    headers: { 'Authorization': `Bearer ${aiKey}`, 'Content-Type': 'application/json' }
  };

  try {
    let response;
    try {
      response = await axios.post('https://api.groq.com/openai/v1/chat/completions', payload, config);
    } catch (err) {
      if (err.response && err.response.status === 429) {
        console.log("⏳ Rate limit hit! Waiting 4.5 seconds to retry...");
        await new Promise(resolve => setTimeout(resolve, 4500));
        response = await axios.post('https://api.groq.com/openai/v1/chat/completions', payload, config);
      } else {
        throw err;
      }
    }
    return response.data.choices[0].message.content;
  } catch (err) {
    console.error("AI API Error:", err.response ? err.response.data : err.message);
    return null;
  }
}

async function askQuestion(session, question) {
  const prompt = `You are an expert ATS resume reviewer and career coach.
The user previously provided a Job Description and a Resume. You generated an optimized resume and analysis.

Here is the Job Description:
${session.jdText}

Here is the Original Resume:
${session.resumeText}

Here was your analysis:
${JSON.stringify(session.lastData)}

The user now has a follow-up question:
"${question}"

Answer the user's question directly, clearly, and concisely. Keep the tone professional, encouraging, and helpful. Do not use markdown backticks unless writing code.`;

  try {
    const payload = {
      model: 'llama-3.3-70b-versatile',
      temperature: 0.5,
      messages: [{ role: 'user', content: prompt }]
    };
    const config = {
      headers: { 'Authorization': `Bearer ${aiKey}`, 'Content-Type': 'application/json' }
    };
    
    let response;
    try {
      response = await axios.post('https://api.groq.com/openai/v1/chat/completions', payload, config);
    } catch (err) {
      if (err.response && err.response.status === 429) {
        await new Promise(resolve => setTimeout(resolve, 4500));
        response = await axios.post('https://api.groq.com/openai/v1/chat/completions', payload, config);
      } else {
        throw err;
      }
    }
    return response.data.choices[0].message.content;
  } catch (err) {
    console.error("QnA API Error:", err.response ? err.response.data : err.message);
    return "❌ I'm sorry, I couldn't process your question due to an error. Please try again.";
  }
}

function parseAIResponse(text) {
  try {
    let cleanedText = text.replace(/```json/gi, '').replace(/```/g, '').trim();
    const firstBrace = cleanedText.indexOf('{');
    const lastBrace = cleanedText.lastIndexOf('}');
    if (firstBrace !== -1 && lastBrace !== -1) {
      cleanedText = cleanedText.substring(firstBrace, lastBrace + 1);
    }
    return JSON.parse(cleanedText);
  } catch (error) {
    console.error("Failed to parse JSON from AI string:", text);
    return null;
  }
}

function formatArrayItem(item) {
  if (typeof item === 'string') return item;
  if (Array.isArray(item)) return item.map(formatArrayItem).join(', ');
  if (typeof item === 'object' && item !== null) {
    const entries = Object.entries(item)
      .filter(([key]) => !['bullet_points', 'responsibilities', 'description'].includes(key))
      .map(([key, val]) => `${key.charAt(0).toUpperCase() + key.slice(1)}: ${val}`);
    
    const bullets = item.bullet_points || item.responsibilities || item.description || [];
    const bulletStr = Array.isArray(bullets) ? bullets.join('\n- ') : bullets;
    
    return `${entries.join(' | ')}${bulletStr ? '\n- ' + bulletStr : ''}`;
  }
  return String(item);
}

function formatPdfItem(item) {
  if (typeof item === 'string') return { text: item, margin: [0, 2, 0, 2] };
  if (typeof item === 'object' && item !== null) {
    const title = item.title || item.company || item.name || '';
    const subtitle = (item.role || item.dates || item.duration || '');
    const bullets = item.bullet_points || item.responsibilities || item.description || [];
    
    const content = [];
    if (title) content.push({ text: title, bold: true });
    if (subtitle) content.push({ text: subtitle, italics: true, fontSize: 9 });
    if (Array.isArray(bullets) && bullets.length > 0) {
      content.push({ ul: bullets, margin: [10, 2, 0, 5], fontSize: 9 });
    } else if (bullets && typeof bullets === 'string') {
      content.push({ text: bullets, margin: [10, 2, 0, 5], fontSize: 9 });
    }
    return { stack: content, margin: [0, 5, 0, 5] };
  }
  return { text: String(item) };
}

function formatAnalysis(data) {
  const breakdown = data.breakdown || {};
  const missingSkills = data.missing_skills || [];
  const weakAreas = data.weak_areas || [];
  const improvements = data.improvements || [];

  return `📊 SCORE: ${data.score || 0}/100

Breakdown:
- Skills: ${breakdown.skills || 0}
- Experience: ${breakdown.experience || 0}
- Projects: ${breakdown.projects || 0}
- Format: ${breakdown.format || 0}

❌ Missing Skills:
${missingSkills.length > 0 ? missingSkills.map(s => `- ${s}`).join('\n') : '- None'}

⚠️ Weak Areas:
${weakAreas.length > 0 ? weakAreas.map(w => `- ${w}`).join('\n') : '- None'}

✅ Improvements:
${improvements.length > 0 ? improvements.map(i => `- ${i}`).join('\n') : '- None'}`;
}

function formatResume(data) {
  const optimized = data.optimized_resume || {};

  return `📄 OPTIMIZED RESUME DATA:

Summary:
${optimized.summary || 'N/A'}

Skills:
${(optimized.skills && optimized.skills.length > 0) ? optimized.skills.map(formatArrayItem).join('\n') : 'N/A'}

Experience:
${(optimized.experience && optimized.experience.length > 0) ? optimized.experience.map(formatArrayItem).join('\n\n') : 'N/A'}

Projects:
${(optimized.projects && optimized.projects.length > 0) ? optimized.projects.map(formatArrayItem).join('\n\n') : 'N/A'}`;
}

bot.on('callback_query', async (query) => {
  const chatId = query.message.chat.id;
  const action = query.data;
  
  const session = sessions.get(chatId);
  if (!session || !session.lastData) {
    bot.answerCallbackQuery(query.id, { text: "Session expired. Please generate a new resume.", show_alert: true });
    return;
  }

  bot.answerCallbackQuery(query.id);
  bot.sendMessage(chatId, "⏳ Generating your PDF...");

  try {
    const templateName = action === 'pdf_classic' ? 'classic' : 'modern';
    const buffer = await generatePDF(session.lastData, templateName);
    
    await bot.sendDocument(chatId, buffer, { 
      caption: `Here is your beautifully optimized **${templateName === 'modern' ? 'Modern' : 'Classic'}** Resume! 🚀\n\nType /start to optimize another.`,
      parse_mode: 'Markdown'
    }, {
      filename: `Optimized_Resume_${templateName}.pdf`,
      contentType: 'application/pdf'
    });

  } catch (error) {
    console.error("PDF Generation Error:", error);
    bot.sendMessage(chatId, `❌ Failed to generate the PDF template: ${error.message}`);
  }
});

function buildClassicTemplate(data) {
  const opt = data.optimized_resume || {};
  return {
    content: [
      { text: (opt.name || "RESUME").toUpperCase(), style: 'header', alignment: 'center' },
      { text: (opt.title || "").toUpperCase(), fontSize: 10, alignment: 'center', margin: [0, -5, 0, 10], color: '#333' },
      { canvas: [{ type: 'line', x1: 0, y1: 5, x2: 515, y2: 5, lineWidth: 1 }], margin: [0, 0, 0, 20] },
      
      { text: "PROFESSIONAL SUMMARY", style: 'sectionTitle' },
      { text: opt.summary || 'N/A', margin: [0, 0, 0, 15] },
      
      { text: "CORE SKILLS", style: 'sectionTitle' },
      { columns: [
          { ul: (opt.skills || []).slice(0, Math.ceil((opt.skills || []).length / 2)) },
          { ul: (opt.skills || []).slice(Math.ceil((opt.skills || []).length / 2)) }
        ], margin: [0, 0, 0, 15] 
      },
      
      { text: "PROFESSIONAL EXPERIENCE", style: 'sectionTitle' },
      { stack: (opt.experience || []).map(formatPdfItem), margin: [0, 0, 0, 15] },
      
      { text: "PROJECTS", style: 'sectionTitle' },
      { stack: (opt.projects || []).map(formatPdfItem) }
    ],
    defaultStyle: { font: 'Helvetica', fontSize: 10, lineHeight: 1.2 },
    styles: {
      header: { fontSize: 18, bold: true, margin: [0, 0, 0, 10] },
      sectionTitle: { fontSize: 12, bold: true, margin: [0, 10, 0, 5], color: '#333' }
    }
  };
}

function buildModernTemplate(data) {
  const opt = data.optimized_resume || {};
  return {
    content: [
      { text: opt.name || "RESUME", style: 'mainTitle', alignment: 'center' },
      { text: opt.title || "Professional", alignment: 'center', italics: true, fontSize: 12, margin: [0, -5, 0, 20], color: '#444' },
      
      { text: 'Role Overview:', style: 'sectionTitle' },
      { text: opt.summary || 'N/A', margin: [0, 5, 0, 15] },
      
      { text: 'Key Skills:', style: 'sectionTitle' },
      { ul: opt.skills || ['N/A'], margin: [0, 5, 0, 15], color: '#444' },
      
      { text: 'Professional Experience:', style: 'sectionTitle' },
      { stack: (opt.experience || []).map(formatPdfItem), margin: [0, 5, 0, 15] },
      
      { text: 'Notable Projects:', style: 'sectionTitle' },
      { stack: (opt.projects || []).map(formatPdfItem) }
    ],
    defaultStyle: { font: 'Helvetica', fontSize: 10, lineHeight: 1.4 },
    styles: {
      mainTitle: { fontSize: 22, bold: true, margin: [0, 0, 0, 10] },
      sectionTitle: { fontSize: 13, bold: true, margin: [0, 10, 0, 5] }
    }
  };
}

function generatePDF(data, templateName) {
  return new Promise((resolve, reject) => {
    try {
      const printer = new PdfPrinter(fonts);
      let docDef = templateName === 'modern' ? buildModernTemplate(data) : buildClassicTemplate(data);
      
      const pdfDoc = printer.createPdfKitDocument(docDef);
      let chunks = [];
      pdfDoc.on('data', chunk => chunks.push(chunk));
      pdfDoc.on('end', () => resolve(Buffer.concat(chunks)));
      pdfDoc.on('error', err => reject(err));
      pdfDoc.end();
    } catch(e) {
      reject(e);
    }
  });
}

function splitMessage(str, size) {
  const numChunks = Math.ceil(str.length / size);
  const chunks = new Array(numChunks);
  for (let i = 0, o = 0; i < numChunks; ++i, o += size) {
    chunks[i] = str.substr(o, size);
  }
  return chunks;
}

console.log("🤖 ATS Resume Bot is starting...");
