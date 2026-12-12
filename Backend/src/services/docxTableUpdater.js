/**
 * docxTableUpdater.js
 * Nayaxa Engine — In-Place OpenXML DOCX Template & Table Patcher
 *
 * Fitur:
 * 1. Membaca struktur tabel langsung dari word/document.xml (JSZip + @xmldom/xmldom)
 *    sehingga tabel key-value, multi-kolom, maupun sel kosong tetap terbaca akurat.
 * 2. Membuka kunci Content Control (<w:sdt> / <w:lock w:val="contentLocked">)
 *    secara otomatis agar dokumen hasil tetap bisa diedit di Microsoft Word / Office 2016.
 * 3. Mengisi/memperbarui sel tabel secara in-place di XML asli sehingga layout,
 *    lebar kolom, border, shading warna, dan header/footer template 100% terjaga.
 * 4. Mendukung format multi-baris (\n), **bold**, dan ~~coret/strikethrough~~
 *    dengan urutan tag <w:rPr> sesuai standar ketat OOXML (kompatibel Office 2016).
 */

const JSZip = require('jszip');
const { DOMParser, XMLSerializer } = require('@xmldom/xmldom');
const fs = require('fs');
const path = require('path');

const W_NS = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const XML_NS = 'http://www.w3.org/XML/1998/namespace';

const EXPORT_DIR = path.join(__dirname, '../../uploads/exports');
if (!fs.existsSync(EXPORT_DIR)) fs.mkdirSync(EXPORT_DIR, { recursive: true });

const decodeBase64ToBuffer = (base64Input) => {
    const cleanB64 = base64Input.includes('base64,') ? base64Input.split('base64,')[1] : base64Input;
    return Buffer.from(cleanB64, 'base64');
};

const getDirectChildrenByLocalName = (node, localName) => {
    const out = [];
    if (!node || !node.childNodes) return out;
    for (let i = 0; i < node.childNodes.length; i++) {
        const ch = node.childNodes[i];
        if (ch.nodeType === 1 && ch.localName === localName) {
            out.push(ch);
        }
    }
    return out;
};

const getDescendantsByLocalName = (node, localName) => {
    const out = [];
    const walk = (curr) => {
        if (!curr || !curr.childNodes) return;
        for (let i = 0; i < curr.childNodes.length; i++) {
            const ch = curr.childNodes[i];
            if (ch.nodeType === 1) {
                if (ch.localName === localName) out.push(ch);
                walk(ch);
            }
        }
    };
    walk(node);
    return out;
};

const getCellText = (tc) => {
    const paras = getDirectChildrenByLocalName(tc, 'p');
    const lines = paras.map((p) => {
        const ts = getDescendantsByLocalName(p, 't');
        return ts.map((t) => t.textContent || '').join('');
    });
    return lines.join('\n').trim();
};

/**
 * Deteksi font & ukuran teks bawaan dari sel agar tetap serasi dengan template asli
 */
const detectCellFontStyle = (tc) => {
    const rPrs = getDescendantsByLocalName(tc, 'rPr');
    let font = 'Arial';
    let sz = '20'; // 10pt default
    if (rPrs.length > 0) {
        const rFonts = getDirectChildrenByLocalName(rPrs[0], 'rFonts')[0];
        if (rFonts) {
            font = rFonts.getAttribute('w:ascii') || rFonts.getAttribute('ascii') || font;
        }
        const szEl = getDirectChildrenByLocalName(rPrs[0], 'sz')[0];
        if (szEl) {
            sz = szEl.getAttribute('w:val') || szEl.getAttribute('val') || sz;
        }
    }
    return { font, sz };
};

/**
 * Parse inline markdown ringan (**bold**, ~~strike~~) menjadi daftar segmen run
 */
const parseInlineRuns = (line) => {
    const segments = [];
    const regex = /(\*\*[^*]+\*\*|~~[^~]+~~)/g;
    let lastIndex = 0;
    let match;
    while ((match = regex.exec(line)) !== null) {
        if (match.index > lastIndex) {
            segments.push({ text: line.slice(lastIndex, match.index), bold: false, strike: false });
        }
        const token = match[0];
        if (token.startsWith('**') && token.endsWith('**')) {
            segments.push({ text: token.slice(2, -2), bold: true, strike: false });
        } else if (token.startsWith('~~') && token.endsWith('~~')) {
            segments.push({ text: token.slice(2, -2), bold: false, strike: true });
        }
        lastIndex = regex.lastIndex;
    }
    if (lastIndex < line.length) {
        segments.push({ text: line.slice(lastIndex), bold: false, strike: false });
    }
    if (segments.length === 0) {
        segments.push({ text: '', bold: false, strike: false });
    }
    return segments;
};

