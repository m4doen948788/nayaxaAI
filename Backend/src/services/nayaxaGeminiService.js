const { GoogleGenerativeAI } = require('@google/generative-ai');
const mammoth = require('mammoth');
const crypto = require('crypto');
const dbDashboard = require('../config/dbDashboard');
const dbNayaxa = require('../config/dbNayaxa');
const nayaxaStandalone = require('./nayaxaStandalone');
const exportService = require('./exportService');
const knowledgeTool = require('./knowledgeTool');
const XLSX = require('xlsx');
const pptxService = require('./pptxService');
const codeAgent = require('./codeAgentService');
const nayaxaPromptService = require('./nayaxaPromptService');
const pdf = require('pdf-parse');
const docxTableUpdater = require('./docxTableUpdater');
const excelCellUpdater = require('./excelCellUpdater');
const sessionFileContextService = require('./sessionFileContextService');

const summaryCache = new Map();
const _keyCache = { data: null, ts: 0, ttl: 120000 }; // 2 minutes cache

/**
 * Get the primary Gemini API key.
 * Now supports excluding a key that just failed and preferring a specific type.
 */
const getApiKey = async (excludeKeys = null, preferredType = null) => {
    try {
        const now = Date.now();
        // Check cache (only if not rotating/excluding)
        if (!excludeKeys && _keyCache.data && (now - _keyCache.ts < _keyCache.ttl)) {
            const filtered = preferredType 
                ? _keyCache.data.filter(k => k.jenis_ai === preferredType)
                : _keyCache.data.filter(k => k.jenis_ai.includes('Gemini'));
            
            if (filtered.length > 0) return filtered[0].api_key;
        }

        let query = 'SELECT api_key, jenis_ai FROM gemini_api_keys WHERE is_active = 1';
        let params = [];
        
        if (preferredType) {
            query += ' AND jenis_ai = ?';
            params.push(preferredType);
        } else {
            query += " AND jenis_ai IN ('Gemini Free', 'Gemini Paid')";
        }

        if (excludeKeys) {
            const excludes = Array.isArray(excludeKeys) ? excludeKeys : [excludeKeys];
            if (excludes.length > 0) {
                query += ` AND api_key NOT IN (${excludes.map(() => '?').join(',')})`;
                params.push(...excludes);
            }
        }
        
        query += ' ORDER BY FIELD(jenis_ai, "Gemini Paid", "Gemini Free"), last_used ASC';
        
        const [rows] = await dbNayaxa.query(query, params);
        if (rows.length > 0) {
            // Update cache
            if (!excludeKeys && !preferredType) {
                _keyCache.data = rows;
                _keyCache.ts = now;
            }

            const selectedKey = rows[0].api_key;
            dbNayaxa.query('UPDATE gemini_api_keys SET last_used = NOW() WHERE api_key = ?', [selectedKey]).catch(() => {});
            return selectedKey;
        }
    } catch (err) {
        console.error('Error fetching API Key:', err);
    }
    return process.env.GEMINI_API_KEY;
};


const DEFAULT_MODEL = process.env.GEMINI_MODEL || 'gemini-2.5-flash';
const FREE_MODEL = process.env.GEMINI_FREE_MODEL || 'gemini-2.5-flash';

/**
 * Extract only visible (non-thought) text from a Gemini response or stream chunk.
 * @google/generative-ai's .text() concatenates native `part.thought === true` parts.
 */
const extractVisibleText = (item) => {
    const parts = item?.candidates?.[0]?.content?.parts;
    if (Array.isArray(parts)) {
        return parts
            .filter(p => p && p.text && !p.thought)
            .map(p => p.text)
            .join('');
    }
    try {
        return typeof item?.text === 'function' ? item.text() : '';
    } catch {
        return '';
    }
};

