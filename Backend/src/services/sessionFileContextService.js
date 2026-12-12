/**
 * sessionFileContextService.js
 * Shared helper untuk:
 * 1. Mengirim teks dokumen secara UTUH jika ukurannya <= 60.000 karakter
 *    (hanya memakai RAG/ringkasan jika dokumen benar-benar besar > 60.000 karakter).
 * 2. Menyimpan memori file per session_id (nayaxa_session_files + cache memori)
 *    agar pertanyaan lanjutan di sesi yang sama tetap mengingat isi dokumen
 *    tanpa perlu upload ulang.
 */

const dbNayaxa = require('../config/dbNayaxa');

const FULL_TEXT_THRESHOLD = 60000;
const SESSION_TOTAL_CHAR_BUDGET = 90000;

const _sessionMemCache = new Map();
let _tableEnsured = false;

const ensureSessionFilesTable = async () => {
    if (_tableEnsured) return;
    try {
        await dbNayaxa.query(`
            CREATE TABLE IF NOT EXISTS nayaxa_session_files (
                id INT AUTO_INCREMENT PRIMARY KEY,
                session_id VARCHAR(128) NOT NULL,
                file_hash VARCHAR(64) NOT NULL,
                file_name VARCHAR(255) NOT NULL,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                UNIQUE KEY uniq_session_file (session_id, file_hash),
                INDEX idx_session_id (session_id)
            )
        `);
        _tableEnsured = true;
    } catch (err) {
        console.warn('[SessionFiles] Gagal memastikan tabel nayaxa_session_files:', err.message);
    }
};

const registerSessionFile = async (sessionId, fileHash, fileName) => {
    if (!sessionId || !fileHash) return;
    const list = _sessionMemCache.get(sessionId) || [];
    if (!list.some(item => item.fileHash === fileHash)) {
        list.push({ fileHash, fileName: fileName || 'dokumen' });
        _sessionMemCache.set(sessionId, list);
    }
    try {
        await ensureSessionFilesTable();
        await dbNayaxa.query(
            'INSERT IGNORE INTO nayaxa_session_files (session_id, file_hash, file_name) VALUES (?, ?, ?)',
            [String(sessionId), fileHash, fileName || 'dokumen']
        );
    } catch (err) {
        console.warn('[SessionFiles] Gagal menyimpan mapping sesi-file:', err.message);
    }
};

/**
 * Pilih konteks terbaik untuk file yang sedang diunggah:
 * - <= 60.000 karakter: kirim teks utuh agar analisis mendalam tidak terpotong
 * - > 60.000 karakter: gunakan master_summary / substring(0, 30000) / Hybrid RAG
 */
const buildSmartFileContext = async ({
    fileHash,
    fileName,
    extractedText,
    cachedSummary,
    userMessage,
    isSummaryReq,
    retrieveHybridContext,
    onStepCallback
}) => {
    const textLen = (extractedText || '').trim().length;
    if (textLen > 0 && textLen <= FULL_TEXT_THRESHOLD) {
        if (onStepCallback) {
            onStepCallback({ icon: '📖', label: `Membaca isi utuh dokumen (${fileName})...` });
        }
        return `ISI LENGKAP DOKUMEN (NAMA FILE: "${fileName}", HASH: "${fileHash}"):\n${extractedText}`;
    }

    if (isSummaryReq) {
        const summaryToUse = cachedSummary || (extractedText || '').substring(0, 30000);
        const label = cachedSummary ? 'Menggunakan Ringkasan Induk instan' : 'Mengekstrak porsi utama berkas';
        if (onStepCallback) onStepCallback({ icon: '📋', label: `${label}...` });
        return `RINGKASAN INDUK DOKUMEN (NAMA FILE: "${fileName}", HASH: "${fileHash}"):\n${summaryToUse}`;
    }

    const hybridContext = await retrieveHybridContext(fileHash, userMessage, onStepCallback);
    return `KONTEKS DOKUMEN (NAMA FILE: "${fileName}", HASH: "${fileHash}"):\n${hybridContext}`;
};

/**
 * Ambil konteks file yang pernah diunggah pada session_id ini saat user bertanya lanjutan tanpa re-upload
 */
