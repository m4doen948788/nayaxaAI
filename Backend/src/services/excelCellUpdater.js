/**
 * excelCellUpdater.js
 * Nayaxa Engine — Multi-Sheet & Coordinate-Accurate Excel Template Scanner & Patcher
 *
 * Fitur:
 * 1. Memindai seluruh sheet (atau sheet tertentu) di workbook XLSX menggunakan ExcelJS,
 *    termasuk mendeteksi sel merged (mengembalikan alamat master), sel formula (agar tidak
 *    tertimpa tidak sengaja), dan sel kosong siap isi (form key-value maupun baris tabel).
 * 2. Mengisi/memperbarui sel berdasarkan koordinat persis (misal Sheet1!C5, B12) atau
 *    menambah/memperbarui baris tabel sambil 100% mempertahankan styling asli (font, border,
 *    warna fill, merged cells, lebar kolom, dan formula pada sel lain).
 */

const ExcelJS = require('exceljs');
const XLSX = require('xlsx');
const fs = require('fs');
const path = require('path');

const EXPORT_DIR = path.join(__dirname, '../../uploads/exports');
if (!fs.existsSync(EXPORT_DIR)) fs.mkdirSync(EXPORT_DIR, { recursive: true });

const decodeBase64ToBuffer = (base64Input) => {
    const cleanB64 = base64Input.includes('base64,') ? base64Input.split('base64,')[1] : base64Input;
    return Buffer.from(cleanB64, 'base64');
};

const formatCellValueForScan = (cell) => {
    if (!cell || cell.value === null || cell.value === undefined) return '';
    const v = cell.value;

    if (typeof v === 'object') {
        if (v instanceof Date) {
            return v.toISOString().split('T')[0];
        }
        if (Array.isArray(v.richText)) {
            return v.richText.map(rt => rt.text || '').join('');
        }
        if (v.formula || v.sharedFormula) {
            const res = v.result !== undefined && v.result !== null ? v.result : '';
            const formulaStr = v.formula ? `=${v.formula}` : '=SHARED_FORMULA';
            return res !== '' ? `${res} [FORMULA: ${formulaStr}]` : `[FORMULA: ${formulaStr}]`;
        }
        if (v.text !== undefined) return String(v.text);
        if (v.hyperlink !== undefined) return String(v.text || v.hyperlink);
        if (v.error !== undefined) return `[ERROR: ${v.error}]`;
        return JSON.stringify(v);
    }
    return String(v);
};

const parseValueForWrite = (val) => {
    if (val === null || val === undefined) return '';
    if (typeof val === 'number' || typeof val === 'boolean') return val;
    const str = String(val).trim();
    // Preserve leading zeros (NIP/NIK/kode), dates, ranges, or formatted text as string;
    // convert plain numbers (no leading zero like "0123") to numeric type.
    if (/^-?\d+(\.\d+)?$/.test(str) && !/^0\d+/.test(str)) {
        const num = Number(str);
        if (Number.isFinite(num)) return num;
    }
    return String(val);
};

const resolveWorksheet = (workbook, sheetRef) => {
    if (!sheetRef && sheetRef !== 0) return workbook.worksheets[0];
    if (typeof sheetRef === 'number') {
        return workbook.worksheets[sheetRef - 1] || workbook.worksheets[0];
    }
    const q = String(sheetRef).trim();
    if (/^\d+$/.test(q)) {
        const idx = parseInt(q, 10) - 1;
        if (workbook.worksheets[idx]) return workbook.worksheets[idx];
    }
    const exact = workbook.getWorksheet(q);
    if (exact) return exact;
    const lower = q.toLowerCase();
    return workbook.worksheets.find(ws => ws.name.toLowerCase() === lower)
        || workbook.worksheets.find(ws => ws.name.toLowerCase().includes(lower))
        || workbook.worksheets[0];
};