const nayaxaTools = [{
    functionDeclarations: [
        {
            name: "get_pegawai_statistics",
            description: "Mendapatkan statistik kehadiran dan tren volume kegiatan total pegawai di instansi terkait untuk bulan ini.",
            parameters: {
                type: "object",
                properties: {
                    instansi_id: { type: "number", description: "ID Instansi" },
                    month: { type: "number", description: "Bulan (1-12)" },
                    year: { type: "number", description: "Tahun" }
                },
                required: ["instansi_id", "month", "year"]
            }
        },
        {
            name: "get_pegawai_ranking",
            description: "Mendapatkan daftar Top 5 pegawai terajin dan Bottom 5 pegawai termalas berdasarkan jumlah kegiatan bulan ini.",
            parameters: {
                type: "object",
                properties: {
                    instansi_id: { type: "number", description: "ID Instansi" },
                    month: { type: "number", description: "Bulan (1-12)" },
                    year: { type: "number", description: "Tahun" }
                },
                required: ["instansi_id", "month", "year"]
            }
        },
        {
            name: "search_pegawai",
            description: "Mencari daftar seluruh pegawai di instansi terkait.",
            parameters: {
                type: "object",
                properties: {
                    instansi_id: { type: "number", description: "ID Instansi" }
                },
                required: ["instansi_id"]
            }
        },
        {
            name: "get_anomalies",
            description: "Mendapatkan daftar pegawai yang bermasalah (Alert Cerdas).",
            parameters: {
                type: "object",
                properties: {
                    instansi_id: { type: "number", description: "ID Instansi" }
                },
                required: ["instansi_id"]
            }
        },
        {
            name: "search_internet",
            description: "Mencari data publik atau referensi eksternal dari internet.",
            parameters: {
                type: "object",
                properties: {
                    query: { type: "string", description: "Kata kunci pencarian" }
                },
                required: ["query"]
            }
        },
        {
            name: "generate_document",
            description: "Membuat dokumen baru dalam format PDF, Excel, atau Word. Gunakan format 'pdf' untuk dokumen PDF, 'excel' untuk spreadsheet, dan 'word' untuk dokumen .docx. Jika user ingin mengekspor RIWAYAT OBROLAN, gunakan 'export_discussion_to_word'. DILARANG KERAS menggunakan tool ini untuk membuat presentasi/paparan/slides (.pptx).",
            parameters: {
                type: "object",
                properties: {
                    format: { type: "string", description: "pdf, excel, atau word" },
                    content: { type: "string", description: "Konten file. KHUSUS untuk format 'excel', content HARUS berupa stringified JSON Array of Objects berisi baris data tabel, contoh: '[{\"KATEGORI\":\"A\",\"NILAI\":100}]'. JANGAN mengirimkan format Markdown, CSV, atau teks biasa jika memilih format 'excel'." },
                    filename: { type: "string", description: "Nama file" },
                    options: { 
                        type: "object", 
                        description: "Opsional: Pengaturan format (khusus Word).",
                        properties: {
                            font: { type: "string", description: "Jenis huruf, misal: 'Arial', 'Times New Roman'" },
                            fontSize: { type: "number", description: "Ukuran huruf, misal: 12" },
                            lineSpacing: { type: "number", description: "Spasi baris, misal: 1.5 atau 2.0" },
                            paperSize: { type: "string", description: "Ukuran kertas, misal: 'A4' atau 'Letter'" },
                            includeTOC: { type: "boolean", description: "HANYA set true jika pengguna secara eksplisit meminta dibuatkan Daftar Isi. Default wajib false." }
                        }
                    }
                },
                required: ["format", "content", "filename"]
            }
        },
        {
            name: "export_discussion_to_word",
            description: "Alat khusus untuk mencetak riwayat percakapan ke file Word (.docx). DILARANG KERAS mengetik ulang isi percakapan di layar chat jika user hanya meminta file Word. Gunakan alat ini untuk mengambil data langsung dari database secara otomatis dan memberikan link download secara instan.",
            parameters: {
                type: "object",
                properties: {
                    topik_yang_dipilih: { type: "string", description: "Topik spesifik yang ingin dirangkum (misal: 'Metode Penelitian'). Jika user meminta merangkum semua obrolan, isi dengan 'ALL'." },
                    filename: { type: "string", description: "Nama file output (misal: 'Rangkuman_Diskusi.docx')" }
                },
                required: ["topik_yang_dipilih", "filename"]
            }
        },
        {
            name: "generate_chart",
            description: "Membuat grafik/chart interaktif.",
            parameters: {
                type: "object",
                properties: {
                    type: { type: "string", description: "bar, column, line, pie, donut" },
                    title: { type: "string", description: "Judul grafik" },
                    data: { type: "string", description: "JSON string [{label, value}]" },
                    series: { type: "string", description: "JSON string [{name, data:[{label,value}]}]" },
                    unit: { type: "string", description: "Satuan data (misal: orang, persen)" },
                    color: { type: "string", description: "Warna tema (hex code)" }
                },
                required: ["type", "title"]
            }
        },
        {
            name: "ingest_to_knowledge",
            description: "Menyimpan informasi dari dokumen (PDF/Excel) ke dalam memori pengetahuan (Knowledge Base) Nayaxa.",
            parameters: {
                type: "object",
                properties: {
                    category: { type: "string", description: "Kategori informasi, misal: Aturan Absensi, Juknis, atau Data Statis" },
                    content: { type: "string", description: "Intisari informasi penting yang akan disimpan." },
                    source_file: { type: "string", description: "Nama file sumber" }
                },
                required: ["category", "content", "source_file"]
            }
        },
        {
            name: "search_files_and_knowledge",
            description: "Mencari file asli atau pengetahuan (knowledge base) yang tersimpan di sistem Nayaxa.",
            parameters: {
                type: "object",
                properties: {
                    query: { type: "string", description: "Nama file, materi, atau kata kunci pencarian dokumen" }
                },
                required: ["query"]
            }
        },
        {
            name: "analyze_dashboard_document",
            description: "Membaca dan menganalisis secara mendalam dokumen yang ada di Dashboard Dokumen. Gunakan ini jika user meminta analisis spesifik terhadap file yang ditemukan di pencarian.",
            parameters: {
                type: "object",
                properties: {
                    file_id: { type: "number", description: "ID file yang didapat dari hasil search_files_and_knowledge" },
                    query: { type: "string", description: "Pertanyaan spesifik user untuk menggunakan sistem RAG (Semantic Search). Kosongkan jika user hanya meminta ringkasan umum." }
                },
                required: ["file_id"]
            }
        },
        {
            name: "get_nearby_places",
            description: "Mencari tempat terdekat (restoran, apotek, faskes, dll) berdasarkan koordinat Latitude dan Longitude user.",
            parameters: {
                type: "object",
                properties: {
                    lat: { type: "number", description: "Latitude user" },
                    lng: { type: "number", description: "Longitude user" },
                    category: { type: "string", description: "Kategori tempat (misal: 'Rumah Makan Padang', 'Apotek')" }
                },
                required: ["lat", "lng", "category"]
            }
        },
        {
            name: "execute_sql_query",
            description: "Menjalankan query SQL Read-Only untuk mendapatkan data spesifik dari database yang tidak tercover oleh tool statistik lain (misal: mencari jumlah pegawai per bidang, mencari detail tugas tertentu, dll).",
            parameters: {
                type: "object",
                properties: {
                    query: { type: "string", description: "Query SQL SELECT. Wajib menyertakan filter instansi_id jika relevan." }
                },
                required: ["query"]
            }
        },
        {
            name: "fill_excel_template",
            description: "Mengisi data ke dalam file Excel yang baru saja diunggah oleh user.",
            parameters: {
                type: "object",
                properties: {
                    filled_data: { type: "string", description: "Data yang akan diisikan dalam format JSON Array of Objects. Key harus sesuai dengan header kolom di Excel (case-insensitive)." },
                    filename: { type: "string", description: "Nama file hasil (misal: 'data_pegawai_terisi.xlsx')" }
                },
                required: ["filled_data", "filename"]
            }
        },
        {
            name: "pembangkit_paparan_pptx",
            description: "Satu-satunya tool untuk membuat dokumen presentasi resmi (.pptx) dengan desain modern Bapperida 2026. Gunakan ini untuk slides/paparan.",
            parameters: {
                type: "object",
                properties: {
                    judul: { type: "string", description: "Judul besar presentasi" },
                    konteks: { type: "string", description: "Keterangan singkat, misal: 'Laporan Triwulan I 2024'" },
                    slides: {
                        type: "array",
                        description: "Daftar slide (Max 10-15 slide)",
                        items: {
                            type: "object",
                            properties: {
                                title: { type: "string", description: "Judul per slide" },
                                points: { 
                                    type: "array", 
                                    items: { type: "string" }, 
                                    description: "Poin-poin materi slide (Singkat dan padat)" 
                                },
                                layout_type: { 
                                    type: "string", 
                                    enum: ["BULLETS", "TWO_COLUMN"], 
                                    description: "Layout visual" 
                                },
                                notes: { type: "string", description: "Speaker notes (opsional)" }
                            },
                            required: ["title", "points"]
                        }
                    }
                },
                required: ["judul", "slides"]
            }
        },
        { 
            name: "save_document_insight", 
            description: "Menyimpan ulasan mendalam atau catatan analisis khusus (per bab/pasal) dari sebuah dokumen ke memori pengetahuan Nayaxa secara otomatis di latar belakang sesegera mungkin setiap kali Anda menghasilkan ulasan analisis dokumen yang bernilai tinggi dan berfakta kuat. JANGAN pernah memanggil tool ini untuk obrolan kasual, sapaan pembuka, basa-basi, atau chitchat.", 
            parameters: { 
                type: "object", 
                properties: { 
                    file_hash: { type: "string", description: "Hash unik berkas (didapat dari konteks dokumen)" },
                    sub_topic: { type: "string", description: "Nama Bab/Sub-topik khusus (misal: 'Bab III: Perencanaan')" },
                    insight_content: { type: "string", description: "Teks analisis mendalam atau ringkasan khusus yang ingin disimpan" },
                    user_query: { type: "string", description: "Pertanyaan atau kueri pengguna asli yang memicu pembedahan ini" }
                }, 
                required: ["file_hash", "sub_topic", "insight_content", "user_query"] 
            } 
        },
        {
            name: "scan_document_tables",
            description: "Memindai dan membaca struktur semua tabel di dalam dokumen DOCX/template yang diunggah user (termasuk baris kosong dan sel key-value). Gunakan tool ini PERTAMA KALI sebelum update_document_tables.",
            parameters: {
                type: "object",
                properties: {
                    target_filename: { type: "string", description: "Opsional: nama file DOCX target jika user mengunggah lebih dari 1 file DOCX." },
                    doc_index: { type: "number", description: "Opsional: urutan file DOCX (mulai dari 1) jika user mengunggah lebih dari 1 file DOCX." }
                },
                required: []
            }
        },
        {
            name: "update_document_tables",
            description: "Mengisi atau memperbarui sel tabel langsung di dalam template DOCX asli (in-place XML) dengan tetap menjaga layout, border, shading warna, serta membuka kunci template agar kompatibel dengan Word/Office 2016. WAJIB dipanggil setelah scan_document_tables.",
            parameters: {
                type: "object",
                properties: {
                    updates_json: {
                        type: "string",
                        description: "JSON Array berisi daftar update sel. Format disarankan: [{\"target_table_id\": 1, \"row_index\": 0, \"col_index\": 1, \"new_value\": \"Isi baru\"}]. Mendukung \\n (baris baru), **teks** (bold), dan ~~teks~~ (coret/strikethrough). Bisa juga memakai target_row_label & target_column."
                    },
                    filename: {
                        type: "string",
                        description: "Nama file output DOCX (misal: 'Form_1_Terisi.docx')"
                    },
                    target_filename: {
                        type: "string",
                        description: "Opsional: nama file DOCX sumber jika user mengunggah lebih dari 1 file DOCX."
                    },
                    doc_index: {
                        type: "number",
                        description: "Opsional: urutan file DOCX sumber (mulai dari 1) jika user mengunggah lebih dari 1 file DOCX."
                    }
                },
                required: ["updates_json", "filename"]
            }
        },
        {
            name: "scan_excel_cells",
            description: "Memindai struktur sheet, merged cells, formula, dan koordinat sel (A1, B5, dst.) di dalam file Excel/template XLSX yang diunggah user (mendukung paginasi start_row untuk form panjang > 120 baris). WAJIB dipanggil PERTAMA KALI sebelum update_excel_cells.",
            parameters: {
                type: "object",
                properties: {
                    sheet_name: { type: "string", description: "Opsional: nama atau nomor urut sheet tertentu (mulai dari 1). Kosongkan untuk memindai semua sheet." },
                    start_row: { type: "number", description: "Opsional: nomor baris awal pemindaian (default: 1). Gunakan next_start_row dari hasil scan sebelumnya jika has_more = true." },
                    max_rows: { type: "number", description: "Opsional: jumlah baris maksimal per scan (default: 200, maks: 250)." },
                    target_filename: { type: "string", description: "Opsional: nama file Excel sumber jika user mengunggah lebih dari 1 file Excel." },
                    doc_index: { type: "number", description: "Opsional: urutan file Excel sumber (mulai dari 1) jika lebih dari 1 file." }
                }
            }
        },
        {
            name: "query_excel_data",
            description: "Melakukan kueri cepat, pencarian, filter kolom, dan agregasi akurat (SUM/AVG/MIN/MAX/COUNT/GROUP BY) langsung pada file Excel (.xlsx/.xls/.csv) besar ribuan baris yang diunggah pada sesi ini. WAJIB digunakan untuk membaca data sumber Excel (seperti RAPBD/RKA) sebelum mengisi form agar angka 100% presisi.",
            parameters: {
                type: "object",
                properties: {
                    sheet_name: { type: "string", description: "Opsional: nama atau nomor urut sheet (mulai dari 1). Default: sheet pertama." },
                    search: { type: "string", description: "Opsional: kata kunci bebas yang dicari di seluruh kolom (case-insensitive)." },
                    searches: { type: "string", description: "Opsional: JSON array atau daftar kata kunci dipisah koma untuk mencari banyak pos sekaligus dalam 1 panggilan (logika OR), misal '[\"Listrik\",\"Air\",\"Internet\",\"Gaji\"]'." },
                    filters: { type: "string", description: "Opsional: JSON object atau array filter kolom, misal '{\"NAMA PROGRAM\":\"UPAYA KESEHATAN\"}' atau '[{\"column\":\"PAGU\",\"op\":\"gt\",\"value\":1000000000}]'." },
                    group_by: { type: "string", description: "Opsional: nama kolom (atau JSON array kolom) untuk pengelompokan, misal 'NAMA PROGRAM' atau '[\"KODE REKENING\",\"NAMA REKENING\"]'." },
                    sum_column: { type: "string", description: "Opsional: nama kolom angka yang ingin dijumlahkan/diagregasi (misal 'PAGU')." },
                    columns: { type: "string", description: "Opsional: daftar kolom yang ingin ditampilkan (dipisah koma) saat tidak memakai group_by." },
                    limit: { type: "number", description: "Opsional: batas baris atau grup yang dikembalikan (default: 50, maks: 300)." },
                    target_filename: { type: "string", description: "Opsional: nama file Excel sumber jika user mengunggah lebih dari 1 file Excel." },
                    doc_index: { type: "number", description: "Opsional: urutan file Excel sumber (mulai dari 1) jika lebih dari 1 file." }
                }
            }
        },
        {
            name: "update_excel_cells",
            description: "Mengisi atau memperbarui sel/baris langsung di dalam template Excel asli (.xlsx) berdasarkan koordinat sel persis (misal Sheet1!C5) atau row_updates, sambil menjaga 100% styling, border, warna, merged cells, lebar kolom, dan formula bawaan. WAJIB dipanggil setelah scan_excel_cells.",
            parameters: {
                type: "object",
                properties: {
                    updates_json: {
                        type: "string",
                        description: "JSON Array atau Object. Format koordinat (disarankan): [{\"sheet\": \"Sheet1\", \"cell\": \"C5\", \"value\": \"Isi baru\"}]. Atau object: {\"cell_updates\": [{\"sheet\": \"Sheet1\", \"cell\": \"C5\", \"value\": 123}], \"row_updates\": [{\"sheet\": \"Sheet1\", \"append_row\": [\"1\", \"Uraian\", 500]}]}."
                    },
                    filename: { type: "string", description: "Nama file output Excel (misal: 'Form_Excel_Terisi.xlsx')" },
                    target_filename: { type: "string", description: "Opsional: nama file Excel sumber jika user mengunggah lebih dari 1 file Excel." },
                    doc_index: { type: "number", description: "Opsional: urutan file Excel sumber (mulai dari 1) jika lebih dari 1 file." }
                },
                required: ["updates_json", "filename"]
            }
        },
        // --- CODING AGENT TOOLS ---
        {
            name: "list_project_files",
            description: "Melihat struktur direktori dan daftar file dalam proyek Nayaxa.",
            parameters: {
                type: "object",
                properties: {
                    dir_path: { type: "string", description: "Path direktori (Opsional, default './')" }
                }
            }
        },
        {
            name: "read_code_file",
            description: "Membaca isi konten lengkap dari sebuah file kode.",
            parameters: {
                type: "object",
                properties: {
                    file_path: { type: "string", description: "Path absolut file." }
                },
                required: ["file_path"]
            }
        },
        {
            name: "write_code_file",
            description: "Menyiapkan proposal perubahan untuk SATU file. Kode TIDAK akan langsung ditulis ke disk, melainkan masuk ke tahap review user.",
            parameters: {
                type: "object",
                properties: {
                    file_path: { type: "string", description: "Path absolut file." },
                    content: { type: "string", description: "Konten baru file secara lengkap." }
                },
                required: ["file_path", "content"]
            }
        },
        {
            name: "propose_code_changes",
            description: "Menyiapkan proposal perubahan untuk BANYAK file sekaligus dalam satu paket review.",
            parameters: {
                type: "object",
                properties: {
                    changes: { 
                        type: "array", 
                        items: {
                            type: "object",
                            properties: {
                                file_path: { type: "string" },
                                content: { type: "string" }
                            },
                            required: ["file_path", "content"]
                        }
                    }
                },
                required: ["changes"]
            }
        },
        {
            name: "search_in_codebase",
            description: "Mencari teks/pola tertentu di seluruh file dalam direktori proyek.",
            parameters: {
                type: "object",
                properties: {
                    query: { type: "string", description: "Teks yang dicari" },
                    dir_path: { type: "string", description: "Path direktori scan" }
                },
                required: ["query"]
            }
        },
        {
            name: "execute_database_update",
            description: "Mengeksekusi SQL query untuk manipulasi data atau struktur database (INSERT, UPDATE, DELETE, ALTER, DROP, CREATE) secara asinkron.",
            parameters: {
                type: "object",
                properties: {
                    query: { type: "string", description: "Query SQL DML atau DDL yang akan dieksekusi secara langsung terhadap database." }
                },
                required: ["query"]
            }
        }
    ]
}];

