# 🤖 AI Resume ATS Bot

A smart, Telegram-based Applicant Tracking System (ATS) bot that evaluates resumes against job descriptions, identifies missing skills based on industry standards, and generates a fully optimized PDF resume using advanced AI.

## 🚀 Overview

This fully autonomous bot receives a Job Description and a Resume (Text, PDF, Word, or Image) right inside Telegram. 

It uses the massive **Llama 3.3 70B** AI model to strictly evaluate the resume's match against the JD, provide actionable improvements, and rewrite the candidate's bullet points to seamlessly include missing ATS keywords. After the evaluation, users can instantly download the AI-optimized resume in beautifully formatted **Classic** or **Modern** PDF templates.

---

## 🛠️ Tech Stack & Architecture

### Backend Core
* **Node.js**: Chosen for its fast, asynchronous event-driven architecture. Since Telegram bots spend most of their time waiting for network requests (polling Telegram API, sending text/images to AI APIs, streaming PDFs), Node.js's non-blocking I/O keeps the bot highly responsive to multiple concurrent users without multithreading overhead.

### Artificial Intelligence
* **Groq API**: Selected for its completely unparalleled inference speed (Language Processing Unit hardware). It generates massive JSON responses in under 2 seconds.
* **Llama-3.3-70B-Versatile**: Upgraded to the flagship 70-Billion parameter open-weights model. We explicitly enforce `response_format: { type: "json_object" }` on this model because, unlike smaller 8B models that hallucinate unescaped double-quotes and break `JSON.parse` logic, the 70B model has the grammatical depth to guarantee **100% mathematically valid JSON** output syntax every time.

---

## 📦 Third-Party Libraries Deep-Dive

### 1. `node-telegram-bot-api`
* **Why**: The absolute standard wrapper for the Telegram Bot API in Node.js. It natively handles long-polling, inline button callbacks (for the PDF template selections), and file downloading without needing to orchestrate manual `axios` long-polling loops.

### 2. File Parsers
Since candidates upload resumes in drastically different formats, we implemented a multi-format abstraction layer:
* **`pdf-parse-new`**: 
  * *Why*: Reading PDFs is notoriously difficult. We originally started with `pdf-parse`, but realized it used a 2018 PDF.js engine that violently crashed on modern, highly compressed PDFs due to `bad XRef entry` structure errors. We swapped to the modern fork `pdf-parse-new`, which securely extracts plain text from modern encoded PDFs seamlessly.
* **`mammoth`**: 
  * *Why*: Designed specifically for converting `.docx` documents to raw HTML/Text. It safely ignores messy MS Word XML styling and extracts purely the semantic text we need for the ATS analyzer.
* **`tesseract.js`**: 
  * *Why*: A pure Javascript WebAssembly port of Google's Tesseract OCR engine. It allows the bot to read resumes that are uploaded as flat Screenshots (`.png`, `.jpg`), recognizing the text pixels locally without sending the image to a paid external OCR API.

### 3. `pdfmake` (Version `0.2.10`)
* **Why**: An incredibly powerful declarative PDF generator. Instead of manually drawing X/Y coordinates on a canvas, `pdfmake` lets us pass a JSON array (bolded titles, bulleted strings), and handles page-breaks entirely independently.
* **Important Note**: We intentionally hard-pinned this to the legacy `v0.2.10` version. The latest 0.3.x typescript versions of `pdfmake` include browser Virtual File System (VFS) shims that cause the background Node server to permanently deadlock (`Cannot read properties of undefined`) when trying to resolve standard fonts. Version 0.2.10 relies on the native Node.js chunk-streaming API, guaranteeing instantaneous generation with zero font-fetching crashes.

### 4. `axios` & `dotenv`
* **`axios`**: Used to orchestrate the REST payload to Groq's `/completions` endpoint, wrapped in an autonomous async retry-block that pauses the thread for 4.5 seconds if Groq's free-tier rate limits (`429 Too Many Requests`) are triggered.
* **`dotenv`**: Secures the `TELEGRAM_BOT_TOKEN` and `GROQ_API_KEY` locally out of the source code.

---

## ⚙️ How to Run

1. Clone the repository and install the hyper-specific package versions:
   ```bash
   npm install
   ```
2. Create your `.env` file:
   ```env
   TELEGRAM_BOT_TOKEN=your_telegram_bot_token_here
   GROQ_API_KEY=your_groq_api_key_here
   ```
3. Boot the ATS Engine!
   ```bash
   node index.js
   ```

*Note: If you encounter an `EFATAL: read ECONNRESET` immediately upon startup, your ISP or country is aggressively blocking `api.telegram.org`. Turn on a local computer VPN to bypass the firewall, and the bot will spring to life!*
