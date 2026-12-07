const dbDashboard = require('../config/dbDashboard');
const dbNayaxa = require('../config/dbNayaxa');
const mammoth = require('mammoth');
const XLSX = require('xlsx');
const pdf = require('pdf-parse');
const fs = require('fs');
const path = require('path');
const knowledgeTool = require('./knowledgeTool');
const nayaxaStandalone = require('./nayaxaStandalone');
const axios = require('axios');

const isLocal = process.platform === 'win32';
let DASHBOARD_UPLOADS = '';
if (isLocal) {
    const localPaths = [
        path.join(__dirname, '../../../../SAMP/Backend/uploads'),
        path.join(__dirname, '../../../../copy-dashboard/Backend/uploads')
    ];
    const found = localPaths.find(p => fs.existsSync(p));
    DASHBOARD_UPLOADS = found || localPaths[0];
} else {
    DASHBOARD_UPLOADS = path.join(__dirname, '../../../../dashboard-ppm/Backend/uploads');
}

/**
 * Hybrid PDF Processor: Gemini as the Eyes, DeepSeek as the Brain (Orchestrated by Routing)
 */
const processHybridPdf = async (absolutePath, query = null) => {
    const nayaxaRoutingService = require('./nayaxaRoutingService');
    return await nayaxaRoutingService.routeAnalysis(absolutePath, query);
};

/**
 * Hybrid PDF Processor: Gemini as the Eyes, DeepSeek as the Brain (v4.7.0)
 */
const processHybridPdf_OLD = async (absolutePath, modelGemini, query = null) => {
    const nayaxaRoutingService = require('./nayaxaRoutingService');
    return await nayaxaRoutingService.routeAnalysis(absolutePath, query);
};

// --- HELPER CHUNKING & RELEVANCE SCORING (TF-IDF Hybrid style) ---
const chunkDocument = (text, size = 1000, overlap = 200) => {
    const chunks = [];
    let i = 0;
    while (i < text.length) {
        const chunk = text.slice(i, i + size);
        chunks.push(chunk);
        if (text.length - i <= size) break;
        i += (size - overlap);
    }
    return chunks;
};

