const ExcelJS = require('exceljs');
const PDFDocument = require('pdfkit');
const { Document, Packer, Paragraph, TextRun, HeadingLevel, Table, TableRow, TableCell, TableOfContents, StyleLevel, PageBreak, AlignmentType, WidthType, BorderStyle, ShadingType, VerticalAlign } = require('docx');
const fs = require('fs');
const path = require('path');

const EXPORT_DIR = path.join(__dirname, '../../uploads/exports');

if (!fs.existsSync(EXPORT_DIR)) {
    fs.mkdirSync(EXPORT_DIR, { recursive: true });
}

/**
 * Robust text sanitization to remove Markdown and HTML artifacts from documents
 */
const sanitizeText = (text) => {
    if (!text || typeof text !== 'string') return text;
    return text
        .replace(/<br\s*\/?>/gi, '\n') // Convert <br> to real newlines
        .replace(/<[^>]*>/g, '') // Strip remaining HTML tags
        .replace(/\*\*/g, '') // Strip bold asterisks (Word handles bolding separately)
        .replace(/[`_~]/g, '') // Strip other common MD markers
        .replace(/[\u{10000}-\u{10FFFF}]/gu, '') // Strip 4-byte emoji (e.g. 📊🌟🚀) - incompatible with some Word XML parsers
        .replace(/[\uD800-\uDFFF]/g, ''); // Strip orphaned surrogate pairs
};

/**
 * Recursively clean all string values in an object/array
 */
const recursiveDataCleaner = (data) => {
    if (typeof data === 'string') return sanitizeText(data);
    if (Array.isArray(data)) return data.map(recursiveDataCleaner);
    if (data !== null && typeof data === 'object') {
        const cleaned = {};
        for (const key in data) {
            cleaned[key] = recursiveDataCleaner(data[key]);
        }
        return cleaned;
    }
    return data;
};

/**
 * Sanitize text to remove/replace emojis and characters unsupported by standard PDF fonts (Helvetica)
 * to prevent PDFKit from throwing a fatal character rendering error.
 */
const sanitizeForPDFKit = (text) => {
    if (!text || typeof text !== 'string') return text || '';
    return text
        // Replace common checkmarks and bullet symbols
        .replace(/[✓✔☑✅]/g, '[v] ')
        .replace(/[✗✘☒❎]/g, '[x] ')
        .replace(/[🚀📌⚡💡⭐]/g, '* ')
        .replace(/[➡➢➤➔]/g, '-> ')
        // Remove standard emojis and other non-BMP symbols (surrogate pairs)
        .replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]/g, '')
        // Remove any other character outside the standard CP1252 (Helvetica supported) range
        .replace(/[^\x00-\x7F\x80-\xFF]/g, '');
};

/**
 * Decode [NAYAXA_CHART] payload (Base64 or JSON) into normalized { title, type, unit, labels, datasets }
 */
const parseChartSpecPayload = (rawPayload) => {
    try {
        let jsonStr = String(rawPayload || '').trim();
        if (!jsonStr.startsWith('{')) {
            jsonStr = Buffer.from(jsonStr, 'base64').toString('utf8');
        }
        const spec = JSON.parse(jsonStr);
        const title = spec.title || 'Grafik Data';
        const type = (spec.type || 'bar').toLowerCase();
        const unit = spec.unit || '';
        let labels = [];
        let datasets = [];

        if (Array.isArray(spec.series) && spec.series.length > 0) {
            labels = (spec.series[0].data || []).map(d => String(d.label || ''));
            datasets = spec.series.map(s => ({
                name: String(s.name || 'Nilai'),
                values: (s.data || []).map(d => Number(d.value) || 0)
            }));
        } else if (Array.isArray(spec.data) && spec.data.length > 0) {
            labels = spec.data.map(d => String(d.label || ''));
            datasets = [{
                name: unit ? `Nilai (${unit})` : 'Nilai',
                values: spec.data.map(d => Number(d.value) || 0)
            }];
        }
        if (labels.length === 0 || datasets.length === 0) return null;
        return { title, type, unit, labels, datasets };
    } catch {
        return null;
    }
};

/**
 * Ubah [NAYAXA_CHART]...[/NAYAXA_CHART] menjadi tabel Markdown rapi untuk ekspor Word
 */
const replaceChartsWithMarkdownTables = (text) => {
    if (!text || typeof text !== 'string') return text || '';
    return text.replace(/\[NAYAXA_CHART\]([\s\S]*?)\[\/NAYAXA_CHART\]/g, (_, payload) => {
        const parsed = parseChartSpecPayload(payload);
        if (!parsed) return '\n[Grafik Data]\n';
        const unitNote = parsed.unit ? ` (${parsed.unit})` : '';
        const headerCols = ['Kategori / Periode', ...parsed.datasets.map(ds => ds.name)];
        const sepCols = headerCols.map(() => '---');
        const rows = parsed.labels.map((lbl, idx) => {
            const vals = parsed.datasets.map(ds => String(ds.values[idx] ?? '-'));
            return `| ${lbl} | ${vals.join(' | ')} |`;
        });
        return `\n### Grafik: ${parsed.title}${unitNote}\n| ${headerCols.join(' | ')} |\n| ${sepCols.join(' | ')} |\n${rows.join('\n')}\n`;
    });
};