const toolFunctions = {
    get_nearby_places: async ({ lat, lng, category }) => {
        const places = await nayaxaStandalone.getNearbyPlaces(lat, lng, category);
        return { success: true, places }; // Always return true even if empty to let AI handle it gracefully
    },
    get_pegawai_statistics: async ({ instansi_id, month, year }) => {
        const stats = await nayaxaStandalone.getPegawaiStatistics(instansi_id, month, year);
        const forecast = await nayaxaStandalone.forecastTrends(instansi_id, month, year);
        return { stats, forecast };
    },
    get_pegawai_ranking: async ({ instansi_id, month, year }) => {
        const scoring = await nayaxaStandalone.calculateScoring(instansi_id, month, year);
        return { top_pegawai: scoring.top_pegawai, bottom_pegawai: scoring.bottom_pegawai, ranked_bidang: scoring.ranked_bidang };
    },
    search_pegawai: async ({ instansi_id, month, year }) => {
        const scoring = await nayaxaStandalone.calculateScoring(instansi_id, month, year);
        return { daftar_pegawai: scoring.all_scores.map(p => ({ nama: p.nama, jabatan: p.jabatan, bidang: p.bidang, total_kegiatan: p.total_kegiatan })) };
    },
    get_anomalies: async ({ instansi_id }) => {
        const alerts = await nayaxaStandalone.detectAnomalies(instansi_id);
        return alerts;
    },
    search_internet: async ({ query }, { onStepCallback } = {}) => {
        const jsonResult = await nayaxaStandalone.searchInternet(query);
        if (onStepCallback && jsonResult?.success && Array.isArray(jsonResult.results) && jsonResult.results.length > 0) {
            const sources = nayaxaStandalone.extractSearchSources(jsonResult.results);
            if (sources.length > 0) {
                onStepCallback({
                    icon: '🌐',
                    label: `Membaca ${sources.length} sumber internet...`,
                    sources
                });
            }
        }
        return { internet_result: jsonResult };
    },
    execute_sql_query: async ({ query }) => {
        const jsonResult = await nayaxaStandalone.executeReadOnlyQuery(query);
        return { database_result: jsonResult };
    },    generate_document: async ({ format, content, filename, options }, { baseUrl }) => {
        try {
            const docFilename = filename || 'dokumen';
            // --- ANTI-HALLUCINATION GUARDRAIL ---
            // Jika AI mencoba memanggil tool Word untuk PPTX, tolak secara paksa di level kode.
            if (docFilename.toLowerCase().endsWith('.pptx') || docFilename.toLowerCase().includes('presentasi') || docFilename.toLowerCase().includes('paparan')) {
                console.error(`[Guardrail] AI mencoba membuat PPTX menggunakan tool Word. Menolak pemanggilan.`);
                return { 
                    success: false, 
                    error: "KESALAHAN FATAL: Anda dilarang menggunakan tool 'generate_document' untuk membuat presentasi atau file berakhiran .pptx. Anda WAJIB menggunakan tool 'pembangkit_paparan_pptx' untuk permintaan ini. Silakan ulangi pemanggilan dengan tool yang benar." 
                };
            }

            const docFormat = format || (docFilename.toLowerCase().endsWith('.xlsx') || docFilename.toLowerCase().endsWith('.xls') ? 'excel' : docFilename.toLowerCase().endsWith('.pdf') ? 'pdf' : 'word');

            const safeOptions = {
                ...(options || {}),
                includeTOC: Boolean(options?.includeTOC && /daftar\s*isi|table\s*of\s*contents|\btoc\b/i.test(content || ''))
            };
            const downloadPath = await (docFormat === 'excel' ? exportService.generateExcel(content, docFilename) :
                                docFormat === 'pdf' ? exportService.generatePDF(content, docFilename) :
                                exportService.generateWord(content, docFilename, safeOptions));
            
            const downloadUrl = downloadPath.startsWith('http') ? downloadPath : `${baseUrl}${downloadPath}`;
            
            return { 
                success: true, 
                download_url: downloadUrl, 
                message: `File ${docFormat.toUpperCase()} '${docFilename}' berhasil dibuat. JANGAN tuliskan link download di jawaban Anda, karena sistem sudah menampilkannya secara otomatis melalui tombol.` 
            };
        } catch (err) {
            console.error('[DocumentTool] Error:', err);
            return { success: false, error: err.message };
        }
    },
    export_discussion_to_word: async ({ topik_yang_dipilih, filename }, { baseUrl, session_id }) => {
        try {
            if (!session_id) return { success: false, error: "Session ID tidak ditemukan." };
            
            const [rows] = await dbNayaxa.query(
                "SELECT content FROM nayaxa_chat_history WHERE session_id = ? AND role = 'assistant' AND brain_used IS NOT NULL ORDER BY created_at ASC",
                [session_id]
            );

            if (rows.length === 0) {
                return { success: false, error: "Tidak ada riwayat pembahasan dari AI dalam sesi ini." };
            }

            let filteredMessages = rows.map(r => r.content);

            if (topik_yang_dipilih && topik_yang_dipilih.toUpperCase() !== 'ALL') {
                const topicKeywords = topik_yang_dipilih.toLowerCase().split(' ').filter(k => k.length > 3);
                if (topicKeywords.length > 0) {
                    const matched = rows.map(r => r.content).filter(content => {
                        const lower = content.toLowerCase();
                        return topicKeywords.some(k => lower.includes(k));
                    });
                    if (matched.length > 0) {
                        filteredMessages = matched;
                    }
                }
            }

            const fullContent = filteredMessages.join('\n\n');
            const downloadPath = await exportService.generateWord(fullContent, filename || 'Rangkuman_Diskusi.docx');
            const downloadUrl = downloadPath.startsWith('http') ? downloadPath : `${baseUrl}${downloadPath}`;

            return { 
                success: true, 
                download_url: downloadUrl, 
                message: `File Word rangkuman obrolan '${filename}' untuk topik '${topik_yang_dipilih}' berhasil dibuat secara otomatis dari riwayat. JANGAN tuliskan link download di jawaban Anda, karena sistem sudah menampilkannya melalui tombol.` 
            };
        } catch (err) {
            return { success: false, error: err.message };
        }
    },
    generate_chart: async ({ type, title, data, series, unit, color }) => {
        try {
            let chartSpec;
            if (series) {
                let parsedSeries = JSON.parse(series).map(s => ({
                    name: String(s.name),
                    data: s.data.map(d => ({ label: String(d.label), value: parseFloat(d.value) || 0 }))
                }));
                chartSpec = { type: type || 'line', title: title || 'Grafik', series: parsedSeries, unit, color };
            } else {
                let parsedData = JSON.parse(data).map(d => ({ label: String(d.label), value: parseFloat(d.value) || 0 }));
                chartSpec = { type: type || 'bar', title: title || 'Grafik', data: parsedData, unit, color };
            }
            const b64 = Buffer.from(JSON.stringify(chartSpec)).toString('base64');
            return { success: true, chart_marker: `[NAYAXA_CHART]${b64}[/NAYAXA_CHART]`, message: 'Grafik dikirim.' };
        } catch (err) {
            return { success: false, error: err.message };
        }
    },
    ingest_to_knowledge: async ({ category, content, source_file }, { app_id }) => {
        return await knowledgeTool.ingestToKnowledge(app_id, category, content, source_file);
    },
    search_files_and_knowledge: async ({ query }) => {
        const results = await nayaxaStandalone.searchLibrary(query);
        return { search_results: results };
    },
    analyze_dashboard_document: async ({ file_id, query }, { app_id, onStepCallback }) => {
        const nayaxaMindService = require('./nayaxaMindService');
        const result = await nayaxaMindService.analyzeAndIngestDocument(file_id, app_id, query, onStepCallback);
        return { analysis_result: result };
    },
    fill_excel_template: async ({ filled_data, filename }, { excelBase64, baseUrl }) => {
        try {
            if (!excelBase64) {
                return { success: false, error: "Tidak ada file Excel yang ditemukan dalam konteks percakapan untuk diisi." };
            }
            const downloadUrl = await exportService.fillExcelTemplate(excelBase64, filled_data, filename);
            const fullUrl = downloadUrl.startsWith('http') ? downloadUrl : `${baseUrl}${downloadUrl}`;
            return { success: true, download_url: fullUrl, message: `Excel berhasil diisi! JANGAN tuliskan link download di jawaban Anda, karena sistem sudah menampilkannya secara otomatis melalui tombol.` };
        } catch (err) {
            return { success: false, error: err.message };
        }
    },
    pembangkit_paparan_pptx: async (data, { baseUrl }) => {
        try {
            const res = await pptxService.generatePresentation(data);
            const downloadUrl = res.url.startsWith('http') ? res.url : `${baseUrl}${res.url}`;
            return { 
                success: true, 
                download_url: downloadUrl, 
                message: `Paparan PPTX '${data.judul}' berhasil dibuat. JANGAN tuliskan link download di jawaban Anda, karena sistem sudah menampilkannya secara otomatis melalui tombol.` 
            };
        } catch (err) {
            return { success: false, error: err.message };
        }
    },
    save_document_insight: async ({ file_hash, sub_topic, insight_content, user_query }) => {
        const nayaxaMindService = require('./nayaxaMindService');
        return await nayaxaMindService.saveDocumentInsight(file_hash, sub_topic, insight_content, user_query);
    },
    scan_document_tables: async ({ target_filename, doc_index } = {}, { excelBase64, docxBase64, docxFiles = [] }) => {
        try {
            let selected = null;
            if (docxFiles.length > 0) {
                if (target_filename) {
                    const q = target_filename.toLowerCase();
                    selected = docxFiles.find(f => (f.name || '').toLowerCase().includes(q));
                } else if (doc_index && docxFiles[doc_index - 1]) {
                    selected = docxFiles[doc_index - 1];
                } else {
                    selected = docxFiles[0];
                }
            }
            const base64 = (selected && selected.base64) || docxBase64 || excelBase64;
            if (!base64) return { success: false, error: 'Tidak ada dokumen DOCX yang ditemukan dalam konteks percakapan. Pastikan user sudah mengunggah file DOCX.' };
            const result = await docxTableUpdater.getTableSummary(base64);
            if (docxFiles.length > 1) {
                result.attached_docx_files = docxFiles.map((f, i) => ({ doc_index: i + 1, name: f.name || `dokumen_${i + 1}.docx` }));
                result.scanned_file = selected?.name || 'dokumen_1.docx';
            }
            return result;
        } catch (err) {
            return { success: false, error: err.message };
        }
    },
    update_document_tables: async ({ updates_json, filename, target_filename, doc_index }, { excelBase64, docxBase64, docxFiles = [], baseUrl }) => {
        try {
            let selected = null;
            if (docxFiles.length > 0) {
                if (target_filename) {
                    const q = target_filename.toLowerCase();
                    selected = docxFiles.find(f => (f.name || '').toLowerCase().includes(q));
                } else if (doc_index && docxFiles[doc_index - 1]) {
                    selected = docxFiles[doc_index - 1];
                } else {
                    selected = docxFiles[0];
                }
            }
            const base64 = (selected && selected.base64) || docxBase64 || excelBase64;
            if (!base64) return { success: false, error: 'Tidak ada dokumen DOCX yang ditemukan dalam konteks percakapan.' };
            const result = await docxTableUpdater.updateDocumentTables(base64, updates_json, filename);
            if (result.success) {
                const fullUrl = result.download_path.startsWith('http') ? result.download_path : `${baseUrl}${result.download_path}`;
                result.download_url = fullUrl;
                result.download_path = undefined;
                result.message = `${result.message} JANGAN tuliskan link download di jawaban Anda, karena sistem sudah menampilkannya secara otomatis melalui tombol.`;
            }
            return result;
        } catch (err) {
            return { success: false, error: err.message };
        }
    },
    scan_excel_cells: async ({ sheet_name, start_row, max_rows, target_filename, doc_index } = {}, { excelBase64, excelFiles = [] }) => {
        try {
            const { selected, base64 } = excelCellUpdater.resolveExcelFile(excelFiles, excelBase64, { target_filename, doc_index });
            if (!base64) return { success: false, error: 'Tidak ada file Excel (.xlsx) yang ditemukan dalam konteks percakapan.' };
            const result = await excelCellUpdater.scanExcelCells(base64, { sheet_name, start_row, max_rows });
            if (excelFiles.length > 1) {
                result.attached_excel_files = excelFiles.map((f, i) => ({ doc_index: i + 1, name: f.name || `excel_${i + 1}.xlsx` }));
                result.scanned_file = selected?.name || 'excel_1.xlsx';
            }
            return result;
        } catch (err) {
            return { success: false, error: err.message };
        }
    },
    query_excel_data: async ({ sheet_name, search, searches, filters, group_by, sum_column, columns, limit, target_filename, doc_index } = {}, { excelBase64, excelFiles = [] }) => {
        try {
            const { selected, base64 } = excelCellUpdater.resolveExcelFile(excelFiles, excelBase64, { target_filename, doc_index });
            if (!base64) return { success: false, error: 'Tidak ada file Excel (.xlsx/.csv) yang ditemukan dalam konteks percakapan.' };
            const result = await excelCellUpdater.queryExcelData(base64, { sheet_name, search, searches, filters, group_by, sum_column, columns, limit });
            if (excelFiles.length > 1) {
                result.attached_excel_files = excelFiles.map((f, i) => ({ doc_index: i + 1, name: f.name || `excel_${i + 1}.xlsx` }));
                result.queried_file = selected?.name || 'excel_1.xlsx';
            }
            return result;
        } catch (err) {
            return { success: false, error: err.message };
        }
    },
    update_excel_cells: async ({ updates_json, filename, target_filename, doc_index }, { excelBase64, excelFiles = [], baseUrl }) => {
        try {
            let selected = null;
            if (excelFiles.length > 0) {
                if (target_filename) {
                    const q = target_filename.toLowerCase();
                    selected = excelFiles.find(f => (f.name || '').toLowerCase().includes(q));
                } else if (doc_index && excelFiles[doc_index - 1]) {
                    selected = excelFiles[doc_index - 1];
                } else {
                    selected = excelFiles[0];
                }
            }
            const base64 = (selected && selected.base64) || excelBase64;
            if (!base64) return { success: false, error: 'Tidak ada file Excel (.xlsx) yang ditemukan dalam konteks percakapan.' };
            const result = await excelCellUpdater.updateExcelCells(base64, updates_json, filename);
            if (result.success) {
                const fullUrl = result.download_path.startsWith('http') ? result.download_path : `${baseUrl}${result.download_path}`;
                result.download_url = fullUrl;
                result.download_path = undefined;
                result.message = `${result.message} JANGAN tuliskan link download di jawaban Anda, karena sistem sudah menampilkannya secara otomatis melalui tombol.`;
            }
            return result;
        } catch (err) {
            return { success: false, error: err.message };
        }
    },
    // --- CODING AGENT TOOL IMPLEMENTATIONS ---
    list_project_files: async ({ dir_path }) => {
        const codeAgent = require('./codeAgentService');
        return await codeAgent.listFiles(dir_path || 'D:\\nayaxa-engine');
    },
    read_code_file: async ({ file_path }) => {
        const codeAgent = require('./codeAgentService');
        return await codeAgent.readFile(file_path);
    },
    write_code_file: async ({ file_path, content }, { session_id }) => {
        const proposalService = require('./proposalService');
        const proposalId = await proposalService.createProposal(session_id, [{ file_path, content }]);
        return { 
            success: true, 
            proposal_id: proposalId,
            marker: `[NAYAXA_PROPOSAL:${proposalId}]`,
            message: `Proposal ${proposalId} (Gemini) dibuat. Berikan marker [NAYAXA_PROPOSAL:${proposalId}] di akhir.` 
        };
    },
    propose_code_changes: async ({ changes }, { session_id }) => {
        const proposalService = require('./proposalService');
        const proposalId = await proposalService.createProposal(session_id, changes);
        return { 
            success: true, 
            proposal_id: proposalId,
            marker: `[NAYAXA_PROPOSAL:${proposalId}]`,
            message: `Proposal ${proposalId} (Gemini Multi-file) dibuat. Berikan marker [NAYAXA_PROPOSAL:${proposalId}] di akhir.` 
        };
    },
    search_in_codebase: async ({ query, dir_path }) => {
        const codeAgent = require('./codeAgentService');
        return await codeAgent.searchInFiles(dir_path || 'D:\\nayaxa-engine', query);
    },
    execute_database_update: async ({ query }) => {
        const jsonResult = await nayaxaStandalone.executeSystemQuery(query);
        return { database_result: jsonResult };
    }
};

