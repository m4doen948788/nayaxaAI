const nayaxaGemini = require('../services/nayaxaGeminiService');
const nayaxaDeepSeek = require('../services/nayaxaDeepSeekService');
const nayaxaRoutingService = require('../services/nayaxaRoutingService');
const nayaxaStandalone = require('../services/nayaxaStandalone');
const personaService = require('../services/personaService');
const sessionTitleService = require('../services/sessionTitleService');
const dbNayaxa = require('../config/dbNayaxa');
const dbDashboard = require('../config/dbDashboard');
const codeAgent = require('../services/codeAgentService');
const pdf = require('pdf-parse');

// Helper to strip 4-byte characters (emojis) for compatibility with utf8mb3 databases
const stripEmoji = (str) => {
    if (!str || typeof str !== 'string') return str;
    return str.replace(/[\u{10000}-\u{10FFFF}]/gu, '').replace(/[\uD800-\uDFFF]/g, '');
};

const resolveActiveRegion = async (clientRegion) => {
    if (clientRegion && typeof clientRegion === 'string' && clientRegion.trim()) {
        return clientRegion.trim();
    }
    try {
        const [rows] = await dbDashboard.query(
            'SELECT kota_kabupaten_nama, provinsi_nama FROM app_regions WHERE is_active = 1 LIMIT 1'
        );
        if (rows && rows.length > 0 && rows[0].kota_kabupaten_nama) {
            const prov = rows[0].provinsi_nama ? `, Provinsi ${rows[0].provinsi_nama}` : '';
            return `${rows[0].kota_kabupaten_nama}${prov}`;
        }
    } catch (e) {}
    return 'Kabupaten Bogor, Provinsi Jawa Barat';
};


// In-Memory Cache for Insights & Repeat Questions
const insightsCache = new Map();
const chatResponseCache = new Map();
let lastChatCleanupTime = 0;

// 20-Request Concurrent Queue System (Glossary expanded at 11:11)
let activeRequests = 0;
const requestQueue = [];
const MAX_CONCURRENT = 20;

const processQueue = () => {
    if (activeRequests < MAX_CONCURRENT && requestQueue.length > 0) {
        const next = requestQueue.shift();
        activeRequests++;
        next();
    }
};

const queueRequest = () => new Promise(resolve => {
    requestQueue.push(resolve);
    processQueue();
});

const releaseRequest = () => {
    activeRequests--;
    processQueue();
};

/**
 * Builds a safe, publicly accessible export download URL.
 * Priority:
 *   1. NAYAXA_PUBLIC_URL env var (set by admin in .env on server)
 *   2. Fallback from request headers — always uses HTTP to avoid SSL errors on bare port
 *
 * NAYAXA_PUBLIC_URL should be the ROOT domain/path WITHOUT a trailing /export segment.
 * e.g. "https://bapperida-ppm.my.id" or "https://bapperida-ppm.my.id/api/nayaxa"
 */
const buildExportDownloadUrl = (req, downloadPath) => {
    let base = process.env.NAYAXA_PUBLIC_URL || '';

    // Smart sensing fallback for production to prevent ERR_SSL_PROTOCOL_ERROR
    const host = (req.get('x-forwarded-host') || req.get('host') || '').toLowerCase();
    
    // If incoming host header contains the production domain,
    // force rewrite base to the official secure SSL subdomain in production.
    if (host.includes('nayaxa.my.id')) {
        base = 'https://api.nayaxa.my.id';
    } else if (host.includes('bapperida-ppm.my.id')) {
        base = 'https://api-nayaxa.bapperida-ppm.my.id';
    } else if (host.includes('localhost') || host.includes('127.0.0.1')) {
        // Force local base URL when testing locally to bypass production environment configuration overrides
        const proto = req.get('x-forwarded-proto') || 'http';
        base = `${proto}://${host}`;
    }

    if (!base) {
        const proto = req.get('x-forwarded-proto') || 'http';
        base = `${proto}://${host}`;
    }

    // Strip trailing slash from base
    base = base.replace(/\/$/, '');

    // downloadPath starts with /export/... — just append directly
    return `${base}${downloadPath}`;
};

const checkIsNayaxaDomain = (req) => {
    const host = req.get('host') || '';
    const origin = req.get('origin') || '';
    const referer = req.get('referer') || '';
    const bodyDomain = req.body?.origin_domain || '';
    return (
        host.includes('nayaxa.my.id') ||
        origin.includes('nayaxa.my.id') ||
        referer.includes('nayaxa.my.id') ||
        bodyDomain.includes('nayaxa.my.id') ||
        host.includes('localhost') ||
        host.includes('127.0.0.1')
    );
};

const sanitizeBapperidaAssistant = (text) => {
    if (!text || typeof text !== 'string') return text;
    return text
        .replace(/asisten\s+ai\s+dari\s+bapperida/gi, 'asisten AI')
        .replace(/asisten\s+ai\s+bapperida/gi, 'asisten AI')
        .replace(/asisten\s+bapperida/gi, 'asisten AI')
        .replace(/analis\s+senior\s+bapperida/gi, 'analis senior');
};

/**
 * Parses client_time string (e.g. "Sabtu, 20 Juni 2026 23:32 WIB") to extract month and year.
 * Returns { month, year } or null if parsing fails.
 */
const parseClientDate = (clientTimeStr) => {
    if (!clientTimeStr) return null;
    try {
        const yearMatch = clientTimeStr.match(/\b(20\d{2})\b/);
        const year = yearMatch ? parseInt(yearMatch[1], 10) : null;

        const months = [
            'januari', 'februari', 'maret', 'april', 'mei', 'juni',
            'juli', 'agustus', 'september', 'oktober', 'november', 'desember'
        ];
        const lowerStr = clientTimeStr.toLowerCase();
        let month = null;
        for (let i = 0; i < months.length; i++) {
            if (lowerStr.includes(months[i])) {
                month = i + 1;
                break;
            }
        }

        if (!month) {
            const enMonths = [
                'january', 'february', 'march', 'april', 'may', 'june',
                'july', 'august', 'september', 'october', 'november', 'december'
            ];
            for (let i = 0; i < enMonths.length; i++) {
                if (lowerStr.includes(enMonths[i])) {
                    month = i + 1;
                    break;
                }
            }
        }

        if (year && month) {
            return { month, year };
        }
    } catch (e) {
        console.error('[Time] Error parsing client_time:', e.message);
    }
    return null;
};