/**
 * Resiliently repairs truncated JSON stringified arrays resulting from LLM token limit cut-offs.
 */
const repairTruncatedJSON = (jsonStr) => {
    if (!jsonStr || typeof jsonStr !== 'string') return jsonStr;
    let s = jsonStr.trim();
    if (s.startsWith('[') && !s.endsWith(']')) {
        console.log("[JSON:REPAIR] Detected truncated JSON array. Attempting to repair...");
        
        // Find the last complete object close bracket '}'
        const lastBrace = s.lastIndexOf('}');
        if (lastBrace !== -1) {
            // Cut off any trailing garbage/incomplete fields and close the array
            s = s.substring(0, lastBrace + 1) + ']';
            console.log("[JSON:REPAIR] Successfully repaired truncated JSON array at last complete object.");
        } else {
            // No closed object found, check if it starts with '[{'
            const lastQuote = s.lastIndexOf('"');
            if (lastQuote !== -1) {
                s = s.substring(0, lastQuote + 1) + '}]';
                console.log("[JSON:REPAIR] Forcibly closed JSON array string.");
            }
        }
    }
    return s;
};

const exportService = {
    generateExcel: async (data, filename = 'export.xlsx') => {
        console.log(`[EXPORT:EXCEL] Generating ${filename}. Content elements: ${Array.isArray(data) ? data.length : 'N/A'}`);
        const workbook = new ExcelJS.Workbook();
        const worksheet = workbook.addWorksheet('Nayaxa Export');
        if (typeof data === 'string') {
            let cleanData = data.replace(/^```(json|csv|tsv|text)?\n?/, '').replace(/\n?```$/, '').trim();
            // Resiliently auto-repair truncated JSON arrays
            cleanData = repairTruncatedJSON(cleanData);
            try {
                data = JSON.parse(cleanData);
            } catch (e) {
                console.error("Excel Data Parse Error: JSON parsing failed, attempting CSV fallback...", e);
                
                // RESILIENT FALLBACK: Try to parse it as CSV/TSV
                if (cleanData.includes('\n')) {
                    const lines = cleanData.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
                    if (lines.length > 1) {
                        // Detect delimiter: comma, semicolon, or tab
                        let delimiter = ',';
                        const firstLine = lines[0];
                        if (firstLine.includes('\t')) delimiter = '\t';
                        else if (firstLine.includes(';')) delimiter = ';';
                        
                        // Split line helper handling quotes
                        const splitCSVLine = (line, sep) => {
                            const result = [];
                            let current = '';
                            let inQuotes = false;
                            for (let idx = 0; idx < line.length; idx++) {
                                const char = line[idx];
                                if (char === '"') {
                                    inQuotes = !inQuotes;
                                } else if (char === sep && !inQuotes) {
                                    result.push(current.trim());
                                    current = '';
                                } else {
                                    current += char;
                                }
                            }
                            result.push(current.trim());
                            return result.map(v => v.replace(/^["']|["']$/g, '').trim());
                        };

                        // Parse header
                        const headers = splitCSVLine(lines[0], delimiter);
                        const parsedData = [];
                        
                        for (let k = 1; k < lines.length; k++) {
                            const cells = splitCSVLine(lines[k], delimiter);
                            const obj = {};
                            headers.forEach((header, idx) => {
                                if (header) {
                                    obj[header] = cells[idx] !== undefined ? cells[idx] : '';
                                }
                            });
                            parsedData.push(obj);
                        }
                        
                        if (parsedData.length > 0) {
                            data = parsedData;
                            console.log(`[EXPORT:EXCEL:FALLBACK] CSV parsed successfully into ${data.length} elements!`);
                        } else {
                            throw new Error("Format data untuk Excel tidak valid. Pastikan data berupa JSON Array.");
                        }
                    } else {
                        throw new Error("Format data untuk Excel tidak valid. Pastikan data berupa JSON Array.");
                    }
                } else {
                    throw new Error("Format data untuk Excel tidak valid. Pastikan data berupa JSON Array.");
                }
            }
        }
        
        if (Array.isArray(data) && data.length > 0) {
            const cleanedData = recursiveDataCleaner(data);
            
            // Gather all unique keys across all rows to prevent missing/cut-off columns
            const uniqueKeys = new Set();
            cleanedData.forEach(row => {
                if (row && typeof row === 'object') {
                    Object.keys(row).forEach(k => uniqueKeys.add(k));
                }
            });
            
            const columns = Array.from(uniqueKeys).map(key => ({ header: key.toUpperCase(), key, width: 20 }));
            worksheet.columns = columns;
            worksheet.addRows(cleanedData);
        }
        // Sanitize filename for URL and filesystem safety (prevent double extension)
        let cleanName = filename.replace(/\.xlsx$/i, '').replace(/\.xls$/i, '').trim();
        const sanitized = cleanName.replace(/\s+/g, '_').replace(/[^a-zA-Z0-9._-]/g, '');
        const safe = `${sanitized}.xlsx`;
        const p = path.join(EXPORT_DIR, safe);
        await workbook.xlsx.writeFile(p);
        return `/export/${safe}`;
    },

    generatePDF: async (content, filename = 'laporan.pdf') => {
        console.log(`[EXPORT:PDF] Generating ${filename}. Content length: ${content?.length || 0}`);
        return new Promise((resolve, reject) => {
            if (!content || !content.trim()) {
                content = "Tidak ada konten yang diberikan untuk laporan ini. Silakan berikan instruksi lebih detail kepada Nayaxa.";
            }
            const doc = new PDFDocument({
                size: 'A4',
                margins: { top: 55, bottom: 65, left: 50, right: 50 },
                bufferPages: true
            });
            doc.on('error', (err) => {
                console.error('[PDF:CRITICAL] Document Error:', err);
                reject(err);
            });

            let cleanName = filename.replace(/\.pdf$/i, '').trim();
            const sanitized = cleanName.replace(/\s+/g, '_').replace(/[^a-zA-Z0-9._-]/g, '');
            const safe = `${sanitized || 'laporan'}.pdf`;
            const p = path.join(EXPORT_DIR, safe);
            const s = fs.createWriteStream(p);

            s.on('error', (err) => {
                console.error('[PDF:STREAM] Write Stream Error:', err);
                reject(err);
            });

            doc.pipe(s);

            const pageWidth = doc.page.width - 100; // 50 left + 50 right margin
            const bottomLimit = doc.page.height - 70;

            const ensureSpace = (neededHeight = 24) => {
                if (doc.y + neededHeight > bottomLimit) {
                    doc.addPage();
                    doc.x = 50;
                    doc.y = 55;
                }
            };

            const cleanMarkdownInline = (str) => {
                return sanitizeForPDFKit(
                    String(str || '')
                        .replace(/\[([^\]]+)\]\((https?:\/\/[^)]+)\)/g, '$1')
                        .replace(/__/g, '')
                        .replace(/`/g, '')
                );
            };

            // Render teks dengan dukungan **bold** inline
            const renderRichLine = (rawText, opts = {}) => {
                const {
                    fontSize = 10.5,
                    color = '#000000',
                    indent = 0,
                    lineGap = 3,
                    align = 'left',
                    width = pageWidth - indent
                } = opts;

                const cleaned = cleanMarkdownInline(rawText);
                const segments = cleaned.split(/(\*\*[^*]+\*\*)/g).filter(Boolean);
                if (segments.length === 0) return;

                doc.fontSize(fontSize).fillColor(color);
                const startX = 50 + indent;

                if (segments.length === 1 && !segments[0].startsWith('**')) {
                    doc.font('Helvetica').text(segments[0], startX, doc.y, { width, align, lineGap });
                    return;
                }

                segments.forEach((seg, idx) => {
                    const isBold = seg.startsWith('**') && seg.endsWith('**');
                    const textVal = isBold ? seg.slice(2, -2) : seg;
                    const isLast = idx === segments.length - 1;
                    doc.font(isBold ? 'Helvetica-Bold' : 'Helvetica');
                    if (idx === 0) {
                        doc.text(textVal, startX, doc.y, { width, align, lineGap, continued: !isLast });
                    } else {
                        doc.text(textVal, { width, align, lineGap, continued: !isLast });
                    }
                });
            };

            // Render tabel Markdown asli dengan header indigo, zebra rows, dan border rapi
            const drawPdfTable = (tableLines) => {
                const parsedRows = [];
                for (const raw of tableLines) {
                    const trimmed = raw.trim().replace(/^\|/, '').replace(/\|$/, '');
                    const cells = trimmed.split('|').map(c => c.trim());
                    // Lewati baris pemisah |---|---|
                    if (cells.every(c => /^:?-{2,}:?$/.test(c))) continue;
                    parsedRows.push(cells.map(c => cleanMarkdownInline(c.replace(/\*\*/g, ''))));
                }
                if (parsedRows.length === 0) return;

                const colCount = Math.max(...parsedRows.map(r => r.length));
                const colWidth = pageWidth / colCount;
                const cellPadX = 6;
                const cellPadY = 5;

                doc.moveDown(0.3);

                parsedRows.forEach((row, rIdx) => {
                    const isHeader = rIdx === 0;
                    doc.font(isHeader ? 'Helvetica-Bold' : 'Helvetica').fontSize(9);

                    let maxCellH = 16;
                    for (let c = 0; c < colCount; c++) {
                        const cellText = row[c] || '';
                        const h = doc.heightOfString(cellText, { width: colWidth - cellPadX * 2 });
                        if (h + cellPadY * 2 > maxCellH) maxCellH = h + cellPadY * 2;
                    }

                    ensureSpace(maxCellH + 4);
                    const rowY = doc.y;

                    for (let c = 0; c < colCount; c++) {
                        const cellX = 50 + c * colWidth;
                        const cellText = row[c] || '';

                        // Tabel polos tanpa warna background (hitam putih bersih)
                        doc.rect(cellX, rowY, colWidth, maxCellH).fillAndStroke('#FFFFFF', '#000000');

                        doc.font(isHeader ? 'Helvetica-Bold' : 'Helvetica')
                            .fontSize(9)
                            .fillColor('#000000')
                            .text(cellText, cellX + cellPadX, rowY + cellPadY, {
                                width: colWidth - cellPadX * 2,
                                height: maxCellH - cellPadY,
                                align: isHeader ? 'center' : 'left'
                            });
                    }

                    doc.x = 50;
                    doc.y = rowY + maxCellH;
                });

                doc.moveDown(0.5);
            };

            // Render grafik vektor langsung di PDFKit (Bar / Line)
            const drawPdfVectorChart = (rawPayload) => {
                const spec = parseChartSpecPayload(rawPayload);
                if (!spec) return;

                const chartHeight = 195;
                ensureSpace(chartHeight + 16);

                const boxX = 50;
                const boxY = doc.y + 4;
                const boxW = pageWidth;
                const palette = ['#4F46E5', '#10B981', '#F59E0B', '#EF4444', '#0EA5E9'];

                // Card container
                doc.rect(boxX, boxY, boxW, chartHeight).fillAndStroke('#F8FAFC', '#CBD5E1');

                // Title
                const titleText = sanitizeForPDFKit(`${spec.title}${spec.unit ? ` (${spec.unit})` : ''}`);
                doc.font('Helvetica-Bold').fontSize(10.5).fillColor('#0F172A')
                    .text(titleText, boxX + 12, boxY + 10, { width: boxW - 24, align: 'center', lineBreak: false });

                const plotX = boxX + 46;
                const plotY = boxY + 34;
                const plotW = boxW - 64;
                const plotH = chartHeight - 72;

                const allVals = spec.datasets.flatMap(d => d.values);
                let minVal = Math.min(0, ...allVals);
                let maxVal = Math.max(...allVals);
                if (maxVal === minVal) maxVal = minVal + 10;
                const valRange = maxVal - minVal;

                // Gridlines & Y-axis labels
                const gridSteps = 4;
                doc.font('Helvetica').fontSize(7.5).fillColor('#64748B');
                for (let g = 0; g <= gridSteps; g++) {
                    const gy = plotY + plotH - (g / gridSteps) * plotH;
                    const gVal = minVal + (g / gridSteps) * valRange;
                    doc.moveTo(plotX, gy).lineTo(plotX + plotW, gy).lineWidth(0.5).strokeColor('#E2E8F0').stroke();
                    doc.text(Number.isInteger(gVal) ? String(gVal) : gVal.toFixed(1), boxX + 4, gy - 4, {
                        width: 38, align: 'right', lineBreak: false
                    });
                }

                // Axes
                doc.moveTo(plotX, plotY).lineTo(plotX, plotY + plotH).lineTo(plotX + plotW, plotY + plotH)
                    .lineWidth(0.8).strokeColor('#94A3B8').stroke();

                const n = spec.labels.length;
                const dsCount = spec.datasets.length;
                const groupW = plotW / Math.max(1, n);

                if (spec.type === 'line') {
                    spec.datasets.forEach((ds, dIdx) => {
                        const color = palette[dIdx % palette.length];
                        const pts = spec.labels.map((_, idx) => {
                            const x = plotX + (idx + 0.5) * groupW;
                            const y = plotY + plotH - ((ds.values[idx] - minVal) / valRange) * plotH;
                            return { x, y, v: ds.values[idx] };
                        });
                        doc.lineWidth(1.8).strokeColor(color);
                        pts.forEach((pt, idx) => {
                            if (idx === 0) doc.moveTo(pt.x, pt.y);
                            else doc.lineTo(pt.x, pt.y);
                        });
                        doc.stroke();
                        pts.forEach((pt) => {
                            doc.circle(pt.x, pt.y, 2.5).fill(color);
                            doc.font('Helvetica-Bold').fontSize(7).fillColor('#1E293B')
                                .text(String(pt.v), pt.x - 16, pt.y - 11, { width: 32, align: 'center', lineBreak: false });
                        });
                    });
                } else {
                    const barW = Math.min(28, (groupW * 0.72) / dsCount);
                    spec.datasets.forEach((ds, dIdx) => {
                        const color = palette[dIdx % palette.length];
                        spec.labels.forEach((_, idx) => {
                            const val = ds.values[idx] ?? 0;
                            const barH = Math.max(1, ((val - minVal) / valRange) * plotH);
                            const gx = plotX + idx * groupW + (groupW - barW * dsCount) / 2 + dIdx * barW;
                            const gy = plotY + plotH - barH;
                            doc.rect(gx, gy, barW - 2, barH).fill(color);
                            doc.font('Helvetica-Bold').fontSize(7).fillColor('#1E293B')
                                .text(String(val), gx - 6, Math.max(plotY - 10, gy - 10), { width: barW + 10, align: 'center', lineBreak: false });
                        });
                    });
                }

                // X-axis labels
                doc.font('Helvetica').fontSize(7.5).fillColor('#334155');
                spec.labels.forEach((lbl, idx) => {
                    const lx = plotX + idx * groupW;
                    doc.text(sanitizeForPDFKit(lbl), lx + 2, plotY + plotH + 5, {
                        width: Math.max(20, groupW - 4), align: 'center', lineBreak: false
                    });
                });

                doc.x = 50;
                doc.y = boxY + chartHeight + 10;
            };

            // Pisahkan blok teks dan [NAYAXA_CHART] agar grafik digambar sebagai vektor
            const chartSplitRegex = /(\[NAYAXA_CHART\][\s\S]*?\[\/NAYAXA_CHART\])/g;
            const rawChunks = content.split(chartSplitRegex);

            for (const chunk of rawChunks) {
                if (!chunk) continue;
                const chartMatch = chunk.match(/^\[NAYAXA_CHART\]([\s\S]*?)\[\/NAYAXA_CHART\]$/);
                if (chartMatch) {
                    drawPdfVectorChart(chartMatch[1]);
                    continue;
                }

            let cleanRaw = chunk
                .replace(/<br\s*\/?>/gi, '\n')
                .replace(/<[^>]*>/g, '')
                .replace(/\n{3,}/g, '\n\n')
                .trim();

            const lines = cleanRaw.split('\n');
            let i = 0;

            while (i < lines.length) {
                let line = lines[i].trim();
                if (!line) {
                    doc.moveDown(0.35);
                    i++;
                    continue;
                }

                // Kumpulkan blok tabel Markdown
                if (line.startsWith('|')) {
                    const tableLines = [];
                    while (i < lines.length && lines[i].trim().startsWith('|')) {
                        tableLines.push(lines[i].trim());
                        i++;
                    }
                    drawPdfTable(tableLines);
                    continue;
                }

                // Hilangkan garis pemisah horizontal ---
                if (/^(-{3,}|\*{3,}|_{3,})$/.test(line)) {
                    i++;
                    continue;
                }

                // Headings (hitam semua, tanpa warna ungu)
                if (line.startsWith('# ')) {
                    ensureSpace(28);
                    doc.font('Helvetica-Bold').fontSize(15).fillColor('#000000').text(cleanMarkdownInline(line.replace(/^# /, '').replace(/\*\*/g, '')), 50, doc.y, { width: pageWidth });
                    doc.moveDown(0.3);
                } else if (line.startsWith('## ')) {
                    ensureSpace(24);
                    doc.font('Helvetica-Bold').fontSize(13).fillColor('#000000').text(cleanMarkdownInline(line.replace(/^## /, '').replace(/\*\*/g, '')), 50, doc.y, { width: pageWidth });
                    doc.moveDown(0.25);
                } else if (line.startsWith('### ') || line.startsWith('#### ')) {
                    ensureSpace(20);
                    doc.font('Helvetica-Bold').fontSize(11.5).fillColor('#000000').text(cleanMarkdownInline(line.replace(/^#{3,4}\s+/, '').replace(/\*\*/g, '')), 50, doc.y, { width: pageWidth });
                    doc.moveDown(0.2);
                } else if (/^>\s?/.test(line)) {
                    ensureSpace(20);
                    renderRichLine(line.replace(/^>\s?/, ''), { fontSize: 10, color: '#000000', indent: 14, lineGap: 3 });
                    doc.moveDown(0.2);
                } else if (/^[-*•]\s+/.test(line)) {
                    ensureSpace(18);
                    renderRichLine('•  ' + line.replace(/^[-*•]\s+/, ''), { fontSize: 10.5, indent: 14, lineGap: 2.5, align: 'left' });
                    doc.moveDown(0.15);
                } else if (/^[0-9]+\.\s+/.test(line)) {
                    ensureSpace(18);
                    renderRichLine(line, { fontSize: 10.5, indent: 14, lineGap: 2.5, align: 'left' });
                    doc.moveDown(0.15);
                } else {
                    ensureSpace(18);
                    renderRichLine(line, { fontSize: 10.5, lineGap: 3.5, align: 'left' });
                    doc.moveDown(0.25);
                }
                i++;
            }
            }

            // Footer rapi dengan garis tipis di setiap halaman (lineBreak: false agar tidak memicu halaman kosong)
            const range = doc.bufferedPageRange();
            for (let pIdx = range.start; pIdx < range.start + range.count; pIdx++) {
                doc.switchToPage(pIdx);
                const prevBottomMargin = doc.page.margins.bottom;
                doc.page.margins.bottom = 0;
                const footerY = doc.page.height - 42;
                doc.moveTo(50, footerY - 6).lineTo(50 + pageWidth, footerY - 6).lineWidth(0.5).strokeColor('#E2E8F0').stroke();
                doc.font('Helvetica').fontSize(8).fillColor('#94A3B8').text(
                    `Nayaxa AI  |  Halaman ${pIdx + 1} dari ${range.count}`,
                    50,
                    footerY,
                    { width: pageWidth, align: 'center', lineBreak: false }
                );
                doc.page.margins.bottom = prevBottomMargin;
            }

            doc.end();
            s.on('finish', () => resolve(`/export/${safe}`));
            s.on('error', reject);
        });
    },

    generateWord: async (content, filename = 'dokumen.docx', options = {}) => {
        console.log(`[EXPORT:WORD] Generating ${filename}. Content length: ${content?.length || 0}, options:`, options);
        if (!content || !content.trim()) {
            content = "Dokumen ini kosong karena tidak ada teks yang dikirimkan.";
        }
        content = replaceChartsWithMarkdownTables(content);

        const { font = "Arial", fontSize = 12, lineSpacing = 1.0, paperSize = "A4", includeTOC = false } = options;
        
        // Font size in docx is in half-points (12pt = 24)
        const docxFontSize = fontSize * 2;
        
        // Line spacing in twips (240 = 1 line, 360 = 1.5 lines)
        const docxLineSpacing = Math.round(lineSpacing * 240);

        let listCounter = 0;
        let inNumberedList = false;
        const lines = content.split('\n');
        const children = []; // Removed hardcoded branding title

        // Add Table of Contents if requested
        if (includeTOC) {
            children.push(
                new Paragraph({
                    text: "DAFTAR ISI",
                    heading: HeadingLevel.HEADING_1,
                    alignment: AlignmentType.CENTER,
                }),
                new TableOfContents("Daftar Isi", {
                    hyperlinked: true,
                    stylesWithLevels: [
                        new StyleLevel(HeadingLevel.HEADING_1, 1),
                        new StyleLevel(HeadingLevel.HEADING_2, 2),
                        new StyleLevel(HeadingLevel.HEADING_3, 3),
                    ],
                }),
                new Paragraph({ children: [new PageBreak()] })
            );
        }
        
        const processTextRuns = (text, isHeader = false, customSize = docxFontSize) => {
            const parts = text.split(/\*\*/g);
            return parts.map((part, index) => {
                return new TextRun({ 
                    text: sanitizeText(part), 
                    bold: (index % 2 !== 0) || isHeader,
                    size: customSize,
                    font: font,
                    color: "000000"
                });
            });
        };

        for (let i = 0; i < lines.length; i++) {
            const line = lines[i].trim();
            if (!line) {
                children.push(new Paragraph({ text: "", spacing: { line: docxLineSpacing } }));
                continue;
            }
            if (/^(-{3,}|\*{3,}|_{3,})$/.test(line)) {
                continue;
            }
            
            // 1. Smart Heading Detection
            let currentHeadingLevel = null;
            let cleanHeadingText = line;

            if (line.startsWith('# ')) {
                currentHeadingLevel = HeadingLevel.HEADING_1;
                cleanHeadingText = line.replace(/^# /, '');
            } else if (line.startsWith('## ')) {
                currentHeadingLevel = HeadingLevel.HEADING_2;
                cleanHeadingText = line.replace(/^## /, '');
            } else if (line.startsWith('### ')) {
                currentHeadingLevel = HeadingLevel.HEADING_3;
                cleanHeadingText = line.replace(/^### /, '');
            } else if (/^[0-9]+\.\s+[A-Z\s]+$/.test(line)) { 
                currentHeadingLevel = HeadingLevel.HEADING_1;
            } else if (/^[A-Z]\.\s+[A-Z\s]+$/.test(line)) {
                currentHeadingLevel = HeadingLevel.HEADING_2;
            }

            if (currentHeadingLevel) {
                children.push(new Paragraph({ 
                    text: sanitizeText(cleanHeadingText), 
                    heading: currentHeadingLevel,
                    spacing: { before: 240, after: 120 }
                }));
                continue;
            }

            // 2. Markdown Table Detection
            if (line.startsWith('|') && lines[i+1]?.trim().startsWith('|') && lines[i+1]?.includes('---')) {
                const tableRows = [];
                let j = i;
                
                while (j < lines.length && lines[j].trim().startsWith('|')) {
                    const rowText = lines[j].trim();
                    if (!rowText.includes('---')) {
                        const cells = rowText.split('|').filter((_, idx, arr) => idx > 0 && idx < arr.length - 1);
                        const isHeader = tableRows.length === 0;
                        
                        tableRows.push(new TableRow({
                            children: cells.map(cell => new TableCell({
                                width: { size: Math.round(9026 / cells.length), type: WidthType.DXA },
                                children: [new Paragraph({ 
                                    children: processTextRuns(cell.trim(), isHeader, isHeader ? docxFontSize : docxFontSize - 2),
                                    alignment: isHeader ? AlignmentType.CENTER : AlignmentType.LEFT,
                                    spacing: { before: 40, after: 40 }
                                })],
                                borders: {
                                    top: { style: BorderStyle.SINGLE, size: 1, color: "000000" },
                                    bottom: { style: BorderStyle.SINGLE, size: 1, color: "000000" },
                                    left: { style: BorderStyle.SINGLE, size: 1, color: "000000" },
                                    right: { style: BorderStyle.SINGLE, size: 1, color: "000000" },
                                }
                            })),
                            tableHeader: isHeader
                        }));
                    }
                    j++;
                }
                
                children.push(new Table({
                    rows: tableRows,
                    width: { size: 9026, type: WidthType.DXA },
                    alignment: AlignmentType.CENTER,
                    borders: {
                        top: { style: BorderStyle.SINGLE, size: 1, color: "000000" },
                        bottom: { style: BorderStyle.SINGLE, size: 1, color: "000000" },
                        left: { style: BorderStyle.SINGLE, size: 1, color: "000000" },
                        right: { style: BorderStyle.SINGLE, size: 1, color: "000000" },
                        insideHorizontal: { style: BorderStyle.SINGLE, size: 1, color: "000000" },
                        insideVertical: { style: BorderStyle.SINGLE, size: 1, color: "000000" },
                    },
                    spacing: { before: 300, after: 300 }
                }));
                
                i = j - 1;
                continue;
            }

            // 3. List Item & Normal Text Detection
            if (/^[-*]\s/.test(line)) {
                const cleanItem = line.replace(/^[-*]\s/, '');
                children.push(new Paragraph({
                    children: processTextRuns(cleanItem),
                    bullet: { level: 0 },
                    spacing: { line: docxLineSpacing, before: 60, after: 60 },
                    alignment: AlignmentType.JUSTIFIED
                }));
            } else if (/^[0-9]+\.\s/.test(line)) {
                // Preserve original numbers with hanging indent for robust formatting
                children.push(new Paragraph({
                    children: processTextRuns(line),
                    indent: { left: 360, hanging: 360 },
                    spacing: { line: docxLineSpacing, before: 60, after: 60 },
                    alignment: AlignmentType.JUSTIFIED
                }));
            } else {
                children.push(new Paragraph({
                    children: processTextRuns(line),
                    spacing: { line: docxLineSpacing, before: 80, after: 80 },
                    alignment: AlignmentType.JUSTIFIED
                }));
            }
        }

        const docOptions = {
            styles: {
                default: {
                    document: {
                        run: { font: font, size: docxFontSize, color: "000000" },
                        paragraph: { 
                            alignment: AlignmentType.JUSTIFIED,
                            spacing: { line: docxLineSpacing, before: 120, after: 120 }
                        },
                    },
                    heading1: {
                        run: { font: font, size: docxFontSize + 8, bold: true, color: "000000" },
                        paragraph: { 
                            alignment: AlignmentType.LEFT, 
                            spacing: { before: 400, after: 200 }
                        },
                    },
                    heading2: {
                        run: { font: font, size: docxFontSize + 4, bold: true, color: "000000" },
                        paragraph: { 
                            alignment: AlignmentType.LEFT,
                            spacing: { before: 300, after: 150 } 
                        },
                    },
                    heading3: {
                        run: { font: font, size: docxFontSize + 2, bold: true, color: "000000" },
                        paragraph: { 
                            alignment: AlignmentType.LEFT,
                            spacing: { before: 200, after: 100 } 
                        },
                    },
                },
            },
            sections: [{
                properties: {
                    page: {
                        size: {
                            width: paperSize === "A4" ? 11906 : 12240,
                            height: paperSize === "A4" ? 16838 : 15840,
                        },
                        margin: {
                            top: 1440,
                            right: 1440,
                            bottom: 1440,
                            left: 1440,
                        }
                    }
                },
                children: children
            }]
        };

        const doc = new Document(docOptions);
        // Sanitize filename and prevent double extension (.docx.docx)
        let cleanName = filename.replace(/\.docx$/i, '').trim();
        const sanitized = cleanName.replace(/\s+/g, '_').replace(/[^a-zA-Z0-9._-]/g, '');
        const safe = `${sanitized}.docx`;
        const p = path.join(EXPORT_DIR, safe);
        const b = await Packer.toBuffer(doc);
        fs.writeFileSync(p, b);
        return `/export/${safe}`;
    },

    fillExcelTemplate: async (base64Input, filledData, filename = 'filled_template.xlsx') => {
        try {
            const cleanB64 = base64Input.includes('base64,') ? base64Input.split('base64,')[1] : base64Input;
            const buffer = Buffer.from(cleanB64, 'base64');
            
            const workbook = new ExcelJS.Workbook();
            await workbook.xlsx.load(buffer);
            const worksheet = workbook.worksheets[0]; // Assume first sheet
            
            if (typeof filledData === 'string') {
                const cleanData = filledData.replace(/^```(json)?\n?/, '').replace(/\n?```$/, '').trim();
                filledData = JSON.parse(cleanData);
            }

            if (Array.isArray(filledData)) {
                // 1. Identify Headers and their column indices
                let headerRow = null;
                const headerMap = {}; // name -> colNumber
                
                worksheet.eachRow({ includeEmpty: false }, (row, rowNumber) => {
                    // Try to find a row that looks like a header (contains 'uraian' or 'rekomendasi' etc)
                    const rowValues = [];
                    row.eachCell(c => rowValues.push(String(c.value || '').toLowerCase()));
                    
                    if (rowValues.includes('uraian') || rowValues.includes('keterangan') || rowValues.includes('item')) {
                        if (!headerRow) {
                            headerRow = row;
                            row.eachCell((cell, colNumber) => {
                                if (cell.value) headerMap[String(cell.value).toLowerCase().trim()] = colNumber;
                            });
                        }
                    }
                });

                // If no clear header found, use the very first row with data as headerMap source
                if (!headerRow) {
                    const firstRow = worksheet.getRow(1);
                    firstRow.eachCell((cell, colNumber) => {
                        if (cell.value) headerMap[String(cell.value).toLowerCase().trim()] = colNumber;
                    });
                }

                // 2. Process each item in filledData
                const cleanedFilledData = recursiveDataCleaner(filledData);
                cleanedFilledData.forEach(item => {
                    let found = false;
                    const itemKeys = Object.keys(item);
                    const lookupKey = itemKeys.find(k => k.toLowerCase() === 'uraian' || k.toLowerCase() === 'label' || k.toLowerCase() === 'item');
                    const lookupValue = lookupKey ? String(item[lookupKey]).toLowerCase().trim() : null;

                    if (lookupValue) {
                        // Search in all rows for the lookupValue
                        worksheet.eachRow((row, rowNumber) => {
                            if (found) return;
                            let match = false;
                            row.eachCell(cell => {
                                if (String(cell.value || '').toLowerCase().trim().includes(lookupValue)) {
                                    match = true;
                                }
                            });

                            if (match) {
                                // Update this row
                                itemKeys.forEach(k => {
                                    if (k === lookupKey) return; // Don't overwrite the lookup key itself
                                    const colIdx = headerMap[k.toLowerCase().trim()];
                                    if (colIdx) {
                                        row.getCell(colIdx).value = item[k];
                                    }
                                });
                                row.commit();
                                found = true;
                            }
                        });
                    }

                    // 3. Fallback: If not found or no lookup key, append to end
                    if (!found) {
                        const lastRow = worksheet.lastRow ? worksheet.lastRow.number : 1;
                        const newRow = worksheet.getRow(lastRow + 1);
                        itemKeys.forEach(k => {
                            const colIdx = headerMap[k.toLowerCase().trim()];
                            if (colIdx) {
                                newRow.getCell(colIdx).value = item[k];
                            } else {
                                // If column not in header map, just append to first empty columns
                                newRow.values = Object.values(item);
                            }
                        });
                        newRow.commit();
                    }
                });
            }

            const sanitized = filename.replace(/\s+/g, '_').replace(/[^a-zA-Z0-9._-]/g, '');
            const safe = sanitized.endsWith('.xlsx') ? sanitized : `${sanitized}.xlsx`;
            const p = path.join(EXPORT_DIR, safe);
            await workbook.xlsx.writeFile(p);
            return `/export/${safe}`;
        } catch (err) {
            console.error("Excel Fill Template Error:", err);
            throw new Error(`Gagal mengisi template Excel: ${err.message}`);
        }
    }
};

module.exports = exportService;