/**
 * Buat node <w:r> dengan urutan elemen <w:rPr> sesuai standar ketat OOXML (Office 2016 safe)
 * Urutan: rFonts -> b -> i -> strike -> sz -> szCs
 */
const createWordRun = (doc, text, { bold = false, strike = false, font = 'Arial', sz = '20' }) => {
    const r = doc.createElementNS(W_NS, 'w:r');
    const rPr = doc.createElementNS(W_NS, 'w:rPr');

    const rFonts = doc.createElementNS(W_NS, 'w:rFonts');
    rFonts.setAttributeNS(W_NS, 'w:ascii', font);
    rFonts.setAttributeNS(W_NS, 'w:cs', font);
    rFonts.setAttributeNS(W_NS, 'w:eastAsia', font);
    rFonts.setAttributeNS(W_NS, 'w:hAnsi', font);
    rPr.appendChild(rFonts);

    if (bold) {
        rPr.appendChild(doc.createElementNS(W_NS, 'w:b'));
    }
    if (strike) {
        rPr.appendChild(doc.createElementNS(W_NS, 'w:strike'));
    }

    const szEl = doc.createElementNS(W_NS, 'w:sz');
    szEl.setAttributeNS(W_NS, 'w:val', sz);
    rPr.appendChild(szEl);

    const szCsEl = doc.createElementNS(W_NS, 'w:szCs');
    szCsEl.setAttributeNS(W_NS, 'w:val', sz);
    rPr.appendChild(szCsEl);

    r.appendChild(rPr);

    const t = doc.createElementNS(W_NS, 'w:t');
    t.setAttributeNS(XML_NS, 'xml:space', 'preserve');
    t.appendChild(doc.createTextNode(text));
    r.appendChild(t);

    return r;
};

/**
 * Tulis ulang isi paragraf di dalam <w:tc> tanpa menghapus <w:tcPr> (border, shading, width)
 */
const setCellContentInPlace = (doc, tc, newValue) => {
    const style = detectCellFontStyle(tc);

    // Hapus semua paragraf lama di sel, pertahankan tcPr
    const oldParas = getDirectChildrenByLocalName(tc, 'p');
    for (const p of oldParas) {
        tc.removeChild(p);
    }

    const cleanVal = String(newValue === null || newValue === undefined ? '' : newValue)
        .replace(/<br\s*\/?>/gi, '\n')
        .replace(/[\u{10000}-\u{10FFFF}]/gu, '')
        .replace(/[\uD800-\uDFFF]/g, '');

    const lines = cleanVal.split(/\r?\n/);
    for (const line of lines) {
        const p = doc.createElementNS(W_NS, 'w:p');
        const pPr = doc.createElementNS(W_NS, 'w:pPr');
        const spacing = doc.createElementNS(W_NS, 'w:spacing');
        spacing.setAttributeNS(W_NS, 'w:before', '20');
        spacing.setAttributeNS(W_NS, 'w:after', '60');
        spacing.setAttributeNS(W_NS, 'w:line', '260');
        spacing.setAttributeNS(W_NS, 'w:lineRule', 'auto');
        pPr.appendChild(spacing);
        p.appendChild(pPr);

        const runs = parseInlineRuns(line);
        for (const seg of runs) {
            p.appendChild(createWordRun(doc, seg.text, {
                bold: seg.bold,
                strike: seg.strike,
                font: style.font,
                sz: style.sz
            }));
        }
        tc.appendChild(p);
    }
};

/**
 * Buka kunci Content Control (<w:lock> dan unwrap <w:sdt>) agar hasil edit bebas diubah di Word
 */