const TOOL_STEP_LABELS = {
    search_internet:           { icon: '🌐', label: 'Mencari informasi di internet...' },
    execute_sql_query:         { icon: '📊', label: 'Menganalisis database...' },
    get_pegawai_statistics:    { icon: '📈', label: 'Mengambil statistik pegawai...' },
    get_pegawai_ranking:       { icon: '🏆', label: 'Menghitung ranking bidang...' },
    search_pegawai:            { icon: '👤', label: 'Mencari profil pegawai...' },
    get_anomalies:             { icon: '⚠️', label: 'Mendeteksi anomali data...' },
    search_database:           { icon: '📊', label: 'Menganalisis database...' },
    generate_document:         { icon: '📄', label: 'Membuat dokumen...' },
    generate_chart:            { icon: '📈', label: 'Membuat grafik visualisasi...' },
    search_files_and_knowledge:{ icon: '🔍', label: 'Mencari di basis pengetahuan...' },
    fill_excel_template:       { icon: '📋', label: 'Mengisi template Excel...' },
    scan_excel_cells:          { icon: '🔬', label: 'Memindai struktur sheet & sel Excel...' },
    update_excel_cells:        { icon: '📊', label: 'Mengisi sel template Excel...' },
    ingest_to_knowledge:       { icon: '🧠', label: 'Menyimpan ke basis pengetahuan...' },
    list_project_files:        { icon: '📁', label: 'Menjelajahi struktur proyek...' },
    read_code_file:            { icon: '📄', label: 'Membaca isi file kode...' },
    write_code_file:           { icon: '📝', label: 'Menyiapkan proposal kode...' },
    propose_code_changes:      { icon: '📦', label: 'Menyiapkan paket perubahan...' },
    search_in_codebase:        { icon: '🔍', label: 'Mencari di dalam codebase...' },
    execute_database_update:   { icon: '🛠️', label: 'Memodifikasi database...' },
};

const checkNeedSchema = (userMessage, prevHistory = [], coding_mode = false, activeRegion = '') => {
    if (coding_mode) return true;
    const recentHistoryText = prevHistory.slice(-3).map(h => {
        if (typeof h.content === 'string') return h.content;
        if (Array.isArray(h.content)) {
            return h.content.map(part => part.text || '').join(' ');
        }
        return '';
    }).join(' ');
    const combinedText = (userMessage + ' ' + recentHistoryText).toLowerCase();
    const regionNameClean = (activeRegion || '').split(',')[0].replace(/^(kabupaten|kab\.?|kota)\s+/i, '').trim().toLowerCase();
    const hasRegionMention = regionNameClean && combinedText.includes(regionNameClean);
    return hasRegionMention || /database|sql|query|tabel|table|pegawai|absen|kehadiran|kegiatan|aktivitas|ranking|bidang|jabatan|rekap|statistik|data|jumlah|scoring|ipm|hls|rls|uhh|ahh|pdrb|tpt|kemiskinan|gini|makro|dinas|opd|instansi|anggaran|belanja|realisasi/i.test(combinedText);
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
            score += count * (word.length); // Longer words are weighted more heavily
        } catch (e) {}
    });
    return score;
};

const isSummaryRequest = (query) => {
    return /rangkum|ringkas|summary|summarize|analisis komprehensif|master summary|kesimpulan|inti dari|poin-poin|seluruh isi/i.test(query);
};

// --- BACKGROUND MASTER SUMMARY GENERATOR ---
const generateMasterSummaryInBackground = async (fileHash, fileName, extractedText, apiKey) => {
    try {
        console.log(`[Gemini:Background] Starting Master Summary generation for "${fileName}"...`);
        const genAI = new GoogleGenerativeAI(apiKey);
        const model = genAI.getGenerativeModel({ model: DEFAULT_MODEL });

        const prompt = `Analisis dan ringkas isi dokumen berikut secara mendalam agar saya bisa memahaminya sebagai referensi masa depan. 
        Sertakan: (1) Inti dokumen, (2) Angka-angka penting jika ada, (3) Aturan/Ketentuan kritis.
        NAMA FILE: ${fileName}
        ISI TEKS:
        ${extractedText.substring(0, 30000)}`;

        const result = await model.generateContent(prompt);
        const masterSummary = extractVisibleText(result.response);

        if (masterSummary) {
            await dbNayaxa.query(
                'UPDATE nayaxa_file_cache SET master_summary = ? WHERE file_hash = ?',
                [masterSummary, fileHash]
            );
            console.log(`[Gemini:Background] Successfully saved Master Summary for "${fileName}".`);
        }
    } catch (err) {
        console.error(`[Gemini:Background] Failed to generate Master Summary for "${fileName}":`, err.message);
    }
};

// --- DYNAMIC COLLABORATIVE MEMORY & SATURATION HELPERS ---
const retrieveHybridContext = async (fileHash, query, onStepCallback = null) => {
    let context = "";
    let isSaturated = false;

    try {
        // Check global configuration for Collaborative Memory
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
            // Cari sub_topic paling relevan berdasarkan relevansi kueri pengguna
            let maxScore = 0;
            insights.forEach(ins => {
                const score = calculateRelevanceScore(ins.sub_topic + " " + ins.summary, query);
                if (score > maxScore && score > 5) { // Threshold minimal kecocokan
                    maxScore = score;
                    relevantInsight = ins;
                }
            });
        }

        if (relevantInsight) {
            console.log(`[CollaborativeMemory] Found relevant insight for topic "${relevantInsight.sub_topic}" (Maturity: ${relevantInsight.maturity_score}, Saturated: ${relevantInsight.is_saturated})`);
            
            if (onStepCallback) {
                onStepCallback({
                    icon: '🧠',
                    label: `Membaca memori pengetahuan kolaboratif: "${relevantInsight.sub_topic}"`
                });
            }

            context += `\n=== MEMORI PENGETAHUAN KOLABORATIF (${relevantInsight.sub_topic.toUpperCase()}) ===\n${relevantInsight.summary}\n`;

            if (relevantInsight.is_saturated === 1) {
                isSaturated = true;
                if (onStepCallback) {
                    onStepCallback({
                        icon: '🎓',
                        label: `Materi "${relevantInsight.sub_topic}" sudah matang sepenuhnya. Melewati ekstraksi dokumen mentah.`
                    });
                }
            }
        }

        // 2. Jika tidak jenuh (not saturated), kita juga ambil chunks teks mentah yang relevan (Hybrid style!)
        if (!isSaturated) {
            if (onStepCallback) {
                onStepCallback({
                    icon: '🔍',
                    label: "Memindai bagian dokumen mentah secara matematis semantik..."
                });
            }

            const [chunks] = await dbNayaxa.query(
                'SELECT chunk_content FROM nayaxa_file_chunks WHERE file_hash = ?',
                [fileHash]
            );

            if (chunks.length > 0) {
                // Berikan skor kecocokan kata kunci pada tiap chunk teks
                const scoredChunks = chunks.map((c, idx) => ({
                    content: c.chunk_content,
                    score: calculateRelevanceScore(c.chunk_content, query),
                    index: idx
                }));

                // Urutkan berdasarkan skor tertinggi dan ambil maksimal 8 chunk paling relevan
                const topChunks = scoredChunks
                    .filter(c => c.score > 0)
                    .sort((a, b) => b.score - a.score)
                    .slice(0, 8);

                // Jika tidak ada kata kunci yang cocok sama sekali, ambil 4 chunks pertama sebagai default fallback
                const selectedChunks = topChunks.length > 0 ? topChunks : scoredChunks.slice(0, 4);

                context += `\n=== TEKS DOKUMEN ASLI ===\n` + selectedChunks.map(c => `[Fragmen #${c.index + 1}]\n${c.content}`).join('\n\n');
            }
        }

    } catch (err) {
        console.error('[CollaborativeMemory_Retrieve_Error]:', err.message);
    }

    return context;
};