const excelCellUpdater = {
    resolveExcelFile: (excelFiles = [], excelBase64 = null, { target_filename = null, doc_index = null } = {}) => {
        let selected = null;
        if (Array.isArray(excelFiles) && excelFiles.length > 0) {
            if (target_filename) {
                const q = String(target_filename).toLowerCase();
                selected = excelFiles.find(f => (f.name || '').toLowerCase().includes(q));
            } else if (doc_index && excelFiles[doc_index - 1]) {
                selected = excelFiles[doc_index - 1];
            } else {
                selected = excelFiles[0];
            }
        }
        return {
            selected,
            base64: (selected && selected.base64) || excelBase64 || null
        };
    },

    /**
     * Memindai struktur seluruh sheet (atau sheet target) beserta koordinat sel,
     * merged cells, formula, dan area kosong yang siap diisi.
     */
    scanExcelCells: async (base64Input, { sheet_name = null, start_row = 1, max_rows = 200, max_cols = 26 } = {}) => {
        const buffer = decodeBase64ToBuffer(base64Input);
        const workbook = new ExcelJS.Workbook();
        await workbook.xlsx.load(buffer);

        const safeStartRow = Math.max(1, Number(start_row) || 1);
        const safeMaxRows = Math.min(250, Math.max(1, Number(max_rows) || 200));

        const targetSheets = sheet_name
            ? [resolveWorksheet(workbook, sheet_name)].filter(Boolean)
            : workbook.worksheets;

        const sheetsSummary = targetSheets.map((ws) => {
            const totalRows = ws.rowCount || 0;
            const endRow = Math.min(totalRows, safeStartRow + safeMaxRows - 1);
            const actualCols = Math.min(ws.columnCount || 0, max_cols);
            const merges = Array.isArray(ws.model?.merges) ? ws.model.merges : [];

            const rows = [];
            let consecutiveEmptyRows = 0;

            for (let r = safeStartRow; r <= endRow; r++) {
                const rowObj = ws.getRow(r);
                const rowCells = [];
                let hasAnyValue = false;

                for (let c = 1; c <= actualCols; c++) {
                    const cell = rowObj.getCell(c);
                    // Skip slave cells in merged ranges to avoid duplicate noise
                    if (cell.isMerged && cell.master && cell.master.address !== cell.address) {
                        continue;
                    }
                    const text = formatCellValueForScan(cell).replace(/\s+/g, ' ').trim();
                    if (text !== '') {
                        hasAnyValue = true;
                        const mergeTag = cell.isMerged ? ' (merged)' : '';
                        rowCells.push(`${cell.address}${mergeTag}: ${text.substring(0, 140)}`);
                    } else if (c <= Math.min(actualCols, 12)) {
                        // Show empty cells in rows that have labels or right after headers
                        rowCells.push(`${cell.address}: [KOSONG]`);
                    }
                }

                if (hasAnyValue) {
                    consecutiveEmptyRows = 0;
                    // Trim trailing [KOSONG] noise beyond last filled cell + 2 empty input slots
                    let lastFilledIdx = -1;
                    for (let i = rowCells.length - 1; i >= 0; i--) {
                        if (!rowCells[i].endsWith(': [KOSONG]')) {
                            lastFilledIdx = i;
                            break;
                        }
                    }
                    const trimmedCells = rowCells.slice(0, Math.min(rowCells.length, lastFilledIdx + 4));
                    rows.push({ row: r, cells: trimmedCells });
                } else {
                    consecutiveEmptyRows++;
                    if (consecutiveEmptyRows <= 3 && rows.length > 0) {
                        rows.push({ row: r, cells: rowCells.slice(0, Math.min(actualCols, 8)), empty_row: true });
                    }
                }
            }

            // Cek apakah benar-benar masih ada baris berisi teks/angka setelah endRow
            // (menghindari has_more=true palsu pada template yang punya ratusan baris kosong ber-border)
            let hasMoreContent = false;
            if (endRow < totalRows) {
                for (let rCheck = endRow + 1; rCheck <= totalRows; rCheck++) {
                    const rowObj = ws.getRow(rCheck);
                    let rowHasVal = false;
                    for (let c = 1; c <= actualCols; c++) {
                        const cell = rowObj.getCell(c);
                        const v = cell?.value;
                        if (v !== null && v !== undefined && v !== '') {
                            if (typeof v === 'object' && v.formula) {
                                // Abaikan formula kosong jika tidak ada label/isi lain, atau anggap berisi hanya jika ada hasil
                                if (v.result !== null && v.result !== undefined && v.result !== '') {
                                    rowHasVal = true;
                                    break;
                                }
                            } else {
                                rowHasVal = true;
                                break;
                            }
                        }
                    }
                    if (rowHasVal) {
                        hasMoreContent = true;
                        break;
                    }
                }
            }

            return {
                sheet_index: workbook.worksheets.indexOf(ws) + 1,
                sheet_name: ws.name,
                start_row: safeStartRow,
                end_row: endRow,
                total_rows: totalRows,
                total_cols: ws.columnCount || 0,
                has_more: hasMoreContent,
                next_start_row: hasMoreContent ? endRow + 1 : null,
                merged_ranges: merges.slice(0, 40),
                scanned_rows: rows
            };
        });

        return {
            success: true,
            sheet_count: workbook.worksheets.length,
            sheet_names: workbook.worksheets.map(ws => ws.name),
            sheets: sheetsSummary
        };
    },

    /**
     * Memperbarui sel/baris Excel secara in-place pada workbook asli.
     */
    updateExcelCells: async (base64Input, updatesJson, filename = 'excel_terisi.xlsx') => {
        let parsed = updatesJson;
        if (typeof updatesJson === 'string') {
            const clean = updatesJson.replace(/^```(json)?\n?/i, '').replace(/\n?```$/, '').trim();
            parsed = JSON.parse(clean);
        }

        const cellUpdates = Array.isArray(parsed)
            ? parsed
            : (Array.isArray(parsed?.cell_updates) ? parsed.cell_updates : []);
        const rowUpdates = (!Array.isArray(parsed) && Array.isArray(parsed?.row_updates))
            ? parsed.row_updates
            : [];

        if (cellUpdates.length === 0 && rowUpdates.length === 0) {
            return { success: false, error: 'Tidak ada data cell_updates atau row_updates yang diberikan.' };
        }

        const buffer = decodeBase64ToBuffer(base64Input);
        const workbook = new ExcelJS.Workbook();
        await workbook.xlsx.load(buffer);

        let updatedCount = 0;
        const modifiedSheets = new Set();

        // 1. Coordinate-based cell updates (Sheet!A1)
        for (const item of cellUpdates) {
            if (!item || !item.cell) continue;
            const ws = resolveWorksheet(workbook, item.sheet || item.sheet_name);
            if (!ws) continue;

            let targetCell = ws.getCell(String(item.cell).trim().toUpperCase());
            if (targetCell.isMerged && targetCell.master) {
                targetCell = targetCell.master;
            }

            const writtenVal = parseValueForWrite(item.value);
            targetCell.value = writtenVal;
            if (item.number_format) {
                targetCell.numFmt = item.number_format;
            }
            if (typeof writtenVal === 'string' && writtenVal.includes('\n')) {
                targetCell.alignment = { ...(targetCell.alignment || {}), wrapText: true };
                const rowObj = ws.getRow(targetCell.row);
                const lines = writtenVal.split('\n').length;
                const neededHeight = Math.max(rowObj.height || 20, lines * 16 + 6);
                rowObj.height = Math.min(200, neededHeight);
            }

            updatedCount++;
            modifiedSheets.add(ws.name);
        }

        // 2. Row updates / appends (preserving template row style)
        for (const rItem of rowUpdates) {
            if (!rItem) continue;
            const ws = resolveWorksheet(workbook, rItem.sheet || rItem.sheet_name);
            if (!ws) continue;

            if (Array.isArray(rItem.append_row)) {
                const lastRowNum = ws.lastRow ? ws.lastRow.number : 1;
                const templateRow = ws.getRow(lastRowNum);
                const newRow = ws.getRow(lastRowNum + 1);
                rItem.append_row.forEach((val, idx) => {
                    const colNum = idx + 1;
                    const cell = newRow.getCell(colNum);
                    cell.value = parseValueForWrite(val);
                    const tmplCell = templateRow.getCell(colNum);
                    if (tmplCell && tmplCell.style) {
                        cell.style = JSON.parse(JSON.stringify(tmplCell.style));
                    }
                });
                newRow.commit();
                updatedCount += rItem.append_row.length;
                modifiedSheets.add(ws.name);
            } else if (rItem.row && rItem.values && typeof rItem.values === 'object') {
                const targetRow = ws.getRow(Number(rItem.row));
                for (const [colKey, val] of Object.entries(rItem.values)) {
                    let cell = /^[A-Za-z]+$/.test(colKey)
                        ? targetRow.getCell(colKey.toUpperCase())
                        : targetRow.getCell(Number(colKey));
                    if (cell.isMerged && cell.master) cell = cell.master;
                    cell.value = parseValueForWrite(val);
                    updatedCount++;
                }
                targetRow.commit();
                modifiedSheets.add(ws.name);
            }
        }

        const safeName = (filename || 'excel_terisi.xlsx').replace(/[^a-zA-Z0-9._-]/g, '_');
        const finalFilename = safeName.toLowerCase().endsWith('.xlsx') ? safeName : `${safeName}.xlsx`;
        const uniqueFilename = `${Date.now()}_${finalFilename}`;
        const outPath = path.join(EXPORT_DIR, uniqueFilename);

        await workbook.xlsx.writeFile(outPath);

        return {
            success: true,
            download_path: `/export/${uniqueFilename}`,
            updated_cells_count: updatedCount,
            sheets_modified: Array.from(modifiedSheets),
            message: `Berhasil mengisi ${updatedCount} sel pada ${modifiedSheets.size} sheet (${Array.from(modifiedSheets).join(', ')}).`
        };
    },

    /**
     * Kueri cepat, filter, dan agregasi akurat (SUM/COUNT/AVG/MIN/MAX/GROUP BY) pada file Excel/CSV besar
     * menggunakan SheetJS (XLSX) tanpa membebani token LLM.
     */
    queryExcelData: async (base64Input, options = {}) => {
        const {
            sheet_name = null,
            search = null,
            searches = null,
            filters = null,
            group_by = null,
            sum_column = null,
            columns = null,
            limit = 50
        } = options;

        const buffer = decodeBase64ToBuffer(base64Input);
        const workbook = XLSX.read(buffer, { type: 'buffer' });
        const sheetNames = workbook.SheetNames || [];
        if (sheetNames.length === 0) {
            return { success: false, error: 'Workbook tidak memiliki sheet.' };
        }

        let targetSheetName = sheetNames[0];
        if (sheet_name !== null && sheet_name !== undefined && String(sheet_name).trim() !== '') {
            const raw = String(sheet_name).trim();
            if (/^\d+$/.test(raw)) {
                const idx = Number(raw) - 1;
                if (sheetNames[idx]) targetSheetName = sheetNames[idx];
            } else {
                const exact = sheetNames.find(n => n.toLowerCase() === raw.toLowerCase());
                const partial = sheetNames.find(n => n.toLowerCase().includes(raw.toLowerCase()));
                targetSheetName = exact || partial || sheetNames[0];
            }
        }

        const ws = workbook.Sheets[targetSheetName];
        const allRows = XLSX.utils.sheet_to_json(ws, { defval: '' });
        const headers = allRows.length > 0 ? Object.keys(allRows[0]) : [];

        const resolveCol = (colName) => {
            if (!colName) return null;
            const target = String(colName).trim().toLowerCase();
            return headers.find(h => h.trim().toLowerCase() === target)
                || headers.find(h => h.trim().toLowerCase().includes(target))
                || null;
        };

        const parseNumeric = (val) => {
            if (typeof val === 'number') return Number.isFinite(val) ? val : null;
            if (val === null || val === undefined || val === '') return null;
            let s = String(val).trim().replace(/^Rp\.?\s*/i, '').replace(/\s+/g, '');
            if (!s) return null;
            // Handle Indonesian 1.234.567,89 vs US 1,234,567.89
            if (/^-?\d{1,3}(\.\d{3})+(,\d+)?$/.test(s)) {
                s = s.replace(/\./g, '').replace(',', '.');
            } else if (/^-?\d+,\d+$/.test(s)) {
                s = s.replace(',', '.');
            } else {
                s = s.replace(/,/g, '');
            }
            const num = Number(s);
            return Number.isFinite(num) ? num : null;
        };

        // Parse filters (object or JSON string)
        let parsedFilters = filters;
        if (typeof filters === 'string' && filters.trim()) {
            try {
                parsedFilters = JSON.parse(filters);
            } catch {
                parsedFilters = null;
            }
        }

        let filtered = allRows;
        if (parsedFilters && typeof parsedFilters === 'object') {
            const filterEntries = Array.isArray(parsedFilters)
                ? parsedFilters
                : Object.entries(parsedFilters).map(([column, value]) => ({ column, op: 'contains', value }));

            filtered = filtered.filter(row => {
                return filterEntries.every(f => {
                    if (!f || !f.column) return true;
                    const actualCol = resolveCol(f.column);
                    if (!actualCol) return false;
                    const cellVal = row[actualCol];
                    const targetVal = f.value;
                    const op = (f.op || 'contains').toLowerCase();

                    if (op === 'eq' || op === '=') {
                        return String(cellVal ?? '').trim().toLowerCase() === String(targetVal ?? '').trim().toLowerCase();
                    }
                    if (op === 'gt' || op === 'gte' || op === 'lt' || op === 'lte') {
                        const a = parseNumeric(cellVal);
                        const b = parseNumeric(targetVal);
                        if (a === null || b === null) return false;
                        if (op === 'gt') return a > b;
                        if (op === 'gte') return a >= b;
                        if (op === 'lt') return a < b;
                        return a <= b;
                    }
                    return String(cellVal ?? '').toLowerCase().includes(String(targetVal ?? '').toLowerCase());
                });
            });
        }

        if (search && String(search).trim() !== '') {
            const q = String(search).trim().toLowerCase();
            filtered = filtered.filter(row =>
                headers.some(h => String(row[h] ?? '').toLowerCase().includes(q))
            );
        }

        // Multi-keyword OR search (searches: ["Listrik", "Air", "Internet"])
        let parsedSearches = searches;
        if (typeof searches === 'string' && searches.trim()) {
            if (searches.trim().startsWith('[')) {
                try { parsedSearches = JSON.parse(searches); } catch { parsedSearches = searches.split(','); }
            } else {
                parsedSearches = searches.split(',');
            }
        }
        if (Array.isArray(parsedSearches) && parsedSearches.length > 0) {
            const keywords = parsedSearches.map(k => String(k ?? '').trim().toLowerCase()).filter(Boolean);
            if (keywords.length > 0) {
                filtered = filtered.filter(row =>
                    keywords.some(kw => headers.some(h => String(row[h] ?? '').toLowerCase().includes(kw)))
                );
            }
        }

        const resolvedSumCol = resolveCol(sum_column);
        let summary = null;
        if (resolvedSumCol) {
            let sum = 0;
            let count = 0;
            let min = Infinity;
            let max = -Infinity;
            for (const row of filtered) {
                const n = parseNumeric(row[resolvedSumCol]);
                if (n !== null) {
                    sum += n;
                    count++;
                    if (n < min) min = n;
                    if (n > max) max = n;
                }
            }
            summary = {
                column: resolvedSumCol,
                sum,
                avg: count > 0 ? sum / count : 0,
                min: count > 0 ? min : 0,
                max: count > 0 ? max : 0,
                numeric_count: count
            };
        }

        const safeLimit = Math.min(300, Math.max(1, Number(limit) || 50));

        // Group By aggregation
        let groupColsInput = group_by;
        if (typeof group_by === 'string' && group_by.trim().startsWith('[')) {
            try { groupColsInput = JSON.parse(group_by); } catch { /* keep string */ }
        }
        const groupColNames = Array.isArray(groupColsInput)
            ? groupColsInput.map(resolveCol).filter(Boolean)
            : (groupColsInput ? [resolveCol(groupColsInput)].filter(Boolean) : []);

        if (groupColNames.length > 0) {
            const groupMap = new Map();
            for (const row of filtered) {
                const keyParts = {};
                const keyPartsArr = [];
                for (const col of groupColNames) {
                    const v = String(row[col] ?? '').trim() || '(Kosong)';
                    keyParts[col] = v;
                    keyPartsArr.push(v);
                }
                const keyStr = keyPartsArr.join(' || ');
                let bucket = groupMap.get(keyStr);
                if (!bucket) {
                    bucket = { ...keyParts, row_count: 0 };
                    if (resolvedSumCol) bucket[`sum_${resolvedSumCol}`] = 0;
                    groupMap.set(keyStr, bucket);
                }
                bucket.row_count++;
                if (resolvedSumCol) {
                    const n = parseNumeric(row[resolvedSumCol]);
                    if (n !== null) bucket[`sum_${resolvedSumCol}`] += n;
                }
            }

            const groups = Array.from(groupMap.values());
            if (resolvedSumCol) {
                groups.sort((a, b) => (b[`sum_${resolvedSumCol}`] || 0) - (a[`sum_${resolvedSumCol}`] || 0));
            } else {
                groups.sort((a, b) => b.row_count - a.row_count);
            }

            return {
                success: true,
                sheet_name: targetSheetName,
                sheet_names: sheetNames,
                total_rows: allRows.length,
                matched_rows: filtered.length,
                columns: headers,
                summary,
                total_groups: groups.length,
                groups: groups.slice(0, safeLimit),
                truncated: groups.length > safeLimit
            };
        }

        // Row projection
        let selectedCols = headers;
        if (Array.isArray(columns) && columns.length > 0) {
            const resolved = columns.map(resolveCol).filter(Boolean);
            if (resolved.length > 0) selectedCols = resolved;
        } else if (typeof columns === 'string' && columns.trim()) {
            const resolved = columns.split(',').map(c => resolveCol(c)).filter(Boolean);
            if (resolved.length > 0) selectedCols = resolved;
        }

        const sampleRows = filtered.slice(0, safeLimit).map(row => {
            const obj = {};
            for (const c of selectedCols) obj[c] = row[c];
            return obj;
        });

        return {
            success: true,
            sheet_name: targetSheetName,
            sheet_names: sheetNames,
            total_rows: allRows.length,
            matched_rows: filtered.length,
            columns: headers,
            summary,
            rows: sampleRows,
            truncated: filtered.length > safeLimit
        };
    },

    /**
     * Membangun konteks cepat untuk file Excel/CSV tanpa query DB nayaxa_file_cache
     * dan tanpa chunking ribuan baris agar tidak lambat saat server baru restart.
     */
    buildFastExcelContext: (buffer, fileName = 'excel.xlsx') => {
        const workbook = XLSX.read(buffer, { type: 'buffer' });
        const sheetNames = workbook.SheetNames || [];
        let totalRowsAllSheets = 0;
        const sheetSections = [];

        for (const name of sheetNames) {
            const ws = workbook.Sheets[name];
            if (!ws || !ws['!ref']) {
                sheetSections.push(`- Sheet "${name}": kosong`);
                continue;
            }
            const range = XLSX.utils.decode_range(ws['!ref']);
            const rowCount = Math.max(0, range.e.r - range.s.r + 1);
            totalRowsAllSheets += rowCount;

            // Ambil maks 8 baris awal sebagai pratinjau struktur & header
            const previewRange = { s: range.s, e: { r: Math.min(range.e.r, range.s.r + 7), c: Math.min(range.e.c, range.s.c + 25) } };
            const previewRows = XLSX.utils.sheet_to_json(ws, { header: 1, range: previewRange, defval: '' })
                .filter(r => Array.isArray(r) && r.some(c => String(c ?? '').trim() !== ''));
            const firstRow = previewRows[0] || [];
            const headers = firstRow.map(c => String(c ?? '').trim()).filter(Boolean);

            const sampleLines = previewRows.slice(0, 5).map((r, idx) =>
                `  Baris ${idx + 1}: ${r.slice(0, 12).map(v => String(v ?? '').trim()).join(' | ')}`
            );
            sheetSections.push(
                `- Sheet "${name}" (${rowCount} baris, ${range.e.c - range.s.c + 1} kolom)` +
                (headers.length > 0 ? `\n  Kolom/Header awal: ${headers.join(' | ')}` : '') +
                (sampleLines.length > 0 ? `\n  Contoh data awal:\n${sampleLines.join('\n')}` : '')
            );
        }

        if (totalRowsAllSheets > 0 && totalRowsAllSheets <= 60) {
            let fullCsv = '';
            for (const name of sheetNames) {
                const csv = XLSX.utils.sheet_to_csv(workbook.Sheets[name]);
                fullCsv += `\n--- Sheet: ${name} ---\n${csv}\n`;
            }
            if (fullCsv.length <= 20000) {
                return `ISI LENGKAP FILE EXCEL (NAMA FILE: "${fileName}", ${totalRowsAllSheets} baris):\n${fullCsv}`;
            }
        }

        return `STRUKTUR FILE EXCEL (NAMA FILE: "${fileName}", ${sheetNames.length} sheet, total ${totalRowsAllSheets} baris):\n` +
            `${sheetSections.join('\n')}\n\n` +
            `CATATAN: File Excel ini dimuat langsung dari memori sesi. Gunakan tool 'query_excel_data' (target_filename="${fileName}") untuk filter/SUM/GROUP BY yang akurat, atau 'scan_excel_cells' (dengan start_row) untuk membaca koordinat sel form.`;
    }
};

module.exports = excelCellUpdater;