const unlockContentControls = (doc) => {
    const locks = getDescendantsByLocalName(doc.documentElement, 'lock');
    for (const lockNode of locks) {
        if (lockNode.parentNode) {
            lockNode.parentNode.removeChild(lockNode);
        }
    }

    const sdts = getDescendantsByLocalName(doc.documentElement, 'sdt');
    for (const sdt of sdts) {
        const parent = sdt.parentNode;
        if (!parent) continue;
        const sdtContent = getDirectChildrenByLocalName(sdt, 'sdtContent')[0];
        if (sdtContent) {
            const children = [];
            for (let i = 0; i < sdtContent.childNodes.length; i++) {
                children.push(sdtContent.childNodes[i]);
            }
            for (const ch of children) {
                parent.insertBefore(ch, sdt);
            }
        }
        parent.removeChild(sdt);
    }
};

const semanticMatch = (a, b) => {
    if (!a || !b) return false;
    const normalize = (s) => String(s).toLowerCase()
        .replace(/[-_./\\:()]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    const na = normalize(a);
    const nb = normalize(b);
    if (!na || !nb) return false;
    if (na === nb) return true;
    if (na.includes(nb) || nb.includes(na)) return true;
    return false;
};

/**
 * Ekstrak semua tabel langsung dari word/document.xml
 */
const extractTablesFromDocxXml = async (base64Input) => {
    const buffer = decodeBase64ToBuffer(base64Input);
    const zip = await JSZip.loadAsync(buffer);
    const docEntry = zip.file('word/document.xml');
    if (!docEntry) {
        throw new Error('File DOCX tidak memiliki word/document.xml yang valid.');
    }

    const xmlText = await docEntry.async('string');
    const doc = new DOMParser().parseFromString(xmlText, 'text/xml');
    const tblNodes = getDescendantsByLocalName(doc.documentElement, 'tbl');

    const tables = tblNodes.map((tbl, idx) => {
        const trNodes = getDirectChildrenByLocalName(tbl, 'tr');
        const rows = trNodes.map((tr, rIdx) => {
            const tcNodes = getDirectChildrenByLocalName(tr, 'tc');
            return {
                row_index: rIdx,
                cells: tcNodes.map((tc, cIdx) => ({
                    col_index: cIdx,
                    text: getCellText(tc)
                }))
            };
        });
        return {
            id: idx + 1,
            row_count: rows.length,
            rows
        };
    });

    const hasLockedSdt = getDescendantsByLocalName(doc.documentElement, 'lock').length > 0;

    return { zip, doc, tblNodes, tables, hasLockedSdt };
};

/**
 * Ringkasan tabel untuk AI sebelum melakukan mapping pengisian
 */
const getTableSummary = async (base64Input) => {
    try {
        const { tables, hasLockedSdt } = await extractTablesFromDocxXml(base64Input);
        const summary = tables.map((t) => ({
            id: t.id,
            row_count: t.row_count,
            rows: t.rows.map((r) => ({
                row_index: r.row_index,
                cells: r.cells.map((c) => ({
                    col_index: c.col_index,
                    text: c.text.length > 180 ? `${c.text.slice(0, 180)}...` : c.text
                }))
            }))
        }));

        return {
            success: true,
            total_tables: tables.length,
            has_locked_sections: hasLockedSdt,
            tables: summary,
            petunjuk_mapping: 'Gunakan row_index dan col_index (mulai dari 0) pada update_document_tables untuk mengisi sel kosong atau menimpa sel secara presisi. Gunakan **teks** untuk bold, ~~teks~~ untuk coret/strikethrough, dan \\n untuk baris baru.'
        };
    } catch (err) {
        return { success: false, error: err.message };
    }
};

/**
 * Terapkan pembaruan sel secara in-place pada word/document.xml
 */
const updateDocumentTables = async (mainDocBase64, updates_json, filename = 'dokumen_diperbarui.docx', options = {}) => {
    try {
        const { zip, doc, tblNodes, tables } = await extractTablesFromDocxXml(mainDocBase64);
        if (tables.length === 0) {
            return {
                success: false,
                error: 'Tidak ditemukan tabel teks dalam dokumen DOCX ini.',
                tables_found: 0
            };
        }

        let updates = [];
        try {
            const cleaned = typeof updates_json === 'string'
                ? updates_json.replace(/^```(json)?\n?/, '').replace(/\n?```$/, '').trim()
                : JSON.stringify(updates_json);
            updates = JSON.parse(cleaned);
            if (!Array.isArray(updates)) {
                return { success: false, error: 'updates_json harus berupa array JSON.' };
            }
        } catch (e) {
            return { success: false, error: `Format updates_json tidak valid: ${e.message}` };
        }

        const results = [];
        for (const upd of updates) {
            const target_table_id = upd.target_table_id ?? upd.table_id;
            const row_index = upd.row_index;
            const col_index = upd.col_index;
            const target_row_label = upd.target_row_label ?? upd.row_label;
            const target_column = upd.target_column ?? upd.column_header;
            const new_value = upd.new_value;

            const tblIdx = (Number(target_table_id) || 1) - 1;
            const tblNode = tblNodes[tblIdx];
            if (!tblNode) {
                results.push({ ...upd, applied: false, reason: `Tabel ${target_table_id} tidak ditemukan` });
                continue;
            }

            const trNodes = getDirectChildrenByLocalName(tblNode, 'tr');
            let targetRowIdx = typeof row_index === 'number' ? row_index : -1;

            // Fallback pencocokan berdasarkan label baris jika row_index tidak diberikan
            if (targetRowIdx < 0 && target_row_label) {
                for (let r = 0; r < trNodes.length; r++) {
                    const tcNodes = getDirectChildrenByLocalName(trNodes[r], 'tc');
                    const firstText = tcNodes[0] ? getCellText(tcNodes[0]) : '';
                    if (semanticMatch(firstText, target_row_label)) {
                        targetRowIdx = r;
                        break;
                    }
                }
            }

            if (targetRowIdx < 0 || targetRowIdx >= trNodes.length) {
                results.push({ ...upd, applied: false, reason: `Baris tidak ditemukan (row_index=${row_index}, label="${target_row_label || ''}")` });
                continue;
            }

            const tcNodes = getDirectChildrenByLocalName(trNodes[targetRowIdx], 'tc');
            let targetColIdx = typeof col_index === 'number' ? col_index : -1;

            // Fallback pencocokan kolom berdasarkan header baris 0 atau default kolom 1 (untuk key-value)
            if (targetColIdx < 0) {
                if (target_column) {
                    const headerCells = getDirectChildrenByLocalName(trNodes[0], 'tc');
                    for (let c = 0; c < headerCells.length; c++) {
                        if (semanticMatch(getCellText(headerCells[c]), target_column)) {
                            targetColIdx = c;
                            break;
                        }
                    }
                }
                if (targetColIdx < 0) {
                    targetColIdx = tcNodes.length > 1 ? 1 : 0;
                }
            }

            const targetTc = tcNodes[targetColIdx];
            if (!targetTc) {
                results.push({ ...upd, applied: false, reason: `Kolom ${targetColIdx} tidak ditemukan di baris ${targetRowIdx}` });
                continue;
            }

            setCellContentInPlace(doc, targetTc, new_value);
            results.push({
                target_table_id: tblIdx + 1,
                row_index: targetRowIdx,
                col_index: targetColIdx,
                applied: true
            });
        }

        // Pastikan seluruh Content Control yang terkunci dibuka
        unlockContentControls(doc);

        const updatedXml = new XMLSerializer().serializeToString(doc);
        zip.file('word/document.xml', updatedXml);

        const outBuffer = await zip.generateAsync({
            type: 'nodebuffer',
            compression: 'DEFLATE',
            compressionOptions: { level: 6 }
        });

        const sanitized = filename.replace(/\s+/g, '_').replace(/[^a-zA-Z0-9._-]/g, '');
        const safe = sanitized.endsWith('.docx') ? sanitized : `${sanitized}.docx`;
        const targetDir = options.outputDir || EXPORT_DIR;
        if (!fs.existsSync(targetDir)) fs.mkdirSync(targetDir, { recursive: true });
        const outputPath = path.join(targetDir, safe);
        fs.writeFileSync(outputPath, outBuffer);

        const appliedCount = results.filter((r) => r.applied).length;
        const failedCount = results.filter((r) => !r.applied).length;

        return {
            success: true,
            download_path: `/export/${safe}`,
            total_tables_found: tables.length,
            updates_applied: appliedCount,
            updates_failed: failedCount,
            update_details: results,
            message: `Template DOCX berhasil diisi rapi (${appliedCount} sel diperbarui, ${failedCount} gagal, kunci template dibuka).`
        };
    } catch (err) {
        console.error('[DocTableUpdater] Error:', err);
        return { success: false, error: err.message };
    }
};

module.exports = {
    updateDocumentTables,
    getTableSummary,
    semanticMatch
};