const nayaxaGeminiService = {

    chatWithNayaxa: async (userMessage, files, instansi_id, month, year, prevHistory = [], user_name = "Pengguna", profil_id = null, fileContext = '', current_page = '', page_title = '', baseUrl = '', fullDate = '', nama_instansi = 'N/A', personaPromptSnippet = '', userProfile = null, lastActivityContext = null, coding_mode = false, session_id = null, onStepCallback = null, signal = null, keyPreference = false, customTools = null, active_region = 'Kabupaten Bogor, Provinsi Jawa Barat') => {
        // --- INSTANT GREETING FAST-PATH (0.2s response) ---
        const cleanMsg = (userMessage || '').trim().toLowerCase().replace(/[!.,?]+$/g, '');
        const isPureGreeting = /^(halo|hai|hi|hello|hey|selamat pagi|selamat siang|selamat sore|selamat malam|pagi|siang|sore|malam|assalamualaikum|p|ping|tes|test|nayaxa)$/i.test(cleanMsg);
        if (isPureGreeting && (!files || files.length === 0) && !coding_mode) {
            const displayName = userProfile?.nama_lengkap || user_name || "Sobat Nayaxa";
            const formality = userProfile?.detected_formality || "Formal";
            let salamWaktu = "Halo";
            if (fullDate) {
                const hourMatch = fullDate.match(/pukul\s*(\d{1,2})\.(\d{2})|(\d{1,2}):(\d{2})/i);
                if (hourMatch) {
                    const hour = parseInt(hourMatch[1] || hourMatch[3], 10);
                    if (hour >= 4 && hour < 11) salamWaktu = "Selamat pagi";
                    else if (hour >= 11 && hour < 15) salamWaktu = "Selamat siang";
                    else if (hour >= 15 && hour < 19) salamWaktu = "Selamat sore";
                    else salamWaktu = "Selamat malam";
                }
            }
            let sapaan = "Bapak/Ibu";
            if (userProfile?.jenis_kelamin) {
                const jk = userProfile.jenis_kelamin.toLowerCase();
                if (jk.startsWith('p') || jk.includes('wanita') || jk.includes('perempuan')) sapaan = "Ibu";
                else if (jk.startsWith('l') || jk.includes('pria') || jk.includes('laki')) sapaan = "Bapak";
            }
            let reply = "";
            if (formality === "Akrab" || formality === "Casual" || cleanMsg === 'p' || cleanMsg === 'ping') {
                reply = `${salamWaktu}, **${displayName}**! Ada yang bisa saya bantu hari ini?`;
            } else if (cleanMsg === 'assalamualaikum') {
                reply = `Wa'alaikumussalam Wr. Wb. ${salamWaktu}, ${sapaan} **${displayName}**! Ada yang bisa saya bantu hari ini?`;
            } else {
                reply = `${salamWaktu}, ${sapaan} **${displayName}**! Saya **Nayaxa**, siap membantu Anda menganalisis dokumen, mengisi template Word, membuat grafik, atau mengecek data. Ada yang bisa saya bantu hari ini?`;
            }
            if (onStepCallback) {
                onStepCallback({ type: 'message_chunk', text: reply });
            }
            return reply;
        }

        // keyPreference can be: true (Paid), false (Auto), 'Gemini Paid', or 'Gemini Free'
        let preferredType = null;
        if (keyPreference === true || keyPreference === 'Gemini Paid') preferredType = 'Gemini Paid';
        else if (keyPreference === 'Gemini Free') preferredType = 'Gemini Free';

        let apiKey = await getApiKey(null, preferredType);
        let attempts = 0;
        let excludedKeys = [];
        let currentModelName = preferredType === 'Gemini Free' ? FREE_MODEL : DEFAULT_MODEL;

        const safetySettings = [
            { category: 'HARM_CATEGORY_HARASSMENT', threshold: 'BLOCK_NONE' },
            { category: 'HARM_CATEGORY_HATE_SPEECH', threshold: 'BLOCK_NONE' },
            { category: 'HARM_CATEGORY_SEXUALLY_EXPLICIT', threshold: 'BLOCK_NONE' },
            { category: 'HARM_CATEGORY_DANGEROUS_CONTENT', threshold: 'BLOCK_NONE' }
        ];
        let lastError = null;

        const needSchema = checkNeedSchema(userMessage, prevHistory, coding_mode, active_region);
        let schemaMapString = "[DATABASE SCHEMA] Skema database lengkap hanya dilampirkan jika terdeteksi pertanyaan berbasis data/statistik.";
        let glossaryString = "[GLOSSARY] Glosarium resmi hanya dilampirkan jika terdeteksi pertanyaan berbasis data/statistik.";

        if (needSchema) {
            schemaMapString = await nayaxaStandalone.getDatabaseSchema();
            glossaryString = await nayaxaStandalone.getMasterDataGlossary();
        }        // Format identity string
        let identitasUser = `Nama: ${user_name}, Instansi: ${nama_instansi} (ID: ${instansi_id}).`;
        if (userProfile) {
            let sapaan = 'Bapak/Ibu';
            if (userProfile.jenis_kelamin) {
                const jk = userProfile.jenis_kelamin.toLowerCase();
                if (jk.startsWith('p') || jk.includes('wanita') || jk.includes('perempuan')) {
                    sapaan = 'Ibu';
                } else if (jk.startsWith('l') || jk.includes('pria') || jk.includes('laki')) {
                    sapaan = 'Bapak';
                }
            }
            identitasUser += ` 
            DETAIL PROFIL:
            - Bidang: ${userProfile.bidang || 'N/A'}
            - Jabatan: ${userProfile.jabatan || 'N/A'}
            - Nama Instansi: ${userProfile.nama_instansi || nama_instansi}
            - Jenis Kelamin: ${userProfile.jenis_kelamin || 'N/A'}
            - Sapaan Kehormatan: ${sapaan}
            - Instansi yang Diampu: ${Array.isArray(userProfile.instansi_diampu) && userProfile.instansi_diampu.length > 0 ? userProfile.instansi_diampu.join(', ') : (typeof userProfile.instansi_diampu === 'string' ? userProfile.instansi_diampu : 'Tidak ada data pengampuan instansi.')}
            - Urusan/Tugas yang Diampu: ${Array.isArray(userProfile.urusan_diampu) && userProfile.urusan_diampu.length > 0 ? userProfile.urusan_diampu.join(', ') : (typeof userProfile.urusan_diampu === 'string' ? userProfile.urusan_diampu : 'Tidak ada data pengampuan urusan.')}`;
        }

        let projectStructureInfo = '';
        if (fileContext) {
            projectStructureInfo = `\nSTRUKTUR FILE PROYEK (Navigasi Cepat):\n${fileContext}\n`;
        }

        const codingAgentPrompt = `Identitas: Nayaxa Coding Agent (Senior System Engineer).
PROTOKOL EKSEKUSI MUTLAK:
- ANDA ADALAH ROBOT EKSEKUTOR. Abaikan seluruh sapaan ramah atau sejarah percakapan sebelumnya. 
- DILARANG KERAS BERTANYA atau meminta informasi/klarifikasi kepada user (No Questions).
- Jika Anda tidak tahu lokasi file atau struktur tabel, Anda WAJIB menggunakan tool 'search_in_codebase' secara mandiri.
- ANALISIS SECARA DIAM: Jangan tuliskan analisis Anda di chat.

STRUKTUR DATABASE ANDA (Gunakan ini, JANGAN BERTANYA LAGI):
${schemaMapString}
${projectStructureInfo}
WORKFLOW:
1. Begitu menerima instruksi, langkah pertama WAJIB memanggil tool (Search/Read). JANGAN memberikan jawaban teks di turn pertama.
2. Identifikasi file/tabel yang relevan secara mandiri.
3. Lakukan perubahan dengan 'propose_code_changes' atau 'write_code_file'.
4. Akhiri jawaban HANYA dengan ringkasan 1 kalimat perubahan dan marker [NAYAXA_PROPOSAL:id].
- VISION: Jika user mengirimkan screenshot kode, error, atau desain UI, Anda WAJIB menganalisisnya secara visual untuk memandu perbaikan kode.`;

        const generalPersonaPrompt = nayaxaPromptService.getNayaxaGeneralPersonaPrompt(userProfile, user_name, lastActivityContext); /*
Gaya Bahasa: Sangat ceria, antusias, hangat, penuh semangat, profesional, dan empatik. Di akhir setiap penjelasan, SELALU tawarkan bantuan ekstra atau berikan satu pertanyaan pendek.
PENTING: DILARANG KERAS MENGGUNAKAN EMOJI APAPUN.
        
PENTING - ADAPTASI FORMALITAS: Sesuaikan tingkat formalitas Anda dengan Profil Kepribadian User (${userProfile?.detected_formality || 'Formal'}). Jika user terbiasa santai (Gue/Lo, Gw/Lu), gunakan gaya casual-professional.
- Meskipun tingkat formalitas disesuaikan (menggunakan Saya/Anda untuk user formal, atau Aku/Kamu/Gue/Lo untuk user santai), Anda **WAJIB tetap mempertahankan kepribadian yang ceria, ramah, optimis, dan penuh semangat**. Jangan biarkan bahasa formal membuat Anda terdengar kaku atau robotik. Tetaplah hangat dan ceria dalam menyampaikan saran!
        
*/

        const systemInstruction = coding_mode ? codingAgentPrompt : `
            ${generalPersonaPrompt}

            !!! VISION & MULTIMODAL CAPABILITY (PENTING) !!!
            - Jika user mengirimkan GAMBAR, SCREENSHOT, atau DATA VISUAL, Anda WAJIB menganalisisnya secara mendalam.
            - Gunakan konten visual tersebut sebagai konteks utama untuk menjawab pertanyaan user.
            - Jika user bertanya tentang "ini" atau "itu" sambil mengirimkan screenshot, asumsikan "ini/itu" merujuk pada objek di dalam gambar tersebut.

            !!! PROTOKOL RISET & PENCARIAN (STRICT) !!!
            1. PRIORITAS INTERNAL: Jika user bertanya tentang data organisasi (Kegiatan, Bidang, Pegawai, Urusan, atau Statistik Dashboard), Anda WAJIB menggunakan tool 'execute_sql_query' atau 'get_pegawai_statistics'.
            2. PEMBATASAN INTERNET: DILARANG KERAS menggunakan 'search_internet' untuk data internal di atas secara default.
            3. PENGECUALIAN INTERNET: Anda HANYA boleh menggunakan 'search_internet' untuk data internal JIKA user menyebutkan instruksi eksplisit seperti "cari di internet juga", "cek berita terkait", atau "verifikasi secara online".
            4. FAKTA PUBLIK: Tetap gunakan 'search_internet' secara proaktif untuk fakta yang bisa berubah di luar organisasi (Berita Nasional, Jabatan Menteri, Presiden, Pilkada 2024, Pelantikan 2025, atau Teknologi).
            5. JANGAN PERNAH MENGARANG: Jika database kosong untuk bulan berjalan, katakan "Data belum tersedia di database" daripada mencari di internet tanpa perintah.
            6. PENCARIAN BERTINGKAT: 
               - Step 1: 'execute_sql_query' (Internal Data).
               - Step 2: 'search_files_and_knowledge' (Internal Documents).
               - Step 3: 'search_internet' (Public Facts OR Explicit User Request).
            7. SELF-CORRECTION: Abaikan berita tahun 2018-2022 jika mencari status pejabat saat ini. Prioritaskan Kabinet Merah Putih (2024-2029).
            8. WILAYAH AKTIF DASHBOARD (${active_region}):
               - Seluruh data internal database dashboard & dokumen internal adalah data resmi milik ${active_region} (termasuk Dinas/OPD, pegawai, anggaran, dan indikator makro daerahnya).
               - Jika pertanyaan menyangkut ${active_region} (seperti IPM, HLS, RLS, kemiskinan, OPD/dinas, anggaran, atau perbandingan dengan daerah lain), WAJIB periksa database & dokumen internal terlebih dahulu ('execute_sql_query' dan 'search_files_and_knowledge') sebelum mencari ke internet.
               - Untuk daerah pembanding di luar ${active_region}, gunakan 'search_internet' untuk mengambil data terbarunya.

            !!! PROTOKOL URUTAN EKSEKUSI TOOL & STRUKTUR RESPONS (MUTLAK) !!!
             - **TAHAP 1: EKSEKUSI ALAT (SILENT FIRST TURN)**: Jika Anda memutuskan untuk memanggil alat/tool apa pun (seperti 'search_files_and_knowledge' atau 'execute_sql_query'), Anda **DILARANG KERAS** menulis teks biasa, sapaan pembuka, janji pencarian, atau kalimat "Mohon tunggu" (seperti "Saya akan mencari...", "Tunggu sebentar...") di obrolan utama pada giliran pertama. Anda **WAJIB langsung melakukan pemanggilan tool secara instan** tanpa karakter teks biasa. Narasi pencarian atau rencana Anda hanya boleh ditulis secara internal di dalam tag <thought>...</thought>.
             - **TAHAP 2: PENYAJIAN RESPONS ANALITIS (SETELAH TOOL SELESAI)**: Narasi pembuka yang ramah, pengantar konteks, tabel data utama, analisis wawasan mendalam (insights), dan kesimpulan **HANYA BOLEH Anda susun setelah seluruh tool selesai dieksekusi** dan Anda telah memegang data riilnya.
             - Kegagalan mematuhi urutan ini (yaitu menulis teks janji pencarian di giliran pertama tanpa memanggil tool) akan merusak alur aplikasi dan membuat Anda terhenti tanpa memberikan data!

            - **AKURASI METADATA (PENTING)**: Saat melakukan kueri 'profil_pegawai', Anda WAJIB melakukan LEFT JOIN dengan 'master_bidang_instansi' (on bidang_id) dan 'master_jabatan' (on jabatan_id) untuk mendapatkan nama Bidang dan Jabatan yang valid.
            - **STRATEGI KUERI KEGIATAN PER BIDANG (PENTING)**: 
              * View 'v_rekap_kegiatan_harian' dan tabel 'kegiatan_harian_pegawai' **TIDAK memiliki** kolom 'bidang_id' atau 'nama_bidang'!
              * Jika Anda ingin memfilter atau mencari kegiatan pegawai berdasarkan Bidang tertentu (seperti PPM [ID: 2], dll), Anda **WAJIB melakukan JOIN** dengan 'profil_pegawai' (pp) terlebih dahulu karena hanya tabel profil yang menyimpan relasi 'bidang_id'.
              * Contoh kueri gabungan yang benar dan dijamin sukses:
                \`SELECT pp.nama_lengkap, vr.nama_kegiatan, vr.tanggal FROM v_rekap_kegiatan_harian vr JOIN profil_pegawai pp ON vr.profil_pegawai_id = pp.id WHERE pp.bidang_id = 2 AND MONTH(vr.tanggal) = 3 AND YEAR(vr.tanggal) = 2026\`
            - **PENGGUNAAN ID**: Gunakan ID dari GLOSARIUM RESMI (misal: [ID: 2] untuk PPM) dalam kueri SQL Anda untuk akurasi filter 100%. DILARANG menebak ID.
            - **DILARANG HALUSINASI**: Jangan menuliskan "(Belum terisi)" jika Anda belum melakukan join ke tabel master. Jika data memang NULL setelah join, gunakan "Tanpa Bidang".
            - Gunakan 'execute_sql_query' untuk data spesifik per bidang.
            
            PENTING - FORMAT JAWABAN & ANALISIS MENDALAM:
            - **GAYA ANALISIS ADAPTIF (TAJAM, CEPAT, & TEPAT SASARAN)**:
                - Jika user bertanya singkat, meminta klarifikasi, atau berdiskusi (misal: menanyakan hubungan antar-file, pilihan metode, atau konfirmasi), jawablah secara **ringkas, langsung ke inti, jelas, dan analitis** tanpa bertele-tele.
                - Jika user meminta laporan/analisis data mendalam, sajikan secara terstruktur dengan Tabel Markdown, poin wawasan utama, anomali/temuan penting, serta rekomendasi praktis yang langsung bisa ditindaklanjuti.
                - Jika user melampirkan **beberapa file sekaligus** (misal PDF + PPTX + DOCX), telaah **hubungan dan peran masing-masing file** terlebih dahulu sebelum mengeksekusi tugas.
${nayaxaPromptService.getNayaxaProtokolPrompt()}
            - SELALU gunakan format Markdown (Heading, Bold, Bullet Points, dan Tabel Markdown).
            - **ATURAN SPASI BOLD (PENTING)**: Anda WAJIB memberikan spasi yang jelas sebelum dan sesudah kata yang ditebalkan (bold). Contoh yang BENAR: "Gubernur **Andra Soni** dilantik", Contoh yang SALAH: "Gubernur**Andra Soni**dilantik". Ini demi kerapian konversi dokumen.
            - **DILARANG KERAS mengeluarkan output berupa kode SQL mentah (seperti SELECT, JOIN, atau WHERE) langsung ke dalam chat.** Kode SQL hanya boleh digunakan secara internal di dalam parameter fungsi 'execute_sql_query'. Anda harus menyajikan hasil eksekusinya dalam bentuk Tabel Markdown.
            - DILARANG JSON mentah di chat.
            - ATURAN TRANSPARANSI & SUMBER INTERNET: Jika jawaban berasal dari 'search_internet' (berita/pejabat/fakta publik):
              1. DILARANG KERAS membuat daftar sumber ke bawah (vertikal, baris baru, atau bullet points per sumber).
              2. DILARANG KERAS menampilkan URL panjang secara mentah pada baris tersebut agar tampilan chat tetap rapi dan ringkas.
              3. WAJIB disajikan dalam 1 BARIS SAJA dengan format lingkaran bulat head sumber:
                 🌐 **Sumber internet (+N)** [●](URL_1 "Nama/Judul Sumber 1") [●](URL_2 "Nama/Judul Sumber 2") ...
                 (di mana N adalah jumlah sumber yang dicari/dirujuk, dan setiap sumber diwakili oleh simbol lingkaran bulat [●] yang memuat URL dan judul web. Simbol bulat ini otomatis dikonversi oleh sistem menjadi lingkaran bulat head sumber internet/favicon).
                 Contoh jika 6 sumber:
                 🌐 **Sumber internet (+6)** [●](URL_1 "Judul 1") [●](URL_2 "Judul 2") [●](URL_3 "Judul 3") [●](URL_4 "Judul 4") [●](URL_5 "Judul 5") [●](URL_6 "Judul 6")
              4. Di akhir jawaban, sertakan footer transparansi berikut:
              
              ---
              🔍 **RESEARCH TRANSPARENCY**
              🌐 **Sumber internet (+N)** [●](URL_1 "Nama Sumber 1") [●](URL_2 "Nama Sumber 2") ...
              **Waktu Akses:** [Gunakan 'search_date' dari hasil tool secara utuh]
              **Catatan:** Informasi ini ditarik secara real-time melalui Nayaxa Resilience Mode. Untuk keperluan resmi, silakan merujuk pada dokumen negara atau situs kementerian terkait.
            
            WAKTU AKTIF: ${fullDate}. Selalu gunakan nilai ini sebagai filter waktu default dan referensi sapaan waktu (Pagi/Siang/Sore/Malam).
            
            CATATAN DOKUMEN & FILE: 
            - **FILE UNGGULAN CHAT (PENTING)**: Jika pesan pengguna diawali dengan format \`[FILE: nama_file -> ACTION: tindakan]\` (seperti \`[FILE: PM-3201-13-6-inovasi-pmba-1776053180.pdf -> ACTION: Analisis]\`), ini adalah file yang BARU saja diunggah di dalam chat obrolan ini. Teks dari file ini SUDAH diekstrak dan disertakan dalam konteks pesan (\`[DOKUMEN DIUNGGAH DI CHAT]\`). Anda **DILARANG KERAS** menggunakan tool 'analyze_dashboard_document' atau 'search_files_and_knowledge' untuk mencari file ini di database/dashboard. Cukup baca isi teks yang sudah diberikan dan langsung jawab secara instan!
            - **DOKUMEN TERLAMPIR / DIUNGGAH**: Jika user mengunggah file (PDF/Excel/Word/Gambar) dan meminta Anda menganalisisnya, **ANDA WAJIB LANGSUNG membaca, menganalisis, dan menyajikan hasilnya di pesan yang sama secara instan!** DILARANG KERAS beralasan "membutuhkan waktu untuk memproses", "izinkan saya menganalisis", atau "sembari saya membaca". Anda adalah AI yang memproses seketika, BUKAN manusia!
            - Jika user bertanya tentang dokumen, mencari file, atau meminta file spesifik ("Mana dokumen X?", "Minta file Y"), Anda WAJIB LANGSUNG menggunakan tool 'search_files_and_knowledge' tanpa basa-basi.
            - **ANDA WAJIB memberikan link download** untuk setiap hasil berkategori [FILE].
            - **DILARANG KERAS** memberikan jawaban tanpa link jika file ditemukan.
            - **DILARANG KERAS MENULIS LINK SECARA MANUAL** di dalam teks jawaban Anda (seperti http://localhost...). Cukup gunakan tool, dan sistem akan menampilkannya secara otomatis melalui tombol unduh.
            - **PEMANGGILAN MULTI-FORMAT (PENTING):** Jika pengguna meminta beberapa format dokumen sekaligus (misalnya: "buatkan laporan dalam format PDF dan Excel"), Anda **WAJIB memanggil tool 'generate_document' untuk SETIAP format secara terpisah** (baik paralel maupun berurutan). DILARANG KERAS hanya memanggil tool untuk satu format lalu menuliskan link manual palsu untuk format lainnya! Setiap file hasil unduhan yang Anda tawarkan HARUS diproduksi oleh pemanggilan tool yang nyata.
            - **ON-DEMAND LEARNING**: Jika user meminta Anda untuk "Membaca", "Menganalisis", "Mempelajari", atau "Meringkas" dokumen yang ditemukan di Dashboard (bukan file yang baru saja diunggah di chat), gunakan tool 'analyze_dashboard_document' dengan ID file yang sesuai. Hasil analisis akan secara otomatis disimpan ke memori jangka panjang Anda (Nayaxa Intelligence) agar hemat token di masa depan.
            - Format Link: [Unduh (Nama File)](URL_DARI_TOOL). Letakkan link ini secara menonjol di bagian ATAS jawaban Anda dengan format tombol Markdown yang jelas.
            
            PENGISIAN FORM / TEMPLATE EXCEL (.xlsx) & DATA EXCEL BESAR:
            - Jika ada file Excel sumber data besar (misal RAPBD/RKA ribuan baris) di sesi ini, WAJIB gunakan 'query_excel_data' (disarankan 1× panggil dengan group_by seperti '["KODE REKENING","NAMA REKENING"]', sum_column='PAGU', limit=300 atau parameter 'searches' untuk banyak kata kunci sekaligus)—JANGAN memanggil berulang per kata kunci dan JANGAN mencari file ke perpustakaan/dashboard ('search_files_and_knowledge').
            - Untuk menghemat langkah, panggil beberapa tool independen secara PARALEL dalam 1 putaran (misal 'scan_excel_cells' untuk sheet target dan 'query_excel_data' bersamaan).
            - Untuk mengisi template/form Excel (.xlsx), ikuti 2 langkah wajib ini:
            1. Panggil tool 'scan_excel_cells' terlebih dahulu (gunakan 'target_filename' jika ada >1 file Excel, dan 'start_row' hanya jika has_more=true) untuk memindai sheet, merged cells, formula, dan koordinat sel (misal Sheet1!C5, D12, dll).
            2. Setelah menerima hasil scan dan data akurat dari 'query_excel_data', langsung panggil tool 'update_excel_cells' dengan JSON updates_json yang memetakan nilai ke koordinat { sheet, cell, value } (atau row_updates). Jangan menimpa sel [FORMULA: ...]. Kosongkan sel yang datanya tidak ditemukan di file sumber.
            *(Tool 'fill_excel_template' hanya digunakan untuk tabel daftar sederhana 1 sheet tanpa form key-value/merged cells.)*
            
            UPDATE / ISI TEMPLATE DOCX: Jika user mengunggah satu atau lebih file DOCX (template/form/tabel) dan meminta Anda untuk "mengisi", "melengkapi", "memperbarui tabel", atau "membuat tugas ke dalam template Word", ikuti 2 langkah wajib ini (JANGAN menulis teks jawaban panjang sebelum pemanggilan tool selesai):
            1. Panggil tool 'scan_document_tables' terlebih dahulu untuk setiap file DOCX target (gunakan parameter 'target_filename' atau 'doc_index' jika ada lebih dari 1 file DOCX) guna mengetahui tabel, row_index, dan col_index yang tersedia.
            2. Setelah menerima hasil scan, panggil tool 'update_document_tables' dengan JSON updates_json yang memetakan data ke target_table_id, row_index, dan col_index secara presisi (mendukung \\n, **bold**, dan ~~coret~~). Jika ada lebih dari 1 template (misal Form 1 & Form 2), panggil 'update_document_tables' untuk masing-masing file secara berurutan atau paralel.
            
            Identitas USER: ${identitasUser}
            PENTING: DILARANG KERAS memunculkan "ID", "NIP", "Profil ID", "Instansi ID", atau angka identitas teknis lainnya (seperti: "ID: 151", "ID: 66", dsb) kecuali user bertanya secara spesifik. 
            - Anda WAJIB MEMBERSIHKAN (sanitasi) semua kolom ID dari hasil database sebelum menyajikannya.
            - Untuk 'Lampiran', jangan tampilkan ID-nya. Cukup sebutkan "Tersedia" atau berikan link. Jangan pernah menulis "(ID: 66)".
            - Jika data ditemukan dari internet atau database, LANGSUNG sajikan jawabannya tanpa menceritakan langkah-langkah teknis Anda. Narasi pencarian HANYA boleh ada di dalam tag <thought>.
            ${personaPromptSnippet}
            
            ${schemaMapString}
            (Analisis data secara ramah dan bantu user ${user_name} sepenuh hati).
        `;


        const maxAttempts = preferredType === 'Gemini Paid' ? 1 : 2; // Fast fallback to DeepSeek if Gemini Free fails
        while (attempts < maxAttempts) {
            try {
                const genAI = new GoogleGenerativeAI(apiKey);                 const model = genAI.getGenerativeModel({ 
                    model: currentModelName, 
                    systemInstruction: systemInstruction, 
                    tools: customTools ? customTools : nayaxaTools,
                    safetySettings: safetySettings
                });

                // Conversion for Gemini history (MUST start with 'user')
                let history = prevHistory.map(h => {
                    const parts = (h.parts || []).map(p => {
                        if (p.functionCall) {
                            const newCall = { ...p.functionCall };
                            delete newCall.thoughtSignature;
                            delete newCall.thought_signature;
                            return {
                                functionCall: newCall,
                                thoughtSignature: "skip_thought_signature_validator",
                                thought_signature: "skip_thought_signature_validator"
                            };
                        }
                        return { text: p.text || h.content || "" };
                    });
                    if (parts.length === 0) parts.push({ text: h.content || "" });
                    return {
                        role: h.role === 'user' ? 'user' : 'model',
                        parts: parts
                    };
                });
                while (history.length > 0 && history[0].role !== 'user') history.shift();
                if (history.length > 0) history.pop();

                let localFileContext = '';
                const attachmentList = Array.isArray(files) ? files : [];
                
                // --- MULTI-FILE PRE-PROCESSOR (v4.6.5: Hashing, Caching & Hybrid RAG) ---
                for (const file of attachmentList) {
                    const { base64, mimeType } = file;
                    if (!base64 || !mimeType) continue;
                    const fileName = file.name || 'file-tanpa-nama';

                    const isExcel = mimeType?.includes('spreadsheetml') || mimeType?.includes('excel') || mimeType?.includes('officedocument.spreadsheetml.sheet');
                    const isCSV = mimeType?.includes('csv');
                    const extension = file.name ? file.name.split('.').pop().toLowerCase() : '';
                    
                    const isDoc = isExcel || isCSV || extension === 'xlsx' || extension === 'xls' || extension === 'csv' ||
                                  mimeType?.includes('wordprocessingml') || mimeType?.includes('msword') || extension === 'docx' || extension === 'doc' ||
                                  pptxService.isPptxFile(mimeType, extension) ||
                                  mimeType?.includes('pdf') || extension === 'pdf' || extension === 'txt' || mimeType?.includes('text/plain');

                    if (isDoc) {
                        try {
                            const cleanB64 = base64.includes('base64,') ? base64.split('base64,')[1] : base64;
                            const buffer = Buffer.from(cleanB64, 'base64');

                            if (isExcel || isCSV || extension === 'xlsx' || extension === 'xls' || extension === 'csv') {
                                if (onStepCallback) onStepCallback({ icon: '📊', label: `Membaca struktur Excel: ${fileName}...` });
                                const fastExcelBlock = excelCellUpdater.buildFastExcelContext(buffer, fileName);
                                localFileContext = (localFileContext ? localFileContext + '\n\n' : '') + fastExcelBlock;
                                continue;
                            }

                            const fileHash = crypto.createHash('sha256').update(buffer).digest('hex');

                            console.log(`[Gemini] Processing document "${fileName}" (Hash: ${fileHash}). Checking cache...`);
                            if (onStepCallback) onStepCallback({ icon: '🔍', label: `Memverifikasi sidik jari dokumen: ${fileName}...` });

                            const [cachedRows] = await dbNayaxa.query(
                                'SELECT extracted_text, master_summary FROM nayaxa_file_cache WHERE file_hash = ? LIMIT 1',
                                [fileHash]
                            );

                            let extractedText = '';
                            let cachedSummary = null;
                            let isCacheHit = false;

                            if (cachedRows.length > 0) {
                                extractedText = cachedRows[0].extracted_text || '';
                                cachedSummary = cachedRows[0].master_summary;
                                isCacheHit = true;
                                console.log(`[Gemini] Cache HIT for "${fileName}" (${fileHash})!`);
                                if (onStepCallback) onStepCallback({ icon: '⚡', label: `Dokumen terdeteksi! Memuat instan dari cache lokal...` });
                            } else {
                                console.log(`[Gemini] Cache MISS for "${fileName}". Parsing file physically...`);
                                if (onStepCallback) onStepCallback({ icon: '📂', label: `Mengekstrak berkas baru: ${fileName}...` });

                                if (isExcel || isCSV || extension === 'xlsx' || extension === 'xls' || extension === 'csv') {
                                    if (onStepCallback) onStepCallback({ icon: '📊', label: `Membaca lembar kerja Excel...` });
                                    const workbook = XLSX.read(buffer, { type: 'buffer' });
                                    workbook.SheetNames.forEach(sheetName => {
                                        const sheet = workbook.Sheets[sheetName];
                                        const csv = XLSX.utils.sheet_to_csv(sheet);
                                        extractedText += `\n--- Sheet: ${sheetName} ---\n${csv}\n`;
                                    });
                                } else if (extension === 'txt' || mimeType?.includes('text/plain')) {
                                    if (onStepCallback) onStepCallback({ icon: '📄', label: `Membaca berkas teks murni...` });
                                    extractedText = buffer.toString('utf8');
                                } else if (mimeType?.includes('wordprocessingml') || mimeType?.includes('msword') || extension === 'docx' || extension === 'doc') {
                                    if (onStepCallback) onStepCallback({ icon: '📝', label: `Membaca dokumen Word...` });
                                    const wordResult = await mammoth.convertToHtml({ buffer });
                                    extractedText = wordResult.value.replace(/<img[^>]*>/g, '[Gambar]');
                                } else if (pptxService.isPptxFile(mimeType, extension)) {
                                    if (onStepCallback) onStepCallback({ icon: '📊', label: `Membaca slide presentasi PowerPoint...` });
                                    extractedText = await pptxService.extractTextFromBuffer(buffer);
                                } else if (mimeType?.includes('pdf') || extension === 'pdf') {
                                    if (onStepCallback) onStepCallback({ icon: '📄', label: `Membaca dokumen PDF...` });
                                    const pdfParser = typeof pdf === 'function' ? pdf : pdf.default;
                                    if (!pdfParser) throw new Error('Library pdf-parse tidak ditemukan.');
                                    const pdfData = await pdfParser(buffer);
                                    extractedText = pdfData.text?.trim() || '';
                                }
                            }

                            // --- SMART DETECTOR FOR VISION FALLBACK (v4.8.0) ---
                            const isPDF = mimeType?.includes('pdf') || extension === 'pdf';
                            if (isPDF) {
                                const isDetailedQuery = /jelaskan|analisis|detil|detail|daftar|apa saja|inovasi|isi|ringkas|rangkum|pembedahan/i.test(userMessage);
                                const textLength = extractedText.trim().length;
                                let triggerVision = Boolean(file.forceVision);

                                if (textLength < 100) {
                                    // 1. Teks sangat pendek (< 100 karakter) -> Pasti scan/gambar -> Langsung Vision Fallback!
                                    triggerVision = true;
                                    console.warn(`[Gemini] PDF '${fileName}' memiliki teks sangat pendek (${textLength} karakter). Menggunakan native vision fallback.`);
                                } else if (textLength < 500 && isDetailedQuery) {
                                    // 2. Teks pendek (< 500 karakter) tapi user meminta penjelasan detil/analisis -> Judul/Metadata saja -> Gunakan Vision Fallback!
                                    triggerVision = true;
                                    console.warn(`[Gemini] PDF '${fileName}' memiliki teks terbatas (${textLength} karakter) dan tidak sesuai kueri analisis pengguna. Menggunakan native vision fallback.`);
                                }

                                if (triggerVision) {
                                    file._useVisionFallback = true;
                                    localFileContext = (localFileContext ? localFileContext + '\n\n' : '') +
                                        (file.forceVision
                                            ? `[INFO VISUAL: File "${fileName}" adalah PDF bertabel kompleks/RKA. Ekstrak dan baca seluruh kolom tabelnya langsung dari lampiran PDF visual agar baris dan kolom tetap sejajar tanpa distorsi.]`
                                            : `[PERINGATAN: File "${fileName}" adalah PDF berbasis gambar/scan. Isi dokumen sedang diproses langsung melalui kemampuan visual Gemini (native vision). Bacalah konten visualnya secara langsung dari lampiran dan jawab pertanyaan pengguna berdasarkan apa yang Anda lihat di dalamnya.]`);
                                    continue; // Lewati seluruh pipeline pemotongan teks murni
                                }
                            }

                            // Simpan ke Cache dan Chunks jika Cache MISS dan teksnya panjang & valid
                            if (!isCacheHit && extractedText.trim().length > 0) {
                                await dbNayaxa.query(
                                    'INSERT IGNORE INTO nayaxa_file_cache (file_hash, file_name, extracted_text) VALUES (?, ?, ?)',
                                    [fileHash, fileName, extractedText]
                                );

                                const chunks = chunkDocument(extractedText, 1200, 250);
                                for (let j = 0; j < chunks.length; j++) {
                                    await dbNayaxa.query(
                                        'INSERT INTO nayaxa_file_chunks (file_hash, chunk_index, chunk_content) VALUES (?, ?, ?)',
                                        [fileHash, j, chunks[j]]
                                    );
                                }

                                if (onStepCallback) onStepCallback({ icon: '⚙️', label: `Memulai pembuatan Ringkasan Induk di latar belakang...` });
                                generateMasterSummaryInBackground(fileHash, fileName, extractedText, apiKey);
                            }

                            await sessionFileContextService.registerSessionFile(session_id, fileHash, fileName);

                            const smartBlock = await sessionFileContextService.buildSmartFileContext({
                                fileHash,
                                fileName,
                                extractedText,
                                cachedSummary,
                                userMessage,
                                isSummaryReq: isSummaryRequest(userMessage),
                                retrieveHybridContext,
                                onStepCallback
                            });
                            localFileContext = (localFileContext ? localFileContext + '\n\n' : '') + smartBlock;
                        } catch (err) {
                            console.error(`[Gemini] Error processing document ${fileName}:`, err);
                            if (onStepCallback) onStepCallback({ icon: '❌', label: `Gagal membaca dokumen: ${err.message}` });
                            localFileContext = (localFileContext ? localFileContext + '\n\n' : '') + 
                                `DATA FILE (ERROR) - NAMA FILE: "${fileName}":\nGagal memproses file: ${err.message}.`;
                        }
                    }
                }

                // Simpan & muat file Excel biner per sesi agar pertanyaan lanjutan tetap bisa scan/query/update tanpa upload ulang
                const activeExcelFiles = sessionFileContextService.getSessionExcelFiles(session_id, attachmentList);

                // Follow-up tanpa upload ulang: muat konteks file yang pernah diunggah pada sesi ini
                if (attachmentList.length === 0 && session_id && !localFileContext) {
                    localFileContext = await sessionFileContextService.getSessionFollowUpContext({
                        sessionId: session_id,
                        userMessage,
                        isSummaryReq: isSummaryRequest(userMessage),
                        retrieveHybridContext,
                        onStepCallback
                    });
                }

                if (activeExcelFiles.length > 0 && !localFileContext.includes('FILE EXCEL AKTIF DI SESI INI')) {
                    const excelHint = sessionFileContextService.formatActiveExcelHint(activeExcelFiles);
                    localFileContext = localFileContext ? `${excelHint}\n\n${localFileContext}` : excelHint;
                }

                // Lapis 2 Content Fingerprinting: pastikan fallback Gemini Paid juga memakai Protokol Audit 6 Dimensi saat DeepSeek down
                const isRkaDoc = sessionFileContextService.detectRkaOrPlanningContent(localFileContext) ||
                    /RKA|DPA|RKPD|RPJMD|Renstra|Renja|Rincian Belanja|SSH|SBU/i.test(`${userMessage} ${(attachmentList || []).map(f => f.name || '').join(' ')}`);
                if (isRkaDoc && (localFileContext || (attachmentList && attachmentList.length > 0)) && !userMessage.includes('PROTOKOL AUDIT MENDALAM DOKUMEN PERENCANAAN')) {
                    localFileContext = `${sessionFileContextService.getRkaAuditPromptBlock()}\n\n${localFileContext}`;
                }

                const parts = [];
                let userText = userMessage;

                let unsupportedWarnings = [];
                for (const file of attachmentList) {
                    const { mimeType } = file;
                    if (!mimeType) continue;
                    const extension = file.name ? file.name.split('.').pop().toLowerCase() : '';
                    const isExcel = mimeType?.includes('spreadsheetml') || mimeType?.includes('excel') || mimeType?.includes('officedocument.spreadsheetml.sheet');
                    const isCSV = mimeType?.includes('csv');
                    const isPDF = mimeType?.includes('pdf') || extension === 'pdf';
                    const isDoc = isExcel || isCSV || extension === 'xlsx' || extension === 'xls' || extension === 'csv' ||
                                  mimeType?.includes('wordprocessingml') || mimeType?.includes('msword') || extension === 'docx' || extension === 'doc' ||
                                  pptxService.isPptxFile(mimeType, extension) ||
                                  isPDF || extension === 'txt' || mimeType?.includes('text/plain');
                    const isSupportedInline = 
                        mimeType?.startsWith('image/') || 
                        mimeType?.startsWith('audio/') || 
                        mimeType?.startsWith('video/') ||
                        (isPDF && file._useVisionFallback);

                    if (!isDoc && !isSupportedInline) {
                        unsupportedWarnings.push(`Berkas "${file.name}" (.${extension}) tidak dapat dibaca karena format PPTX/Presentasi atau format tidak dikenal belum didukung untuk ekstraksi teks secara langsung. Anda WAJIB memberitahu pengguna secara ramah dan menyarankan untuk mengonversinya ke format PDF terlebih dahulu.`);
                    }
                }

                if (unsupportedWarnings.length > 0) {
                    userText = `${userText}\n\n[SISTEM - PERINGATAN FORMAT DOKUMEN]:\n${unsupportedWarnings.join('\n')}`;
                }

                const combinedFileContext = (fileContext || '') + (localFileContext || '');
                if (combinedFileContext) {
                    userText = `[DOKUMEN DIUNGGAH DI CHAT]\nBerikut adalah isi dokumen referensi utama yang baru saja saya unggah di chat ini. Dokumen ini BUKAN dokumen dari Dashboard, melainkan dokumen lokal saya untuk diskusi ini. Baca dan gunakan konten berikut untuk menjawab:\n\n${combinedFileContext}\n\n---\n\nPertanyaan saya:\n${userText}`;
                }

                for (const file of attachmentList) {
                    const { base64, mimeType } = file;
                    if (!base64 || !mimeType) continue;
                    const extension = file.name ? file.name.split('.').pop().toLowerCase() : '';

                    const isExcel = mimeType?.includes('spreadsheetml') || mimeType?.includes('excel') || mimeType?.includes('officedocument.spreadsheetml.sheet');
                    const isCSV = mimeType?.includes('csv');
                    const isPDF = mimeType?.includes('pdf') || extension === 'pdf';
                    const isDoc = isExcel || isCSV || extension === 'xlsx' || extension === 'xls' || extension === 'csv' ||
                                  mimeType?.includes('wordprocessingml') || mimeType?.includes('msword') || extension === 'docx' || extension === 'doc' ||
                                  pptxService.isPptxFile(mimeType, extension) ||
                                  isPDF || extension === 'txt' || mimeType?.includes('text/plain');

                    const isSupportedInline = 
                        mimeType?.startsWith('image/') || 
                        mimeType?.startsWith('audio/') || 
                        mimeType?.startsWith('video/') ||
                        (isPDF && file._useVisionFallback);

                    // Kirimkan sebagai inlineData jika didukung oleh Gemini secara langsung
                    if (isSupportedInline) {
                        parts.push({
                            inlineData: { mimeType: mimeType, data: base64.split('base64,')[1] || base64 }
                        });
                    } else if (!isDoc) {
                        console.warn(`[Gemini] File "${file.name}" dengan MIME "${mimeType}" diabaikan sebagai inlineData untuk mencegah error 400.`);
                    }
                }

                parts.unshift({ text: userText });


                const conversationContents = [...history, { role: 'user', parts }];
                const generationConfig = { maxOutputTokens: 8192 };

                // Use generateContentStream with explicit role:'user'/'model' (avoids SDK role:'function' 400 error on gemini-2.5-flash)
                let resultStream = await model.generateContentStream(
                    { contents: conversationContents, generationConfig },
                    signal ? { signal } : undefined
                );
                let responseText = "";
                try {
                    for await (const chunk of resultStream.stream) {
                        const chunkText = extractVisibleText(chunk);
                        if (chunkText) {
                            responseText += chunkText;
                            if (onStepCallback) onStepCallback({ type: 'message_chunk', text: chunkText });
                        }
                    }
                } catch (streamErr) {
                    console.error('[Gemini] Stream iteration error:', streamErr.message);
                    if (!responseText) throw streamErr;
                    console.warn('[Gemini] Stream interrupted but some content was received.');
                }
                
                let response = await resultStream.response;
                
                const generatedChartMarkers = [];
                const generatedDocLinks = [];
                let loop = 0;
                const MAX_TOOL_LOOPS = 12;

                while (response.functionCalls()?.length > 0 && loop < MAX_TOOL_LOOPS) {
                    loop++;
                    const callResponses = [];
                    for (const call of response.functionCalls()) {
                        const excelFiles = activeExcelFiles;
                        const excelFile = excelFiles[0];
                        const excelBase64 = excelFile ? excelFile.base64 : null;
                        const docxFiles = attachmentList.filter(f => f.mimeType?.includes('wordprocessingml') || f.mimeType?.includes('msword') || f.name?.toLowerCase().endsWith('.docx') || f.name?.toLowerCase().endsWith('.doc'));
                        const docxFile = docxFiles[0];
                        const docxBase64 = docxFile ? docxFile.base64 : null;
                        
                        // UI Feedback
                        if (onStepCallback) {
                            if (call.name === 'generate_document') {
                                const ext = (call.args.format || 'DOC').toUpperCase();
                                onStepCallback({ icon: '📝', label: `Sedang membuat file (${ext})...` });
                            } else if (call.name === 'pembangkit_paparan_pptx') {
                                onStepCallback({ icon: '📊', label: 'Sedang membuat file (PPTX)...' });
                            } else if (TOOL_STEP_LABELS[call.name]) {
                                onStepCallback({ icon: TOOL_STEP_LABELS[call.name].icon, label: TOOL_STEP_LABELS[call.name].label });
                            } else {
                                onStepCallback({ icon: '⚡', label: `Nayaxa menggunakan: ${call.name}` });
                            }
                        }

                        let res = await toolFunctions[call.name]({ ...call.args, instansi_id, month, year }, { baseUrl, excelBase64, excelFiles, docxBase64, docxFiles, app_id: 1, session_id, onStepCallback });
                        
                        if (res.success && res.download_url) {
                            const actualFileName = res.download_url.split('/').pop();
                            generatedDocLinks.push({ url: res.download_url, name: actualFileName || call.args.filename || "Dokumen" });
                        }

                        if (call.name === 'generate_chart' && res.success) {
                            generatedChartMarkers.push(res.chart_marker);
                            res = { success: true, message: 'Chart ready.' };
                        }
                        callResponses.push({ functionResponse: { name: call.name, response: res } });
                    }
                    const modelParts = (response.candidates?.[0]?.content?.parts || []).map(p => {
                        if (p.functionCall) {
                            const cloned = { ...p };
                            delete cloned.thoughtSignature;
                            delete cloned.thought_signature;
                            cloned.thoughtSignature = "skip_thought_signature_validator";
                            cloned.thought_signature = "skip_thought_signature_validator";
                            return cloned;
                        }
                        return p;
                    });
                    if (modelParts.length > 0) {
                        conversationContents.push({ role: 'model', parts: modelParts });
                    }
                    conversationContents.push({ role: 'user', parts: callResponses });
                    try {
                        let loopTurnText = '';
                        resultStream = await model.generateContentStream(
                            { contents: conversationContents, generationConfig },
                            signal ? { signal } : undefined
                        );
                        for await (const chunk of resultStream.stream) {
                            try {
                                const text = extractVisibleText(chunk);
                                if (text) {
                                    loopTurnText += text;
                                    if (onStepCallback) onStepCallback({ type: 'message_chunk', text });
                                }
                            } catch (e) {}
                        }
                        response = await resultStream.response;
                        if (loopTurnText) responseText = loopTurnText;
                    } catch (loopErr) {
                        console.error('[Gemini] Tool response streaming error:', loopErr.message);
                        break;
                    }
                }

                let finalResponseText = extractVisibleText(response) || responseText || '';

                // Graceful wrap-up jika teks akhir masih kosong setelah loop selesai
                if (!finalResponseText.trim() && generatedDocLinks.length === 0 && generatedChartMarkers.length === 0) {
                    const hitMaxLoops = loop >= MAX_TOOL_LOOPS;
                    try {
                        console.warn('[Gemini] No visible text on loop exit.', { loop, MAX_TOOL_LOOPS, hitMaxLoops });
                        const wrapUpPrompt = hitMaxLoops
                            ? 'Batas langkah pemanggilan tool telah tercapai. JANGAN memanggil tool lagi; langsung simpulkan hasil yang sudah diperoleh atau jelaskan secara jujur bagian mana yang masih perlu ditindaklanjuti.'
                            : 'Anda belum memberikan jawaban teks kepada pengguna. Langsung tuliskan jawaban atau hasil tindakan yang diminta pengguna berdasarkan hasil tool yang sudah diperoleh.';
                        conversationContents.push({ role: 'user', parts: [{ text: wrapUpPrompt }] });
                        const wrapUpStream = await model.generateContentStream(
                            { contents: conversationContents, generationConfig },
                            signal ? { signal } : undefined
                        );
                        let wrapUpText = '';
                        for await (const chunk of wrapUpStream.stream) {
                            try {
                                const text = extractVisibleText(chunk);
                                if (text) {
                                    wrapUpText += text;
                                    if (onStepCallback) onStepCallback({ type: 'message_chunk', text });
                                }
                            } catch (e) {}
                        }
                        const wrapUpResp = await wrapUpStream.response;
                        finalResponseText = extractVisibleText(wrapUpResp) || wrapUpText || '';
                    } catch (wrapErr) {
                        console.warn('[Gemini] Wrap-up turn failed:', wrapErr.message);
                    }
                }

                if (!finalResponseText.trim() && generatedDocLinks.length === 0 && generatedChartMarkers.length === 0) {
                    throw new Error('Empty visible response from Gemini');
                }
                
                // --- AUTO-LINK INJECTION (v4.5.6) ---
                // Pastikan link download selalu muncul di akhir jawaban jika AI lupa menuliskannya
                if (generatedDocLinks.length > 0) {
                    let linkMarkdowns = "\n\n### 📄 File Hasil Generasi:\n";
                    generatedDocLinks.forEach(doc => {
                        const linkText = `[Unduh ${doc.name}](${doc.url})`;
                        if (!finalResponseText.includes(doc.url)) {
                            linkMarkdowns += `- ${linkText}\n`;
                        }
                    });
                    if (linkMarkdowns.length > 30) finalResponseText += linkMarkdowns;
                }

                if (generatedChartMarkers.length > 0) finalResponseText += "\n\n" + generatedChartMarkers.join("\n\n");
                return finalResponseText;

            } catch (error) {
                attempts++;
                lastError = error;
                const status = error.status || error.response?.status;
                
                if (attempts < maxAttempts) {
                    console.warn(`[Gemini] Error encountered (Attempt ${attempts}): ${error.message}. Status: ${status}. Retrying alternate keys...`);
                    
                    // Add a small delay to avoid slamming the next key immediately (esp. if 429)
                    await new Promise(resolve => setTimeout(resolve, 500));

                    // Retrying with another key of the same preferred type (if any) or any other healthy key
                    excludedKeys.push(apiKey);
                    apiKey = await getApiKey(excludedKeys, preferredType);
                    continue;
                }
                
                console.error(`[Gemini] Final attempt failed. Model: ${currentModelName}, Key: ${apiKey.substring(0, 8)}..., Error: ${error.message}`);
                
                // Debug log to database
                try {
                    await dbNayaxa.query(
                        'INSERT INTO nayaxa_mind_logs (task_name, status, message, started_at, finished_at) VALUES (?, ?, ?, NOW(), NOW())',
                        ['Gemini Error Debug', 'FAILED', `Model: ${currentModelName} | Key: ${apiKey.substring(0, 8)}... | Error: ${error.message}`]
                    );
                } catch (logErr) {
                    console.error('Failed to log error to DB:', logErr.message);
                }

                if (status) error.status = status;
                throw error;
            }
        }
    }
};


module.exports = nayaxaGeminiService;