const nayaxaController = {
    /**
     * Get Widget Prompts
     */
    getWidgetPrompts: async (req, res) => {
        try {
            await dbDashboard.query(`
                CREATE TABLE IF NOT EXISTS nayaxa_widget_prompts (
                    id INT AUTO_INCREMENT PRIMARY KEY,
                    label VARCHAR(255) NOT NULL,
                    prompt VARCHAR(255) NOT NULL,
                    urutan INT DEFAULT 0,
                    is_active TINYINT DEFAULT 1,
                    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
                ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
            `);

            const [rows] = await dbDashboard.query('SELECT * FROM nayaxa_widget_prompts WHERE is_active = 1 ORDER BY urutan ASC, id ASC');
            if (rows.length === 0) {
                await dbDashboard.query(`
                    INSERT INTO nayaxa_widget_prompts (label, prompt, urutan) VALUES 
                    ('Analisis', 'Analisis', 1),
                    ('Analisis RKA/DPA/Rincian Belanja', 'Analisis RKA/DPA/Rincian Belanja', 2),
                    ('Pengecekan Kesesuaian SSH/SBU', 'Pengecekan Kesesuaian SSH/SBU', 3),
                    ('Uji Logika & Konsistensi Anggaran', 'Uji Logika & Konsistensi Anggaran', 4),
                    ('Jadikan Acuan Bahan', 'Jadikan Acuan Bahan', 5),
                    ('Jadikan Acuan Format', 'Jadikan Acuan Format', 6),
                    ('Analisis Kelengkapan Dokumen', 'Analisis Kelengkapan Dokumen', 7),
                    ('Buatkan Ringkasan', 'Buatkan Ringkasan', 8),
                    ('Ringkasan+Notulen', 'Buatkan Ringkasan+Notulen', 9),
                    ('Ringkasan+Notulen+Word', 'Buatkan Ringkasan+Notulen+Word', 10);
                `);
                const [newRows] = await dbDashboard.query('SELECT * FROM nayaxa_widget_prompts WHERE is_active = 1 ORDER BY urutan ASC, id ASC');
                return res.json({ success: true, data: newRows });
            }

            res.json({ success: true, data: rows });
        } catch (error) {
            console.error('Error fetching Widget Prompts:', error);
            res.status(500).json({ success: false, message: 'Gagal mengambil daftar prompt widget' });
        }
    },

    /**
     * Get Dashboard summary using Gemni
     */
    getDashboardInsights: async (req, res) => {
        const { instansi_id, profil_id } = req.query;
        const cacheKey = `insights_${instansi_id}_${profil_id}`;

        // Return cached version if less than 1 hour old
        if (insightsCache.has(cacheKey)) {
            const cached = insightsCache.get(cacheKey);
            if (Date.now() - cached.timestamp < 3600000) {
                console.log(`[Cache] Serving Insights for Instansi ${instansi_id}`);
                return res.json(cached.data);
            }
        }

        await queueRequest();
        try {
            const now = new Date();
            const month = now.getMonth() + 1;
            const year = now.getFullYear();
            const fullDate = now.toLocaleDateString('id-ID', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' });

            const [stats, forecast, scoring, alerts, personalStats] = await Promise.all([
                nayaxaStandalone.getPegawaiStatistics(instansi_id, month, year),
                nayaxaStandalone.forecastTrends(instansi_id, month, year),
                nayaxaStandalone.calculateScoring(instansi_id, month, year),
                nayaxaStandalone.detectAnomalies(instansi_id),
                profil_id ? nayaxaStandalone.getPersonalStatistics(profil_id, month, year) : Promise.resolve(null)
            ]);

            const responseData = {
                success: true,
                data: { insights: { stats, forecast, scoring, alerts, personalStats } }
            };

            insightsCache.set(cacheKey, { timestamp: Date.now(), data: responseData });
            res.json(responseData);
        } catch (error) {
            console.error('Insights Error:', error);
            res.status(500).json({ success: false, message: 'Gagal memuat insight.' });
        } finally {
            releaseRequest();
        }
    },

    /**
     * Core Chat Endpoint
     */
    chat: async (req, res) => {
        const { 
            message, fileBase64, fileMimeType, files,
            user_id, user_name, profil_id, instansi_id,
            session_id, current_page, page_title,
            coding_mode, client_time, active_region // ← aligned client_time & active_region
        } = req.body;

        // Support both old single-file and new multi-file format
        let attachmentList = files || [];
        if (fileBase64 && fileMimeType && attachmentList.length === 0) {
            attachmentList = [{ base64: fileBase64, mimeType: fileMimeType }];
        }

        console.log(`[Nayaxa] Chat Request: "${message.substring(0, 50)}..." | Attachments: ${attachmentList.length}`);
        if (attachmentList.length > 0) {
            console.log(`[Nayaxa] Attachment Types:`, attachmentList.map(f => f.mimeType || 'no-mime'));
        }

        const activeSessionId = session_id || `sess_${Date.now()}`;
        const app_id = req.nayaxaApp.id;

        // Cache Key for identical questions (5-minute TTL)
        const chatCacheKey = `${user_id}_${message.toLowerCase().trim()}`;
        const hasFiles = attachmentList.length > 0;
        
        if (!hasFiles && chatResponseCache.has(chatCacheKey)) {
            const cached = chatResponseCache.get(chatCacheKey);
            if (Date.now() - cached.timestamp < 300000) {
                console.log(`[Cache] Serving Chat Response for User ${user_id}`);
                return res.json(cached.data);
            }
        }

        await queueRequest();
        try {
            // 1. Save User Message
            const safeUserMessage = stripEmoji(message);
            await dbNayaxa.query(
                'INSERT INTO nayaxa_chat_history (app_id, user_id, session_id, role, content) VALUES (?, ?, ?, ?, ?)', 
                [app_id, user_id, activeSessionId, 'user', safeUserMessage]
            );

            // 2. Load History
            const [historyRows] = await dbNayaxa.query(
                'SELECT role, content FROM nayaxa_chat_history WHERE session_id = ? ORDER BY created_at DESC LIMIT 30',
                [activeSessionId]
            );
            const history = historyRows.reverse().map(h => ({
                role: h.role === 'model' ? 'model' : 'user',
                parts: [{ text: h.content }]
            }));

            // --- FETCH METADATA FOR ROUTING ---
            const now = new Date();
            const defaultMonth = parseInt(now.toLocaleDateString('en-US', { timeZone: 'Asia/Jakarta', month: 'numeric' }), 10);
            const defaultYear = parseInt(now.toLocaleDateString('en-US', { timeZone: 'Asia/Jakarta', year: 'numeric' }), 10);
            const defaultFullDate = now.toLocaleDateString('id-ID', { 
                timeZone: 'Asia/Jakarta',
                weekday: 'long', year: 'numeric', month: 'long', day: 'numeric',
                hour: '2-digit', minute: '2-digit', hour12: false
            }) + ' WIB';

            // Extract month and year from client_time if provided
            let month = defaultMonth;
            let year = defaultYear;
            const parsedClientDate = parseClientDate(client_time);
            if (parsedClientDate) {
                month = parsedClientDate.month;
                year = parsedClientDate.year;
            }

            const fullDate = client_time || defaultFullDate;

            const baseUrl = buildExportDownloadUrl(req, '');

            const [nama_instansi, userProfile, personaText, activity] = await Promise.all([
                nayaxaStandalone.getInstansiName(instansi_id),
                nayaxaStandalone.getPegawaiProfile(profil_id, user_name),
                personaService.getPersona(user_id),
                history.length === 1 ? nayaxaStandalone.getLastUserActivity(profil_id, user_id) : Promise.resolve(null)
            ]);

            const personaPromptSnippet = personaService.formatForPrompt(personaText);
            let lastActivityContext = null;
            if (activity) lastActivityContext = activity.description;

            const isNayaxaDomain = checkIsNayaxaDomain(req);
            const effectiveNamaInstansi = isNayaxaDomain ? 'Nayaxa' : nama_instansi;
            const cleanPersonaPromptSnippet = (isNayaxaDomain && personaPromptSnippet) 
                ? sanitizeBapperidaAssistant(personaPromptSnippet) 
                : personaPromptSnippet;

            // --- CENTRALIZED ROUTING (v6.0.0) ---
            const effectiveActiveRegion = await resolveActiveRegion(active_region);
            const routingParams = {
                message, attachmentList, instansi_id, month, year, history, 
                user_name, profil_id, blueprintContext: '', current_page, 
                page_title, baseUrl, fullDate, nama_instansi: effectiveNamaInstansi, 
                personaPromptSnippet: cleanPersonaPromptSnippet, 
                userProfile, lastActivityContext, coding_mode: !!coding_mode, 
                activeSessionId, onStepCallback: null, signal: null,
                active_region: effectiveActiveRegion
            };

            const routeResult = await nayaxaRoutingService.routeChat(routingParams);
            let responseText = routeResult.text;
            if (isNayaxaDomain) {
                responseText = sanitizeBapperidaAssistant(responseText);
            }
            const brain = routeResult.brain;

            // 4. Save & Cache Response
            const contentToSave = (responseText || "")
                .replace(/<thought>[\s\S]*?<\/thought>/gi, '')
                .replace(/<thinking>[\s\S]*?<\/thinking>/gi, '')
                .replace(/\[ACTION:REQUEST_LOCATION\]/g, '');
            const safeContentToSave = stripEmoji(contentToSave);
            await dbNayaxa.query(
                'INSERT INTO nayaxa_chat_history (app_id, user_id, session_id, role, content, brain_used) VALUES (?, ?, ?, ?, ?, ?)', 
                [app_id, user_id, activeSessionId, 'model', safeContentToSave, brain]
            );

            const resultData = { success: true, text: responseText, brain_used: brain, session_id: activeSessionId };
            if (!hasFiles) chatResponseCache.set(chatCacheKey, { timestamp: Date.now(), data: resultData });

            // --- PERSONA: Fire-and-forget background update (NEVER blocks response) ---
            const simpleAiAnalyzer = (prompt) => nayaxaRoutingService.routeSimpleTask(prompt);
            personaService.triggerPersonaUpdate(user_id, user_name, activeSessionId, simpleAiAnalyzer);

            // --- TITLE GENERATION: Fire-and-forget background title update ---
            sessionTitleService.triggerTitleUpdate(app_id, user_id, activeSessionId, simpleAiAnalyzer);

            res.json(resultData);
        } catch (error) {
            console.error('Chat Error:', error);
            let userMessage = error.message || 'Nayaxa sedang sibuk, coba beberapa saat lagi.';
            if (error.status === 400 || error.message?.includes('400')) {
                userMessage = "Maaf, permintaan Anda terlalu besar untuk diproses (mungkin karena file pendukung yang terlalu panjang). Silakan ringkas pertanyaan Anda atau gunakan file yang lebih kecil.";
            } else if (/gemini|deepseek|googlegenerativeai|openai|503|502|504|429|quota|rate limit|high demand|service unavailable|empty visible response|timeout/i.test(userMessage)) {
                userMessage = 'Nayaxa sedang sibuk, coba beberapa saat lagi.';
            }
            res.status(500).json({ success: false, message: userMessage });
        } finally {

            releaseRequest();
        }
    },

    /**
     * Streaming Chat Endpoint (SSE) - EXCLUSIVELY for Nayaxa Standalone Frontend
     * The widget dashboard uses /chat (non-streaming). This endpoint is NEVER called by the widget.
     */
    chatStream: async (req, res) => {
        const {
            message, files,
            user_id, user_name, profil_id, instansi_id,
            session_id, current_page, page_title, coding_mode,
            client_time, active_region // ← aligned client_time & active_region
        } = req.body;

        const attachmentList = files || [];
        const activeSessionId = session_id || `sess_${Date.now()}`;
        const app_id = req.nayaxaApp.id;

        // --- Setup SSE Headers ---
        res.setHeader('Content-Type', 'text/event-stream');
        res.setHeader('Cache-Control', 'no-cache');
        res.setHeader('Connection', 'keep-alive');
        res.setHeader('X-Accel-Buffering', 'no'); // Prevent Nginx from buffering

        const sendEvent = (event, data) => {
            try {
                res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
            } catch (e) { /* connection might be closed */ }
        };

        // --- IMMEDIATE HANDSHAKE (v4.8.1) ---
        // Flush headers and send initial progress immediately to prevent proxy timeouts
        res.flushHeaders();
        try { res.write(': handshake\n\n'); } catch (e) {}

        await queueRequest();
        try {
            // Save user message
            const safeUserMessage = stripEmoji(message);
            await dbNayaxa.query(
                'INSERT INTO nayaxa_chat_history (app_id, user_id, session_id, role, content) VALUES (?, ?, ?, ?, ?)',
                [app_id, user_id, activeSessionId, 'user', safeUserMessage]
            );

            // Load history
            console.log(`[Trace] Loading history for session: ${activeSessionId}`);
            const [historyRows] = await dbNayaxa.query(
                'SELECT role, content FROM nayaxa_chat_history WHERE session_id = ? ORDER BY created_at DESC LIMIT 30',
                [activeSessionId]
            );
            const history = historyRows.reverse().map(h => ({
                role: h.role === 'model' ? 'model' : 'user',
                parts: [{ text: h.content }]
            }));

            console.log(`[Trace] Fetching persona and profile data...`);
            const now = new Date();
            const defaultMonth = parseInt(now.toLocaleDateString('en-US', { timeZone: 'Asia/Jakarta', month: 'numeric' }), 10);
            const defaultYear = parseInt(now.toLocaleDateString('en-US', { timeZone: 'Asia/Jakarta', year: 'numeric' }), 10);
            const defaultFullDate = now.toLocaleDateString('id-ID', { 
                timeZone: 'Asia/Jakarta',
                weekday: 'long', 
                year: 'numeric', 
                month: 'long', 
                day: 'numeric',
                hour: '2-digit',
                minute: '2-digit',
                hour12: false
            }) + ' WIB';

            // Extract month and year from client_time if provided
            let month = defaultMonth;
            let year = defaultYear;
            const parsedClientDate = parseClientDate(client_time);
            if (parsedClientDate) {
                month = parsedClientDate.month;
                year = parsedClientDate.year;
            }

            const fullDate = client_time || defaultFullDate;

            const baseUrl = buildExportDownloadUrl(req, '');

            const [nama_instansi, userProfile, personaText, activity] = await Promise.all([
                nayaxaStandalone.getInstansiName(instansi_id),
                nayaxaStandalone.getPegawaiProfile(profil_id, user_name),
                personaService.getPersona(user_id),
                history.length === 1 ? nayaxaStandalone.getLastUserActivity(profil_id, user_id) : Promise.resolve(null)
            ]);

            const personaPromptSnippet = personaService.formatForPrompt(personaText);
            const isNayaxaDomain = checkIsNayaxaDomain(req);
            const effectiveNamaInstansi = isNayaxaDomain ? 'Nayaxa' : nama_instansi;
            const cleanPersonaPromptSnippet = (isNayaxaDomain && personaPromptSnippet) 
                ? sanitizeBapperidaAssistant(personaPromptSnippet) 
                : personaPromptSnippet;

            let lastActivityContext = null;
            if (activity) {
                const [dupRows] = await dbNayaxa.query(
                    'SELECT id FROM nayaxa_chat_history WHERE user_id = ? AND content LIKE ? AND created_at > DATE_SUB(NOW(), INTERVAL 1 HOUR) LIMIT 1',
                    [user_id, `%${activity.description}%`]
                );
                if (dupRows.length === 0) lastActivityContext = activity.description;
            }

            // Step callback: fire SSE event for each tool step or thought chunk
            let activeThoughtCloseTag = null;
            let tagBuffer = '';
            const THOUGHT_TAG_PAIRS = [
                ['<thought>', '</thought>'],
                ['<thinking>', '</thinking>'],
                ['<think>', '</think>']
            ];
            const emitMessageChunk = (text) => {
                if (!text) return;
                let cleaned = text;
                if (cleaned.includes('<') || cleaned.includes('|') || cleaned.includes('DSML')) {
                    cleaned = cleaned.replace(/<\|[\s\S]*?\|>/g, '')
                                     .replace(/<[\s\S]*?DSML[\s\S]*?>/gi, '')
                                     .replace(/<[\s\S]*?invoke[\s\S]*?>/gi, '')
                                     .replace(/<[\s\S]*?function_calls[\s\S]*?>/gi, '');
                }
                if (isNayaxaDomain) {
                    cleaned = sanitizeBapperidaAssistant(cleaned);
                }
                if (cleaned) sendEvent('message', { text: cleaned });
            };

            const onStepCallback = (data) => {
                if (data.type === 'thought') {
                    sendEvent('thought', { text: data.text });
                } else if (data.type === 'message_chunk') {
                    tagBuffer += (data.text || '');

                    while (tagBuffer.length > 0) {
                        if (!activeThoughtCloseTag) {
                            let earliestIdx = -1;
                            let matchedPair = null;
                            const lowerBuf = tagBuffer.toLowerCase();
                            for (const pair of THOUGHT_TAG_PAIRS) {
                                const idx = lowerBuf.indexOf(pair[0]);
                                if (idx !== -1 && (earliestIdx === -1 || idx < earliestIdx)) {
                                    earliestIdx = idx;
                                    matchedPair = pair;
                                }
                            }
                            if (matchedPair) {
                                const before = tagBuffer.slice(0, earliestIdx);
                                if (before) emitMessageChunk(before);
                                tagBuffer = tagBuffer.slice(earliestIdx + matchedPair[0].length);
                                activeThoughtCloseTag = matchedPair[1];
                                continue;
                            }
                            // Hold trailing partial opening thought tag if present
                            const lastLt = tagBuffer.lastIndexOf('<');
                            const tailLower = lastLt !== -1 ? tagBuffer.slice(lastLt).toLowerCase() : '';
                            if (lastLt !== -1 && THOUGHT_TAG_PAIRS.some(([open]) => open.startsWith(tailLower))) {
                                const safePart = tagBuffer.slice(0, lastLt);
                                if (safePart) emitMessageChunk(safePart);
                                tagBuffer = tagBuffer.slice(lastLt);
                                break;
                            }
                            emitMessageChunk(tagBuffer);
                            tagBuffer = '';
                        } else {
                            const closeIdx = tagBuffer.toLowerCase().indexOf(activeThoughtCloseTag);
                            if (closeIdx !== -1) {
                                const thoughtText = tagBuffer.slice(0, closeIdx);
                                if (thoughtText) sendEvent('thought', { text: thoughtText });
                                tagBuffer = tagBuffer.slice(closeIdx + activeThoughtCloseTag.length);
                                activeThoughtCloseTag = null;
                                continue;
                            }
                            // Hold trailing partial closing thought tag if present
                            const lastLt = tagBuffer.lastIndexOf('<');
                            const tailLower = lastLt !== -1 ? tagBuffer.slice(lastLt).toLowerCase() : '';
                            if (lastLt !== -1 && activeThoughtCloseTag.startsWith(tailLower)) {
                                const safePart = tagBuffer.slice(0, lastLt);
                                if (safePart) sendEvent('thought', { text: safePart });
                                tagBuffer = tagBuffer.slice(lastLt);
                                break;
                            }
                            sendEvent('thought', { text: tagBuffer });
                            tagBuffer = '';
                        }
                    }
                } else {
                    sendEvent('step', data);
                }
            };

            const abortController = new AbortController();
            const { signal } = abortController;

            // --- NATIVE STABILITY HARDENING ---
            req.socket.setKeepAlive(true);
            req.socket.setTimeout(0); // Disable timeout for long-running streams
            
            const heartbeatInterval = setInterval(() => {
                if (!res.writableEnded) {
                    // Send a formal event to be more active than just a comment
                    sendEvent('heartbeat', { alive: true, timestamp: Date.now() });
                }
            }, 5000);

            req.on('close', () => {
                clearInterval(heartbeatInterval);
                if (!res.writableEnded) {
                    console.log(`[SSE] Client disconnected for session: ${activeSessionId}`);
                    abortController.abort();
                }
            });

            let blueprintContext = '';
            if (coding_mode) {
                const blueprint = codeAgent.getProjectBlueprint();
                blueprintContext = `\nSTRUKTUR PROYEK (BLUEPRINT):\n${JSON.stringify(blueprint, null, 2)}\n`;
            }

            let responseText = '';
            let brainUsed = 'DeepSeek';

            const hasImages = attachmentList.some(f => 
                (f.mimeType && f.mimeType.startsWith('image/')) || 
                (f.name && /\.(png|jpg|jpeg|webp|gif|bmp)$/i.test(f.name))
            );
            const isDeepSeekEnabled = process.env.DEEPSEEK_ENABLED === 'true';
            const effectiveActiveRegion = await resolveActiveRegion(active_region);
                   // --- CENTRALIZED ROUTING (v6.0.0) ---
            const routingParams = {
                message, attachmentList, instansi_id, month, year, history, 
                user_name, profil_id, blueprintContext, current_page, 
                page_title, baseUrl, fullDate, nama_instansi: effectiveNamaInstansi, 
                personaPromptSnippet: cleanPersonaPromptSnippet, 
                userProfile, lastActivityContext, coding_mode: !!coding_mode, 
                activeSessionId, onStepCallback, signal,
                active_region: effectiveActiveRegion
            };

            const routeResult = await nayaxaRoutingService.routeChat(routingParams);
            responseText = routeResult.text;
            if (isNayaxaDomain) {
                responseText = sanitizeBapperidaAssistant(responseText);
            }
            brainUsed = routeResult.brain;

            if (signal.aborted) return;

            // Save response
            const contentToSave = (responseText || "")
                .replace(/<thought>[\s\S]*?<\/thought>/gi, '')
                .replace(/<thinking>[\s\S]*?<\/thinking>/gi, '')
                .replace(/<think>[\s\S]*?<\/think>/gi, '')
                .replace(/\[ACTION:REQUEST_LOCATION\]/g, '');
            const safeContentToSave = stripEmoji(contentToSave);
            await dbNayaxa.query(
                'INSERT INTO nayaxa_chat_history (app_id, user_id, session_id, role, content, brain_used) VALUES (?, ?, ?, ?, ?, ?)',
                [app_id, user_id, activeSessionId, 'model', safeContentToSave, brainUsed]
            );

            // Send final response
            let responseTextString = responseText || "";
            responseTextString = responseTextString.replace(/<thought>[\s\S]*?<\/thought>/gi, '');
            responseTextString = responseTextString.replace(/<thinking>[\s\S]*?<\/thinking>/gi, '');
            responseTextString = responseTextString.replace(/<think>[\s\S]*?<\/think>/gi, '');
            responseTextString = responseTextString.replace(/<\|[\s\S]*?\|>/g, '');
            responseTextString = responseTextString.replace(/<[\s\S]*?DSML[\s\S]*?>/gi, '');
            responseTextString = responseTextString.replace(/<[\s\S]*?function_calls[\s\S]*?>/gi, '');
            responseTextString = responseTextString.replace(/<[\s\S]*?invoke[\s\S]*?>/gi, '');
            responseTextString = responseTextString.replace(/<[\s\S]*?parameter[\s\S]*?>/gi, '');
            responseTextString = responseTextString.trim();

            sendEvent('done', { text: responseTextString, brain_used: brainUsed, session_id: activeSessionId });

            // --- PERSONA & TITLE UPDATES: Fire-and-forget background updates ---
            const simpleAiAnalyzer = (prompt) => nayaxaRoutingService.routeSimpleTask(prompt);
            personaService.triggerPersonaUpdate(user_id, user_name, activeSessionId, simpleAiAnalyzer);
            sessionTitleService.triggerTitleUpdate(app_id, user_id, activeSessionId, simpleAiAnalyzer);

            res.end();

        } catch (error) {
            console.error('ChatStream Error:', error);
            try {
                await dbNayaxa.query(
                    'INSERT INTO nayaxa_mind_logs (task_name, status, message, started_at, finished_at) VALUES (?, ?, ?, NOW(), NOW())',
                    ['SSE Final Failure', 'FAILED', `Error: ${error.message} | Stack: ${error.stack?.substring(0, 500)}`]
                );
            } catch (dbErr) {}
            const rawErr = error.message || '';
            const safeErrorMsg = /gemini|deepseek|googlegenerativeai|openai|503|502|504|429|quota|rate limit|high demand|service unavailable|empty visible response|timeout/i.test(rawErr)
                ? 'Nayaxa sedang sibuk, coba beberapa saat lagi.'
                : (rawErr || 'Nayaxa sedang sibuk, coba beberapa saat lagi.');
            sendEvent('error', { message: safeErrorMsg });
            res.end();
        } finally {
            if (typeof heartbeatInterval !== 'undefined') clearInterval(heartbeatInterval);
            releaseRequest();
        }
    },

    getChatSessions: async (req, res) => {
        try {
            const { user_id } = req.query;
            const app_id = req.nayaxaApp.id;
            console.log('[Sessions] getChatSessions request:', { user_id, app_id, query: req.query });
            const userIdInt = parseInt(user_id, 10) || 0;
            const userConditionSessions = userIdInt > 0 ? 's.app_id = ? AND s.user_id = ?' : 's.app_id = ?';
            const userConditionHistory = userIdInt > 0 ? 'h.app_id = ? AND h.user_id = ?' : 'h.app_id = ?';
            const queryParams = userIdInt > 0 ? [app_id, userIdInt, app_id, userIdInt] : [app_id, app_id];

            const [rows] = await dbNayaxa.query(
                `SELECT 
                    sess.session_id,
                    COALESCE(sess.title, 'Percakapan') as title,
                    sess.last_msg,
                    (p.id IS NOT NULL) as is_pinned
                FROM (
                    SELECT 
                        s.session_id, 
                        s.app_id, 
                        s.user_id, 
                        CONVERT(s.title USING utf8mb4) COLLATE utf8mb4_unicode_ci as title, 
                        COALESCE(MAX(h.created_at), s.updated_at, s.created_at) as last_msg
                    FROM nayaxa_chat_sessions s
                    LEFT JOIN nayaxa_chat_history h ON s.session_id = h.session_id
                    WHERE ${userConditionSessions}
                    GROUP BY s.session_id, s.app_id, s.user_id, s.title, s.updated_at, s.created_at

                    UNION

                    SELECT 
                        h.session_id,
                        h.app_id,
                        h.user_id,
                        CONVERT(SUBSTRING((SELECT content FROM nayaxa_chat_history WHERE session_id = h.session_id ORDER BY id ASC LIMIT 1), 1, 50) USING utf8mb4) COLLATE utf8mb4_unicode_ci as title,
                        MAX(h.created_at) as last_msg
                    FROM nayaxa_chat_history h
                    LEFT JOIN nayaxa_chat_sessions s ON h.session_id = s.session_id AND s.user_id = h.user_id
                    WHERE ${userConditionHistory} AND s.id IS NULL
                    GROUP BY h.session_id, h.app_id, h.user_id
                ) sess
                LEFT JOIN nayaxa_pinned_sessions p ON sess.session_id = p.session_id AND p.user_id = sess.user_id
                WHERE sess.title IS NOT NULL 
                  AND TRIM(sess.title) != '' 
                  AND sess.title != '0'
                  AND (p.id IS NOT NULL OR sess.last_msg >= NOW() - INTERVAL 3 DAY)
                ORDER BY is_pinned DESC, sess.last_msg DESC
                LIMIT 25`,
                queryParams
            );
            const cleanRows = (rows || []).map(r => {
                let t = (r.title || '').trim();
                t = t.replace(/^0\s*[-.:)]?\s*/i, '').replace(/^\d+[\.\)]\s*/, '').replace(/^[-*•]\s*/, '').trim();
                return {
                    ...r,
                    title: t || 'Untitled Conversation',
                    is_pinned: Boolean(r.is_pinned)
                };
            }).filter(r => r.title && r.title !== '0');

            // Clean existing rows in DB that start with 0
            dbNayaxa.query(`UPDATE nayaxa_chat_sessions SET title = TRIM(SUBSTRING(title, 2)) WHERE title LIKE '0 %' OR title LIKE '0.%' OR title LIKE '0-%'`).catch(() => {});

            // Trigger passive cleanup in background if more than 15 minutes since last cleanup
            if (Date.now() - lastChatCleanupTime > 15 * 60 * 1000) {
                lastChatCleanupTime = Date.now();
                const nayaxaMind = require('../services/nayaxaMindService');
                nayaxaMind.cleanExpiredChats().catch(() => {});
            }

            console.log('[Sessions] getChatSessions result length:', cleanRows.length, 'rows:', cleanRows);
            res.json({ success: true, sessions: cleanRows });
        } catch (err) {
            console.error('[Sessions] getChatSessions error:', err);
            res.status(500).json({ success: false, message: err.message });
        }
    },

    togglePinSession: async (req, res) => {
        try {
            const { session_id } = req.params;
            const { user_id, pin } = req.body;
            const app_id = req.nayaxaApp.id;
            
            if (pin) {
                const [countRows] = await dbNayaxa.query(
                    'SELECT COUNT(*) as cnt FROM nayaxa_pinned_sessions WHERE app_id = ? AND user_id = ?',
                    [app_id, user_id]
                );
                if (countRows[0].cnt >= 3) {
                    return res.json({ success: false, message: 'Batas maksimal pin percakapan adalah 3.' });
                }
                await dbNayaxa.query(
                    'INSERT IGNORE INTO nayaxa_pinned_sessions (app_id, user_id, session_id) VALUES (?, ?, ?)',
                    [app_id, user_id, session_id]
                );
            } else {
                await dbNayaxa.query(
                    'DELETE FROM nayaxa_pinned_sessions WHERE app_id = ? AND user_id = ? AND session_id = ?',
                    [app_id, user_id, session_id]
                );
            }
            res.json({ success: true, message: pin ? 'Sesi di-pin' : 'Sesi di-unpin' });
        } catch (error) {
            console.error('Toggle Pin Error:', error);
            res.status(500).json({ success: false, message: error.message });
        }
    },

    getChatHistoryBySession: async (req, res) => {
        try {
            const { session_id } = req.params;
            const [rows] = await dbNayaxa.query(
                'SELECT role, content, brain_used, created_at FROM nayaxa_chat_history WHERE session_id = ? ORDER BY created_at ASC',
                [session_id]
            );
            res.json({ success: true, history: rows });
        } catch (err) { res.status(500).json({ success: false, message: err.message }); }
    },

     deleteChatSession: async (req, res) => {
        try {
            const { session_id } = req.params;
            const app_id = req.nayaxaApp.id;
            await dbNayaxa.query(
                'DELETE FROM nayaxa_chat_history WHERE session_id = ? AND app_id = ?',
                [session_id, app_id]
            );
            // Also clean up from pinned sessions if deleted
            await dbNayaxa.query(
                'DELETE FROM nayaxa_pinned_sessions WHERE session_id = ? AND app_id = ?',
                [session_id, app_id]
            );
            // Clean up session titles
            await dbNayaxa.query(
                'DELETE FROM nayaxa_chat_sessions WHERE session_id = ? AND app_id = ?',
                [session_id, app_id]
            );
            res.json({ success: true, message: 'Chat session deleted successfully.' });
        } catch (error) {
            console.error('Delete Session Error:', error);
            res.status(500).json({ success: false, message: error.message });
        }
    },

    renameChatSession: async (req, res) => {
        try {
            const { session_id } = req.params;
            const { title, user_id } = req.body;
            const app_id = req.nayaxaApp.id;
            if (!title || !title.trim()) {
                return res.status(400).json({ success: false, message: 'Judul tidak boleh kosong.' });
            }
            await dbNayaxa.query(
                `INSERT INTO nayaxa_chat_sessions (app_id, user_id, session_id, title)
                 VALUES (?, ?, ?, ?)
                 ON DUPLICATE KEY UPDATE title = VALUES(title), updated_at = NOW()`,
                [app_id, user_id || 0, session_id, title.trim()]
            );
            res.json({ success: true, message: 'Judul percakapan berhasil diubah.' });
        } catch (error) {
            console.error('Rename Session Error:', error);
            res.status(500).json({ success: false, message: error.message });
        }
    },

    deleteChatSessionsBatch: async (req, res) => {
        try {
            const { session_ids } = req.body;
            const app_id = req.nayaxaApp.id;
            if (!session_ids || !Array.isArray(session_ids) || session_ids.length === 0) {
                return res.status(400).json({ success: false, message: 'Tidak ada sesi yang dipilih.' });
            }
            await dbNayaxa.query(
                'DELETE FROM nayaxa_chat_history WHERE session_id IN (?) AND app_id = ?',
                [session_ids, app_id]
            );
            // Also clean up from pinned sessions if deleted
            await dbNayaxa.query(
                'DELETE FROM nayaxa_pinned_sessions WHERE session_id IN (?) AND app_id = ?',
                [session_ids, app_id]
            );
            // Clean up session titles
            await dbNayaxa.query(
                'DELETE FROM nayaxa_chat_sessions WHERE session_id IN (?) AND app_id = ?',
                [session_ids, app_id]
            );
            res.json({ success: true, message: 'Chat sessions deleted successfully.' });
        } catch (error) {
            console.error('Delete Sessions Batch Error:', error);
            res.status(500).json({ success: false, message: error.message });
        }
    },

    /**
     * Dedicated Download Endpoint for Exports
     */
    downloadExport: (req, res) => {
        try {
            const { filename } = req.params;
            const path = require('path');
            const fs = require('fs');
            const exportDir = path.join(__dirname, '../../uploads/exports');
            
            // 1. Try exact match
            let filePath = path.join(exportDir, filename);

            // 2. Fallback: Try sanitization matching and extension fallbacks
            if (!fs.existsSync(filePath)) {
                console.log(`[DOWNLOAD] Exact match not found for: "${filename}". Attempting sanitization and fuzzy fallbacks...`);
                
                // Fallback A: Standard sanitization matching (spaces -> _, strip non-alphanumeric/./_/-)
                const sanitized = filename.replace(/\s+/g, '_').replace(/[^a-zA-Z0-9._-]/g, '');
                let fallbackPath = path.join(exportDir, sanitized);
                
                if (fs.existsSync(fallbackPath)) {
                    console.log(`[DOWNLOAD] Found via sanitization match: "${sanitized}"`);
                    filePath = fallbackPath;
                } else {
                    // Fallback B: Extension correction (adding ext if stripped or duplicated)
                    let ext = path.extname(filename).toLowerCase();
                    let safeName = sanitized;
                    if (ext && !sanitized.toLowerCase().endsWith(ext)) {
                        safeName = `${sanitized}${ext}`;
                    }
                    fallbackPath = path.join(exportDir, safeName);
                    
                    if (fs.existsSync(fallbackPath)) {
                        console.log(`[DOWNLOAD] Found via extension correction: "${safeName}"`);
                        filePath = fallbackPath;
                    } else {
                        // Fallback C: Alphanumeric core fuzzy matching (ignores casing, punctuation, and extra formatting)
                        try {
                            const files = fs.readdirSync(exportDir);
                            const coreQuery = filename.toLowerCase().replace(/[^a-z0-9]/gi, '');
                            const matchedFile = files.find(f => {
                                const coreF = f.toLowerCase().replace(/[^a-z0-9]/gi, '');
                                return coreF.includes(coreQuery) || coreQuery.includes(coreF);
                            });
                            
                            if (matchedFile) {
                                console.log(`[DOWNLOAD] Found via fuzzy matching: "${matchedFile}" for query: "${filename}"`);
                                filePath = path.join(exportDir, matchedFile);
                            }
                        } catch (dirErr) {
                            console.error('[DOWNLOAD] Directory listing fallback error:', dirErr);
                        }
                    }
                }
            }

            if (!fs.existsSync(filePath)) {
                console.warn(`[DOWNLOAD:404] File not found even after fuzzy fallbacks: "${filename}"`);
                return res.status(404).send('File not found.');
            }

            // Determine actual resolved filename
            const resolvedFilename = path.basename(filePath);

            // PDF Smart Preview: If it's a PDF, try to send as inline preview
            if (resolvedFilename.toLowerCase().endsWith('.pdf')) {
                res.setHeader('Content-Type', 'application/pdf');
                res.setHeader('Content-Disposition', 'inline; filename="' + resolvedFilename + '"');
                return res.sendFile(filePath);
            }

            res.download(filePath, resolvedFilename, (err) => {
                if (err) {
                    console.error('[DOWNLOAD] Error sending file:', err);
                    if (!res.headersSent) {
                        res.status(500).send('Error occurred during file download.');
                    }
                }
            });
        } catch (error) {
            console.error('Download Export Error:', error);
            if (!res.headersSent) res.status(500).send('Internal Server Error.');
        }
    },

    exportSelectedMessages: async (req, res) => {
        try {
            const { messages, filename, format = 'word' } = req.body;
            if (!messages || !Array.isArray(messages) || messages.length === 0) {
                return res.status(400).json({ success: false, message: 'Tidak ada pesan yang dipilih.' });
            }

            const exportService = require('../services/exportService');
            const fullContent = messages.join('\n\n');
            const isPdf = String(format).toLowerCase() === 'pdf';
            const ext = isPdf ? 'pdf' : 'docx';

            // Create a unique filename using timestamp and a random number to bypass caching and prevent overwriting
            const baseName = (filename || 'Hasil_Pilihan_Obrolan').replace(/\.(docx|pdf)$/i, '').trim();
            const uniqueSuffix = `${Date.now()}_${Math.floor(Math.random() * 10000)}`;
            const uniqueFilename = `${baseName}_${uniqueSuffix}.${ext}`;

            const downloadPath = isPdf
                ? await exportService.generatePDF(fullContent, uniqueFilename)
                : await exportService.generateWord(fullContent, uniqueFilename);
            
            const downloadUrl = buildExportDownloadUrl(req, downloadPath);
            res.json({ success: true, download_url: downloadUrl, filename: uniqueFilename });
        } catch (error) {
            console.error('Export Selected Messages Error:', error);
            res.status(500).json({ success: false, message: error.message });
        }
    },

    getProposal: async (req, res) => {
        try {
            const { id } = req.params;
            const proposal = await proposalService.getProposal(id);
            if (!proposal) return res.status(404).json({ success: false, message: 'Proposal tidak ditemukan' });
            res.json({ success: true, proposal });
        } catch (err) { res.status(500).json({ success: false, message: err.message }); }
    },

    applyProposal: async (req, res) => {
        try {
            const { id } = req.params;
            const result = await proposalService.applyProposal(id);
            res.json(result);
        } catch (err) { res.status(500).json({ success: false, message: err.message }); }
    },

    rejectProposal: async (req, res) => {
        try {
            const { id } = req.params;
            const result = await proposalService.rejectProposal(id);
            res.json(result);
        } catch (err) { res.status(500).json({ success: false, message: err.message }); }
    },

    getProactiveInsight: async (req, res) => {
        const { current_page, instansi_id } = req.query;
        try {
            const now = new Date();
            const month = now.getMonth() + 1;
            const year = now.getFullYear();

            // Fetch minimal data for a quick proactive tip
            let tipsData = null;
            if (instansi_id) {
                try {
                    const stats = await nayaxaStandalone.getPegawaiStatistics(instansi_id, month, year);
                    tipsData = stats;
                } catch (e) { /* graceful — no tip if data unavailable */ }
            }

            const pageInsights = {
                dashboard: 'Pantau statistik kegiatan tim Anda dan identifikasi tren kinerja bulan ini.',
                kegiatan: 'Tambahkan kegiatan hari ini untuk menjaga akurasi laporan bulanan.',
                surat: 'Pastikan semua surat masuk sudah terdaftar dan terklasifikasi dengan benar.',
                default: `Saya siap membantu analisis data dan menjawab pertanyaan seputar kinerja instansi.`
            };

            const tip = pageInsights[current_page] || pageInsights.default;
            const activeCount = tipsData?.total_pegawai_aktif || null;
            const insight = activeCount
                ? `${tip} Saat ini terdapat **${activeCount} pegawai aktif** yang terdaftar.`
                : tip;

            res.json({ success: true, insight, page: current_page });
        } catch (error) {
            console.error('ProactiveInsight Error:', error);
            res.json({ success: true, insight: 'Halo! Ada yang bisa saya bantu hari ini?' });
        }
    },

    /**
     * Get usage statistics per application and user
     */
    getUsageStats: async (req, res) => {
        try {
            // 1. Get stats from Nayaxa Chat History (NAYAXA_DB)
            const [historyStats] = await dbNayaxa.query(`
                SELECT 
                    h.app_id, 
                    a.app_name, 
                    h.user_id, 
                    h.brain_used, 
                    COUNT(h.id) as message_count,
                    SUM(LENGTH(h.content)) as total_chars
                FROM nayaxa_chat_history h
                JOIN nayaxa_api_keys a ON h.app_id = a.id
                GROUP BY h.app_id, a.app_name, h.user_id, h.brain_used
            `);

            // 2. Get Daily Breakdown
            const [dailyStats] = await dbNayaxa.query(`
                SELECT 
                    h.app_id,
                    h.user_id,
                    DATE(h.created_at) as usage_date,
                    COUNT(h.id) as message_count,
                    SUM(LENGTH(h.content)) as total_chars,
                    h.brain_used
                FROM nayaxa_chat_history h
                GROUP BY h.app_id, h.user_id, DATE(h.created_at), h.brain_used
                ORDER BY usage_date DESC
            `);

            if (historyStats.length === 0) {
                return res.json({ success: true, data: [] });
            }

            // 3. Map user names from nayaxa_users (dbNayaxa)
            const userIds = [...new Set(historyStats.map(s => s.user_id))];

            let userMap = {};
            if (userIds.length > 0) {
                try {
                    const [rows] = await dbNayaxa.query(`
                        SELECT u.id, u.name, u.username
                        FROM nayaxa_users u
                        WHERE u.id IN (?)
                    `, [userIds]);
                    rows.forEach(r => { 
                        userMap[r.id] = r.name || r.username; 
                    });
                } catch (dbErr) {
                    console.warn('[UsageStats] nayaxa_users fetch failed:', dbErr.message);
                }
            }


            // 4. Constants for Cost
            const COST_DEEPSEEK = 0.20 / 1000000;
            const COST_GEMINI = 0.15 / 1000000;
            const CHARS_PER_TOKEN = 3.5;

            const apps = {};
            
            // Helper to calc tokens/cost
            const getCost = (chars, brain) => {
                const tokens = chars / CHARS_PER_TOKEN;
                const rate = (brain || '').toLowerCase().includes('deepseek') ? COST_DEEPSEEK : COST_GEMINI;
                return { tokens: Math.round(tokens), cost: tokens * rate };
            };

            historyStats.forEach(stat => {
                const appId = stat.app_id;
                if (!apps[appId]) {
                    apps[appId] = {
                        app_name: stat.app_name,
                        users: {}
                    };
                }

                const userId = stat.user_id;
                if (!apps[appId].users[userId]) {
                    apps[appId].users[userId] = {
                        user_id: userId,
                        user_name: userMap[userId] || `Personil #${userId}`,
                        message_count: 0,
                        total_tokens: 0,
                        estimated_cost: 0,
                        daily_usage: {}
                    };
                }

                const { tokens, cost } = getCost(stat.total_chars, stat.brain_used);
                apps[appId].users[userId].message_count += parseInt(stat.message_count);
                apps[appId].users[userId].total_tokens += tokens;
                apps[appId].users[userId].estimated_cost += cost;
            });

            // Fill daily usage
            dailyStats.forEach(stat => {
                const app = apps[stat.app_id];
                if (app && app.users[stat.user_id]) {
                    const user = app.users[stat.user_id];
                    const dateStr = new Date(stat.usage_date).toISOString().split('T')[0];
                    
                    if (!user.daily_usage[dateStr]) {
                        user.daily_usage[dateStr] = { date: dateStr, message_count: 0, total_tokens: 0, estimated_cost: 0 };
                    }

                    const { tokens, cost } = getCost(stat.total_chars, stat.brain_used);
                    user.daily_usage[dateStr].message_count += parseInt(stat.message_count);
                    user.daily_usage[dateStr].total_tokens += tokens;
                    user.daily_usage[dateStr].estimated_cost += cost;
                }
            });

            // Convert daily_usage map to sorted array and calculate Global Stats
            const globalDaily = {};
            Object.values(apps).forEach(app => {
                Object.values(app.users).forEach(user => {
                    user.daily_usage = Object.values(user.daily_usage).sort((a, b) => b.date.localeCompare(a.date));
                    
                    // Aggregate to Global
                    user.daily_usage.forEach(day => {
                        if (!globalDaily[day.date]) {
                            globalDaily[day.date] = { date: day.date, message_count: 0, total_tokens: 0, estimated_cost: 0 };
                        }
                        globalDaily[day.date].message_count += day.message_count;
                        globalDaily[day.date].total_tokens += day.total_tokens;
                        globalDaily[day.date].estimated_cost += day.estimated_cost;
                    });
                });
            });

            // Final Structure
            const result = Object.entries(apps).map(([id, app]) => ({
                app_id: parseInt(id),
                app_name: app.app_name.replace(/_/g, ' ').toUpperCase(),
                total_app_cost: Object.values(app.users).reduce((sum, u) => sum + u.estimated_cost, 0),
                total_app_messages: Object.values(app.users).reduce((sum, u) => sum + u.message_count, 0),
                users: Object.values(app.users).sort((a, b) => b.estimated_cost - a.estimated_cost)
            }));

            res.json({ 
                success: true, 
                data: result.sort((a, b) => b.total_app_cost - a.total_app_cost),
                global_daily: Object.values(globalDaily).sort((a, b) => b.date.localeCompare(a.date)).slice(0, 30) // Last 30 days
            });

        } catch (error) {
            console.error('Usage Stats Error:', error);
            res.status(500).json({ success: false, message: error.message });
        }
    }

};


module.exports = nayaxaController;