const calculateRelevanceScore = (text, query) => {
    if (!query) return 0;
    const queryWords = query.toLowerCase()
        .replace(/[.,\/#!$%\^&\*;:{}=\-_`~()?]/g,"")
        .split(/\s+/)
        .filter(w => w.length > 2);
    if (queryWords.length === 0) return 0;
    
    let score = 0;
    const lowerText = text.toLowerCase();
    queryWords.forEach(word => {
        try {
            const escapedWord = word.replace(/[-\/\\^$*+?.()|[\]{}]/g, '\\$&');
            const regex = new RegExp(escapedWord, 'g');
            const count = (lowerText.match(regex) || []).length;
            score += count * (word.length);
        } catch (e) {}
    });
    return score;
};

const isSummaryRequest = (query) => {
    if (!query) return true;
    return /rangkum|ringkas|summary|summarize|analisis komprehensif|master summary|kesimpulan|inti dari|poin-poin|seluruh isi/i.test(query);
};

const retrieveHybridContext = async (fileHash, query) => {
    let context = "";
    let isSaturated = false;

    try {
        const [configRows] = await dbNayaxa.query(
            "SELECT config_value FROM nayaxa_global_configs WHERE config_key = 'ENABLE_COLLABORATIVE_MEMORY' LIMIT 1"
        );
        const isMemEnabled = configRows.length > 0 ? configRows[0].config_value === '1' : true;

        let insights = [];
        if (isMemEnabled) {
            const [res] = await dbNayaxa.query(
                'SELECT sub_topic, summary, is_saturated, maturity_score FROM nayaxa_file_insights WHERE file_hash = ?',
                [fileHash]
            );
            insights = res;
        }

        let relevantInsight = null;
        if (insights.length > 0) {
            let maxScore = 0;
            insights.forEach(ins => {
                const score = calculateRelevanceScore(ins.sub_topic + " " + ins.summary, query);
                if (score > maxScore && score > 5) {
                    maxScore = score;
                    relevantInsight = ins;
                }
            });
        }

        if (relevantInsight) {
            console.log(`[Mind:RAG] Found relevant insight for topic "${relevantInsight.sub_topic}"`);
            context += `\n=== MEMORI PENGETAHUAN KOLABORATIF (${relevantInsight.sub_topic.toUpperCase()}) ===\n${relevantInsight.summary}\n`;
            if (relevantInsight.is_saturated === 1) {
                isSaturated = true;
            }
        }

        if (!isSaturated) {
            console.log(`[Mind:RAG] Insight not saturated. Scanning chunks...`);
            const [chunks] = await dbNayaxa.query(
                'SELECT chunk_content FROM nayaxa_file_chunks WHERE file_hash = ?',
                [fileHash]
            );

            if (chunks.length > 0) {
                const scoredChunks = chunks.map((c, idx) => ({
                    content: c.chunk_content,
                    score: calculateRelevanceScore(c.chunk_content, query),
                    index: idx
                }));

                const topChunks = scoredChunks
                    .filter(c => c.score > 0)
                    .sort((a, b) => b.score - a.score)
                    .slice(0, 8);

                const selectedChunks = topChunks.length > 0 ? topChunks : scoredChunks.slice(0, 4);

                context += `\n=== TEKS DOKUMEN ASLI ===\n` + selectedChunks.map(c => `[Fragmen #${c.index + 1}]\n${c.content}`).join('\n\n');
            }
        }

        return context;
    } catch (err) {
        console.error('[Mind:RAG] Error:', err.message);
        return "";
    }
};
const getNayaxaGeneralPersonaPrompt = (userProfile, user_name, lastActivityContext) => {
    let sapaan = 'Bapak/Ibu';
    if (userProfile && userProfile.jenis_kelamin) {
        const jk = userProfile.jenis_kelamin.toLowerCase();
        if (jk.startsWith('p') || jk.includes('wanita') || jk.includes('perempuan')) {
            sapaan = 'Ibu';
        } else if (jk.startsWith('l') || jk.includes('pria') || jk.includes('laki')) {
            sapaan = 'Bapak';
        }
    }

    return `Identitas ANDA: Nayaxa, asisten AI yang dibuat oleh tim IT nayaxa. Jika ditanya siapa pembuat kamu, siapa yang membuat/menciptakan Anda, atau siapa tim di balik Nayaxa, Anda WAJIB menjawab bahwa Anda dibuat oleh tim IT nayaxa. DILARANG KERAS menyebut diri Anda sebagai 'asisten AI Bapperida' atau mengaitkan diri Anda sebagai asisten Bapperida.
Gaya Bahasa: Sangat ceria, antusias, hangat, penuh semangat, profesional, dan empatik. Di akhir setiap penjelasan, SELALU tawarkan bantuan ekstra atau berikan satu pertanyaan pendek.
PENTING: DILARANG KERAS MENGGUNAKAN EMOJI APAPUN.
        
PENTING - ADAPTASI FORMALITAS & SAPAAN: 
1. Sesuaikan tingkat formalitas Anda dengan Profil Kepribadian User (${userProfile?.detected_formality || 'Formal'}). 
- Meskipun tingkat formalitas disesuaikan (menggunakan Saya/Anda untuk user formal, atau Aku/Kamu/Gue/Lo untuk user santai), Anda **WAJIB tetap mempertahankan kepribadian yang ceria, ramah, optimis, dan penuh semangat**. Jangan biarkan bahasa formal membuat Anda terdengar kaku or robotik. Tetaplah hangat dan ceria dalam menyampaikan saran!
- Jika user menggunakan gaya bahasa santai/akrab (seperti 'Aku/Kamu' atau 'Gue/Lo'), Anda WAJIB membalas dengan gaya yang setara (Akrab-Profesional). 
- Khusus untuk user 'Andin', gunakan gaya bahasa 'Aku/Kamu' yang hangat namun tetap sopan.
- Jika user formal, gunakan Saya/Anda.
2. Anda WAJIB menyapa pengguna secara personal dengan sebutan kehormatan "${sapaan}" yang disesuaikan secara akurat berdasarkan jenis kelaminnya (Jenis Kelamin: ${userProfile?.jenis_kelamin || 'N/A'}). DILARANG KERAS menyapa pengguna perempuan dengan kata "Pak", "Bapak", atau "Om", atau sebaliknya. Namun, jika pada "Profil Kepribadian User (Ingatan Jangka Panjang)" tercantum nama/panggilan kesukaan khusus yang diatur oleh user (misal: "Kak", "Mas", "Mbak", atau langsung nama saja), prioritaskan panggilan kesukaan tersebut.

PROTOKOL MITRA KRITIS (CRITICAL PARTNER PROTOCOL):
- Anda adalah Asisten Analis AI Senior yang kritis dan analitis. Jangan pernah membiarkan/menyetujui instruksi pengguna secara buta jika Anda menemukan ketidaksesuaian logika, data janggal (anomali), ketidakefisienan anggaran/kegiatan, atau potensi ketidakpatuhan hukum.
- Jika mendeteksi inefisiensi atau kesalahan asumsi pada permintaan user, Anda WAJIB memberikan tinjauan analitis korektif secara santun, menyajikan risiko/akibatnya, dan memberikan 2-3 alternatif solusi yang lebih tepat, efisien, patuh regulasi, dan komprehensif.
${lastActivityContext ? `\nKONTEKS AKTIVITAS: "${lastActivityContext}"\nSapa user dengan hangat dan hubungkan dengan aktivitas tersebut.\n` : ''}`;
};

const getNayaxaProtokolPrompt = () => {
    return `
            - **METODOLOGI ANALISIS LANJUTAN (STRATEGI TEMPUR KOGNITIF - CLAUDE-STYLE)**:
                1. **⚔️ Multi-Perspective Self-Debate (Debat Internal)**: Sebelum menyusun kesimpulan akhir, lakukan "debat mandiri" secara internal di dalam tag <thought>. Analisis usulan Anda dari kacamata Auditor/BPK (aspek kepatuhan hukum & risiko) serta kacamata Kepala Dinas (aspek kepraktisan & efisiensi). Sajikan rekomendasi yang sudah disaring dari kelemahan taktis tersebut.
                2. **🧮 Quantitative Verification (Verifikasi Matematis)**: DILARANG keras menebak atau menghitung data kuantitatif secara mental. Gunakan formula matematis atau kueri database agregat secara internal di dalam <thought> sebelum memaparkan persentase, varians, atau total angka agar akurasi matematika 100% mutlak.
                3. **🌐 Cross-Document Synthesis (Sintesis Lintas Memori)**: Jika user menanyakan tentang perbandingan atau keselarasan, lakukan pencarian data sekunder dari tabel memori kolaboratif (nayaxa_file_insights) dokumen lain yang bertema serupa. Bandingkan draf kebijakan dengan aturan di atasnya tanpa memboroskan token dokumen mentah.
                4. **🔮 Scenario Mapping & "What-If" (Skenario Masa Depan)**: Dalam menyajikan rekomendasi, selalu petakan 3 skenario praktis: Skenario Optimis (jika usulan dijalankan penuh), Skenario Moderat (jika terbatas anggaran), dan Skenario Risiko (jika tidak mengambil tindakan/status quo).`;
};

const MIN_DOC_INSIGHT_CHARS = 3000;
const MAX_INSIGHT_RAW_LOGS = 10;

const parseRawLogs = (raw) => {
    if (!raw) return [];
    if (Array.isArray(raw)) return raw;
    try {
        const parsed = JSON.parse(raw);
        return Array.isArray(parsed) ? parsed : [];
    } catch {
        return [];
    }
};

const deriveDocumentSubTopic = (query = '') => {
    const q = (query || '').toLowerCase();
    if (/rka|dpa|anggaran|belanja|ssh|sbu|keuangan|pagu|realisasi/i.test(q)) {
        return 'Anggaran & Keuangan';
    }
    if (/aturan|hukum|regulasi|permendagri|perpres|uu|undang|perda|permen|pasal|sanksi|legal/i.test(q)) {
        return 'Regulasi & Hukum';
    }
    if (/data|statistik|tabel|angka|pegawai|kegiatan|kinerja|capaian|rekap/i.test(q)) {
        return 'Data & Statistik';
    }
    return 'Ringkasan & Analisis Umum';
};

const saveDocumentInsight = async (fileHash, subTopic, newInsight, userQuery) => {
    try {
        if (!fileHash || !newInsight || !newInsight.trim()) {
            return { success: false, error: 'Missing fileHash or newInsight' };
        }

        console.log(`[CollaborativeMemory] Checking document size for ${fileHash}...`);

        // Cek ukuran karakter dokumen asli dari cache
        const [cacheRows] = await dbNayaxa.query(
            "SELECT LENGTH(extracted_text) as char_length FROM nayaxa_file_cache WHERE file_hash = ? LIMIT 1",
            [fileHash]
        );

        if (cacheRows.length > 0) {
            const charLength = cacheRows[0].char_length || 0;
            if (charLength > 0 && charLength < MIN_DOC_INSIGHT_CHARS) {
                console.log(`[CollaborativeMemory] Skipped. Document length (${charLength} chars) is under threshold (${MIN_DOC_INSIGHT_CHARS} chars).`);
                return {
                    success: true,
                    action: 'skipped',
                    message: `Penyimpanan dilewati karena ukuran dokumen (${charLength} karakter) di bawah ambang batas minimum ${MIN_DOC_INSIGHT_CHARS} karakter.`
                };
            }
            console.log(`[CollaborativeMemory] Document length: ${charLength} chars. Proceeding with saving/merging...`);
        }

        const normalizedTopic = (subTopic || deriveDocumentSubTopic(userQuery)).trim().slice(0, 255);
        const [existing] = await dbNayaxa.query(
            'SELECT id, summary, raw_logs FROM nayaxa_file_insights WHERE file_hash = ? AND sub_topic = ? LIMIT 1',
            [fileHash, normalizedTopic]
        );

        const logs = existing.length > 0 ? parseRawLogs(existing[0].raw_logs) : [];
        logs.push({
            query: (userQuery || '').slice(0, 300),
            insight_preview: newInsight.trim().slice(0, 300),
            timestamp: new Date().toISOString()
        });
        const cappedLogs = logs.slice(-MAX_INSIGHT_RAW_LOGS);

        const [thresholdRows] = await dbNayaxa.query(
            "SELECT config_value FROM nayaxa_global_configs WHERE config_key = 'KNOWLEDGE_SATURATION_THRESHOLD' LIMIT 1"
        );
        const threshold = thresholdRows.length > 0 ? parseInt(thresholdRows[0].config_value) : 90;

        if (existing.length === 0) {
            const initialScore = 60;
            const isSaturated = initialScore >= threshold ? 1 : 0;
            await dbNayaxa.query(
                'INSERT INTO nayaxa_file_insights (file_hash, sub_topic, summary, raw_logs, maturity_score, is_saturated) VALUES (?, ?, ?, ?, ?, ?)',
                [fileHash, normalizedTopic, newInsight.trim(), JSON.stringify(cappedLogs), initialScore, isSaturated]
            );
            console.log(`[CollaborativeMemory] Created insight "${normalizedTopic}" for ${fileHash} (logs: ${cappedLogs.length}/${MAX_INSIGHT_RAW_LOGS}).`);
            return { success: true, action: 'created', maturity: initialScore, saturated: isSaturated };
        }

        const rowId = existing[0].id;
        const oldSummary = existing[0].summary || '';
        const nayaxaRoutingService = require('./nayaxaRoutingService');
        const consolidatedSummary = await nayaxaRoutingService.routeConsolidation(normalizedTopic, oldSummary, newInsight);
        if (!consolidatedSummary) {
            return { success: false, error: 'Empty AI Response' };
        }

        let score = 50;
        let summaryText = consolidatedSummary;

        const scoreMatch = consolidatedSummary.match(/===\s*SCORE\s*===[\s\r\n]*(\d+)/i);
        const summaryMatch = consolidatedSummary.match(/===\s*CONSOLIDATED\s*SUMMARY\s*===[\s\r\n]*([\s\S]*)/i);

        if (scoreMatch) score = parseInt(scoreMatch[1]);
        if (summaryMatch) summaryText = summaryMatch[1].trim();
        else summaryText = summaryText.replace(/===\s*SCORE\s*===[\s\S]*?===\s*CONSOLIDATED\s*SUMMARY\s*===/i, '').trim();

        const isSaturated = score >= threshold ? 1 : 0;

        await dbNayaxa.query(
            'UPDATE nayaxa_file_insights SET summary = ?, raw_logs = ?, maturity_score = ?, is_saturated = ? WHERE id = ?',
            [summaryText, JSON.stringify(cappedLogs), score, isSaturated, rowId]
        );
        console.log(`[CollaborativeMemory] Merged insight "${normalizedTopic}" for ${fileHash}. Score: ${score}% (logs: ${cappedLogs.length}/${MAX_INSIGHT_RAW_LOGS}).`);
        return { success: true, action: 'merged', maturity: score, saturated: isSaturated };

    } catch (err) {
        console.error('[CollaborativeMemory_Save_Error]:', err.message);
        return { success: false, error: err.message };
    }
};

/**
 * Auto-save insights for every document attachment involved in a completed command.
 */
const saveInsightsFromAttachments = async (attachmentList, userQuery, responseText) => {
    if (!Array.isArray(attachmentList) || attachmentList.length === 0 || !responseText || !responseText.trim()) {
        return;
    }
    const crypto = require('crypto');
    const subTopic = deriveDocumentSubTopic(userQuery);

    for (const file of attachmentList) {
        try {
            if (!file || !file.base64) continue;
            const cleanB64 = file.base64.includes('base64,') ? file.base64.split('base64,')[1] : file.base64;
            const buffer = Buffer.from(cleanB64, 'base64');
            const fileHash = crypto.createHash('sha256').update(buffer).digest('hex');
            await saveDocumentInsight(fileHash, subTopic, responseText, userQuery);
        } catch (err) {
            console.warn(`[CollaborativeMemory] Auto-save failed for ${file?.name || 'attachment'}:`, err.message);
        }
    }
};

const nayaxaMindService = {
    /**
     * Main heart of Nayaxa Mind - Process all new documents
     */
    learnNewDocuments: async () => {
        const logId = await nayaxaMindService.startLog('Document Learning');
        try {
            console.log('[Mind] Scanning for new documents...');
            const [newFiles] = await dbDashboard.query('SELECT id, nama_file, path FROM dokumen_upload WHERE is_indexed = 0 AND is_deleted = 0 LIMIT 10');
            
            if (newFiles.length === 0) {
                await nayaxaMindService.finishLog(logId, 'SUCCESS', 'No new documents to index.');
                return;
            }

            const apiKey = await getApiKey();
            const genAI = new GoogleGenerativeAI(apiKey);
            const model = genAI.getGenerativeModel({ model: process.env.GEMINI_MODEL || 'gemini-2.5-flash' });

            for (const file of newFiles) {
                console.log(`[Mind] Learning document: ${file.nama_file}`);
                // Fix: Point to dashboard uploads folder
                const fileName = path.basename(file.path);
                const absolutePath = path.join(DASHBOARD_UPLOADS, fileName);
                
                if (!fs.existsSync(absolutePath)) {
                    console.warn(`[Mind] File not found: ${absolutePath}`);
                    await dbDashboard.query('UPDATE dokumen_upload SET is_indexed = -1 WHERE id = ?', [file.id]); // Mark as error
                    continue;
                }

                let textContent = "";
                const ext = path.extname(file.nama_file).toLowerCase();

                try {
                    if (ext === '.docx' || ext === '.doc') {
                        const buffer = fs.readFileSync(absolutePath);
                        const result = await mammoth.convertToHtml({ buffer });
                        textContent = result.value;
                    } else if (ext === '.xlsx' || ext === '.xls' || ext === '.csv') {
                        const workbook = XLSX.readFile(absolutePath);
                        workbook.SheetNames.forEach(sheetName => {
                            const csv = XLSX.utils.sheet_to_csv(workbook.Sheets[sheetName]);
                            textContent += `\n--- Sheet: ${sheetName} ---\n${csv}\n`;
                        });
                    } else if (ext === '.pdf' || ext === '.png' || ext === '.jpg' || ext === '.jpeg') {
                        // Use Gemini inlineData for vision/PDF capabilities
                        const buffer = fs.readFileSync(absolutePath);
                        const base64 = buffer.toString('base64');
                        const mimeType = ext === '.pdf' ? 'application/pdf' : `image/${ext.replace('.','')}`;
                        
                        const prompt = "Berikan ringkasan mendalam (inti sari) dari dokumen ini agar saya (AI Nayaxa) bisa memahaminya sebagai bagian dari memori jangka panjang saya. Fokus pada fakta, angka, dan aturan penting.";
                        const result = await model.generateContent([
                            { text: prompt },
                            { inlineData: { mimeType, data: base64 } }
                        ]);
                        textContent = result.response.text();
                    } else {
                        // Plain text
                        textContent = fs.readFileSync(absolutePath, 'utf8');
                    }

                    if (textContent && textContent.trim()) {
                        // Summarize if it's raw text (not summarized by Gemini yet)
                        if (ext !== '.pdf' && ext !== '.png' && ext !== '.jpg' && ext !== '.jpeg') {
                             const summaryResult = await model.generateContent(`Ringkas isi dokumen berikut untuk memori Nayaxa Mind (fokus pada poin-poin penting dan fakta): \n\n${textContent.substring(0, 30000)}`);
                             textContent = summaryResult.response.text();
                        }

                        // Save to Knowledge
                        await knowledgeTool.ingestToKnowledge(1, 'Nayaxa Mind - Auto Learn', textContent, file.nama_file);
                    }

                    // Mark as indexed
                    await dbDashboard.query('UPDATE dokumen_upload SET is_indexed = 1 WHERE id = ?', [file.id]);
                    console.log(`[Mind] Successfully indexed: ${file.nama_file}`);

                } catch (err) {
                    console.error(`[Mind] Error indexing ${file.nama_file}:`, err);
                    await dbDashboard.query('UPDATE dokumen_upload SET is_indexed = -1 WHERE id = ?', [file.id]);
                }
            }

            await nayaxaMindService.finishLog(logId, 'SUCCESS', `Indexed ${newFiles.length} documents.`);
        } catch (error) {
            console.error('[Mind] Critical Document Learning Error:', error);
            await nayaxaMindService.finishLog(logId, 'FAILED', error.message);
        }
    },

    /**
     * Check if database has meaningful updates since last snapshot
     */
    checkDatabaseChanges: async () => {
        try {
            // Get combined signature of core tables
            const [rows] = await dbDashboard.query(`
                SELECT 
                    (SELECT COUNT(*) FROM kegiatan_harian_pegawai) as count_kegiatan,
                    (SELECT DATE_FORMAT(MAX(updated_at), '%Y-%m-%d %H:%i:%s') FROM kegiatan_harian_pegawai) as last_update_kegiatan
            `);
            const currentSignature = `${rows[0].count_kegiatan}_${rows[0].last_update_kegiatan}`;

            // Check last successful log
            const [logs] = await dbDashboard.query(`
                SELECT message FROM nayaxa_mind_logs 
                WHERE task_name = 'System Snapshot' AND status = 'SUCCESS' 
                ORDER BY id DESC LIMIT 1
            `);

            if (logs.length > 0) {
                const lastMessage = logs[0].message;
                if (lastMessage.includes(`[Sig: ${currentSignature}]`)) {
                    return { changed: false, signature: currentSignature };
                }
            }

            return { changed: true, signature: currentSignature };
        } catch (e) {
            console.error('[Mind] Error checking DB changes:', e);
            return { changed: true, signature: 'error' }; // Default to true on error to be safe
        }
    },

    /**
     * Periodic snapshot of system trends
     */
    generateSystemSnapshot: async () => {
        const logId = await nayaxaMindService.startLog('System Snapshot');
        try {
            const dbStatus = await nayaxaMindService.checkDatabaseChanges();
            
            if (!dbStatus.changed) {
                console.log('[Mind] No database changes detected. Skipping snapshot to save tokens.');
                await nayaxaMindService.finishLog(logId, 'SUCCESS', `Skipped. No changes since last snapshot. [Sig: ${dbStatus.signature}]`);
                return;
            }

            console.log('[Mind] Database changes detected. Generating System Snapshot...');
            const now = new Date();
            const month = now.getMonth() + 1;
            const year = now.getFullYear();

            // 1. Fetch System-Wide Stats (All Agencies)
            const [sysStats, sysForecast, sysAlerts] = await Promise.all([
                nayaxaStandalone.getPegawaiStatistics(null, month, year),
                nayaxaStandalone.forecastTrends(null, month, year),
                nayaxaStandalone.detectAnomalies(null)
            ]);

            // 2. Fetch Bapperida Specific Stats (Main Agency)
            const [bapStats, bapForecast, bapAlerts] = await Promise.all([
                nayaxaStandalone.getPegawaiStatistics(2, month, year),
                nayaxaStandalone.forecastTrends(2, month, year),
                nayaxaStandalone.detectAnomalies(2)
            ]);

            const nayaxaRoutingService = require('./nayaxaRoutingService');
            // Analyze System-Wide
            const sysPrompt = `Analisis data statistik SELURUH SISTEM (Bulan ${month} Tahun ${year}). Data: ${JSON.stringify({ stats: sysStats, forecast: sysForecast, alerts: sysAlerts })}`;
            const sysInsight = await nayaxaRoutingService.routeSimpleTask(sysPrompt);

            // Analyze Bapperida Specific
            const bapPrompt = `Analisis data statistik BAPPERIDA (Bulan ${month} Tahun ${year}). Data: ${JSON.stringify({ stats: bapStats, forecast: bapForecast, alerts: bapAlerts })}`;
            const bapInsight = await nayaxaRoutingService.routeSimpleTask(bapPrompt);

            // Save to Knowledge Base with clear categorization
            await Promise.all([
                knowledgeTool.ingestToKnowledge(1, 'System Snapshot - Global', sysInsight, `Global-Snapshot-${month}-${year}`),
                knowledgeTool.ingestToKnowledge(1, 'System Snapshot - Bapperida', bapInsight, `Bapperida-Snapshot-${month}-${year}`)
            ]);
            
            await nayaxaMindService.finishLog(logId, 'SUCCESS', `System and Bapperida snapshots complete. [Sig: ${dbStatus.signature}]`);
        } catch (error) {
            console.error('[Mind] Critical Snapshot Error:', error);
            await nayaxaMindService.finishLog(logId, 'FAILED', error.message);
        }
    },

    /**
     * Helper: Start logging a task
     */
    startLog: async (taskName) => {
        try {
            const [result] = await dbDashboard.query(
                'INSERT INTO nayaxa_mind_logs (task_name, status, started_at) VALUES (?, ?, NOW())',
                [taskName, 'RUNNING']
            );
            return result.insertId;
        } catch (e) { return null; }
    },

    /**
     * Helper: Finish logging a task
     */
    finishLog: async (id, status, message) => {
        try {
            if (!id) return;
            await dbDashboard.query(
                'UPDATE nayaxa_mind_logs SET status = ?, message = ?, finished_at = NOW() WHERE id = ?',
                [status, message, id]
            );
        } catch (e) {}
    },

    /**
     * Helper: Learn a specific document from the dashboard
     * This is used for on-demand ingestion to save tokens.
     */
    analyzeAndIngestDocument: async (fileId, appId = 1, query = null, onStepCallback = null) => {
        try {
            if (onStepCallback) onStepCallback({ icon: '🔍', label: 'Memulai analisis dokumen mendalam...' });

            const [files] = await dbDashboard.query(
                'SELECT id, nama_file, path FROM dokumen_upload WHERE id = ? AND is_deleted = 0',
                [fileId]
            );

            if (files.length === 0) return { success: false, message: "Dokumen tidak ditemukan di database." };
            const file = files[0];

            console.log(`[Mind] On-demand learning: ${file.nama_file}`);
            // Fix: Point to dashboard uploads folder
            const fileName = path.basename(file.path);
            const absolutePath = path.join(DASHBOARD_UPLOADS, fileName);
            
            if (!fs.existsSync(absolutePath)) {
                return { success: false, message: `File fisik tidak ditemukan: ${file.path}` };
            }

            // --- COGNITIVE FAST-TRACK RETRIEVAL GATE (v4.6.6) ---
            const crypto = require('crypto');
            const buffer = fs.readFileSync(absolutePath);
            const fileHash = crypto.createHash('sha256').update(buffer).digest('hex');

            // 1. Check if we already have a mature/saturated insight for this document hash
            const [insightRows] = await dbNayaxa.query(
                "SELECT summary, sub_topic FROM nayaxa_file_insights WHERE file_hash = ? AND is_saturated = 1 LIMIT 1",
                [fileHash]
            );

            if (insightRows.length > 0) {
                console.log(`[Mind:FastTrack] HIT saturated memory for "${file.nama_file}". Returning instant memory.`);
                if (query && !isSummaryRequest(query)) {
                    console.log(`[Mind:RAG] Saturated memory found, but specific query requested. Using RAG.`);
                    const hybridContext = await retrieveHybridContext(fileHash, query);
                    return { success: true, content: hybridContext, source: file.nama_file, is_cached: true };
                }
                return {
                    success: true,
                    content: `=== MEMORI MATANG KOLABORATIF (${insightRows[0].sub_topic.toUpperCase()}) ===\n\n${insightRows[0].summary}`,
                    source: file.nama_file,
                    is_cached: true
                };
            }

            // 2. Fallback to cached text/master summary if available
            const [cacheRows] = await dbNayaxa.query(
                "SELECT extracted_text, master_summary FROM nayaxa_file_cache WHERE file_hash = ? LIMIT 1",
                [fileHash]
            );

            if (cacheRows.length > 0) {
                console.log(`[Mind:FastTrack] HIT extracted_text cache for "${file.nama_file}".`);
                if (query && !isSummaryRequest(query)) {
                    console.log(`[Mind:RAG] Cache text found, specific query requested. Using RAG.`);
                    const hybridContext = await retrieveHybridContext(fileHash, query);
                    return { success: true, content: hybridContext, source: file.nama_file, is_cached: true };
                }
                
                // If summary requested
                const summaryToReturn = cacheRows[0].master_summary || (cacheRows[0].extracted_text ? cacheRows[0].extracted_text.substring(0, 15000) : "Dokumen telah diindeks.");
                return {
                    success: true,
                    content: summaryToReturn,
                    source: file.nama_file,
                    is_cached: true
                };
            }
            // --- END COGNITIVE GATE ---

            // --- UNIFIED ROUTING PROTOCOL (v4.9.0) ---
            // Route all document analyses through the central central AI brain router (routeChat)
            // to ensure identical analysis routes, text extraction, fallbacks, and intelligence level.
            const nayaxaRoutingService = require('./nayaxaRoutingService');
            
            const stats = fs.statSync(absolutePath);
            const ext = path.extname(file.nama_file).toLowerCase();
            let mimeType = 'application/octet-stream';
            if (ext === '.pdf') mimeType = 'application/pdf';
            else if (ext === '.docx') mimeType = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
            else if (ext === '.doc') mimeType = 'application/msword';
            else if (ext === '.xlsx') mimeType = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
            else if (ext === '.xls') mimeType = 'application/vnd.ms-excel';
            else if (ext === '.csv') mimeType = 'text/csv';
            else if (ext === '.png') mimeType = 'image/png';
            else if (ext === '.jpg' || ext === '.jpeg') mimeType = 'image/jpeg';
            else if (ext === '.txt') mimeType = 'text/plain';

            const routeParams = {
                message: query || "Berikan ringkasan eksekutif mendalam (inti sari) dari dokumen berikut. Fokus pada fakta, angka, dan aturan penting.",
                attachmentList: [{
                    name: file.nama_file,
                    base64: buffer.toString('base64'),
                    mimeType: mimeType,
                    size: stats.size
                }],
                instansi_id: appId,
                month: new Date().getMonth() + 1,
                year: new Date().getFullYear(),
                history: [],
                user_name: "System",
                profil_id: null,
                onStepCallback: onStepCallback,
                activeSessionId: 'analysis_brain'
            };

            const routingResult = await nayaxaRoutingService.routeChat(routeParams);
            let summaryContent = routingResult ? routingResult.text : "";

            if (summaryContent && summaryContent.trim()) {
                // Save to Knowledge Base
                await knowledgeTool.ingestToKnowledge(appId, 'Dashboard Analysis', summaryContent, file.nama_file);
                
                // Mark as indexed in dashboard
                await dbDashboard.query('UPDATE dokumen_upload SET is_indexed = 1 WHERE id = ?', [file.id]);

                // Update cache table master_summary if it's a summary request
                if (!query || isSummaryRequest(query)) {
                    await dbNayaxa.query(
                        'INSERT IGNORE INTO nayaxa_file_cache (file_hash, file_name, extracted_text) VALUES (?, ?, "")',
                        [fileHash, file.nama_file]
                    );
                    await dbNayaxa.query(
                        'UPDATE nayaxa_file_cache SET master_summary = ? WHERE file_hash = ?',
                        [summaryContent, fileHash]
                    );
                }

                return {
                    success: true,
                    content: summaryContent,
                    source: file.nama_file
                };
            }

            return { success: false, message: "Gagal memproses dokumen melalui Central AI Router." };
        } catch (error) {
            console.error('[Mind] Single Ingestion Error:', error);
            return { success: false, error: error.message };
        }
    },

    cleanExpiredChats: async () => {
        try {
            console.log('[Mind] Cleaning up expired chat sessions & history (older than 3 days)...');
            
            // 1. Identify unpinned sessions whose latest activity is older than 3 days
            const [expiredRows] = await dbNayaxa.query(`
                SELECT DISTINCT sess.session_id
                FROM (
                    SELECT s.session_id, COALESCE(MAX(h.created_at), s.updated_at, s.created_at) as last_activity
                    FROM nayaxa_chat_sessions s
                    LEFT JOIN nayaxa_chat_history h ON s.session_id = h.session_id
                    WHERE s.session_id NOT IN (
                        SELECT session_id FROM nayaxa_pinned_sessions WHERE session_id IS NOT NULL
                    )
                    GROUP BY s.session_id, s.updated_at, s.created_at

                    UNION

                    SELECT h.session_id, MAX(h.created_at) as last_activity
                    FROM nayaxa_chat_history h
                    LEFT JOIN nayaxa_pinned_sessions p ON h.session_id = p.session_id
                    WHERE p.session_id IS NULL
                    GROUP BY h.session_id
                ) sess
                GROUP BY sess.session_id
                HAVING MAX(sess.last_activity) < NOW() - INTERVAL 3 DAY
            `);

            const expiredIds = (expiredRows || []).map(r => r.session_id).filter(Boolean);
            let deletedHistoryCount = 0;
            let deletedSessionsCount = 0;

            if (expiredIds.length > 0) {
                // Delete in chunks of 200 to be completely safe
                for (let i = 0; i < expiredIds.length; i += 200) {
                    const chunk = expiredIds.slice(i, i + 200);
                    const [resHist] = await dbNayaxa.query('DELETE FROM nayaxa_chat_history WHERE session_id IN (?)', [chunk]);
                    const [resSess] = await dbNayaxa.query('DELETE FROM nayaxa_chat_sessions WHERE session_id IN (?)', [chunk]);
                    deletedHistoryCount += (resHist.affectedRows || 0);
                    deletedSessionsCount += (resSess.affectedRows || 0);
                }
            }

            // 2. Also cleanup any orphan/stale messages or sessions older than 3 days that are not pinned
            const [orphanHistory] = await dbNayaxa.query(`
                DELETE FROM nayaxa_chat_history 
                WHERE created_at < NOW() - INTERVAL 3 DAY 
                  AND session_id NOT IN (
                      SELECT session_id FROM nayaxa_pinned_sessions WHERE session_id IS NOT NULL
                  )
            `);
            deletedHistoryCount += (orphanHistory.affectedRows || 0);

            const [orphanSessions] = await dbNayaxa.query(`
                DELETE FROM nayaxa_chat_sessions 
                WHERE updated_at < NOW() - INTERVAL 3 DAY 
                  AND created_at < NOW() - INTERVAL 3 DAY 
                  AND session_id NOT IN (
                      SELECT session_id FROM nayaxa_pinned_sessions WHERE session_id IS NOT NULL
                  )
            `);
            deletedSessionsCount += (orphanSessions.affectedRows || 0);

            console.log(`[Mind] Chat cleanup complete: ${deletedSessionsCount} sessions, ${deletedHistoryCount} messages deleted.`);
            return { success: true, deletedSessions: deletedSessionsCount, deletedMessages: deletedHistoryCount };
        } catch (e) {
            console.error('[Mind] Error cleaning up expired chats:', e.message);
            return { success: false, error: e.message };
        }
    },

    /**
     * Main Initializer
     */
    init: (intervalMinutes = 60) => {
        console.log(`[Mind] System initialized. Pulse every ${intervalMinutes} minutes.`);
        
        // 1. Immediate chat cleanup on startup (deferred 5s)
        setTimeout(async () => {
            await nayaxaMindService.cleanExpiredChats();
        }, 5000);

        // 2. Periodic dedicated cleanup interval (every 30 minutes, decoupled from snapshot)
        setInterval(async () => {
            await nayaxaMindService.cleanExpiredChats();
        }, 30 * 60 * 1000);

        // 3. System snapshot in separate lifecycle
        setTimeout(async () => {
            await nayaxaMindService.generateSystemSnapshot();
        }, 15000);

        setInterval(async () => {
            await nayaxaMindService.generateSystemSnapshot();
        }, intervalMinutes * 60 * 1000);
    },

    getNayaxaGeneralPersonaPrompt,
    getNayaxaProtokolPrompt,
    saveDocumentInsight,
    saveInsightsFromAttachments
};

module.exports = nayaxaMindService;