const getSessionFollowUpContext = async ({
    sessionId,
    userMessage,
    isSummaryReq,
    retrieveHybridContext,
    onStepCallback
}) => {
    if (!sessionId) return '';
    try {
        await ensureSessionFilesTable();
        const [rows] = await dbNayaxa.query(
            `SELECT sf.file_hash, sf.file_name, fc.extracted_text, fc.master_summary
             FROM nayaxa_session_files sf
             JOIN nayaxa_file_cache fc ON sf.file_hash = fc.file_hash
             WHERE sf.session_id = ?
             ORDER BY sf.id ASC`,
            [String(sessionId)]
        );
        if (!rows || rows.length === 0) return '';

        let remainingBudget = SESSION_TOTAL_CHAR_BUDGET;
        const blocks = [];

        for (const row of rows) {
            if (remainingBudget <= 1000) break;
            const text = row.extracted_text || '';
            if (text.length > 0 && text.length <= FULL_TEXT_THRESHOLD && text.length <= remainingBudget) {
                blocks.push(`ISI LENGKAP DOKUMEN DARI SESI INI (NAMA FILE: "${row.file_name}", HASH: "${row.file_hash}"):\n${text}`);
                remainingBudget -= text.length;
            } else if (isSummaryReq && row.master_summary) {
                const slice = row.master_summary.slice(0, remainingBudget);
                blocks.push(`RINGKASAN DOKUMEN DARI SESI INI (NAMA FILE: "${row.file_name}", HASH: "${row.file_hash}"):\n${slice}`);
                remainingBudget -= slice.length;
            } else {
                const hybrid = await retrieveHybridContext(row.file_hash, userMessage, onStepCallback);
                const slice = (hybrid || '').slice(0, remainingBudget);
                if (slice) {
                    blocks.push(`KONTEKS DOKUMEN DARI SESI INI (NAMA FILE: "${row.file_name}", HASH: "${row.file_hash}"):\n${slice}`);
                    remainingBudget -= slice.length;
                }
            }
        }

        return blocks.join('\n\n');
    } catch (err) {
        console.warn('[SessionFiles] Gagal memuat konteks file sesi:', err.message);
        return '';
    }
};

/**
 * Content Fingerprinting: deteksi otomatis apakah teks dokumen merupakan RKA/DPA/Perencanaan
 * meskipun user tidak menyebut kata "RKA" atau nama filenya generik.
 */
const detectRkaOrPlanningContent = (text) => {
    if (!text || typeof text !== 'string') return false;
    const sample = text.slice(0, 25000);
    const markers = [
        /\b5\.[12]\.\d{2}\.\d{2}/i,
        /kode\s+rekening/i,
        /rincian\s+(anggaran\s+)?belanja/i,
        /harga\s+satuan/i,
        /koefisien/i,
        /sub\s+kegiatan/i,
        /sumber\s+pendanaan/i,
        /pagu\s+(indikatif|anggaran|validasi)/i,
        /indikator\s+(kinerja|keluaran)/i,
        /\b(RKA|DPA|RKPD|RPJMD|Renstra|Renja)\b/
    ];
    let hits = 0;
    for (const rx of markers) {
        if (rx.test(sample)) hits++;
        if (hits >= 3) return true;
    }
    return false;
};

/**
 * Deteksi PDF bertabel padat/kompleks yang rawan terdistorsi oleh pdf-parse
 */
const detectComplexTablePdf = (text) => {
    if (!text || typeof text !== 'string') return false;
    if (detectRkaOrPlanningContent(text)) return true;

    const lines = text.slice(0, 25000).split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    if (lines.length < 15) return false;

    let numericTabularLines = 0;
    for (const line of lines) {
        const hasFormattedNum = /\b\d{1,3}(\.\d{3}){1,}\b|\bRp\.?\s*\d+|\d+[,.]\d+\s*%/i.test(line);
        const multiNumCount = (line.match(/\b\d+([.,]\d+)?\b/g) || []).length;
        if (hasFormattedNum || (line.length < 90 && multiNumCount >= 3)) {
            numericTabularLines++;
        }
    }
    return numericTabularLines >= 12 && (numericTabularLines / lines.length) >= 0.30;
};

const getRkaAuditPromptBlock = () => `
=== PROTOKOL AUDIT MENDALAM DOKUMEN PERENCANAAN & ANGGARAN (RKA/DPA/RENJA) ===
Dokumen ini teridentifikasi sebagai dokumen perencanaan/anggaran. Anda WAJIB melakukan telaah audit mendalam (bukan sekadar merangkum angka) mencakup 6 dimensi berikut:
1. **Keselarasan Kinerja & Anggaran (Money Follows Program):** Evaluasi apakah rincian belanja benar-benar mendukung tercapainya indikator dan target keluaran sub-kegiatan, atau terdapat komponen belanja yang kurang relevan dengan output.
2. **Komposisi & Efisiensi Belanja (Inti vs Penunjang):** Hitung proporsi (%) belanja penunjang/administratif (mamin rapat, ATK, honorarium, perjalanan dinas) dibandingkan belanja substantif/program utama.
3. **Deteksi Anomali Koefisien & Harga Satuan:** Soroti harga satuan yang tampak tidak wajar, frekuensi kegiatan yang terlalu tinggi, atau item belanja yang duplikatif/tumpang tindih.
4. **Ketepatan Kode Rekening Belanja:** Periksa kecocokan uraian belanja dengan akun rekeningnya (misal membedakan Belanja Bahan Pakai Habis vs Belanja Modal/Aset).
5. **Verifikasi Aritmatika & Pagu:** Cek ulang perkalian (Volume/Koefisien x Harga Satuan + PPN jika ada) terhadap jumlah sub-total dan total pagu untuk menangkap potensi selisih hitung.
6. **Rekomendasi Efisiensi Terukur:** Sajikan tabel temuan risiko/anomali (Item/Kode Rekening | Temuan Masalah | Rekomendasi Perbaikan | Estimasi Potensi Efisiensi Rp).`;

module.exports = {
    registerSessionFile,
    buildSmartFileContext,
    getSessionFollowUpContext,
    detectRkaOrPlanningContent,
    detectComplexTablePdf,
    getRkaAuditPromptBlock
};
