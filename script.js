// ==========================================================
// ===   主程式進入點 (DOMContentLoaded)
// ==========================================================
document.addEventListener('DOMContentLoaded', function() {

    // ------------------------------------------------------
    // 0. 全域錯誤防護
    // 說明：HTML 的 onclick 呼叫到 async 函式（removeFile / generatePDF ...）時，
    // 若 Promise 被拒絕，瀏覽器只會印 console error，使用者端完全沒反應。
    // 這裡統一攔下來提示，避免「按了沒動靜」的無聲失敗。
    // ------------------------------------------------------
    window.addEventListener('unhandledrejection', (e) => {
        const msg = (e.reason && e.reason.message) ? e.reason.message : String(e.reason);
        console.error('未處理的 Promise 錯誤：', e.reason);
        if (typeof showNotification === 'function') showNotification('❌ 操作失敗：' + msg, 'error');
    });

    // ------------------------------------------------------
    // 1. 函式庫設定與全域變數 (Configuration & State)
    // ------------------------------------------------------
    
    // 設定 PDF.js worker 路徑
    pdfjsLib.GlobalWorkerOptions.workerSrc = './pdf.worker.min.js';

    // 資料儲存容器
    let pdfFiles = [];          // 存放載入的 PDF 檔案資訊
    let selectedPages = [];     // 存放右側已選擇的頁面資訊
    
    // 介面狀態變數
    let viewMode = 'list';      // 左側檢視模式 (list/grid)
    let thumbnailSize = 'medium'; // 左側縮圖大小

    // 預設檢視模式
    let targetViewMode = 'list'; // 右側檢視模式
    let targetThumbnailSize = 'medium'; // 右側縮圖大小

    // 操作輔助變數
    let lastSourceClickGlobalIndex = null; // (Shift多選) 上次點擊的全域索引
    let clearFilesConfirmMode = false;    // 清除檔案確認鎖
    let clearSelectedConfirmMode = false; // 清除已選確認鎖
    let clearFilesTimer = null;
    let clearSelectedTimer = null;
    let notificationTimer = null;
    let progressTimer = null;
    let isLoadingFiles = false;           // 載入中鎖：避免連續拖入造成 pdfFiles 疊加與進度錯亂
    let isGenerating = false;             // 生成鎖：防止連續點擊重複生成與 showModal 衝突
    let pendingFileQueue = [];            // 載入中抵達的檔案先排隊，載完再處理（不丟棄）

    // 縮圖延遲渲染：頁面很多時只先建立骨架，捲到可見範圍才放 <img>
    let sourceObserver = null;            // IntersectionObserver
    let sourceRenderToken = 0;            // 每次重繪 +1，用來讓舊的 observer 失效

    // 中文字型快取（按需載入、子集化嵌入）
    let cachedCjkFontBytes = null;
    let warnedCjkUnavailable = false;
    let cjkCodePoints = null;             // 內建字型有的字（Set），載入字型後才有值
    const missingGlyphs = new Set();      // 這次生成中印成方框的字，結束時提示
    // File 位元組快取（避免每次防抖存檔重複讀取同一份檔）
    const fileBytesCache = new WeakMap();
    // askDialog 序列化佇列，避免並發呼叫卡死或蓋掉彼此的回呼
    let dialogChain = Promise.resolve();

    // --- 復原／重做 ---
    // 快照只複製「會被改到的結構」（頁面屬性、selectedPages），縮圖 data URL 只共用參考，
    // 所以每個快照的額外記憶體很小；真正的資料量只在寫入 IndexedDB 時才產生。
    const HISTORY_LIMIT = 60;
    const HISTORY_MERGE_MS = 400;   // 同類操作在此毫秒內合併成一步（例如連續拖曳排序）
    let undoStack = [];
    let redoStack = [];
    let lastHistoryLabel = null;
    let lastHistoryAt = 0;
    let historyDepth = 0;           // 防止 undo/redo 本身再觸發記錄
    let isRestoringSession = false;

    // --- 工作階段保存 ---
    const SESSION_DB = 'pdf-recompose';
    const SESSION_STORE = 'session';
    const SESSION_KEY = 'current';
    const SESSION_SAVE_DEBOUNCE_MS = 1200;
    const SESSION_MAX_DOC_BYTES = 80 * 1024 * 1024; // 超過就不自動存（避免撞配額）
    let sessionSaveTimer = null;
    let sessionSaveInFlight = false;
    let sessionSavePending = false;
    let sessionEnabled = true;
    let sessionSizeWarned = false;
    let lastExportZip = null;   // 最近一次拆檔產生的 ZIP（供測試取用）
    let sessionDirty = false;   // 有沒有「還沒寫進去的變更」
    let sessionSavePromise = null; // 進行中的寫入（清空工作階段時要等它結束）

    // PDF 預覽相關
    let finalPdfBytes = null;
    let currentPreviewUrl = null;

    // 可調參數
    const MAX_FILE_BYTES = 300 * 1024 * 1024; // 單檔上限（超過只警告，不阻擋）
    const TOC_LINE_HEIGHT_DEFAULT = 20;

    // ------------------------------------------------------
    // 2. 函式庫檢查 (Dependency Check)
    // ------------------------------------------------------
    if (typeof PDFLib === 'undefined') {
        console.error("CRITICAL: PDFLib is not defined!");
        showNotification("錯誤：PDF 編輯函式庫 (pdf-lib.min.js) 載入失敗。", 'error');
        return;
    }
    if (typeof fontkit === 'undefined') {
        console.error("CRITICAL: fontkit is not defined!");
        showNotification("錯誤：字型工具函式庫 (fontkit.umd.min.js) 載入失敗。", 'error');
        return;
    }
    if (typeof Sortable === 'undefined') {
        console.error("CRITICAL: Sortable is not defined!");
        showNotification("錯誤：拖曳函式庫 (sortable.min.js) 載入失敗。", 'error');
        return;
    }

    // ------------------------------------------------------
    // 3. DOM 元素快取 (DOM Elements)
    // ------------------------------------------------------
    const uploadArea = document.getElementById('uploadArea');
    const fileInput = document.getElementById('fileInput');
    const fileList = document.getElementById('fileList');
    const sourcePanel = document.getElementById('sourcePanel');
    const sourcePages = document.getElementById('sourcePages');
    const selectedPagesContainer = document.getElementById('selectedPages');
    const progress = document.getElementById('progress');
    const tocModal = document.getElementById('tocModal');
    const tocTextarea = document.getElementById('tocTextarea');
    const notification = document.getElementById('notification');
    const addTocCheckbox = document.getElementById('addTocCheckbox');
    const tocSettingsPanel = document.getElementById('tocSettingsPanel');
    const marksSettingsPanel = document.getElementById('marksSettingsPanel');
    const watermarkSettingsPanel = document.getElementById('watermarkSettingsPanel');
    const layoutSettingsPanel = document.getElementById('layoutSettingsPanel');
    const impositionSettingsPanel = document.getElementById('impositionSettingsPanel');
    const splitSettingsPanel = document.getElementById('splitSettingsPanel');
    const previewModal = document.getElementById('previewModal');

    // ------------------------------------------------------
    // 4. 公開函式註冊 (Export to Window)
    // 說明：為了讓 HTML 中的 onclick="" 能夠呼叫，必須掛載到 window 下
    // ------------------------------------------------------
    
    // 基礎與檔案操作
    window.updateFileList = updateFileList;
    window.removeFile = removeFile;
    window.clearAllFiles = clearAllFiles;
    
    // 左側 (來源) 面板操作
    window.setViewMode = setViewMode;
    window.setThumbnailSize = setThumbnailSize;
    window.toggleSourceCheck = toggleSourceCheck;
    window.toggleSelectAllSource = toggleSelectAllSource;
    window.batchAddToTarget = batchAddToTarget;
    window.batchDeleteFromSource = batchDeleteFromSource;
    window.batchRotateSource = batchRotateSource;
    window.updateQuickSelectFileOptions = updateQuickSelectFileOptions;
    window.applyQuickSelection = applyQuickSelection;
    window.clearAllSourceChecks = clearAllSourceChecks;

    // 右側 (成品) 面板操作
    window.setTargetViewMode = setTargetViewMode;
    window.setTargetThumbnailSize = setTargetThumbnailSize;
    window.toggleTargetCheck = toggleTargetCheck;
    window.toggleSelectAllTarget = toggleSelectAllTarget;
    window.applyTargetQuickSelection = applyTargetQuickSelection;
    window.batchRotateTarget = batchRotateTarget;
    window.batchDeleteFromTarget = batchDeleteFromTarget;
    window.removeSelectedPage = removeSelectedPage;
    window.clearSelectedPages = clearSelectedPages;
    window.addSectionDivider = addSectionDivider;
    window.insertBlankPage = insertBlankPage;

    // 目錄與設定
    window.openTocEditor = openTocEditor;
    window.closeTocEditor = closeTocEditor;
    window.saveToc = saveToc;
    window.prefillTocFromSource = prefillTocFromSource;
    window.resetTocSettings = resetTocSettings;
    window.resetWatermarkSettings = resetWatermarkSettings;
    window.resetLayoutSettings = resetLayoutSettings;
    window.resetImpositionSettings = resetImpositionSettings;
    window.resetSplitSettings = resetSplitSettings;
    // 驗證用：把最後一個小節移到最前面（等同拖曳），讓「開頭小節」的情境可測
    // 驗證用：目前右側的分組（每個小節含哪些頁）
    // 驗證用：編號方案的純函式（轉換規則用單元檢查最直接）
    window.__numbering = { formatNumberByScheme, toRomanNumeral, toChineseNumeral, toAlphaNumeral, computePageLabels };
    // 驗證用：目前每一頁的編號字串（分節編號）
    window.getPageLabels = () => {
        const entries = [];
        let section = 0;
        let inherited = null;
        for (const item of selectedPages) {
            if (!item) continue;
            if (item.type === 'divider') { section++; inherited = null; continue; }
            if (item.scheme) inherited = item.scheme;
            entries.push({ restartKey: `s${section}`, scheme: inherited });
        }
        return computePageLabels(entries);
    };
    window.getRawOrder = () => selectedPages.map(i => i.type === 'divider' ? `D:${i.firstLine}` : `P${i.pageNum}`);
    window.getSectionGroups = () => groupPagesBySection(selectedPages).map(g => ({
        title: g.title, pages: g.items.map(i => i.pageNum),
    }));
    // 驗證用：把最後一個項目（小節或頁面）搬到指定位置，等同拖曳
    window.moveLastItemTo = (index) => applyEdit('調整頁面順序', () => {
        if (selectedPages.length === 0) return;
        const last = selectedPages.pop();
        const target = Math.max(0, Math.min(index, selectedPages.length));
        selectedPages.splice(target, 0, last);
    });
    // 驗證用：取回最近一次拆檔的 ZIP（base64）
    window.getLastExportZip = () => {
        if (!lastExportZip) return null;
        let bin = '';
        for (let i = 0; i < lastExportZip.length; i++) bin += String.fromCharCode(lastExportZip[i]);
        return btoa(bin);
    };
    window.resetPageNumberSettings = resetPageNumberSettings;
    window.applyPageNumberPreset = applyPageNumberPreset;

    // PDF 生成與預覽
    window.undo = undo;
    window.redo = redo;

    // 目錄與設定
    window.generatePDF = generatePDF;
    window.downloadGeneratedPDF = downloadGeneratedPDF;
    window.closePreview = closePreview;

    // ------------------------------------------------------
    // 4b. 唯讀檢視 API（給自動化驗證用）
    // 說明：狀態都在這個閉包裡，外部只能透過 UI 操作；驗證需要斷言內部資料時
    // 用這組唯讀快照，回傳複本，改不動內部狀態。
    // ------------------------------------------------------
    window.getSourceOutline = () => {
        for (const file of pdfFiles) {
            if (file && file.outline && file.outline.length > 0) {
                return file.outline.map(e => ({ title: e.title, pageIndex: e.pageIndex, level: e.level }));
            }
        }
        return null;
    };
    window.getTocSnapshot = () => selectedPages
        .filter(p => p && p.type !== 'divider')
        .map(p => ({ title: p.firstLine || null, level: p.level || 0, pageNum: p.pageNum }));
    window.getHistoryState = () => ({
        undoDepth: undoStack.length,
        redoDepth: redoStack.length,
        undoLabels: undoStack.map(e => e.label),
        redoLabels: redoStack.map(e => e.label),
    });
    window.flushSessionSave = flushSessionSave;
    // 驗證用：內容邊界（裁白邊的依據）
    window.getContentBoxes = () => pdfFiles.map(f => (f.pages || []).map(p => p.contentBox));
    window.clearSession = clearSession;
    // 啟動時的「是否還原上次工作階段」檢查；呼叫端可以 await 它，
    // 避免還原對話框還沒問完就跟其他操作打架。
    window.sessionRestoreDone = null; // 由初始化階段填入

    // ------------------------------------------------------
    // 5. 事件監聽器綁定 (Event Listeners)
    // ------------------------------------------------------
    
    // 拖曳上傳
    const isPdfFile = (f) => f && (f.type === 'application/pdf' || /\.pdf$/i.test(f.name || ''));
    // 回傳本次接受的 PDF；非 PDF 一律提示，避免「丟了卻沒反應」
    function pickPdfFiles(fileListLike) {
        const all = Array.from(fileListLike || []);
        const pdfs = all.filter(isPdfFile);
        const skipped = all.length - pdfs.length;
        if (skipped > 0) showNotification(`⚠️ 已忽略 ${skipped} 個非 PDF 檔案`, 'info');
        return pdfs;
    }
    // 拖曳期間只有「確定是檔案」才顯示高亮，拖曳文字/連結不會誤亮
    const dragHasFiles = (e) => !!(e.dataTransfer && Array.from(e.dataTransfer.types || []).includes('Files'));

    uploadArea.addEventListener('click', (e) => {
        if (e.target === fileInput) return;
        fileInput.click();
    });
    uploadArea.addEventListener('dragover', (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (dragHasFiles(e)) uploadArea.classList.add('drag-over');
    });
    uploadArea.addEventListener('dragleave', () => { uploadArea.classList.remove('drag-over'); });
    uploadArea.addEventListener('drop', (e) => {
        e.preventDefault();
        e.stopPropagation();
        uploadArea.classList.remove('drag-over');
        handleFiles(pickPdfFiles(e.dataTransfer.files));
    });
    fileInput.addEventListener('change', (e) => { handleFiles(pickPdfFiles(e.target.files)); });

    // 全視窗拖放：在視窗任意位置拖入 PDF 皆可載入
    window.addEventListener('dragover', (e) => {
        e.preventDefault();
        if (dragHasFiles(e)) uploadArea.classList.add('drag-over');
    });
    window.addEventListener('dragleave', (e) => {
        if (!e.relatedTarget) uploadArea.classList.remove('drag-over');
    });
    window.addEventListener('drop', (e) => {
        e.preventDefault();
        uploadArea.classList.remove('drag-over');
        handleFiles(pickPdfFiles(e.dataTransfer.files));
    });

    // Modal 點擊背景關閉 (dialog 的 backdrop 點擊 target 會是 dialog 本身)
    tocModal.addEventListener('click', (e) => { if (e.target === tocModal) tocModal.close(); });
    previewModal.addEventListener('click', (e) => { if (e.target === previewModal) previewModal.close(); });
    // Esc / close() 統一在此清理預覽資源
    previewModal.addEventListener('close', () => {
        document.getElementById('previewFrame').src = 'about:blank';
        if (currentPreviewUrl) {
            URL.revokeObjectURL(currentPreviewUrl);
            currentPreviewUrl = null;
        }
        finalPdfBytes = null;
    });

    // 復原／重做的鍵盤捷徑（在輸入框或對話框開啟時不要攔）
    window.addEventListener('keydown', (e) => {
        if (document.querySelector('dialog[open]')) return;
        const target = e.target;
        const typing = target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable);
        if (typing) return;
        const mod = e.metaKey || e.ctrlKey;
        if (!mod) return;
        const key = (e.key || '').toLowerCase();
        if (key === 'z' && !e.shiftKey) { e.preventDefault(); undo(); }
        else if ((key === 'z' && e.shiftKey) || key === 'y') { e.preventDefault(); redo(); }
    });

    // 關閉／重新整理前把工作階段寫下去（用同步的方式無法寫 IndexedDB，
    // 所以靠平時的 debounce 保存，這裡只補一次盡力而為的寫入）
    window.addEventListener('beforeunload', () => {
        // 只在「有還沒寫進去的變更」時才補寫。否則每次關頁都會發一個非同步寫入，
        // 可能在別的操作（例如清掉工作階段）之後才落地，把狀態蓋回去。
        if (sessionEnabled && sessionDirty) flushSessionSave();
    });

    // 目錄設定面板切換（目錄頁才需要字型設定；純書籤不需要）
    addTocCheckbox.addEventListener('change', function() {
        tocSettingsPanel.style.display = this.checked ? 'block' : 'none';
    });

    // 頁面標記面板切換（頁首／頁尾／頁碼共用同一個面板）
    const addMarksCheckbox = document.getElementById('addMarksCheckbox');
    if (addMarksCheckbox && marksSettingsPanel) {
        addMarksCheckbox.addEventListener('change', function() {
            marksSettingsPanel.style.display = this.checked ? 'block' : 'none';
        });
    }

    // 輸出設定卡可以整組收起來：720px 高度下七張卡會把上傳區擠出畫面，
    // 收起來後上傳／檔案清單／生成按鈕都還看得到。
    const settingsToggle = document.getElementById('settingsToggle');
    if (settingsToggle) {
        settingsToggle.addEventListener('click', () => {
            const collapsed = document.body.classList.toggle('settings-collapsed');
            settingsToggle.setAttribute('aria-expanded', String(!collapsed));
            settingsToggle.querySelector('.settings-toggle-text').textContent = collapsed ? '展開輸出設定' : '收合輸出設定';
        });
    }
    // 拆檔設定面板切換
    const enableSplitCheckbox = document.getElementById('enableSplitCheckbox');
    if (enableSplitCheckbox && splitSettingsPanel) {
        enableSplitCheckbox.addEventListener('change', function() {
            splitSettingsPanel.style.display = this.checked ? 'block' : 'none';
        });
    }

    // 拼版設定面板切換
    const enableImpositionCheckbox = document.getElementById('enableImpositionCheckbox');
    const impositionSaddleCheckbox = document.getElementById('impositionSaddleCheckbox');
    const impositionNUpSelect = document.getElementById('impositionNUpSelect');
    const syncSaddleNUpDisabled = () => {
        if (impositionNUpSelect && impositionSaddleCheckbox) {
            impositionNUpSelect.disabled = !!impositionSaddleCheckbox.checked;
        }
    };
    if (enableImpositionCheckbox && impositionSettingsPanel) {
        enableImpositionCheckbox.addEventListener('change', function() {
            impositionSettingsPanel.style.display = this.checked ? 'block' : 'none';
        });
    }
    if (impositionSaddleCheckbox) {
        impositionSaddleCheckbox.addEventListener('change', syncSaddleNUpDisabled);
        syncSaddleNUpDisabled();
    }

    // 版面設定面板切換
    const enableLayoutCheckbox = document.getElementById('enableLayoutCheckbox');
    if (enableLayoutCheckbox && layoutSettingsPanel) {
        enableLayoutCheckbox.addEventListener('change', function() {
            layoutSettingsPanel.style.display = this.checked ? 'block' : 'none';
        });
    }

    // 壓縮設定面板切換
    const compressSettingsPanel = document.getElementById('compressSettingsPanel');
    document.getElementById('enableCompressCheckbox').addEventListener('change', function() {
        compressSettingsPanel.style.display = this.checked ? 'block' : 'none';
    });

    // 側邊欄輸出設定異動時自動排程保存工作階段
    const sidebarActionsEl = document.getElementById('sidebarActions');
    if (sidebarActionsEl) {
        sidebarActionsEl.addEventListener('change', () => {
            if (pdfFiles.length > 0) scheduleSessionSave();
        });
    }

    // 浮水印設定面板切換
    const addWatermarkCheckbox = document.getElementById('addWatermarkCheckbox');
    if (addWatermarkCheckbox && watermarkSettingsPanel) {
        addWatermarkCheckbox.addEventListener('change', function() {
            watermarkSettingsPanel.style.display = this.checked ? 'block' : 'none';
        });
    }

    // ------------------------------------------------------
    // 6. 初始化執行 (Initialization)
    // ------------------------------------------------------
    setViewMode(viewMode);   // 讓來源面板按鈕狀態與程式預設 (list) 一致
    setThumbnailSize('medium'); // 設定預設縮圖大小

    // 確保右側預設按鈕狀態正確
    setTargetViewMode(targetViewMode);
    setTargetThumbnailSize(targetThumbnailSize);

    if (addTocCheckbox.checked) {
        tocSettingsPanel.style.display = 'block';
    }
    setupDragAndDrop(); // Sortable 綁在容器上，初始化一次即可
    updateHistoryButtons();

    // 啟動時詢問是否還原上次的工作階段（沒有就什麼都不做）。
    // 存成 promise 讓呼叫端能等它問完，避免對話框跟其他操作打架。
    window.sessionRestoreDone = maybeRestoreSession();

    // 左右面板寬度調整
    (function initPanelResizer() {
        const resizer = document.getElementById('panelResizer');
        if (!resizer) return;
        resizer.addEventListener('pointerdown', (e) => {
            e.preventDefault();
            resizer.setPointerCapture(e.pointerId);
            resizer.classList.add('dragging');
            const onMove = (ev) => {
                const rect = sourcePanel.parentElement.getBoundingClientRect();
                const ratio = Math.min(0.8, Math.max(0.2, (ev.clientX - rect.left) / rect.width));
                sourcePanel.parentElement.style.gridTemplateColumns = `minmax(0, ${ratio}fr) 6px minmax(0, ${1 - ratio}fr)`;
            };
            const onUp = () => {
                resizer.classList.remove('dragging');
                resizer.removeEventListener('pointermove', onMove);
                resizer.removeEventListener('pointerup', onUp);
            };
            resizer.addEventListener('pointermove', onMove);
            resizer.addEventListener('pointerup', onUp);
        });
    })();

    // ======================================================
    // === 邏輯區塊：工具與通用函式 (Utilities)
    // ======================================================

    // 通用 <dialog> 輔助：取代會凍結頁面的 prompt()/confirm()，以佇列序列化避免並發互相覆蓋
    function askDialog(title, { input = false, defaultValue = '' } = {}) {
        const run = () => new Promise(resolve => {
            const dlg = document.getElementById('askDialog');
            const inputEl = document.getElementById('askDialogInput');
            const okBtn = document.getElementById('askDialogOk');
            const cancelBtn = document.getElementById('askDialogCancel');
            document.getElementById('askDialogTitle').textContent = title;
            inputEl.style.display = input ? '' : 'none';
            inputEl.value = defaultValue;
            let settled = false;
            const cleanup = () => {
                okBtn.onclick = null;
                cancelBtn.onclick = null;
                inputEl.onkeydown = null;
                dlg.oncancel = null;
                dlg.onclose = null;
            };
            const done = (result) => {
                if (settled) return;
                settled = true;
                cleanup();
                if (dlg.open) dlg.close();
                resolve(result);
            };
            okBtn.onclick = () => done(input ? inputEl.value : true);
            cancelBtn.onclick = () => done(null);
            inputEl.onkeydown = (e) => {
                if (e.key === 'Enter') { e.preventDefault(); done(input ? inputEl.value : true); }
            };
            dlg.oncancel = (e) => { e.preventDefault(); done(null); };
            // 外部程式強制關閉 dialog 時（例如測試腳本），仍須 resolve 以避免佇列卡死
            // close 事件是延後送出的：上一個對話框的事件可能在這一個打開後才到，此時 dlg.open 為 true，不能當成取消
            dlg.onclose = () => { if (!dlg.open) done(null); };
            if (!dlg.open) dlg.showModal();
            if (input) inputEl.select();
        });
        const next = dialogChain.then(run, run);
        dialogChain = next.catch(() => {});
        return next;
    }
    const askText = (title, defaultValue = '') => askDialog(title, { input: true, defaultValue });
    const askConfirm = (title) => askDialog(title);

    // 檔名與 PDF 內文抽出的標題會插入 innerHTML，必須跳脫
    function esc(str) {
        return String(str).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    }

    function showNotification(message, type = 'error') {
        if (!notification) return;
        if (notificationTimer) { clearTimeout(notificationTimer); notificationTimer = null; }
        notification.textContent = message;
        notification.className = type;
        notification.classList.add('show');
        notificationTimer = setTimeout(() => {
            notificationTimer = null;
            notification.classList.remove('show');
        }, 3000);
    }

    function setProgress(message, state = null, autoHideMs = 0) {
        if (!progress) return;
        if (progressTimer) { clearTimeout(progressTimer); progressTimer = null; }
        progress.textContent = message;
        progress.classList.remove('success', 'error');
        progress.classList.add('active');
        if (state === 'success' || state === 'error') progress.classList.add(state);
        if (autoHideMs > 0) {
            progressTimer = setTimeout(() => {
                progressTimer = null;
                progress.classList.remove('active', 'success', 'error');
            }, autoHideMs);
        }
    }

    function updateSelectedCountInfo() {
        let count = 0;
        let total = 0;
        pdfFiles.forEach(f => {
            if (!f) return;
            f.pages.forEach(p => {
                total++;
                if (p.isChecked) count++;
            });
        });
        const info = document.getElementById('selectedCountInfo');
        if (info) info.textContent = `(已選 ${count} 頁)`;
        const selectAllSource = document.getElementById('selectAllSource');
        if (selectAllSource) selectAllSource.checked = total > 0 && count === total;
    }

    function updateTargetSelectedInfo() {
        let count = 0;
        let total = 0;
        selectedPages.forEach(p => {
            if (!p || p.type === 'divider') return;
            total++;
            if (p.isChecked) count++;
        });
        const el = document.getElementById('targetSelectedCountInfo');
        if (el) el.textContent = `(${count})`;
        const selectAllTarget = document.getElementById('selectAllTarget');
        if (selectAllTarget) selectAllTarget.checked = total > 0 && count === total;
    }

    // --- DOM 局部更新輔助（取代整面板重建，大量頁面時避免閃爍與卡頓） ---

    // 一次掃描建立「data-page-key → 節點」對照表：勾選/旋轉同步是 O(n) 次 querySelector，
    // 500 頁的文件每次點擊都要做 500 次選擇器查詢，這裡改成一次查詢 + Map 查找。
    function buildSourceKeyMap() {
        const map = new Map();
        sourcePages.querySelectorAll('[data-page-key]').forEach(el => {
            map.set(el.dataset.pageKey, el);
        });
        return map;
    }

    // 依資料狀態同步「左側來源」的勾選樣式/核取方塊
    function syncSourceCheckDom() {
        const map = buildSourceKeyMap();
        let missing = false;
        pdfFiles.forEach((file, fileIndex) => {
            if (!file) return;
            file.pages.forEach((page, pageIndex) => {
                const itemEl = map.get(`${fileIndex}_${pageIndex}`);
                if (itemEl) {
                    itemEl.classList.toggle('checked', !!page.isChecked);
                    const cb = itemEl.querySelector('.page-checkbox');
                    if (cb) cb.checked = !!page.isChecked;
                } else {
                    missing = true;
                }
            });
        });
        if (missing) renderSourcePages(); // 兜底：若結構不完整才重建
    }

    // 依資料狀態同步「右側成品」的勾選樣式/核取方塊
    function syncTargetCheckDom() {
        selectedPages.forEach((item, index) => {
            if (!item || item.type === 'divider') return;
            const itemEl = selectedPagesContainer.querySelector(`[data-index="${index}"]`);
            if (itemEl) {
                itemEl.classList.toggle('checked', !!item.isChecked);
                const cb = itemEl.querySelector('.page-checkbox');
                if (cb) cb.checked = !!item.isChecked;
            }
        });
    }

    // 只更新「左側來源」旋轉樣式（transition 保留自原 inline style）
    // 尚未渲染縮圖的骨架沒有 <img>，旋轉值會存在資料裡，等 fillSourceThumb 時一起套用。
    function applySourceRotationDom() {
        const map = buildSourceKeyMap();
        pdfFiles.forEach((file, fileIndex) => {
            if (!file) return;
            file.pages.forEach((page, pageIndex) => {
                const itemEl = map.get(`${fileIndex}_${pageIndex}`);
                const el = itemEl && itemEl.querySelector('.page-thumb-img, .thumb-fallback');
                if (el) el.style.transform = `rotate(${(page.sourceRotation || 0) % 360}deg)`;
            });
        });
    }

    // 只更新「右側成品」旋轉樣式
    function applyTargetRotationDom() {
        selectedPages.forEach((item, index) => {
            if (!item || item.type === 'divider') return;
            const itemEl = selectedPagesContainer.querySelector(`[data-index="${index}"]`);
            const el = itemEl && itemEl.querySelector('.page-thumb-img, .thumb-fallback');
            if (el) el.style.transform = `rotate(${(item.rotation || 0) % 360}deg)`;
        });
    }

    function getGlobalPageIndex(fileIndex, pageIndex) {
        let count = 0;
        for (let i = 0; i < fileIndex; i++) {
            if (pdfFiles[i]) count += pdfFiles[i].pages.length;
        }
        return count + pageIndex;
    }

    function getPageByGlobalIndex(globalIndex) {
        let count = 0;
        for (let i = 0; i < pdfFiles.length; i++) {
            const file = pdfFiles[i];
            if (globalIndex < count + file.pages.length) {
                return { fileIndex: i, pageIndex: globalIndex - count };
            }
            count += file.pages.length;
        }
        return null;
    }

    // ======================================================
    // === 邏輯區塊：檔案處理 (File Processing)
    // ======================================================

    // 縮圖存成 data URL：WebP 優先（同品質檔案最小），不支援時退回 JPEG。
    // 這裡只做一次編碼，之後畫面直接 <img>，不再需要離屏 canvas 與 drawImage 複製。
    // 注意：toDataURL 失敗時會回傳 'data:,'，直接塞進 <img> 會變成壞圖並噴 console error，
    // 所以編碼失敗一律回傳 null，讓 UI 走「無法預覽」的佔位。
    function isUsableDataUrl(url) {
        return typeof url === 'string' && /^data:image\//.test(url);
    }

    // 掃描畫布找出「非白」內容的邊界（像素座標）。用來支援「裁掉多餘白邊」：
    // 掃描件與公文常有大量白邊，逐頁量測比固定內縮準確得多。
    // 回傳的是「渲染後（含 /Rotate）」的座標；換算回頁面座標由呼叫端處理。
    function computeContentBBox(canvas, threshold = 245) {
        const w = canvas.width, h = canvas.height;
        if (w === 0 || h === 0) return null;
        let data;
        try { data = canvas.getContext('2d').getImageData(0, 0, w, h).data; } catch (e) { return null; }
        let minX = w, minY = h, maxX = -1, maxY = -1;
        for (let y = 0; y < h; y++) {
            const rowStart = y * w * 4;
            for (let x = 0; x < w; x++) {
                const o = rowStart + x * 4;
                const r = data[o], g = data[o + 1], b = data[o + 2], alpha = data[o + 3];
                // 透明算空白；只比亮度，避免彩色內容被判成空白
                if (alpha > 8 && (r < threshold || g < threshold || b < threshold)) {
                    if (x < minX) minX = x;
                    if (x > maxX) maxX = x;
                    if (y < minY) minY = y;
                    if (y > maxY) maxY = y;
                }
            }
        }
        if (maxX < 0 || maxY < 0) return null; // 整頁空白
        return { minX, minY, maxX, maxY, width: w, height: h };
    }

    function toThumbDataUrl(canvas) {
        try {
            const webp = canvas.toDataURL('image/webp', 0.6);
            if (isUsableDataUrl(webp)) return webp;
        } catch (e) { /* 不支援 WebP 就往下走 */ }
        try {
            const jpeg = canvas.toDataURL('image/jpeg', 0.7);
            return isUsableDataUrl(jpeg) ? jpeg : null;
        } catch (e) { return null; }
    }

    async function handleFiles(files) {
        if (!files || files.length === 0) {
            // 選擇檔案對話框被取消時不會有 change 事件，這裡僅是保險
            return;
        }
        if (isLoadingFiles) {
            // 載入中又丟檔案：排隊等這批跑完再處理。
            // （不能直接丟掉——使用者連續拖曳兩批、或程式化連續觸發時，第二批會憑空消失。）
            pendingFileQueue.push(...files);
            setProgress(`⏳ 正在載入中...（另有 ${pendingFileQueue.length} 個檔案排隊中）`);
            return;
        }
        isLoadingFiles = true;
        const fileInputEl = document.getElementById('fileInput');
        const generateBtn = document.getElementById('generateBtn');
        if (fileInputEl) fileInputEl.disabled = true;
        if (generateBtn) generateBtn.disabled = true;

        const oversized = files.filter(f => f.size > MAX_FILE_BYTES);
        if (oversized.length > 0) {
            showNotification(`⚠️ ${oversized.length} 個檔案超過 ${Math.round(MAX_FILE_BYTES / 1024 / 1024)}MB，載入可能會很久`, 'info');
        }

        setProgress(`⏳ 正在載入 ${files.length} 個檔案...`);

        let loadedCount = 0;
        const loadedFiles = [];
        const failedFiles = [];
        const unlockedFiles = [];
        for (const [fileIdx, file] of files.entries()) {
            const fileData = { name: file.name, file: file, pages: [] };
            try {
                setProgress(`⏳ 正在載入檔案 ${fileIdx + 1}/${files.length}...`);
                // cMapUrl：沒有內嵌字型的中文 PDF（常見於公文）要靠 CMap 才讀得到字，否則整頁會被當成空白
                const openPdf = async () => pdfjsLib.getDocument({
                    data: await fileData.file.arrayBuffer(), isEvalSupported: false, cMapUrl: './cmaps/', cMapPacked: true,
                }).promise;
                let pdf = await openPdf();
                // pdf-lib 不會解密（產出會是一片空白），所以換成解開的副本；重新開啟是為了讓縮圖反映實際會輸出的內容
                const meta = await pdf.getMetadata().catch(() => null);
                if (meta && meta.info && meta.info.EncryptFilterName) {
                    await pdf.destroy();
                    const bytes = await decryptPdf(new Uint8Array(await file.arrayBuffer())).catch(error => {
                        console.error(error);
                        throw new Error('不支援這種加密方式，請改用未加密的版本');
                    });
                    fileData.file = new File([bytes], file.name, { type: 'application/pdf' });
                    pdf = await openPdf();
                    unlockedFiles.push(file.name);
                }
                setProgress(`⏳ 正在載入「${file.name}」(${pdf.numPages} 頁)...`);
                
                // 並行渲染縮圖（限制同時 4 個 worker，避免大檔案卡死 UI）
                const CONCURRENCY = 4;
                let nextPageNum = 1;
                let donePages = 0;
                async function renderPageWorker() {
                    while (nextPageNum <= pdf.numPages) {
                        const i = nextPageNum++;
                        try {
                            const page = await pdf.getPage(i);
                            const canvas = document.createElement('canvas');
                            const context = canvas.getContext('2d');
                            const viewport = page.getViewport({ scale: 0.5 });
                            canvas.width = viewport.width;
                            canvas.height = viewport.height;
                            // display 模式每畫一段就等一個動畫幀：慢，而且分頁切到背景就完全停住。
                            // print 模式不等，但會略過沒設「列印」旗標（bit 3）的註解，有這種註解的頁才用 display。
                            const annots = await page.getAnnotations().catch(() => []);
                            const intent = annots.every(a => a.subtype === 'Link' || (a.annotationFlags & 4)) ? 'print' : 'display';
                            await page.render({ canvasContext: context, viewport: viewport, intent }).promise;
                            const info = await extractPageInfo(page, i);
                            // 量內容邊界要在縮圖編碼之前，直接透過 pdf.js 轉回未旋轉頁面座標
                            const viewAt1 = page.getViewport({ scale: 1 });
                            const rawBBox = computeContentBBox(canvas);
                            let contentBox = null;
                            if (rawBBox) {
                                const p1 = viewAt1.convertToPdfPoint(rawBBox.minX * 2, rawBBox.minY * 2);
                                const p2 = viewAt1.convertToPdfPoint((rawBBox.maxX + 1) * 2, (rawBBox.maxY + 1) * 2);
                                contentBox = {
                                    left: Math.min(p1[0], p2[0]),
                                    right: Math.max(p1[0], p2[0]),
                                    bottom: Math.min(p1[1], p2[1]),
                                    top: Math.max(p1[1], p2[1]),
                                };
                            }
                            const thumb = toThumbDataUrl(canvas);
                            canvas.width = 0;
                            canvas.height = 0;
                            fileData.pages[i - 1] = { 
                                pageNum: i, 
                                thumb: thumb, 
                                firstLine: info.title,
                                isChecked: false, 
                                sourceRotation: 0,
                                contentBox: contentBox,
                            };
                        } catch (pageErr) {
                            console.error(`處理 "${file.name}" 第 ${i} 頁失敗:`, pageErr);
                            // 保留佔位，避免頁碼索引錯亂
                            fileData.pages[i - 1] = { 
                                pageNum: i, 
                                thumb: null, 
                                firstLine: `Page ${i}`,
                                isChecked: false, 
                                sourceRotation: 0,
                                contentBox: undefined,
                            };
                        }
                        donePages++;
                        // 讓出主執行緒，維持 UI 反應
                        await new Promise(resolve => setTimeout(resolve, 0));
                        // 定期回報進度（避免每頁更新造成抖動）
                        if (donePages % 10 === 0 || donePages === pdf.numPages) {
                            setProgress(`⏳ 正在載入「${file.name}」... ${donePages}/${pdf.numPages} 頁`);
                        }
                    }
                }
                const workers = [];
                for (let w = 0; w < CONCURRENCY; w++) workers.push(renderPageWorker());
                await Promise.all(workers);

                // 縮圖已產生，趁文件還活著把書籤大綱抽出來（等等就要 destroy）
                fileData.outline = await extractOutline(pdf);
                const outlineLookup = buildOutlineLookup(fileData.outline);
                fileData.outlineMap = outlineLookup;
                fileData.pages.forEach((page, pageIndex) => {
                    const hit = outlineLookup.get(pageIndex);
                    page.sourceTitle = hit ? hit.title : null;
                    page.sourceLevel = hit ? hit.level : 0;
                });

                await pdf.destroy(); // 縮圖已產生，釋放 pdf.js worker 記憶體；生成時會用 file 重新讀取
                loadedFiles.push(fileData);
                loadedCount++;
            } catch (error) {
                console.error(`處理檔案 "${file.name}" 失敗:`, error);
                const reason = error.name === 'PasswordException' ? '需要密碼才能開啟'
                    : (/加密/.test(error.message) ? error.message : '檔案可能已損毀');
                failedFiles.push(`${file.name}（${reason}）`);
            }
        }
        fileInput.value = ''; // 允許再次選取同一個檔案
        if (loadedFiles.length > 0) {
            applyEdit('載入檔案', () => {
                for (const f of loadedFiles) pdfFiles.push(f);
            }, { renderTarget: false }); // 在快照之後才寫入 pdfFiles，復原才回得去
        } else {
            updateFileList();
            renderSourcePages();
        }

        if (loadedCount === 0) {
            setProgress('❌ 所有檔案載入失敗', 'error', 2000);
        } else {
            // 分批上傳時 loadedCount 只算這一批，累計數量才不會讓人以為前面的檔案掉了
            const total = pdfFiles.length;
            const doneMsg = files.length === loadedCount && files.length === total
                ? `✅ ${loadedCount} 個檔案載入完成！`
                : `✅ 本次載入 ${loadedCount}/${files.length} 個檔案（累計 ${total} 個）`;
            setProgress(doneMsg, 'success', 2000);
        }

        isLoadingFiles = false;
        if (fileInputEl) fileInputEl.disabled = false;
        if (generateBtn && !isGenerating) generateBtn.disabled = false;
        if (failedFiles.length > 0) {
            showNotification(`⚠️ ${failedFiles.length} 個檔案載入失敗：${failedFiles.join('、')}`, 'error');
        } else if (unlockedFiles.length > 0) {
            showNotification(`🔓 ${unlockedFiles.length} 個檔案原本有加密或編輯限制，輸出的 PDF 不會保留這些限制`, 'info');
        }

        // 載入期間排隊的檔案接續處理
        if (pendingFileQueue.length > 0) {
            const queued = pendingFileQueue.splice(0, pendingFileQueue.length);
            handleFiles(queued);
        }
    }

    // ------------------------------------------------------
    // 頁碼格式
    // ------------------------------------------------------

    // 預設值集中一處，重設與首次載入都用同一份
    const PAGE_NUMBER_DEFAULTS = {
        format: '第 {n} 頁 / 共 {total} 頁',
        position: 'bottom-right',
        margin: 30,
        size: 10,
    };

    const PAGE_NUMBER_PRESETS = {
        plain: '{n}',
        chinese: '第 {n} 頁 / 共 {total} 頁',
        slash: '{n} / {total}',
        paren: '- {n} -',
    };

    function applyPageNumberPreset(key) {
        const preset = PAGE_NUMBER_PRESETS[key];
        if (!preset) return;
        document.getElementById('pageNumberFormat').value = preset;
        showNotification(`已套用格式：${preset}`, 'success');
    }

    function resetPageNumberSettings() {
        document.getElementById('headerFormat').value = '';
        document.getElementById('headerPosition').value = 'top-center';
        document.getElementById('footerFormat').value = '';
        document.getElementById('footerPosition').value = 'bottom-center';
        document.getElementById('pageNumberFormat').value = PAGE_NUMBER_DEFAULTS.format;
        document.getElementById('pageNumberPosition').value = PAGE_NUMBER_DEFAULTS.position;
        document.getElementById('pageNumberMargin').value = PAGE_NUMBER_DEFAULTS.margin;
        document.getElementById('pageNumberSize').value = PAGE_NUMBER_DEFAULTS.size;
        showNotification('✅ 標記設定已重設', 'success');
    }

    // 三種標記的定義：面板欄位 id、預設位置。三者共用邊距與字級。
    const MARK_DEFS = [
        { key: 'header', formatId: 'headerFormat', positionId: 'headerPosition', defaultPosition: 'top-center' },
        { key: 'footer', formatId: 'footerFormat', positionId: 'footerPosition', defaultPosition: 'bottom-center' },
        { key: 'pageNumber', formatId: 'pageNumberFormat', positionId: 'pageNumberPosition', defaultPosition: 'bottom-right' },
    ];

    // 讀出要畫的標記清單。格式留空＝不印；只有頁碼留空時退回「純數字」，
    // 因為使用者勾了「頁面標記」通常就是要頁碼。
    function readMarksConfig() {
        const margin = clampNumber(document.getElementById('pageNumberMargin').value, 8, 120, PAGE_NUMBER_DEFAULTS.margin);
        const size = clampNumber(document.getElementById('pageNumberSize').value, 6, 36, PAGE_NUMBER_DEFAULTS.size);
        const marks = [];
        for (const def of MARK_DEFS) {
            const raw = document.getElementById(def.formatId).value;
            let format = (typeof raw === 'string') ? raw.trim() : '';
            if (!format) {
                if (def.key !== 'pageNumber') continue; // 頁首／頁尾留空＝不印
                format = PAGE_NUMBER_PRESETS.plain;
            }
            marks.push({
                key: def.key,
                format,
                position: document.getElementById(def.positionId).value || def.defaultPosition,
                margin,
                size,
            });
        }
        return marks;
    }

    // ---- 編號方案（頁碼可以分節使用不同格式，例如正文用阿拉伯數字、附錄用羅馬數字）----
    const NUMBERING_SCHEMES = {
        decimal: '1, 2, 3',
        'roman-lower': 'i, ii, iii',
        'roman-upper': 'I, II, III',
        chinese: '一, 二, 三',
        'alpha-lower': 'a, b, c',
        'alpha-upper': 'A, B, C',
    };

    const ROMAN_TABLE = [[1000, 'M'], [900, 'CM'], [500, 'D'], [400, 'CD'], [100, 'C'], [90, 'XC'],
        [50, 'L'], [40, 'XL'], [10, 'X'], [9, 'IX'], [5, 'V'], [4, 'IV'], [1, 'I']];

    function toRomanNumeral(n) {
        if (!Number.isFinite(n) || n <= 0) return String(n);
        let out = '', v = Math.floor(n);
        for (const [val, sym] of ROMAN_TABLE) { while (v >= val) { out += sym; v -= val; } }
        return out;
    }

    // 中文數字（1..9999）：10 → 十、11 → 十一、101 → 一百〇一、2024 → 二千〇二十四
    function toChineseNumeral(n) {
        if (!Number.isFinite(n) || n <= 0 || n >= 10000) return String(n);
        const digits = '〇一二三四五六七八九';
        const units = ['', '十', '百', '千'];
        const str = String(Math.floor(n));
        let out = '';
        for (let i = 0; i < str.length; i++) {
            const digit = Number(str[i]);
            const unitIndex = str.length - 1 - i;
            if (digit === 0) {
                // 連續的 0 只補一個「〇」，結尾不留
                if (out !== '' && !out.endsWith('〇') && i < str.length - 1) out += '〇';
                continue;
            }
            // 十位數的 1 不加「一」（10 → 十、15 → 十五）
            if (!(digit === 1 && unitIndex === 1 && out === '')) out += digits[digit];
            out += units[unitIndex];
        }
        return out.replace(/〇+$/, '') || '〇';
    }

    function toAlphaNumeral(n, upper) {
        if (!Number.isFinite(n) || n <= 0) return String(n);
        let out = '', v = Math.floor(n);
        while (v > 0) {
            const r = (v - 1) % 26;
            out = String.fromCharCode((upper ? 65 : 97) + r) + out;
            v = Math.floor((v - 1) / 26);
        }
        return out;
    }

    function formatNumberByScheme(value, scheme) {
        switch (scheme) {
            case 'roman-lower': return toRomanNumeral(value).toLowerCase();
            case 'roman-upper': return toRomanNumeral(value);
            case 'chinese': return toChineseNumeral(value);
            case 'alpha-lower': return toAlphaNumeral(value, false);
            case 'alpha-upper': return toAlphaNumeral(value, true);
            default: return String(value);
        }
    }

    // 每一頁在「自己所屬群組」裡的編號字串。編號會在群組的第一頁重新起算，
    // 這樣「正文用 1,2,3、附錄重新用 i,ii,iii」才做得出來。
    function computePageLabels(entries) {
        const labels = [];
        let previousKey = null;
        let counter = 0;
        for (const entry of entries) {
            const key = entry.restartKey === undefined ? null : entry.restartKey;
            if (key !== previousKey) { counter = 0; previousKey = key; }
            counter++;
            labels.push(formatNumberByScheme(counter, entry.scheme));
        }
        return labels;
    }

    // {n} 目前頁碼、{total} 總頁數、{name} 來源檔名、{date} 日期。
    // 其他大括號內容原樣保留（例如想印「{附件}」不會被吃掉）。
    function formatPageNumber(template, values) {
        return String(template).replace(/\{(n|total|name|date)\}/g, (match, key) => {
            const v = values[key];
            return (v === undefined || v === null) ? match : String(v);
        });
    }

    function pageNumberPositionXY(position, pageWidth, pageHeight, textWidth, margin) {
        const vertical = String(position || '').startsWith('top') ? 'top' : 'bottom';
        let horizontal = 'right';
        if (position === 'bottom-center' || position === 'top-center') horizontal = 'center';
        else if (position === 'bottom-left' || position === 'top-left') horizontal = 'left';

        let x = pageWidth - margin - textWidth;
        if (horizontal === 'center') x = (pageWidth - textWidth) / 2;
        else if (horizontal === 'left') x = margin;
        const y = vertical === 'top' ? pageHeight - margin : margin;
        return { x: Math.max(0, x), y: Math.max(0, y) };
    }

    // 把「視覺座標」（相對於 CropBox 左下角、已考慮 /Rotate 後的正立畫面）
    // 轉回未旋轉頁面座標與文字旋轉偏移，讓裁切或旋轉後的標記／浮水印都落在正確位置。
    function visualToPagePoint(vx, vy, box, rot) {
        const angle = ((rot % 360) + 360) % 360;
        const { x: bx, y: by, width: bw, height: bh } = box;
        switch (angle) {
            case 90:
                return { x: bx + bw - vy, y: by + vx, rotOffset: 90 };
            case 180:
                return { x: bx + bw - vx, y: by + bh - vy, rotOffset: 180 };
            case 270:
                return { x: bx + vy, y: by + bh - vx, rotOffset: 270 };
            default:
                return { x: bx + vx, y: by + vy, rotOffset: 0 };
        }
    }

    function drawMarksOnPage(page, item, marks, values, fonts) {
        const box = page.getCropBox();
        if (!(box.width > 0 && box.height > 0)) return;
        const rot = ((page.getRotation().angle % 360) + 360) % 360;
        const visW = (rot === 90 || rot === 270) ? box.height : box.width;
        const visH = (rot === 90 || rot === 270) ? box.width : box.height;
        const enc = fonts.cjkFontAvailable ? (t) => String(t) : sanitizeWinAnsi;

        for (const mark of marks) {
            const label = formatPageNumber(mark.format, values);
            if (!label) continue;
            const safeLabel = enc(label);
            const textWidth = watermarkTextWidth(safeLabel, mark.size, fonts.cjkFont, fonts.asciiFont);
            const { x: vx, y: vy } = pageNumberPositionXY(mark.position, visW, visH, textWidth, mark.margin);
            const pt = visualToPagePoint(vx, vy, box, rot);
            try {
                drawMixedText(page, label, pt.x, pt.y, mark.size, fonts.cjkFont, fonts.asciiFont, fonts.rgb(0, 0, 0), {
                    cjkFontAvailable: fonts.cjkFontAvailable,
                    ...(pt.rotOffset ? { rotate: fonts.degrees(pt.rotOffset) } : {}),
                });
            } catch (markError) {
                console.error(`頁面標記（${mark.key}）繪製失敗：`, markError);
            }
        }
    }

    // ------------------------------------------------------
    // 版面：裁掉白邊 / 內縮 / 統一頁面尺寸
    // ------------------------------------------------------

    const UNIFORM_SIZES = {
        a4: [595.28, 841.89],
        a5: [419.53, 595.28],
        b5: [498.9, 708.66],
        letter: [612, 792],
    };

    // 舊版工作階段相容：把視圖空間邊界換算成未旋轉頁面座標。
    function viewBoxToPageBox(box, rotate, pageWidth, pageHeight) {
        const angle = ((rotate % 360) + 360) % 360;
        const vw = box.viewWidth, vh = box.viewHeight;
        const x0 = box.minX, y0 = box.minY, x1 = box.maxX, y1 = box.maxY;
        switch (angle) {
            case 90:
                return { left: y0, right: y1, bottom: x0, top: x1 };
            case 180:
                return { left: vw - x1, right: vw - x0, bottom: y0, top: y1 };
            case 270:
                return { left: vh - y1, right: vh - y0, bottom: vw - x1, top: vw - x0 };
            default:
                return { left: x0, right: x1, bottom: vh - y1, top: vh - y0 };
        }
    }

    function resetLayoutSettings() {
        document.getElementById('layoutFitSelect').value = 'original';
        document.getElementById('layoutMarginInput').value = 10;
        document.getElementById('uniformSizeSelect').value = 'original';
        showNotification('✅ 版面設定已重設', 'success');
    }

    function readLayoutConfig() {
        // 沒勾「版面調整」就完全不動頁面框與尺寸
        const enabled = !!(document.getElementById('enableLayoutCheckbox') || {}).checked;
        if (!enabled) return { fit: 'original', margin: 0, targetSize: null };
        const fit = document.getElementById('layoutFitSelect').value || 'original';
        const uniform = document.getElementById('uniformSizeSelect').value || 'original';
        return {
            fit,
            margin: clampNumber(document.getElementById('layoutMarginInput').value, 0, 200, 10),
            // 'original' 以外都是統一尺寸
            targetSize: uniform === 'original' ? null : (UNIFORM_SIZES[uniform] || null),
        };
    }

    // ======================================================
    // === 壓縮檔案大小
    // ======================================================
    // lossless：只合併重複資源＋丟掉沒被引用的物件（逐頁 copyPages 會讓同一份字型／圖片被複製很多次）。
    // medium／high：另外把內嵌圖片縮小並重壓成 JPEG。文字、向量、連結一律不動。
    // ponytail: 用「長邊像素上限」近似解析度，不算圖片實際在頁面上的 DPI；小圖被放大印時可能多縮了一點。
    const COMPRESS_LEVELS = {
        lossless: null,
        medium: { quality: 0.75, maxDim: 2400 },  // A4 長邊約 200 dpi
        high: { quality: 0.55, maxDim: 1600 },    // 約 140 dpi，螢幕閱讀夠用
    };

    function readCompressConfig() {
        if (!(document.getElementById('enableCompressCheckbox') || {}).checked) return null;
        const level = document.getElementById('compressLevelSelect').value;
        return level in COMPRESS_LEVELS ? { level, image: COMPRESS_LEVELS[level] } : null;
    }

    async function hashStreamBytes(bytes) {
        if (globalThis.crypto && globalThis.crypto.subtle) {
            const hash = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', bytes));
            return Array.from(hash, b => b.toString(16).padStart(2, '0')).join('');
        }
        // 非 HTTPS／localhost 環境沒有 crypto.subtle 時，使用雙重 FNV-1a + 長度分桶（由呼叫端比對全位元組）
        let h1 = 0x811c9dc5;
        let h2 = 0x01000193;
        for (let i = 0; i < bytes.length; i++) {
            const b = bytes[i];
            h1 = Math.imul(h1 ^ b, 0x01000193) >>> 0;
            h2 = Math.imul(h2 ^ (b + (i & 0xFF)), 0x85ebca6b) >>> 0;
        }
        return `fnv:${bytes.length}:${h1.toString(16)}:${h2.toString(16)}`;
    }

    function bytesEqual(a, b) {
        if (a === b) return true;
        if (!a || !b || a.length !== b.length) return false;
        for (let i = 0; i < a.length; i++) {
            if (a[i] !== b[i]) return false;
        }
        return true;
    }

    async function optimizePdf(doc, config) {
        const stats = { merged: 0, removed: 0, images: 0 };
        if (!config) return stats;
        const { PDFRef, PDFRawStream, PDFName, PDFNumber } = PDFLib;
        const ctx = doc.context;
        await doc.flush(); // 先把待寫入的字型／圖片放進 context，下面才看得到、也不會被當成孤兒

        // 1. 合併內容完全相同的 stream（字型檔、圖片、內容流）。
        //    合併後引用它們的 stream 可能也變得相同（例如圖片＋同一個 SMask），所以重複到不再有變化。
        const hasSubtle = !!(globalThis.crypto && globalThis.crypto.subtle);
        for (let pass = 0; pass < 5; pass++) {
            const seen = new Map();
            const remap = new Map();
            for (const [ref, obj] of ctx.enumerateIndirectObjects()) {
                if (!(obj instanceof PDFRawStream)) continue;
                const key = obj.dict.toString() + '|' + await hashStreamBytes(obj.contents);
                const bucket = seen.get(key);
                if (!bucket) {
                    seen.set(key, [{ ref, contents: obj.contents }]);
                } else {
                    const match = hasSubtle ? bucket[0] : bucket.find(entry => bytesEqual(entry.contents, obj.contents));
                    if (match) remap.set(ref, match.ref);
                    else bucket.push({ ref, contents: obj.contents });
                }
            }
            if (remap.size === 0) break;
            for (const [, obj] of ctx.enumerateIndirectObjects()) walkRefs(obj, r => remap.get(r));
            for (const ref of remap.keys()) ctx.delete(ref);
            stats.merged += remap.size;
        }

        // 2. 重壓圖片（先於孤兒回收，才能一併清掉轉成 DeviceRGB 後不再被引用的 ICC Profile）
        if (config.image) {
            const { quality, maxDim } = config.image;
            const name = (v) => (v instanceof PDFName ? v.decodeText() : null);
            // SMask／Mask 是透明度，轉 JPEG 會在邊緣起毛，跳過
            const masks = new Set();
            for (const [, obj] of ctx.enumerateIndirectObjects()) {
                if (!(obj instanceof PDFRawStream)) continue;
                for (const key of ['SMask', 'Mask']) {
                    const v = obj.dict.get(PDFName.of(key));
                    if (v instanceof PDFRef) masks.add(v);
                }
            }
            for (const [ref, obj] of ctx.enumerateIndirectObjects()) {
                if (!(obj instanceof PDFRawStream) || masks.has(ref)) continue;
                const dict = obj.dict;
                if (name(dict.get(PDFName.of('Subtype'))) !== 'Image') continue;
                try {
                    const result = await recompressImage(dict, obj.contents, quality, maxDim, ctx);
                    if (!result || result.bytes.length > obj.contents.length * 0.9) continue; // 省不到 10% 就維持原樣
                    dict.set(PDFName.of('Width'), PDFNumber.of(result.width));
                    dict.set(PDFName.of('Height'), PDFNumber.of(result.height));
                    dict.set(PDFName.of('ColorSpace'), PDFName.of('DeviceRGB'));
                    dict.set(PDFName.of('BitsPerComponent'), PDFNumber.of(8));
                    dict.set(PDFName.of('Filter'), PDFName.of('DCTDecode'));
                    dict.delete(PDFName.of('DecodeParms'));
                    ctx.assign(ref, PDFRawStream.of(dict, result.bytes)); // Length 會在存檔時自動更新
                    stats.images++;
                } catch (e) {
                    console.warn('圖片重壓失敗，保留原圖：', e);
                }
            }
        }

        // 3. 丟掉從 Root／Info 走不到的物件（例如拼版後被移除頁面留下的內容、或重壓後被取代的 ICC Profile）
        stats.removed = dropUnreachable(ctx);
        return stats;
    }

    // 走訪物件裡的所有 PDFRef；fn 回傳新的 ref 就就地替換
    function walkRefs(obj, fn) {
        const { PDFDict, PDFArray, PDFRef, PDFStream } = PDFLib;
        if (obj instanceof PDFStream) obj = obj.dict;
        if (obj instanceof PDFDict) {
            for (const [k, v] of obj.entries()) {
                if (v instanceof PDFRef) { const r = fn(v); if (r) obj.set(k, r); } else walkRefs(v, fn);
            }
        } else if (obj instanceof PDFArray) {
            for (let i = 0; i < obj.size(); i++) {
                const v = obj.get(i);
                if (v instanceof PDFRef) { const r = fn(v); if (r) obj.set(i, r); } else walkRefs(v, fn);
            }
        }
    }

    // 丟掉從 Root／Info 走不到的物件，回傳刪掉幾個。
    // 用堆疊而非遞迴：書籤的 /Next 是一條長鏈，上萬個書籤時遞迴會爆堆疊
    function dropUnreachable(ctx) {
        const { PDFRef } = PDFLib;
        const reachable = new Set();
        const pending = [ctx.trailerInfo.Root, ctx.trailerInfo.Info];
        while (pending.length > 0) {
            const ref = pending.pop();
            if (!(ref instanceof PDFRef) || reachable.has(ref)) continue;
            reachable.add(ref);
            walkRefs(ctx.lookup(ref), r => { pending.push(r); });
        }
        let removed = 0;
        for (const [ref] of ctx.enumerateIndirectObjects()) {
            if (!reachable.has(ref)) { ctx.delete(ref); removed++; }
        }
        return removed;
    }

    // ------------------------------------------------------
    // 來源頁上的內部超連結
    // pdf-lib 複製頁面時會順著連結的目的地，把「被連到的頁」整頁（含內容、圖片）複製成看不見的孤兒，
    // 來源有目錄連結時只挑一頁也會把整份文件塞進輸出，而且連結跳不到正確的頁。
    // 作法：載入來源後先把目的地的頁面參照換成頁碼索引（複製時就不會被帶進來），
    // 合併完再對回輸出裡的頁；目標頁沒被選進來的連結直接移除。
    // ------------------------------------------------------
    // 回傳目的地放在哪個物件的哪個 key（/A 的 /D，或註解自己的 /Dest）
    function linkDestSlot(annot) {
        const { PDFName, PDFDict } = PDFLib;
        if (!(annot instanceof PDFDict)) return null;
        const action = annot.lookup(PDFName.of('A'));
        if (action instanceof PDFDict) {
            return action.lookup(PDFName.of('S')) === PDFName.of('GoTo') ? { dict: action, key: PDFName.of('D') } : null;
        }
        return { dict: annot, key: PDFName.of('Dest') };
    }

    function linkDest(annot) {
        const slot = linkDestSlot(annot);
        return slot && slot.dict.lookup(slot.key);
    }

    // 具名目的地（/Names 樹、或舊式的 /Dests）：名稱 → 目的地陣列
    function readNamedDests(doc) {
        const { PDFName, PDFDict, PDFArray } = PDFLib;
        const dests = new Map();
        const add = (key, value) => {
            if (value instanceof PDFDict) value = value.lookup(PDFName.of('D'));
            if (key && key.decodeText && value instanceof PDFArray) dests.set(key.decodeText(), value);
        };
        const old = doc.catalog.lookup(PDFName.of('Dests'));
        if (old instanceof PDFDict) for (const key of old.keys()) add(key, old.lookup(key));
        const names = doc.catalog.lookup(PDFName.of('Names'));
        const pending = [names instanceof PDFDict ? names.lookup(PDFName.of('Dests')) : null];
        const seen = new Set(); // 壞檔的 Kids 可能繞成圈
        while (pending.length > 0) {
            const node = pending.pop();
            if (!(node instanceof PDFDict) || seen.has(node)) continue;
            seen.add(node);
            const kids = node.lookup(PDFName.of('Kids'));
            const pairs = node.lookup(PDFName.of('Names'));
            if (kids instanceof PDFArray) for (let i = 0; i < kids.size(); i++) pending.push(kids.lookup(i));
            if (pairs instanceof PDFArray) for (let i = 0; i + 1 < pairs.size(); i += 2) add(pairs.lookup(i), pairs.lookup(i + 1));
        }
        return dests;
    }

    function detachPageDests(doc) {
        const { PDFArray, PDFRef, PDFNumber } = PDFLib;
        const pages = doc.getPages();
        const indexByRef = new Map(pages.map((p, i) => [p.ref, i]));
        let named = null; // 有連結用到具名目的地才去讀
        for (const page of pages) {
            const annots = page.node.Annots();
            if (!annots) continue;
            for (let i = 0; i < annots.size(); i++) {
                const slot = linkDestSlot(annots.lookup(i));
                let dest = slot && slot.dict.lookup(slot.key);
                if (dest && dest.decodeText) { // 名稱留在來源的 catalog，不會跟著頁面複製，先展開成陣列
                    named = named || readNamedDests(doc);
                    const target = named.get(dest.decodeText());
                    if (!target) continue;
                    dest = target.clone();
                    slot.dict.set(slot.key, dest);
                }
                if (!(dest instanceof PDFArray) || !(dest.get(0) instanceof PDFRef)) continue;
                const index = indexByRef.get(dest.get(0));
                dest.set(0, PDFNumber.of(index === undefined ? -1 : index));
            }
        }
    }

    // entries: [{ item, page }]，item.fileIndex／pageNum 指回來源
    function reattachPageDests(entries) {
        const { PDFArray, PDFNumber } = PDFLib;
        const target = new Map();
        for (const { item, page } of entries) {
            const key = `${item.fileIndex}:${item.pageNum - 1}`;
            if (item.type === 'page' && !target.has(key)) target.set(key, page.ref);
        }
        for (const { item, page } of entries) {
            const annots = item.type === 'page' && page.node.Annots();
            if (!annots) continue;
            for (let i = annots.size() - 1; i >= 0; i--) {
                const dest = linkDest(annots.lookup(i));
                if (!(dest instanceof PDFArray) || !(dest.get(0) instanceof PDFNumber)) continue;
                const ref = target.get(`${item.fileIndex}:${dest.get(0).asNumber()}`);
                if (ref) dest.set(0, ref);
                else annots.remove(i);
            }
        }
    }

    // ── 解開「不用密碼就能開啟」的加密 PDF（ISO 32000-2 §7.6，使用者密碼為空）──
    // AES、SHA 用瀏覽器內建的 crypto.subtle；MD5、RC4 沒有內建，只好自己寫。
    const concatBytes = (...parts) => {
        const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
        let at = 0;
        for (const part of parts) { out.set(part, at); at += part.length; }
        return out;
    };

    function md5(bytes) {
        const shifts = [[7, 12, 17, 22], [5, 9, 14, 20], [4, 11, 16, 23], [6, 10, 15, 21]];
        const msg = new Uint8Array((((bytes.length + 8) >> 6) + 1) * 64);
        msg.set(bytes);
        msg[bytes.length] = 0x80;
        const view = new DataView(msg.buffer);
        view.setUint32(msg.length - 8, bytes.length * 8, true);
        const h = [0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476];
        for (let at = 0; at < msg.length; at += 64) {
            let [a, b, c, d] = h;
            for (let i = 0; i < 64; i++) {
                let f, g;
                if (i < 16) { f = (b & c) | (~b & d); g = i; }
                else if (i < 32) { f = (d & b) | (~d & c); g = (5 * i + 1) % 16; }
                else if (i < 48) { f = b ^ c ^ d; g = (3 * i + 5) % 16; }
                else { f = c ^ (b | ~d); g = (7 * i) % 16; }
                const sum = (a + f + Math.floor(Math.abs(Math.sin(i + 1)) * 2 ** 32) + view.getUint32(at + g * 4, true)) | 0;
                const s = shifts[i >> 4][i % 4];
                a = d; d = c; c = b;
                b = (b + ((sum << s) | (sum >>> (32 - s)))) | 0;
            }
            h[0] += a; h[1] += b; h[2] += c; h[3] += d;
        }
        return new Uint8Array(Int32Array.from(h, v => v | 0).buffer);
    }

    function rc4(key, data) {
        const s = Uint8Array.from({ length: 256 }, (_, i) => i);
        const swap = (i, j) => { const t = s[i]; s[i] = s[j]; s[j] = t; };
        for (let i = 0, j = 0; i < 256; i++) { j = (j + s[i] + key[i % key.length]) & 255; swap(i, j); }
        const out = new Uint8Array(data.length);
        for (let n = 0, i = 0, j = 0; n < data.length; n++) {
            i = (i + 1) & 255;
            j = (j + s[i]) & 255;
            swap(i, j);
            out[n] = data[n] ^ s[(s[i] + s[j]) & 255];
        }
        return out;
    }

    const aesCbc = async (mode, key, iv, data) => new Uint8Array(await crypto.subtle[mode]({ name: 'AES-CBC', iv },
        await crypto.subtle.importKey('raw', key, 'AES-CBC', false, [mode]), data));
    // crypto.subtle 只收 padding 正確的資料；在後面補一個「解開剛好是 padding」的區塊，就能原樣解出任何內容
    async function aesDecryptRaw(key, iv, data) {
        const tail = await aesCbc('encrypt', key, data.slice(-16), new Uint8Array(0));
        return aesCbc('decrypt', key, iv, concatBytes(data, tail));
    }

    // 空密碼對應的檔案金鑰；驗證不過就丟錯，避免用錯的金鑰解出亂碼
    async function pdfFileKey(encrypt, id) {
        const { PDFName, PDFNumber, PDFBool } = PDFLib;
        const get = key => encrypt.lookup(PDFName.of(key));
        const num = (key, fallback) => get(key) instanceof PDFNumber ? get(key).asNumber() : fallback;
        const revision = num('R');
        const U = get('U').asBytes();
        const verify = (expected) => {
            if (!expected.every((byte, i) => byte === U[i])) throw new Error('加密金鑰驗證失敗');
        };

        if (revision >= 5) { // AES-256
            const sha = async (bits, data) => new Uint8Array(await crypto.subtle.digest(`SHA-${bits}`, data));
            const hash = async (salt) => {
                let k = await sha(256, salt);
                if (revision === 5) return k;
                for (let i = 0, last = 0; i < 64 || last > i - 32; i++) {
                    const block = concatBytes(...Array(64).fill(k));
                    const e = (await aesCbc('encrypt', k.slice(0, 16), k.slice(16, 32), block)).slice(0, block.length);
                    k = await sha([256, 384, 512][e.slice(0, 16).reduce((sum, byte) => sum + byte, 0) % 3], e);
                    last = e[e.length - 1];
                }
                return k.slice(0, 32);
            };
            verify(await hash(U.slice(32, 40)));
            return aesDecryptRaw(await hash(U.slice(40, 48)), new Uint8Array(16), get('UE').asBytes().slice(0, 32));
        }

        const pad = Uint8Array.from('28BF4E5E4E758A4164004E56FFFA01082E2E00B6D0683E802F0CA9FE6453697A'.match(/../g), h => parseInt(h, 16));
        const length = num('V') === 1 ? 5 : num('V') === 4 ? 16 : num('Length', 40) / 8;
        let key = md5(concatBytes(pad, get('O').asBytes().slice(0, 32), new Uint8Array(Int32Array.of(num('P')).buffer), id,
            revision >= 4 && get('EncryptMetadata') === PDFBool.False ? [255, 255, 255, 255] : []));
        if (revision >= 3) for (let i = 0; i < 50; i++) key = md5(key.slice(0, length));
        key = key.slice(0, length);
        if (revision === 2) verify(rc4(key, pad));
        else {
            let expected = md5(concatBytes(pad, id));
            for (let i = 0; i < 20; i++) expected = rc4(key.map(byte => byte ^ i), expected);
            verify(expected);
        }
        return key;
    }

    async function decryptPdf(bytes) {
        const { PDFParser, PDFObjectStreamParser, PDFXRefStreamParser, PDFWriter, PDFRawStream, PDFDict, PDFArray, PDFString, PDFHexString, PDFName } = PDFLib;
        const ENDOBJ = Array.from('endobj', c => c.charCodeAt(0));

        // pdf-lib 解析時會馬上展開物件串流，所以解密得插在「讀到物件」和「展開」之間。
        // 沒給 decrypt 時跳過物件串流：第一趟只是要拿 trailer 裡的加密參數。
        const parse = (decrypt) => {
            const parser = PDFParser.forBytesWithOptions(bytes);
            parser.parseIndirectObject = async function () {
                const ref = this.parseIndirectObjectHeader();
                this.skipWhitespaceAndComments();
                let object = this.parseObject();
                this.skipWhitespaceAndComments();
                this.matchKeyword(ENDOBJ);
                const type = object instanceof PDFRawStream ? object.dict.lookup(PDFName.of('Type')) : null;
                if (type === PDFName.of('XRef')) { // 交叉引用表本身不加密
                    // 線性化的檔案有兩段 XRef，只有一段帶加密參數；pdf-lib 每讀一段就整組蓋掉，缺的要補回來
                    const before = this.context.trailerInfo;
                    PDFXRefStreamParser.forStream(object).parseIntoContext();
                    const after = this.context.trailerInfo;
                    for (const key of Object.keys(before)) after[key] = after[key] || before[key];
                    return ref;
                }
                if (decrypt) object = await decrypt(object, ref);
                if (type !== PDFName.of('ObjStm')) this.context.assign(ref, object);
                else if (decrypt) await PDFObjectStreamParser.forStream(object).parseIntoContext();
                return ref;
            };
            return parser.parseDocument();
        };

        const locked = await parse(null);
        const { trailerInfo } = locked;
        const encrypt = locked.lookup(trailerInfo.Encrypt);
        const idArray = trailerInfo.ID instanceof PDFArray ? trailerInfo.ID : null;
        const fileKey = await pdfFileKey(encrypt, idArray ? idArray.lookup(0).asBytes() : []);
        const methodOf = (key) => {
            if (!encrypt.has(PDFName.of('CF'))) return '/V2';
            const name = encrypt.lookup(PDFName.of(key));
            if (!name || name === PDFName.of('Identity')) return '/None';
            return String(encrypt.lookup(PDFName.of('CF')).lookup(name).lookup(PDFName.of('CFM')));
        };
        const streamMethod = methodOf('StmF');
        const stringMethod = methodOf('StrF');

        const decryptBytes = async (method, data, ref) => {
            if (method === '/None') return data;
            let key = fileKey;
            if (method !== '/AESV3') {
                const n = ref.objectNumber, g = ref.generationNumber;
                key = md5(concatBytes(fileKey, [n, n >> 8, n >> 16, g, g >> 8], method === '/AESV2' ? [0x73, 0x41, 0x6c, 0x54] : []))
                    .slice(0, Math.min(fileKey.length + 5, 16));
            }
            if (method === '/V2') return rc4(key, data);
            // 沒有直接寫長度的串流，pdf-lib 會把結尾的 \r 當成換行吃掉，補回來才湊得成完整區塊
            if (data.length % 16 === 15) data = concatBytes(data, [13]);
            data = data.slice(0, data.length - data.length % 16);
            if (data.length < 32) return new Uint8Array(0);
            const plain = await aesDecryptRaw(key, data.slice(0, 16), data.slice(16));
            const padding = plain[plain.length - 1];
            return padding >= 1 && padding <= 16 ? plain.slice(0, -padding) : plain;
        };
        const decryptObject = async (object, ref) => {
            if (ref === trailerInfo.Encrypt) return object; // 加密參數本身不加密
            if (object instanceof PDFString || object instanceof PDFHexString) {
                const plain = await decryptBytes(stringMethod, object.asBytes(), ref);
                return PDFHexString.of(Array.from(plain, byte => byte.toString(16).padStart(2, '0')).join(''));
            }
            if (object instanceof PDFArray) {
                for (let i = 0; i < object.size(); i++) object.set(i, await decryptObject(object.get(i), ref));
            } else if (object instanceof PDFDict) {
                for (const [key, value] of object.entries()) object.set(key, await decryptObject(value, ref));
            } else if (object instanceof PDFRawStream) {
                await decryptObject(object.dict, ref);
                return PDFRawStream.of(object.dict, await decryptBytes(streamMethod, object.contents, ref));
            }
            return object;
        };

        const context = await parse(decryptObject);
        context.trailerInfo.Encrypt = undefined;
        return PDFWriter.forContext(context, 5000).serializeToBuffer(); // 每 5000 個物件才讓出一次執行緒，太小會把時間都花在等
    }

    // 生成時每份來源只解析一次。以 File 當 key：索引在生成途中會因為使用者移除檔案而位移
    async function loadSourcePdf(file, cache) {
        if (!cache.has(file)) {
            const doc = await PDFLib.PDFDocument.load(await file.arrayBuffer(), {
                updateMetadata: false, throwOnInvalidObject: false,
                parseSpeed: 5000, // 每 5000 個物件才讓出一次執行緒；預設 100，物件多的檔案時間都花在等
            });
            detachPageDests(doc);
            cache.set(file, doc);
        }
        return cache.get(file);
    }

    // 把來源的一頁複製到 out 並套上使用者旋轉。同一份來源共用一個 copier，字型／圖片才只會複製一次
    //（每頁各自 out.copyPages 的話，200 頁共用的字型會在輸出裡出現 200 份）。
    // copiers 的範圍是「一份輸出」，每產生一個檔案就要給新的 Map。
    async function copySourcePage(out, item, file, docCache, copiers) {
        const { PDFObjectCopier, PDFPage, PDFName, PDFDict, PDFArray, degrees } = PDFLib;
        const source = await loadSourcePdf(file, docCache);
        if (item.pageNum < 1 || item.pageNum > source.getPageCount()) throw new Error('頁碼超出範圍');

        // 同一頁被選兩次時換一個 copier：共用的話兩頁會是同一批註解物件，縮放與連結改寫會重複套用
        if (!copiers.has(file)) copiers.set(file, []);
        const pool = copiers.get(file);
        let slot = pool.find(s => !s.used.has(item.pageNum));
        if (!slot) {
            slot = { copier: PDFObjectCopier.for(source.context, out.context), used: new Set() };
            pool.push(slot);
        }
        slot.used.add(item.pageNum);
        let node;
        try {
            node = slot.copier.copy(source.getPage(item.pageNum - 1).node);
        } catch (copyError) {
            pool.splice(pool.indexOf(slot), 1); // 複製到一半的物件不能留給後面的頁共用
            throw copyError;
        }

        // pdf-lib 畫標記、浮水印時會就地修改這幾層，所以每頁一份；裡面指到的字型、圖片仍然共用
        const own = (dict, key) => {
            const value = dict.lookup(PDFName.of(key));
            if (!(value instanceof PDFDict || value instanceof PDFArray)) return null;
            const copy = value.clone(out.context);
            dict.set(PDFName.of(key), copy);
            return copy;
        };
        own(node, 'Contents');
        const resources = own(node, 'Resources');
        if (resources) { own(resources, 'Font'); own(resources, 'ExtGState'); }

        const page = out.addPage(PDFPage.of(node, out.context.register(node), out));
        page.setRotation(degrees(((page.getRotation().angle + (item.rotation || 0)) % 360 + 360) % 360));
        return page;
    }

    // PDF 不看 JPEG 的 EXIF 方向，瀏覽器解碼時卻會套用，手機照片重壓後會被轉向壓扁。
    // createImageBitmap 的 imageOrientation: 'none' 在 Chromium 實測無效，所以直接拿掉 APP1 區段。
    // 回傳可以直接餵給 Blob 的片段陣列。
    function stripExif(bytes) {
        const parts = [bytes.subarray(0, 2)];
        let i = 2;
        while (i + 4 <= bytes.length && bytes[i] === 0xFF && bytes[i + 1] !== 0xDA) { // 0xDA 之後是影像資料
            const end = i + 2 + ((bytes[i + 2] << 8) | bytes[i + 3]);
            if (bytes[i + 1] !== 0xE1) parts.push(bytes.subarray(i, end));
            i = end;
        }
        parts.push(bytes.subarray(i));
        return parts;
    }

    // 只處理最常見、能安全還原像素的格式：8-bit 灰階／RGB 的 JPEG 或無 predictor 的 Flate。
    // ponytail: CMYK、Indexed、16-bit、PNG predictor、JBIG2/CCITT 都跳過（後兩者本來就很小）。
    async function recompressImage(dict, contents, quality, maxDim, ctx) {
        const { PDFName, PDFArray, PDFRef, PDFNumber, PDFDict } = PDFLib;
        const get = (k) => { const v = dict.get(PDFName.of(k)); return v instanceof PDFRef ? ctx.lookup(v) : v; };
        if (get('ImageMask') || get('Decode') || get('SMaskInData') || get('Mask')) return null;
        if ((get('BitsPerComponent') || {}).asNumber?.() !== 8) return null;

        let filter = get('Filter');
        if (filter instanceof PDFArray) filter = filter.size() === 1 ? filter.lookup(0) : null;
        filter = filter instanceof PDFName ? filter.decodeText() : (filter ? null : 'None');

        let cs = get('ColorSpace');
        let channels = null;
        if (cs instanceof PDFName) channels = { DeviceRGB: 3, DeviceGray: 1 }[cs.decodeText()] || null;
        else if (cs instanceof PDFArray && cs.lookup(0) instanceof PDFName && cs.lookup(0).decodeText() === 'ICCBased') {
            const icc = cs.lookup(1);
            const n = icc && icc.dict && icc.dict.get(PDFName.of('N'));
            channels = n instanceof PDFNumber && [1, 3].includes(n.asNumber()) ? n.asNumber() : null;
        }
        if (!channels) return null;

        const width = get('Width').asNumber();
        const height = get('Height').asNumber();
        const scale = Math.min(1, maxDim / Math.max(width, height));
        const w = Math.max(1, Math.round(width * scale));
        const h = Math.max(1, Math.round(height * scale));

        let source;
        if (filter === 'DCTDecode') {
            source = new Blob(stripExif(contents), { type: 'image/jpeg' });
        } else if (filter === 'FlateDecode' || filter === 'None') {
            const parms = get('DecodeParms');
            const predictor = parms instanceof PDFDict && parms.get(PDFName.of('Predictor'));
            if (predictor && predictor.asNumber() > 1) return null;
            const raw = filter === 'None' ? contents : new Uint8Array(await new Response(
                new Blob([contents]).stream().pipeThrough(new DecompressionStream('deflate'))).arrayBuffer());
            if (raw.length < width * height * channels) return null;
            const rgba = new Uint8ClampedArray(width * height * 4);
            for (let i = 0, j = 0; i < width * height; i++, j += channels) {
                rgba[i * 4] = raw[j];
                rgba[i * 4 + 1] = raw[j + (channels === 3 ? 1 : 0)];
                rgba[i * 4 + 2] = raw[j + (channels === 3 ? 2 : 0)];
                rgba[i * 4 + 3] = 255;
            }
            source = new ImageData(rgba, width, height);
        } else {
            return null;
        }

        const bitmap = await createImageBitmap(source, { resizeWidth: w, resizeHeight: h, resizeQuality: 'high' });
        const canvas = document.createElement('canvas'); // 不掛到 DOM，用完即丟
        canvas.width = w;
        canvas.height = h;
        canvas.getContext('2d').drawImage(bitmap, 0, 0);
        bitmap.close();
        const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', quality));
        canvas.width = canvas.height = 0;
        if (!blob) return null;
        return { bytes: new Uint8Array(await blob.arrayBuffer()), width: w, height: h };
    }

    function formatBytes(n) {
        return n >= 1048576 ? (n / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(n / 1024)) + ' KB';
    }

    // 依設定把 MediaBox/CropBox 縮到要保留的範圍。
    // 這只改「頁面框」，不動內容，所以文字、搜尋、書籤連結全部不受影響。
    function applyCropBox(page, item, config) {
        const mb = page.getCropBox();
        const { x: bx, y: by, width, height } = mb;
        if (!(width > 0 && height > 0)) return;

        let left, right, bottom, top;
        if (config.fit === 'inset') {
            const insetX = Math.min(config.margin, (width - 1) / 2);
            const insetY = Math.min(config.margin, (height - 1) / 2);
            left = bx + insetX;
            right = bx + width - insetX;
            bottom = by + insetY;
            top = by + height - insetY;
        } else if (config.fit === 'content') {
            const cb = item.contentBox;
            if (!cb) return;
            let raw;
            if (cb.left !== undefined) {
                raw = cb;
            } else {
                const origRot = ((page.getRotation().angle - (item.rotation || 0)) % 360 + 360) % 360;
                raw = viewBoxToPageBox(cb, origRot, width, height);
            }
            left = Math.max(bx, Math.min(raw.left - config.margin, bx + width - 1));
            right = Math.max(left + 1, Math.min(raw.right + config.margin, bx + width));
            bottom = Math.max(by, Math.min(raw.bottom - config.margin, by + height - 1));
            top = Math.max(bottom + 1, Math.min(raw.top + config.margin, by + height));
        } else {
            return;
        }
        try {
            page.setMediaBox(left, bottom, right - left, top - bottom);
            page.setCropBox(left, bottom, right - left, top - bottom);
        } catch (cropError) {
            console.error('裁切失敗：', cropError);
        }
    }

    // 註解（超連結、螢光筆、表單欄位）的 Rect／QuadPoints 是頁面座標，不受內容流的 cm 影響；
    // 內容縮放搬移後要套同一個矩陣，否則連結的可點範圍會留在原位（甚至掉到新頁面外）。
    function transformAnnotations(page, [a, b, c, d, e, f]) {
        const { PDFName, PDFArray, PDFNumber } = PDFLib;
        const annots = page.node.Annots();
        if (!annots) return;
        const ctx = page.doc.context;
        const numbers = (arr) => {
            const out = [];
            for (let i = 0; i < arr.size(); i++) {
                const v = arr.lookup(i);
                if (!(v instanceof PDFNumber)) return null;
                out.push(v.asNumber());
            }
            return out;
        };
        const map = (x, y) => [a * x + c * y + e, b * x + d * y + f];
        for (let i = 0; i < annots.size(); i++) {
            try {
                const annot = annots.lookup(i);
                const rect = annot.lookup(PDFName.of('Rect'));
                const r = rect instanceof PDFArray ? numbers(rect) : null;
                if (r && r.length === 4) {
                    const corners = [map(r[0], r[1]), map(r[2], r[1]), map(r[0], r[3]), map(r[2], r[3])];
                    const xs = corners.map(p => p[0]), ys = corners.map(p => p[1]);
                    annot.set(PDFName.of('Rect'), ctx.obj([Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)]));
                }
                const quads = annot.lookup(PDFName.of('QuadPoints'));
                const q = quads instanceof PDFArray ? numbers(quads) : null;
                if (q && q.length % 2 === 0) {
                    const moved = [];
                    for (let k = 0; k < q.length; k += 2) moved.push(...map(q[k], q[k + 1]));
                    annot.set(PDFName.of('QuadPoints'), ctx.obj(moved));
                }
            } catch (annotError) {
                console.warn('註解位置調整失敗，保留原位：', annotError);
            }
        }
    }

    // 把頁面統一到目標尺寸：以 PDFContentStream 包住既有內容流做旋轉＋縮放＋置中，並重設頁面框。
    function scalePageToSize(page, targetSize, concatMatrix, pushGs, popGs) {
        const [tw, th] = targetSize;
        const box = page.getCropBox();
        if (!(box.width > 0 && box.height > 0)) return;
        const rot = ((page.getRotation().angle % 360) + 360) % 360;
        const visW = (rot === 90 || rot === 270) ? box.height : box.width;
        const visH = (rot === 90 || rot === 270) ? box.width : box.height;
        const s = Math.min(tw / visW, th / visH);
        const ox = (tw - visW * s) / 2;
        const oy = (th - visH * s) / 2;

        let m;
        switch (rot) {
            case 90:
                m = [0, -s, s, 0, ox - s * box.y, oy + s * (box.width + box.x)];
                break;
            case 180:
                m = [-s, 0, 0, -s, ox + s * (box.width + box.x), oy + s * (box.height + box.y)];
                break;
            case 270:
                m = [0, s, -s, 0, ox + s * (box.height + box.y), oy - s * box.x];
                break;
            default:
                m = [s, 0, 0, s, ox - s * box.x, oy - s * box.y];
                break;
        }
        const matrix = concatMatrix(...m);

        if (page.node.Contents()) {
            try {
                const ctx = page.doc.context;
                // 多數 PDF 的 Contents 是單一 stream；wrapContentStreams 只認陣列，不先轉就會默默不縮放
                page.node.normalize();
                const startStream = PDFLib.PDFContentStream.of(ctx.obj({}), [pushGs(), matrix]);
                const endStream = PDFLib.PDFContentStream.of(ctx.obj({}), [popGs()]);
                page.node.wrapContentStreams(ctx.register(startStream), ctx.register(endStream));
            } catch (wrapError) {
                console.error('插入縮放矩陣失敗：', wrapError);
                return;
            }
        }
        transformAnnotations(page, m);
        page.setRotation(PDFLib.degrees(0));
        page.setMediaBox(0, 0, tw, th);
        page.setCropBox(0, 0, tw, th);
    }

    // ------------------------------------------------------
    // 依小節拆成多檔（打包成 ZIP 下載）
    // ------------------------------------------------------

    // 只做 STORE（不壓縮）的 ZIP：PDF 本身已經壓縮過，再壓收益很低，
    // 而 STORE 的格式簡單到可以自己寫，不必為了打包多帶一個函式庫進來。
    function crc32(bytes) {
        if (!crc32.table) {
            const table = new Uint32Array(256);
            for (let n = 0; n < 256; n++) {
                let c = n;
                for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
                table[n] = c >>> 0;
            }
            crc32.table = table;
        }
        const table = crc32.table;
        let crc = 0xFFFFFFFF;
        for (let i = 0; i < bytes.length; i++) crc = table[(crc ^ bytes[i]) & 0xFF] ^ (crc >>> 8);
        return (crc ^ 0xFFFFFFFF) >>> 0;
    }

    // files: [{ name, data: Uint8Array }]
    function buildZip(files) {
        const enc = new TextEncoder();
        const chunks = [];
        const central = [];
        let offset = 0;
        for (const file of files) {
            const nameBytes = enc.encode(file.name);
            const crc = crc32(file.data);
            const size = file.data.length;
            const local = new Uint8Array(30 + nameBytes.length);
            const lv = new DataView(local.buffer);
            lv.setUint32(0, 0x04034b50, true);   // local file header
            lv.setUint16(4, 20, true);           // version needed
            lv.setUint16(6, 0x0800, true);       // bit 11：檔名是 UTF-8
            lv.setUint16(8, 0, true);            // STORE
            lv.setUint32(14, crc, true);
            lv.setUint32(18, size, true);
            lv.setUint32(22, size, true);
            lv.setUint16(26, nameBytes.length, true);
            local.set(nameBytes, 30);
            chunks.push(local, file.data);
            central.push({ nameBytes, crc, size, offset });
            offset += local.length + size;
        }
        const centralStart = offset;
        for (const e of central) {
            const rec = new Uint8Array(46 + e.nameBytes.length);
            const cv = new DataView(rec.buffer);
            cv.setUint32(0, 0x02014b50, true);   // central directory header
            cv.setUint16(4, 20, true);
            cv.setUint16(6, 20, true);
            cv.setUint16(8, 0x0800, true);
            cv.setUint16(10, 0, true);
            cv.setUint32(16, e.crc, true);
            cv.setUint32(20, e.size, true);
            cv.setUint32(24, e.size, true);
            cv.setUint16(28, e.nameBytes.length, true);
            cv.setUint32(42, e.offset, true);
            rec.set(e.nameBytes, 46);
            chunks.push(rec);
            offset += rec.length;
        }
        const eocd = new Uint8Array(22);
        const ev = new DataView(eocd.buffer);
        ev.setUint32(0, 0x06054b50, true);       // end of central directory
        ev.setUint16(8, central.length, true);
        ev.setUint16(10, central.length, true);
        ev.setUint32(12, offset - centralStart, true);
        ev.setUint32(16, centralStart, true);
        chunks.push(eocd);

        const total = chunks.reduce((n, c) => n + c.length, 0);
        const out = new Uint8Array(total);
        let pos = 0;
        for (const c of chunks) { out.set(c, pos); pos += c.length; }
        return out;
    }

    // 觸發瀏覽器下載（統一的 blob 下載路徑，ZIP 與單檔共用）
    function downloadBlob(blob, fileName) {
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = fileName;
        a.style.display = 'none';
        document.body.appendChild(a);
        a.click();
        setTimeout(() => {
            try { document.body.removeChild(a); URL.revokeObjectURL(url); } catch (e) { /* 已清理 */ }
        }, 100);
    }

    // 本地日期（toISOString 是 UTC，台灣早上 8 點前會變成前一天）
    function todayText() {
        const d = new Date();
        const pad2 = (n) => String(n).padStart(2, '0');
        return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
    }

    // 檔名不能含路徑分隔字元；Windows／macOS 的保留字也一併換掉
    function sanitizeFileName(name) {
        return String(name || '')
            .replace(/[\\/:*?"<>|]/g, '_')
            .replace(/[\x00-\x1f]/g, '')
            .replace(/\s+/g, ' ')
            .trim()
            .slice(0, 80) || 'untitled';
    }

    function readSplitConfig() {
        const enabled = !!(document.getElementById('enableSplitCheckbox') || {}).checked;
        if (!enabled) return { enabled: false };
        const raw = document.getElementById('splitNameFormat').value;
        const padWidth = clampNumber(document.getElementById('splitPadWidth').value, 1, 4, 2);
        return {
            enabled: true,
            format: (typeof raw === 'string' && raw.trim()) ? raw.trim() : '{title}',
            padWidth: Math.round(padWidth),
        };
    }

    function resetSplitSettings() {
        document.getElementById('splitNameFormat').value = '{title}';
        document.getElementById('splitPadWidth').value = 2;
        showNotification('✅ 拆檔設定已重設', 'success');
    }

    // 依小節把成品分組：小節標題之後的頁面都屬於那個小節；開頭沒有小節的頁面自成一群。
    function groupPagesBySection(items) {
        const groups = [];
        let current = null;
        for (const item of items) {
            if (!item) continue;
            if (item.type === 'divider') {
                current = { title: item.firstLine || '未命名小節', items: [] };
                groups.push(current);
                continue;
            }
            if (!current) {
                current = { title: '', items: [] };
                groups.push(current);
            }
            current.items.push(item);
        }
        return groups.filter(g => g.items.length > 0);
    }

    // 產生一組檔名：套用格式、去重、補編號
    function buildSplitFileNames(groups, config, dateText) {
        const used = new Set();
        const total = groups.length;
        return groups.map((group, index) => {
            const n = String(index + 1).padStart(config.padWidth, '0');
            const title = group.title || `第${n}部分`;
            const values = { n, title, total, date: dateText };
            // 一次換完：標題裡的 $& 或 {total} 才會原樣保留
            let name = sanitizeFileName(config.format.replace(/\{(n|title|total|date)\}/g, (match, key) => values[key]));
            if (!/\.pdf$/i.test(name)) name += '.pdf';
            // 同名時補流水號，避免覆蓋
            let candidate = name;
            let suffix = 2;
            while (used.has(candidate.toLowerCase())) {
                candidate = name.replace(/\.pdf$/i, `_${suffix}.pdf`);
                suffix++;
            }
            used.add(candidate.toLowerCase());
            return candidate;
        });
    }

    // 拆檔時為「一個小節」產生一份 PDF。只套用直接作用在頁面上的設定
    // （裁切、統一尺寸、頁碼／頁首／頁尾、浮水印、壓縮），不含目錄頁與書籤大綱 ——
    // 那些是「整份文件」層級的東西，逐檔重複產生反而奇怪。
    async function buildSplitPdf(sectionItems, deps) {
        const { PDFDocument, rgb, degrees } = PDFLib;
        const { pdfFiles, skipped, layoutConfig, marksConfig, wmConfig, wmRangeSpec, compressConfig, splitIndex, splitTotal, dateText, pdfLibDocCache } = deps;
        const out = await PDFDocument.create();
        const copiers = new Map();
        const entries = [];
        let currentScheme = null;

        for (const item of sectionItems) {
            if (item.scheme) currentScheme = item.scheme;
            if (item.type === 'blank') {
                const prev = entries[entries.length - 1];
                entries.push({ item, page: addBlankPdfPage(out, prev && prev.page, item.rotation), restartKey: 's', scheme: currentScheme });
                continue;
            }
            try {
                const page = await copySourcePage(out, item, pdfFiles[item.fileIndex].file, pdfLibDocCache, copiers);
                if (layoutConfig.fit !== 'original') applyCropBox(page, item, layoutConfig);
                if (layoutConfig.targetSize) {
                    scalePageToSize(page, layoutConfig.targetSize, PDFLib.concatTransformationMatrix,
                        PDFLib.pushGraphicsState, PDFLib.popGraphicsState);
                }
                entries.push({ item, page, restartKey: 's', scheme: currentScheme });
            } catch (error) {
                console.error(`拆檔時處理「${item.fileName}」第 ${item.pageNum} 頁失敗：`, error);
                skipped.push(`${item.fileName} 第 ${item.pageNum} 頁`);
            }
        }
        if (entries.length === 0) throw new Error('沒有任何頁面可以輸出');

        reattachPageDests(entries);
        const pageLabels = computePageLabels(entries);
        const wmTargets = (wmConfig && wmConfig.enabled) ? parsePageRange(wmRangeSpec, entries.length) : new Set();

        let needCjk = false;
        if (marksConfig.length > 0) {
            const totalPages = entries.length;
            for (let index = 0; index < entries.length && !needCjk; index++) {
                const { item } = entries[index];
                for (const mark of marksConfig) {
                    const label = formatPageNumber(mark.format, {
                        n: pageLabels[index] !== undefined ? pageLabels[index] : index + 1,
                        total: totalPages,
                        name: item.fileName || '',
                        date: dateText,
                        section: splitIndex,
                        sections: splitTotal,
                    });
                    if (hasNonAscii(label)) { needCjk = true; break; }
                }
            }
        }
        if (!needCjk && wmConfig && wmConfig.enabled && wmTargets.size > 0 && hasNonAscii(wmConfig.text)) {
            needCjk = true;
        }

        const fonts = (marksConfig.length > 0 || (wmConfig && wmConfig.enabled))
            ? { ...(await prepareFonts(out, needCjk)), rgb, degrees }
            : null;

        // 頁面標記（頁首／頁尾／頁碼）
        if (marksConfig.length > 0 && fonts) {
            const totalPages = entries.length;
            entries.forEach(({ page, item }, index) => {
                drawMarksOnPage(page, item, marksConfig, {
                    n: pageLabels[index] !== undefined ? pageLabels[index] : index + 1,
                    total: totalPages,
                    name: item.fileName || '',
                    date: dateText,
                    section: splitIndex,
                    sections: splitTotal,
                }, fonts);
            });
        }

        // 浮水印
        if (wmConfig && wmConfig.enabled && fonts) {
            entries.forEach(({ page }, index) => {
                if (!wmTargets.has(index + 1)) return;
                try {
                    page.pushOperators(PDFLib.pushGraphicsState());
                    drawWatermarkOnPage(page, wmConfig, fonts);
                    page.pushOperators(PDFLib.popGraphicsState());
                } catch (wmError) {
                    console.error('拆檔浮水印繪製失敗：', wmError);
                }
            });
        }

        await optimizePdf(out, compressConfig);
        return out.save();
    }

    // ------------------------------------------------------
    // 一頁多張／騎馬釘拼版
    // ------------------------------------------------------

    // 註：buildSaddleOrder 是純函式，介面足夠小，所以直接斷言它的輸出
    //（verify.mjs 有單元檢查）。純函式用單元測試比透過產出 PDF 反推可靠得多。

    const SHEET_SIZES = {
        a4: [595.28, 841.89],
        a5: [419.53, 595.28],
        letter: [612, 792],
    };

    // 每張要排幾頁、以及格子是幾欄幾列
    function gridForNUp(n) {
        if (n >= 9) return { cols: 3, rows: 3 };
        if (n >= 6) return { cols: 3, rows: 2 };
        if (n >= 4) return { cols: 2, rows: 2 };
        if (n >= 2) return { cols: 2, rows: 1 };
        return { cols: 1, rows: 1 };
    }

    // 騎馬釘的頁序：n 頁（4 的倍數）→ 依序要放到每一格的是「第幾頁」。
    // 標準作法是「外層配內層」，對折後頁碼才會連續：
    //   4 頁 → [4,1, 2,3]        第 1 張：P4|P1，第 2 張：P2|P3
    //   8 頁 → [8,1, 2,7, 6,3, 4,5]
    // 回傳 0 起算的索引（呼叫端直接拿去查陣列，不要再自行加減一）。
    // 騎馬釘拼版順序（純函式：輸入頁數、回傳每一格該放第幾頁，0 起算）。
    // 一張紙有兩面、每面兩格，所以 n 頁需要 n/4 張紙；k 為紙張編號（0 起算）：
    //   正面： (n-2k) | (2k+1)
    //   背面： (2k+2) | (n-1-2k)
    // 例：n=4 → [4|1, 2|3]；n=8 → [8|1, 2|7, 6|3, 4|5]
    // 對折後依序攤開即為 1,2,3...n。n 必須是 4 的倍數。
    function buildSaddleOrder(pageCount) {
        const out = [];
        for (let k = 0; k < pageCount / 4; k++) {
            out.push(pageCount - 2 * k);      // 正面左
            out.push(2 * k + 1);              // 正面右
            out.push(2 * k + 2);              // 背面左
            out.push(pageCount - 1 - 2 * k);  // 背面右
        }
        return out.map(pageNo => pageNo - 1);
    }

    function readImpositionConfig() {
        const enabled = !!(document.getElementById('enableImpositionCheckbox') || {}).checked;
        if (!enabled) return { enabled: false, n: 1, saddle: false, border: false, order: 'row', sheetSize: null };
        const rawN = parseInt(document.getElementById('impositionNUpSelect').value, 10);
        const n = [1, 2, 4, 6, 9].includes(rawN) ? rawN : 1;
        const saddle = !!document.getElementById('impositionSaddleCheckbox').checked;
        const sheetKey = document.getElementById('impositionSheetSizeSelect').value;
        return {
            enabled: saddle || n > 1,
            n,
            saddle,
            border: !!document.getElementById('impositionBorderCheckbox').checked,
            order: document.getElementById('impositionOrderSelect').value === 'column' ? 'column' : 'row',
            sheetSize: sheetKey === 'original' ? null : (SHEET_SIZES[sheetKey] || null),
        };
    }

    function resetImpositionSettings() {
        document.getElementById('impositionNUpSelect').value = '2';
        document.getElementById('impositionSheetSizeSelect').value = 'original';
        document.getElementById('impositionOrderSelect').value = 'row';
        document.getElementById('impositionSaddleCheckbox').checked = false;
        document.getElementById('impositionBorderCheckbox').checked = false;
        syncSaddleNUpDisabled();
        showNotification('✅ 拼版設定已重設', 'success');
    }

    // 把 contentEntries 重新排成拼版後的單張頁面，並移除原本的頁面。
    // 回傳新的 contentEntries（每一項代表「一張紙」）。
    async function buildImposition(pdfDoc, contentEntries, config, ctx) {
        const { rgb, PDFDocument } = ctx;
        const n = config.n;
        // 騎馬釘固定每面 2 格（buildSaddleOrder 的頁序就是以每面 2 頁排的）
        const { cols, rows } = config.saddle ? { cols: 2, rows: 1 } : gridForNUp(n);

        // 把要拼版的頁面先複製到一個「暫存文件」，之後一律從那裡 embedPage。
        // 原因：pdf-lib 的 removePage() 會把同文件內已建立的 XObject 內容一起清掉
        // （實測：拼完再刪原頁面 → 整張紙空白且不報錯）。改成跨文件 embed，
        // 原頁面被刪掉時就不會影響暫存文件裡的來源，XObject 也還有效。
        const scratch = await PDFDocument.create();
        // pdf-lib 沒有 getPageIndex()，用 getPages() 的位置自己找
        const allPages = pdfDoc.getPages();
        const copied = await scratch.copyPages(pdfDoc, contentEntries.map(entry => allPages.indexOf(entry.page)));

        // 決定每一格要放第幾頁（索引指向 contentEntries；-1 表示留白）
        const cellsPerSide = cols * rows;
        // 騎馬釘時每一張紙有「正、反」兩面，所以需要的格數是一般拼版的兩倍
        const cellsPerSheet = cellsPerSide * (config.saddle ? 2 : 1);

        let slots = [];
        if (config.saddle) {
            // buildSaddleOrder 回傳的是「每一格該放第幾頁」，且已經按
            // 「第 1 張正面、第 1 張背面、第 2 張正面...」的順序排好（每面 cellsPerSide 格）；
            // 不足的頁數以 -1 補成 4 的倍數（空白頁）。
            let totalPages = contentEntries.length;
            while (totalPages % 4 !== 0) totalPages++;
            slots = buildSaddleOrder(totalPages);
            // 頁數不足時，補出來的空白頁索引會超出 contentEntries，畫的時候跳過即可
        } else {
            for (let i = 0; i < contentEntries.length; i++) slots.push(i);
        }

        // 補到每張紙剛好的格數
        while (slots.length % cellsPerSheet !== 0) slots.push(-1);

        const originals = contentEntries.map(e => e.page);
        const sheetEntries = [];

        // 每一「面」輸出成一頁 PDF。騎馬釘一張紙有正反兩面，雙面列印後對折；
        // 其他模式一張紙只有一面。slots 已按「第 1 面、第 2 面...」依序排好。
        const first = originals[0];
        let sw = 595.28, sh = 841.89;
        if (config.sheetSize) {
            [sw, sh] = config.sheetSize;
        } else if (first) {
            [sw, sh] = visibleSize(first);
        }
        // 2-up / 6-up / 騎馬釘（欄數 > 列數）自動使用橫向紙張，避免把兩張直式頁面硬擠進直式紙
        if (cols > rows && sw < sh) {
            [sw, sh] = [sh, sw];
        }
        const cellW = sw / cols;
        const cellH = sh / rows;
        const faceCount = slots.length / cellsPerSide;

        // 一次嵌入全部頁面，共用的字型／圖片才不會每頁各複製一份。
        // 範圍明確給 CropBox：預設是從 (0,0) 起算的 MediaBox 大小，裁過白邊或原點不在 (0,0) 的頁會整個偏出格子。
        // 沒有內容流的頁（插入的空白頁）embedPage 會在存檔時才失敗，直接留白格。
        const drawable = copied.filter(page => {
            const { width, height } = page.getCropBox();
            return width > 0 && height > 0 && page.node.Contents();
        });
        const embeddedPages = await pdfDoc.embedPages(drawable, drawable.map(page => {
            const { x, y, width, height } = page.getCropBox();
            return { left: x, bottom: y, right: x + width, top: y + height };
        }));
        const embeddedByPage = new Map(drawable.map((page, i) => [page, embeddedPages[i]]));

        for (let f = 0; f < faceCount; f++) {
            const sheet = pdfDoc.addPage([sw, sh]);
            let representative = null;
            for (let k = 0; k < cellsPerSide; k++) {
                const entryIndex = slots[f * cellsPerSide + k];
                // 依排列方向決定這一格在哪一欄哪一列
                const col = config.order === 'column' ? Math.floor(k / rows) : (k % cols);
                const row = config.order === 'column' ? (k % rows) : Math.floor(k / cols);
                const cellLeft = col * cellW;
                const cellTop = sh - (row + 1) * cellH; // PDF 的原點在左下

                if (config.border) {
                    sheet.drawRectangle({
                        x: cellLeft, y: cellTop, width: cellW, height: cellH,
                        borderColor: rgb(0.75, 0.75, 0.78), borderWidth: 0.5,
                    });
                }
                if (entryIndex < 0 || entryIndex >= copied.length) continue; // 留白

                // 這一面第一個真的有頁面的項目當代表（大綱／頁碼會用到它的標題），
                // 並記下每個原始頁落在第幾頁，目錄／書籤／頁碼要用它對回拼版後的頁
                const entry = contentEntries[entryIndex];
                if (!representative) representative = entry.item;
                if (entry.sheetIndex === undefined) entry.sheetIndex = sheetEntries.length;

                const sourcePage = copied[entryIndex];
                const embedded = embeddedByPage.get(sourcePage);
                if (!embedded) continue;
                const rot = ((sourcePage.getRotation().angle % 360) + 360) % 360;
                const origW = embedded.width, origH = embedded.height;
                const visW = (rot === 90 || rot === 270) ? origH : origW;
                const visH = (rot === 90 || rot === 270) ? origW : origH;
                const scale = Math.min(cellW / visW, cellH / visH);
                const drawW = visW * scale, drawH = visH * scale;
                const bx = cellLeft + (cellW - drawW) / 2;
                const by = cellTop + (cellH - drawH) / 2;

                let drawX = bx, drawY = by, drawAngle = 0;
                if (rot === 90) { drawX = bx; drawY = by + drawH; drawAngle = -90; }
                else if (rot === 180) { drawX = bx + drawW; drawY = by + drawH; drawAngle = 180; }
                else if (rot === 270) { drawX = bx + drawW; drawY = by; drawAngle = 90; }

                sheet.drawPage(embedded, {
                    x: drawX,
                    y: drawY,
                    xScale: scale,
                    yScale: scale,
                    ...(drawAngle ? { rotate: PDFLib.degrees(drawAngle) } : {}),
                });
            }
            // 整面都是補出來的空白時，給一個安全的最小物件，避免後面讀 item.pageNum 爆掉
            sheetEntries.push({
                page: sheet,
                item: representative || { pageNum: null, fileName: '', firstLine: '' },
            });
        }

        // 移除原本的頁面：務必在所有 embedPage 完成之後才做（removePage 會清掉 XObject）。
        // 由後往前刪，索引才不會位移。
        for (let i = originals.length - 1; i >= 0; i--) {
            const idx = pdfDoc.getPages().indexOf(originals[i]);
            if (idx >= 0) pdfDoc.removePage(idx);
        }
        return sheetEntries;
    }

    // ------------------------------------------------------
    // 浮水印／印章
    // ------------------------------------------------------

    const WATERMARK_COLORS = {
        red: [0.85, 0.10, 0.15],
        gray: [0.45, 0.45, 0.48],
        blue: [0.10, 0.35, 0.80],
        black: [0.10, 0.10, 0.10],
    };

    // 頁面範圍：支援 1-3,5,7- 這種寫法；空字串＝全部
    function parsePageRange(spec, total) {
        const all = new Set();
        for (let i = 1; i <= total; i++) all.add(i);
        const text = String(spec || '').trim();
        if (!text) return all;

        const picked = new Set();
        for (const rawPart of text.split(/[,，、]/)) {
            const part = rawPart.trim().replace(/[~～—]/g, '-');
            if (!part) continue;
            const range = part.match(/^(\d+)?\s*-\s*(\d+)?$/);
            if (range) {
                const start = range[1] ? parseInt(range[1], 10) : 1;
                const end = range[2] ? parseInt(range[2], 10) : total;
                const lo = Math.max(1, Math.min(start, end));
                const hi = Math.min(total, Math.max(start, end));
                for (let i = lo; i <= hi; i++) picked.add(i);
                continue;
            }
            const single = parseInt(part, 10);
            if (Number.isFinite(single) && single >= 1 && single <= total) picked.add(single);
        }
        return picked;
    }

    // 數字欄位：夾在合理區間，避免有人填 0 或負數
    const clampNumber = (value, min, max, fallback) => {
        const n = parseFloat(value);
        if (!Number.isFinite(n)) return fallback;
        return Math.min(max, Math.max(min, n));
    };

    function readWatermarkConfig() {
        const text = (document.getElementById('watermarkText').value || '').trim();
        const colorKey = document.getElementById('watermarkColor').value;
        return {
            text,
            // 空字串代表「不蓋浮水印」，不是「蓋空白」
            enabled: !!text,
            layout: document.getElementById('watermarkLayout').value === 'tile' ? 'tile' : 'center',
            // 只做 -90~90 度：180 度會變成上下顛倒的字，實務上沒人這樣蓋章
            angle: clampNumber(document.getElementById('watermarkAngle').value, -90, 90, 45),
            size: clampNumber(document.getElementById('watermarkSize').value, 8, 200, 40),
            opacity: clampNumber(document.getElementById('watermarkOpacity').value, 5, 100, 18) / 100,
            color: WATERMARK_COLORS[colorKey] || WATERMARK_COLORS.red,
        };
    }

    // 文字寬度：ASCII 走 Helvetica、中文走 CJK 字型，跟目錄同一套規則
    function watermarkTextWidth(text, size, cjkFont, asciiFont) {
        return splitMixedRuns(text).reduce((w, run) => {
            const font = run.ascii ? asciiFont : cjkFont;
            try { return w + font.widthOfTextAtSize(run.s, size); } catch (e) { return w; }
        }, 0);
    }

    // rgb / degrees 由呼叫端提供
    function drawWatermarkOnPage(page, config, fonts) {
        const box = page.getCropBox();
        if (!(box.width > 0 && box.height > 0)) return;
        const rot = ((page.getRotation().angle % 360) + 360) % 360;
        const wmColor = fonts.rgb(config.color[0], config.color[1], config.color[2]);
        if (config.layout === 'tile') {
            drawTiledWatermark(page, config, fonts, wmColor, box, rot);
            return;
        }
        const visW = (rot === 90 || rot === 270) ? box.height : box.width;
        const visH = (rot === 90 || rot === 270) ? box.width : box.height;
        const pt = visualToPagePoint(visW / 2, visH / 2, box, rot);
        drawMixedText(page, config.text, pt.x, pt.y, config.size, fonts.cjkFont, fonts.asciiFont,
            wmColor, { cjkFontAvailable: fonts.cjkFontAvailable, opacity: config.opacity, rotate: fonts.degrees(config.angle + pt.rotOffset), centerX: true });
    }

    function drawTiledWatermark(page, config, fonts, wmColor, box, rot) {
        const visW = (rot === 90 || rot === 270) ? box.height : box.width;
        const visH = (rot === 90 || rot === 270) ? box.width : box.height;
        const cjk = fonts.cjkFont;
        const safeText = fonts.cjkFontAvailable ? config.text : sanitizeWinAnsi(config.text);
        const wmWidth = Math.max(1, watermarkTextWidth(safeText, config.size, cjk, fonts.asciiFont));
        const wmHeight = config.size;
        // 間距要用「旋轉後的包圍盒」算
        const rad = Math.abs(config.angle) * Math.PI / 180;
        const cos = Math.cos(rad), sin = Math.sin(rad);
        const boxW = wmWidth * cos + wmHeight * sin;
        const boxH = wmWidth * sin + wmHeight * cos;
        const gapX = boxW + config.size * 0.9;
        const gapY = boxH + config.size * 1.6;
        const cols = Math.max(1, Math.floor((visW + gapX * 0.3) / gapX));
        const rows = Math.max(1, Math.floor((visH + gapY * 0.3) / gapY));
        const stepX = visW / cols;
        const stepY = visH / rows;
        for (let row = 0; row < rows; row++) {
            for (let col = 0; col < cols; col++) {
                // 棋盤式交錯，避免每一列都對齊看起來像表格
                const offset = (row % 2) * (stepX / 2);
                const vx = Math.min(visW - 4, (col + 0.5) * stepX + offset);
                const vy = (row + 0.5) * stepY;
                const pt = visualToPagePoint(vx, vy, box, rot);
                drawMixedText(page, config.text, pt.x, pt.y, config.size, cjk, fonts.asciiFont,
                    wmColor, { cjkFontAvailable: fonts.cjkFontAvailable, opacity: config.opacity, rotate: fonts.degrees(config.angle + pt.rotOffset), centerX: true });
            }
        }
    }

    function resetWatermarkSettings() {
        document.getElementById('watermarkText').value = '機密';
        document.getElementById('watermarkLayout').value = 'center';
        document.getElementById('watermarkColor').value = 'red';
        document.getElementById('watermarkSize').value = 40;
        document.getElementById('watermarkOpacity').value = 18;
        document.getElementById('watermarkAngle').value = 45;
        document.getElementById('watermarkRange').value = '';
        showNotification('✅ 浮水印設定已重設', 'success');
    }

    // ------------------------------------------------------
    // 復原／重做
    // ------------------------------------------------------

    // 只複製「會變動的結構」：檔案本體與縮圖 data URL 都共用參考，
    // 所以一份快照的額外記憶體約等於頁數 × 幾十 bytes。
    function makeSnapshot() {
        return {
            pdfFiles: pdfFiles.map(file => (file ? {
                ...file,
                pages: file.pages.map(p => ({ ...p })),
            } : file)),
            selectedPages: selectedPages.map(p => ({ ...p })),
        };
    }

    function applySnapshot(snapshot) {
        pdfFiles = snapshot.pdfFiles.map(file => (file ? { ...file, pages: file.pages.map(p => ({ ...p })) } : file));
        selectedPages = snapshot.selectedPages.map(p => ({ ...p }));
    }

    function updateHistoryButtons() {
        const undoBtn = document.getElementById('undoBtn');
        const redoBtn = document.getElementById('redoBtn');
        if (undoBtn) {
            undoBtn.disabled = undoStack.length === 0;
            undoBtn.textContent = `↶ 復原${undoStack.length ? ` (${undoStack.length})` : ''}`;
        }
        if (redoBtn) {
            redoBtn.disabled = redoStack.length === 0;
            redoBtn.textContent = `↷ 重做${redoStack.length ? ` (${redoStack.length})` : ''}`;
        }
    }

    // 包裝一次「編輯」：先記下變更前的狀態，跑完後補上變更後的狀態，
    // 然後依範圍重繪與排程保存。一次呼叫就是一個 undo 步驟，前後的配對不可能漏掉。
    // label 相同且在 HISTORY_MERGE_MS 內會合併成一步（例如拖曳排序或連續旋轉）。
    function applyEdit(label, fn, opts = {}) {
        const { renderSource = true, renderTarget = true, renderFiles = true } = opts;
        const collecting = historyDepth === 0 && !isRestoringSession;
        if (collecting) {
            const now = Date.now();
            const canMerge = label && label === lastHistoryLabel && (now - lastHistoryAt) < HISTORY_MERGE_MS;
            if (!canMerge) {
                undoStack.push({ snapshot: makeSnapshot(), label, after: null });
                if (undoStack.length > HISTORY_LIMIT) undoStack.shift();
                redoStack = [];
            }
            lastHistoryLabel = label;
            lastHistoryAt = now;
        }
        historyDepth++;
        try {
            fn();
        } finally {
            historyDepth--;
        }
        if (collecting) {
            const top = undoStack[undoStack.length - 1];
            if (top) top.after = makeSnapshot();
        }
        if (renderFiles) updateFileList();
        if (renderSource) renderSourcePages();
        if (renderTarget) renderSelectedPages();
        updateSelectedCountInfo();
        updateTargetSelectedInfo();
        updateHistoryButtons();
        scheduleSessionSave();
    }

    function restoreSnapshot(snapshot) {
        historyDepth++;
        try {
            applySnapshot(snapshot);
            updateFileList();
            renderSourcePages();
            renderSelectedPages();
            updateSelectedCountInfo();
            updateTargetSelectedInfo();
            updateQuickSelectFileOptions();
        } finally {
            historyDepth--;
        }
        updateHistoryButtons();
        scheduleSessionSave();
    }

    function undo() {
        if (undoStack.length === 0) {
            showNotification('沒有可以復原的動作了', 'info');
            return;
        }
        lastHistoryLabel = null;
        lastHistoryAt = 0;
        const entry = undoStack.pop();
        redoStack.push(entry);
        restoreSnapshot(entry.snapshot); // 回到「動作發生前」
        showNotification(`↶ 已復原${entry.label ? `：${entry.label}` : ''}`, 'success');
    }

    function redo() {
        if (redoStack.length === 0) {
            showNotification('沒有可以重做的動作了', 'info');
            return;
        }
        lastHistoryLabel = null;
        lastHistoryAt = 0;
        const entry = redoStack.pop();
        undoStack.push(entry);
        // redo 要回到「動作發生後」，所以用當時記下的 after 快照
        restoreSnapshot(entry.after || entry.snapshot);
        showNotification(`↷ 已重做${entry.label ? `：${entry.label}` : ''}`, 'success');
    }

    function resetHistory() {
        undoStack = [];
        redoStack = [];
        lastHistoryLabel = null;
        lastHistoryAt = 0;
        updateHistoryButtons();
    }

    // ------------------------------------------------------
    // 工作階段保存（IndexedDB）
    // 讓不小心重新整理／關掉分頁時，已載入的檔案與編排還在。
    // ------------------------------------------------------

    function openSessionDb() {
        return new Promise((resolve, reject) => {
            if (typeof indexedDB === 'undefined') { reject(new Error('no indexedDB')); return; }
            const req = indexedDB.open(SESSION_DB, 1);
            req.onupgradeneeded = () => {
                const db = req.result;
                if (!db.objectStoreNames.contains(SESSION_STORE)) db.createObjectStore(SESSION_STORE);
            };
            req.onsuccess = () => resolve(req.result);
            req.onerror = () => reject(req.error);
        });
    }

    function idbRequest(req) {
        return new Promise((resolve, reject) => {
            req.onsuccess = () => resolve(req.result);
            req.onerror = () => reject(req.error);
        });
    }

    async function idbPut(key, value) {
        const db = await openSessionDb();
        try {
            const tx = db.transaction(SESSION_STORE, 'readwrite');
            await idbRequest(tx.objectStore(SESSION_STORE).put(value, key));
        } finally { db.close(); }
    }

    async function idbGet(key) {
        const db = await openSessionDb();
        try {
            const tx = db.transaction(SESSION_STORE, 'readonly');
            return await idbRequest(tx.objectStore(SESSION_STORE).get(key));
        } finally { db.close(); }
    }

    async function idbDelete(key) {
        const db = await openSessionDb();
        try {
            const tx = db.transaction(SESSION_STORE, 'readwrite');
            await idbRequest(tx.objectStore(SESSION_STORE).delete(key));
        } finally { db.close(); }
    }

    // 組出可寫入 IndexedDB 的工作階段
    async function buildSessionPayload() {
        const files = [];
        for (const file of pdfFiles) {
            if (!file || !file.file) continue;
            let bytes = fileBytesCache.get(file.file);
            if (!bytes || !bytes.buffer || bytes.buffer.byteLength === 0) {
                bytes = new Uint8Array(await file.file.arrayBuffer());
                fileBytesCache.set(file.file, bytes);
            }
            files.push({
                name: file.name,
                bytes,
                outline: file.outline || [],
                keptPageNums: file.pages.map(p => p.pageNum),
                sourceRotations: file.pages.map(p => p.sourceRotation || 0),
            });
        }
        const getVal = (id) => { const el = document.getElementById(id); return el ? el.value : undefined; };
        const getChecked = (id) => !!(document.getElementById(id) || {}).checked;
        return {
            version: 1,
            savedAt: Date.now(),
            files,
            selectedPages: selectedPages.map(p => {
                if (!p) return p;
                const { thumb, ...rest } = p;
                return rest;
            }),
            view: { viewMode, thumbnailSize, targetViewMode, targetThumbnailSize },
            tocSettings: {
                addToc: addTocCheckbox.checked,
                tocMainTitleSize: getVal('tocMainTitleSize'),
                tocSectionSize: getVal('tocSectionSize'),
                tocItemTitleSize: getVal('tocItemTitleSize'),
                tocPageNumSize: getVal('tocPageNumSize'),
                tocLineHeight: getVal('tocLineHeight'),
                addBookmarks: getChecked('addBookmarksCheckbox'),
                enableSplit: getChecked('enableSplitCheckbox'),
                splitNameFormat: getVal('splitNameFormat'),
                splitPadWidth: getVal('splitPadWidth'),
                enableImposition: getChecked('enableImpositionCheckbox'),
                impositionNUp: getVal('impositionNUpSelect'),
                impositionSheetSize: getVal('impositionSheetSizeSelect'),
                impositionOrder: getVal('impositionOrderSelect'),
                impositionSaddle: getChecked('impositionSaddleCheckbox'),
                impositionBorder: getChecked('impositionBorderCheckbox'),
                enableLayout: getChecked('enableLayoutCheckbox'),
                layoutFit: getVal('layoutFitSelect'),
                layoutMargin: getVal('layoutMarginInput'),
                enableCompress: getChecked('enableCompressCheckbox'),
                compressLevel: getVal('compressLevelSelect'),
                uniformSize: getVal('uniformSizeSelect'),
                addMarks: getChecked('addMarksCheckbox'),
                headerFormat: getVal('headerFormat'),
                headerPosition: getVal('headerPosition'),
                footerFormat: getVal('footerFormat'),
                footerPosition: getVal('footerPosition'),
                pageNumberFormat: getVal('pageNumberFormat'),
                pageNumberPosition: getVal('pageNumberPosition'),
                pageNumberMargin: getVal('pageNumberMargin'),
                pageNumberSize: getVal('pageNumberSize'),
                addWatermark: getChecked('addWatermarkCheckbox'),
                watermarkText: getVal('watermarkText'),
                watermarkLayout: getVal('watermarkLayout'),
                watermarkColor: getVal('watermarkColor'),
                watermarkSize: getVal('watermarkSize'),
                watermarkOpacity: getVal('watermarkOpacity'),
                watermarkAngle: getVal('watermarkAngle'),
                watermarkRange: getVal('watermarkRange'),
            },
        };
    }

    // 清掉工作階段：不只要刪資料，還要停掉自動保存，
    // 否則已經排程的 debounce 會在刪除之後又把狀態寫回來（實測就是這樣蓋回去的）。
    async function clearSession() {
        // 不只要刪資料，還要停掉自動保存：已經排程的 debounce、以及正在飛的寫入，
        // 只要晚一步落地就會把剛刪掉的工作階段又寫回來（實測就是這樣蓋回去的）。
        sessionEnabled = false;
        sessionDirty = false;
        if (sessionSaveTimer) { clearTimeout(sessionSaveTimer); sessionSaveTimer = null; }
        sessionSavePending = false;
        if (sessionSavePromise) { try { await sessionSavePromise; } catch (e) {} }
        await idbDelete(SESSION_KEY).catch(() => {});
        // 刪除落地後才恢復自動保存，之後的新編輯照常保存
        sessionEnabled = true;
    }

    // 立即寫入（測試與 beforeunload 用）。成功回傳 true。
    async function flushSessionSave() {
        if (!sessionEnabled) return false;
        if (pdfFiles.length === 0) { // 檔案都移除了：舊內容不能留在磁碟上，下次也不該再問要不要還原
            sessionDirty = false;
            await idbDelete(SESSION_KEY).catch(() => {});
            return false;
        }
        try {
            // 先用 File.size 判斷：超過上限就不必把整份檔案讀進記憶體（還會被快取住）才放棄
            const totalBytes = pdfFiles.reduce((n, f) => n + ((f && f.file && f.file.size) || 0), 0);
            if (totalBytes > SESSION_MAX_DOC_BYTES) {
                if (!sessionSizeWarned) showNotification('⚠️ 檔案較大，已停止自動保存工作階段（不影響操作）', 'info');
                sessionSizeWarned = true; // 只提醒一次；移除大檔後會自動恢復保存
                return false;
            }
            const payload = await buildSessionPayload();
            await idbPut(SESSION_KEY, payload);
            sessionDirty = false;
            return true;
        } catch (error) {
            console.error('保存工作階段失敗：', error);
            sessionEnabled = false;
            return false;
        }
    }

    function scheduleSessionSave() {
        if (!sessionEnabled || isRestoringSession) return;
        sessionDirty = true;
        if (sessionSaveTimer) clearTimeout(sessionSaveTimer);
        sessionSaveTimer = setTimeout(() => {
            sessionSaveTimer = null;
            if (sessionSaveInFlight) { sessionSavePending = true; return; }
            sessionSaveInFlight = true;
            sessionSavePromise = flushSessionSave().finally(() => {
                sessionSaveInFlight = false;
                sessionSavePromise = null;
                if (sessionSavePending) { sessionSavePending = false; scheduleSessionSave(); }
            });
        }, SESSION_SAVE_DEBOUNCE_MS);
    }

    // 啟動時詢問是否還原上次的工作階段
    async function maybeRestoreSession() {
        let payload = null;
        try {
            payload = await idbGet(SESSION_KEY);
        } catch (error) {
            return; // 沒有 IndexedDB 或讀不到就當作沒有工作階段
        }
        if (!payload || !Array.isArray(payload.files) || payload.files.length === 0) return;

        const when = payload.savedAt ? new Date(payload.savedAt).toLocaleString() : '上次';
        const names = payload.files.map(f => f.name).join('、');
        const ok = await askConfirm(`偵測到上次的工作階段（${names}，${when}）。要還原嗎？`);
        if (!ok) { await clearSession(); return; }

        const fileList = payload.files.map(f => new File([f.bytes], f.name, { type: 'application/pdf' }));
        isRestoringSession = true;
        setProgress('⏳ 正在還原上次的工作階段...');
        try {
            // 用既有的載入流程重建縮圖，再套回編排
            await handleFiles(fileList);
            // 有檔案沒載回來時 fileIndex 會錯位，套用編排只會對到錯的頁
            if (pdfFiles.length !== payload.files.length) throw new Error('部分檔案無法重新載入');

            const allPagesByFile = pdfFiles.map(file => new Map(file.pages.map(pg => [pg.pageNum, pg])));
            payload.files.forEach((f, index) => {
                const file = pdfFiles[index];
                if (!file) return;
                file.outline = f.outline || [];
                file.outlineMap = buildOutlineLookup(file.outline);
                if (Array.isArray(f.keptPageNums)) {
                    const byNum = allPagesByFile[index];
                    const restored = [];
                    f.keptPageNums.forEach((pn, idx) => {
                        const pg = byNum.get(pn);
                        if (!pg) return;
                        if (Array.isArray(f.sourceRotations) && typeof f.sourceRotations[idx] === 'number') {
                            pg.sourceRotation = f.sourceRotations[idx];
                        }
                        restored.push(pg);
                    });
                    file.pages = restored;
                } else if (Array.isArray(f.sourceRotations)) {
                    file.pages.forEach((pg, idx) => {
                        if (typeof f.sourceRotations[idx] === 'number') pg.sourceRotation = f.sourceRotations[idx];
                    });
                }
            });

            selectedPages = (payload.selectedPages || []).map(p => {
                if (!p) return p;
                const copy = { ...p };
                if (copy.type === 'page') {
                    const map = allPagesByFile[copy.fileIndex];
                    const srcPage = map ? map.get(copy.pageNum) : null;
                    const rawThumb = srcPage ? srcPage.thumb : copy.thumb;
                    copy.thumb = isUsableDataUrl(rawThumb) ? rawThumb : null;
                    if (srcPage && srcPage.contentBox !== undefined) copy.contentBox = srcPage.contentBox;
                } else {
                    copy.thumb = isUsableDataUrl(copy.thumb) ? copy.thumb : null;
                }
                return copy;
            });

            if (payload.view) {
                viewMode = payload.view.viewMode || viewMode;
                thumbnailSize = payload.view.thumbnailSize || thumbnailSize;
                targetViewMode = payload.view.targetViewMode || targetViewMode;
                targetThumbnailSize = payload.view.targetThumbnailSize || targetThumbnailSize;
            }
            if (payload.tocSettings) {
                const s = payload.tocSettings;
                const setVal = (id, value) => {
                    if (value === undefined || value === null) return;
                    const el = document.getElementById(id);
                    if (el) el.value = value;
                };
                const setCheckPanel = (checkId, panel, checked) => {
                    const box = document.getElementById(checkId);
                    if (box) {
                        box.checked = !!checked;
                        if (panel) panel.style.display = box.checked ? 'block' : 'none';
                    }
                };
                setCheckPanel('addTocCheckbox', tocSettingsPanel, s.addToc);
                setVal('tocMainTitleSize', s.tocMainTitleSize);
                setVal('tocSectionSize', s.tocSectionSize);
                setVal('tocItemTitleSize', s.tocItemTitleSize);
                setVal('tocPageNumSize', s.tocPageNumSize);
                setVal('tocLineHeight', s.tocLineHeight);
                const bmBox = document.getElementById('addBookmarksCheckbox');
                if (bmBox) bmBox.checked = !!s.addBookmarks;
                setCheckPanel('enableSplitCheckbox', splitSettingsPanel, s.enableSplit);
                setVal('splitNameFormat', s.splitNameFormat);
                setVal('splitPadWidth', s.splitPadWidth);
                setCheckPanel('enableImpositionCheckbox', impositionSettingsPanel, s.enableImposition);
                setVal('impositionNUpSelect', s.impositionNUp);
                setVal('impositionSheetSizeSelect', s.impositionSheetSize);
                setVal('impositionOrderSelect', s.impositionOrder);
                const saddleBox = document.getElementById('impositionSaddleCheckbox');
                if (saddleBox) saddleBox.checked = !!s.impositionSaddle;
                const borderBox = document.getElementById('impositionBorderCheckbox');
                if (borderBox) borderBox.checked = !!s.impositionBorder;
                syncSaddleNUpDisabled();

                // 舊版工作階段存的是 addPageNumbers，沒有 addMarks 時沿用它的值
                const marksChecked = s.addMarks !== undefined ? !!s.addMarks : !!s.addPageNumbers;
                setCheckPanel('addMarksCheckbox', marksSettingsPanel, marksChecked);
                setCheckPanel('addWatermarkCheckbox', watermarkSettingsPanel, s.addWatermark);
                setCheckPanel('enableLayoutCheckbox', layoutSettingsPanel, s.enableLayout);
                setVal('layoutFitSelect', s.layoutFit);
                setVal('layoutMarginInput', s.layoutMargin);
                setVal('uniformSizeSelect', s.uniformSize);
                setCheckPanel('enableCompressCheckbox', compressSettingsPanel, s.enableCompress);
                setVal('compressLevelSelect', s.compressLevel);
                setVal('headerFormat', s.headerFormat);
                setVal('headerPosition', s.headerPosition);
                setVal('footerFormat', s.footerFormat);
                setVal('footerPosition', s.footerPosition);
                setVal('pageNumberFormat', s.pageNumberFormat);
                setVal('pageNumberPosition', s.pageNumberPosition);
                setVal('pageNumberMargin', s.pageNumberMargin);
                setVal('pageNumberSize', s.pageNumberSize);
                setVal('watermarkText', s.watermarkText);
                setVal('watermarkLayout', s.watermarkLayout);
                setVal('watermarkColor', s.watermarkColor);
                setVal('watermarkSize', s.watermarkSize);
                setVal('watermarkOpacity', s.watermarkOpacity);
                setVal('watermarkAngle', s.watermarkAngle);
                setVal('watermarkRange', s.watermarkRange);
            }
            setViewMode(viewMode);
            setThumbnailSize(thumbnailSize);
            setTargetViewMode(targetViewMode);
            setTargetThumbnailSize(targetThumbnailSize);
            updateFileList();
            renderSourcePages();
            renderSelectedPages();
            updateSelectedCountInfo();
            updateTargetSelectedInfo();
            resetHistory(); // 還原後不讓使用者 undo 回上一個工作階段
            setProgress(`✅ 已還原 ${pdfFiles.length} 個檔案、${selectedPages.length} 個成品項目`, 'success', 3000);
        } catch (error) {
            console.error('還原工作階段失敗：', error);
            showNotification('⚠️ 還原工作階段失敗，已略過。', 'error');
            if (progressTimer) { clearTimeout(progressTimer); progressTimer = null; }
            progress.classList.remove('active', 'success', 'error');
        } finally {
            isRestoringSession = false;
        }
    }

    // ------------------------------------------------------
    // 書籤大綱（Outlines）
    // ------------------------------------------------------

    // 把書籤的目的地解析成頁碼索引。dest 可能是名稱字串或陣列，
    // 用文件自己的解析器處理才不會漏掉 /Names、/Dests 這些間接指向。
    async function resolveOutlinePageIndex(pdf, dest) {
        if (dest === undefined || dest === null) return null;
        try {
            const resolved = typeof dest === 'string' ? await pdf.getDestination(dest) : dest;
            if (!Array.isArray(resolved) || resolved.length === 0) return null;
            const index = await pdf.getPageIndex(resolved[0]);
            return Number.isInteger(index) ? index : null;
        } catch (e) {
            return null;
        }
    }

    // 讀出整份文件的書籤，攤平成 [{title, pageIndex, level}]（依文件順序，level 從 0 起算）。
    // 沒有書籤、或讀取失敗都回傳空陣列，不能讓它影響檔案載入。
    async function extractOutline(pdf) {
        try {
            const raw = await pdf.getOutline();
            if (!Array.isArray(raw) || raw.length === 0) return [];
            const flat = [];
            const walk = async (items, level) => {
                for (const item of items || []) {
                    const title = (item && item.title ? String(item.title) : '').trim();
                    const pageIndex = await resolveOutlinePageIndex(pdf, item && item.dest);
                    // 對不到頁的書籤先略過：等於用不到的錨點，留著只會讓後續對位更亂
                    if (title && pageIndex !== null) flat.push({ title, pageIndex, level });
                    if (item && item.items) await walk(item.items, level + 1);
                }
            };
            await walk(raw, 0);
            return flat;
        } catch (error) {
            console.error('讀取書籤大綱失敗（不影響載入）：', error);
            return [];
        }
    }

    // { 頁碼索引 -> {title, level} }，供預填目錄使用
    function buildOutlineLookup(flat) {
        const byPage = new Map();
        for (const entry of flat) byPage.set(entry.pageIndex, { title: entry.title, level: entry.level });
        return byPage;
    }

    // 抽取頁面全文（座標、字級）與標題，一次 getTextContent 完成。
    // 以 viewport.transform 轉換座標，旋轉頁的 y 仍維持由上而下、x 由左而右。
    async function extractPageInfo(page, pageNum) {
        let items = [];
        try {
            const textContent = await page.getTextContent();
            if (textContent && textContent.items) {
                const viewport = page.getViewport({ scale: 1 });
                const utilTransform = (typeof pdfjsLib !== 'undefined' && pdfjsLib.Util && pdfjsLib.Util.transform)
                    ? pdfjsLib.Util.transform : null;
                items = textContent.items
                    .map(item => {
                        const tx = (item.transform && utilTransform)
                            ? utilTransform(viewport.transform, item.transform)
                            : null;
                        const x = tx ? tx[4] : (item.transform ? item.transform[4] : 0);
                        const y = tx ? tx[5] : (item.transform ? viewport.height - item.transform[5] : 0);
                        return {
                            s: item.str ? item.str.trim() : '',
                            x,
                            y,
                            w: item.width || 0,
                            h: item.height || (tx ? Math.hypot(tx[2], tx[3]) : 0),
                        };
                    })
                    .filter(it => it.s.length > 0);
            }
        } catch (error) {
            console.error(`Error extracting text from page ${pageNum}:`, error);
        }
        return { title: buildTitleFromItems(items, pageNum), items: items };
    }

    // 同一行的文字片段依間距接起來：一字一片段或拆字排版的英文，不會變成 "C h a p t e r"
    function joinLineItems(line) {
        let text = line[0].s;
        for (let i = 1; i < line.length; i++) {
            const prev = line[i - 1], cur = line[i];
            const gap = cur.x - (prev.x + prev.w);
            text += (gap > Math.max(prev.h, cur.h) * 0.2 ? ' ' : '') + cur.s;
        }
        return text;
    }

    // 中文字旁的空白都拿掉（「預 算 說 明」→「預算說明」），其餘連續空白收成一個，英文字詞間的空白才留得住
    const CJK_CHAR = '[\\u2E80-\\u9FFF\\uF900-\\uFAFF\\uFE30-\\uFE4F\\uFF00-\\uFFEF]';
    const SPACES_NEAR_CJK = new RegExp(`\\s+(?=${CJK_CHAR})|(?<=${CJK_CHAR})\\s+`, 'g');
    function normalizeTitleSpaces(s) {
        return s.replace(SPACES_NEAR_CJK, '').replace(/\s+/g, ' ').trim();
    }

    function buildTitleFromItems(items, pageNum) {        if (items.length === 0) return `Page ${pageNum}`;

        // 依位置排序：y 小（靠頁頂）在前，同行依 x 排序
        const sorted = [...items].sort((a, b) => a.y - b.y || a.x - b.x);
        const lines = [];
        let currentLine = [sorted[0]];
        for (let i = 1; i < sorted.length; i++) {
            if (Math.abs(sorted[i].y - currentLine[0].y) < 5) {
                currentLine.push(sorted[i]);
            } else {
                lines.push(currentLine.sort((a, b) => a.x - b.x));
                currentLine = [sorted[i]];
            }
        }
        lines.push(currentLine.sort((a, b) => a.x - b.x));

        let title = `Page ${pageNum}`;
        if (lines.length > 0 && lines[0].length > 0) {
            let titleLineText = joinLineItems(lines[0]);
            if (lines.length > 1 && lines[1].length > 0) {
                const firstLineY = lines[0][0].y;
                const firstLineHeight = lines[0][0].h;
                const secondLineY = lines[1][0].y;
                if (Math.abs(firstLineY - secondLineY) < firstLineHeight * 1.8) {
                    titleLineText += ' ' + joinLineItems(lines[1]);
                }
            }

            let cleanedTitle = titleLineText;
            // --- Title cleaning logic ---
            if (!/^\d+\s*年度/.test(cleanedTitle.trim())) {
                cleanedTitle = cleanedTitle.replace(/^[\d\s.\-•]+\s*/, '');
            }
            const stopChars = ['一、', '二、', '（一）', '附註', '說明：', '中華民國'];
            for (const char of stopChars) {
                const pos = cleanedTitle.indexOf(char);
                if (pos > 0) cleanedTitle = cleanedTitle.substring(0, pos).trim();
            }
            const specialRe = /(說明|表|情形)(?=\s|$|[（(：:、，。])/g;
            let earliestEnd = -1;
            let match;
            while ((match = specialRe.exec(cleanedTitle)) !== null) {
                if (match.index >= 2) {
                    earliestEnd = match.index + match[1].length;
                    break;
                }
            }
            if (earliestEnd !== -1) {
                cleanedTitle = cleanedTitle.substring(0, earliestEnd);
            }
            cleanedTitle = normalizeTitleSpaces(cleanedTitle);
            if (cleanedTitle.length > 70) {
                cleanedTitle = cleanedTitle.substring(0, 70) + '...';
            }
            // --- End Title cleaning logic ---

            if (cleanedTitle) title = cleanedTitle;
        }
        return title;
    }

    // 這個小節標題後面還有內容頁嗎？（沒有內容頁的小節在產出的目錄上不會出現）
    function isMeaningfulDivider(items, index) {
        const item = items[index];
        if (!item || item.type !== 'divider') return false;
        for (let i = index + 1; i < items.length; i++) {
            if (!items[i]) continue;
            return items[i].type !== 'divider';
        }
        return false;
    }

    // 移除「後面沒有內容頁」的小節標題：來源頁被刪掉後，小節會變成空章節。
    function pruneOrphanDividers(items) {
        return items.filter((item, index) => {
            if (!item || item.type !== 'divider') return true;
            return isMeaningfulDivider(items, index);
        });
    }

    function updateFileList() {
        fileList.innerHTML = pdfFiles.map((file, index) => `
            <li class="file-list-item">
                <span>${esc(file.name)}</span>
                <button type="button" class="btn btn-danger" onclick="removeFile(${index})">✕</button>
            </li>
        `).join('');
        updateQuickSelectFileOptions();
    }

    async function removeFile(index) {
        const file = pdfFiles[index];
        // 若該檔頁面已在右側成品中，提醒使用者
        const usedByTarget = selectedPages.some(p => p.type !== 'divider' && p.fileIndex === index);
        if (usedByTarget && !(await askConfirm(`「${file ? file.name : '此檔案'}」有頁面在右側成品中，移除後會一併從成品刪除。確定移除嗎？`))) {
            return;
        }
        applyEdit('移除來源檔案', () => {
            pdfFiles.splice(index, 1);
            lastSourceClickGlobalIndex = null;
            selectedPages = selectedPages.filter(p => p.fileIndex !== index).map(p => {
                if (p.fileIndex > index) p.fileIndex--;
                return p;
            });
            selectedPages = pruneOrphanDividers(selectedPages);
        });
    }

    function clearAllFiles() {
        if (pdfFiles.length === 0) return;
        const clearBtn = document.getElementById('clearFilesBtn');
        if (!clearFilesConfirmMode) {
            clearFilesConfirmMode = true;
            clearBtn.classList.add('confirm-mode');
            clearBtn.textContent = '🗑️ 確定清除所有檔案？';
            if (clearFilesTimer) clearTimeout(clearFilesTimer);
            clearFilesTimer = setTimeout(() => {
                clearFilesTimer = null;
                clearFilesConfirmMode = false;
                clearBtn.classList.remove('confirm-mode');
                clearBtn.textContent = '🗑️ 清除所有檔案';
            }, 3000);
            return;
        }
        if (clearFilesTimer) { clearTimeout(clearFilesTimer); clearFilesTimer = null; }
        clearFilesConfirmMode = false;
        clearBtn.classList.remove('confirm-mode');
        clearBtn.textContent = '🗑️ 清除所有檔案';
        fileInput.value = '';
        // 釋放預覽/生成的暫存資源
        finalPdfBytes = null;
        lastExportZip = null;
        if (previewModal.open) previewModal.close();
        pdfFiles = [];
        selectedPages = [];
        lastSourceClickGlobalIndex = null;
        resetHistory(); // 全部清掉之後沒有東西可以復原了
        updateFileList();
        renderSourcePages();
        renderSelectedPages();
        updateSelectedCountInfo();
        updateTargetSelectedInfo();
        clearSession();
    }

    // ======================================================
    // === 邏輯區塊：左側來源面板 (Source Panel)
    // ======================================================

    function setViewMode(mode) {
        viewMode = mode;
        document.getElementById('gridViewBtn').classList.toggle('active', mode === 'grid');
        document.getElementById('listViewBtn').classList.toggle('active', mode === 'list');
        renderSourcePages();
    }

    function setThumbnailSize(size) {
        thumbnailSize = size;
        sourcePanel.classList.remove('size-small', 'size-medium', 'size-large', 'size-xlarge');
        sourcePanel.classList.add(`size-${size}`);
        
        document.querySelectorAll('#size-toggle button').forEach(btn => {
            btn.classList.toggle('active', btn.dataset.size === size);
        });
    }

    function renderSourcePages() {
        if (sourceObserver) { sourceObserver.disconnect(); sourceObserver = null; }
        sourceRenderToken++;

        if (pdfFiles.length === 0) {
            sourcePages.innerHTML = '<div class="empty-message"><span class="empty-icon">📂</span>尚未載入任何 PDF 檔案<div class="empty-hint">將 PDF 拖曳到視窗任意位置<br>或點擊左側「選擇檔案」按鈕</div></div>';
            const selectAllSource = document.getElementById('selectAllSource');
            if (selectAllSource) selectAllSource.checked = false; // 避免全選框殘留勾選態
            return;
        }
        // 先建立「骨架」：只放縮圖佔位，捲到可見範圍才由 IntersectionObserver 塞入 <img>。
        // 之前是一次組出所有頁面的 <img src="data:..."> 大字串，500 頁的文件會產生近 500 個
        // 數十 KB 的字串與屬性，主執行緒會被字串串接卡住好幾秒。
        sourcePages.innerHTML = pdfFiles.map((file, fileIndex) => {
            if (!file) return '';
            const itemType = viewMode === 'grid' ? 'grid' : 'list';
            const pagesHtml = file.pages
                .map((page, pageIndex) => renderPageItem(fileIndex, pageIndex, itemType))
                .join('');
            const listClass = viewMode === 'grid' ? 'pages-grid' : 'pages-list';
            return `<div class="pdf-file"><div class="pdf-file-header"><div class="pdf-file-name">${esc(file.name || 'Unknown File')}</div></div><div class="${listClass}">${pagesHtml}</div></div>`;
        }).join('');

        setupSourceLazyRender();
    }

    // 骨架：data-page-key 與勾選框先出來（互動不受影響），縮圖之後才補。
    function renderPageItem(fileIndex, pageIndex, type) {
        if (!pdfFiles[fileIndex] || !pdfFiles[fileIndex].pages[pageIndex]) return '';
        const page = pdfFiles[fileIndex].pages[pageIndex];

        const checkedAttr = page.isChecked ? 'checked' : '';
        const checkedClass = page.isChecked ? 'checked' : '';

        const clickAction = `onclick="toggleSourceCheck(${fileIndex}, ${pageIndex}, event)"`;
        const checkboxAction = `onclick="event.stopPropagation(); toggleSourceCheck(${fileIndex}, ${pageIndex}, event)"`;
        const key = `${fileIndex}_${pageIndex}`;

        if (type === 'grid') {
            return `
                <div class="page-item ${checkedClass}" data-page-key="${key}" ${clickAction}>
                    <input type="checkbox" class="page-checkbox" ${checkedAttr} ${checkboxAction}>
                    <div class="page-thumb" data-pending="1">
                        <div class="thumb-placeholder"></div>
                    </div>
                    <div class="page-number">第 ${page.pageNum} 頁</div> 
                </div>`;
        }
        const title = esc(page.firstLine || `Page ${page.pageNum}`);
        return `
                <div class="page-list-item ${checkedClass}" data-page-key="${key}" ${clickAction} title="${title}">
                    <input type="checkbox" class="page-checkbox" ${checkedAttr} ${checkboxAction}>
                    <div class="list-thumb-wrapper" data-pending="1">
                        <div class="thumb-placeholder"></div>
                    </div>
                    <div class="page-list-text">${title}</div>
                    <div class="page-list-number">第 ${page.pageNum} 頁</div>
                </div>`;
    }

    // 把單一骨架換成真正的縮圖（可重複呼叫，已渲染過就自動跳過）
    // 傳進來的可能是骨架本身（[data-pending="1"]）或它所屬的頁面項目。
    function fillSourceThumb(target) {
        const itemEl = target && target.closest ? (target.closest('.page-item, .page-list-item') || target) : null;
        if (!itemEl || !itemEl.dataset) return;
        const wrapper = itemEl.querySelector('[data-pending="1"]');
        if (!wrapper) return; // 已經渲染過
        const [fileIndexStr, pageIndexStr] = (itemEl.dataset.pageKey || '').split('_');
        const fileIndex = Number(fileIndexStr);
        const pageIndex = Number(pageIndexStr);
        const page = pdfFiles[fileIndex] && pdfFiles[fileIndex].pages[pageIndex];
        if (!page) return;

        const rotationStyle = `transform: rotate(${(page.sourceRotation || 0) % 360}deg); transition: transform 0.3s;`;
        // 不要在這裡寫 width:100%：清單模式的縮圖框只有 34×44，會被這條規則覆蓋成扁細的一條。
        // 尺寸交給 CSS（grid 用 width:100%，list 用 max-width/max-height + object-fit: contain）。
        wrapper.innerHTML = page.thumb
            ? `<img class="page-thumb-img" src="${page.thumb}" alt="第 ${page.pageNum} 頁縮圖" decoding="async" style="${rotationStyle}">`
            : `<div class="thumb-fallback" style="${rotationStyle}">無法預覽</div>`;
        delete wrapper.dataset.pending;
    }

    function setupSourceLazyRender() {
        const skeletons = Array.from(sourcePages.querySelectorAll('[data-pending="1"]'));
        if (skeletons.length === 0) return;
        const token = sourceRenderToken;

        if (typeof IntersectionObserver === 'undefined') {
            skeletons.forEach(fillSourceThumb); // 老瀏覽器：直接全部渲染
            return;
        }

        // 先把「目前可視範圍內」的縮圖同步補上。
        // IntersectionObserver 的回呼只在下一次繪製幀才跑，若完全依賴它，剛載入完那一瞬間
        // 畫面會是空的（截圖與自動化測試尤其明顯）。getBoundingClientRect() 會強制 layout，
        // 之後就能用座標自行判斷可見性。
        const rootRect = sourcePages.getBoundingClientRect();
        const viewTop = rootRect.top - 400;
        const viewBottom = rootRect.bottom + 400;
        const rest = [];
        for (const el of skeletons) {
            const rect = el.getBoundingClientRect();
            if (rect.bottom >= viewTop && rect.top <= viewBottom) {
                fillSourceThumb(el);
            } else {
                rest.push(el);
            }
        }
        if (rest.length === 0) return;

        sourceObserver = new IntersectionObserver((entries) => {
            if (token !== sourceRenderToken) { sourceObserver.disconnect(); return; }
            for (const entry of entries) {
                if (!entry.isIntersecting) continue;
                fillSourceThumb(entry.target);
                sourceObserver.unobserve(entry.target);
            }
        }, { root: sourcePages, rootMargin: '400px 0px' });
        rest.forEach(el => sourceObserver.observe(el));
    }

    // 核心選取邏輯 (支援 Shift)
    function toggleSourceCheck(fileIndex, pageIndex, event) {
        if (!pdfFiles[fileIndex] || !pdfFiles[fileIndex].pages[pageIndex]) return;
        
        const currentGlobalIndex = getGlobalPageIndex(fileIndex, pageIndex);
        const targetPage = pdfFiles[fileIndex].pages[pageIndex];

        // 判斷是否按住了 Shift 鍵，且之前有點擊過有效的位置
        if (event && event.shiftKey && lastSourceClickGlobalIndex !== null) {
            
            // 1. 先改變「當前點擊頁面」的狀態
            targetPage.isChecked = !targetPage.isChecked;
            const targetState = targetPage.isChecked; 

            // 2. 計算範圍
            const start = Math.min(lastSourceClickGlobalIndex, currentGlobalIndex);
            const end = Math.max(lastSourceClickGlobalIndex, currentGlobalIndex);

            // 3. 迴圈設定狀態
            for (let i = start; i <= end; i++) {
                const pos = getPageByGlobalIndex(i);
                if (pos) {
                    pdfFiles[pos.fileIndex].pages[pos.pageIndex].isChecked = targetState;
                }
            }
            lastSourceClickGlobalIndex = currentGlobalIndex;
            syncSourceCheckDom();
        } else {
            // 一般單點：就地更新該項目，避免整面重繪造成閃爍
            targetPage.isChecked = !targetPage.isChecked;
            lastSourceClickGlobalIndex = currentGlobalIndex;
            const thumbEl = document.querySelector(`[data-page-key="${fileIndex}_${pageIndex}"]`);
            const itemEl = thumbEl && thumbEl.closest('.page-item, .page-list-item');
            if (itemEl) {
                itemEl.classList.toggle('checked', targetPage.isChecked);
                const cb = itemEl.querySelector('.page-checkbox');
                if (cb) cb.checked = targetPage.isChecked;
            } else {
                renderSourcePages();
            }
        }
        updateSelectedCountInfo();
    }

    function toggleSelectAllSource(checkbox) {
        const isChecked = checkbox.checked;
        pdfFiles.forEach(file => {
            file.pages.forEach(page => {
                page.isChecked = isChecked;
            });
        });
        syncSourceCheckDom();
        updateSelectedCountInfo();
    }

    // --- 批次操作 (Source) ---

    function batchAddToTarget() {
        if (!pdfFiles.some(file => file && file.pages.some(p => p.isChecked))) {
            showNotification('⚠️ 請先勾選要加入的頁面', 'info');
            return;
        }
        let addedCount = 0;
        applyEdit('加入右側', () => {
            pdfFiles.forEach((file, fIndex) => {
                file.pages.forEach((page, pIndex) => {
                    if (page.isChecked) {
                        selectedPages.push({
                            type: 'page',
                            fileIndex: fIndex,
                            pageNum: page.pageNum,
                            fileName: file.name,
                            thumb: page.thumb,
                            firstLine: page.firstLine,
                            // 來源書籤（若該頁有被書籤指到）：預填目錄與寫入成品書籤都用得到
                            sourceTitle: page.sourceTitle || null,
                            level: page.sourceLevel || 0,
                            contentBox: page.contentBox === undefined ? undefined : page.contentBox,
                            rotation: page.sourceRotation || 0
                        });
                        addedCount++;
                    }
                });
            });
        }, { renderSource: false, renderFiles: false });
        showNotification(`✅ 已加入 ${addedCount} 個頁面到右側`, 'success');
        const container = document.getElementById('selectedPages');
        container.scrollTop = container.scrollHeight;
    }

    async function batchDeleteFromSource() {
        let deletedCount = 0;
        let hasSelection = false;
        pdfFiles.forEach(f => f.pages.forEach(p => { if(p.isChecked) hasSelection = true; }));

        if (!hasSelection) {
            showNotification('⚠️ 請先勾選要刪除的頁面', 'info');
            return;
        }

        if (!await askConfirm("確定要從來源列表中刪除選取的頁面嗎？")) return;

        applyEdit('刪除來源頁面', () => {
            // 必須在 applyEdit 裡才改資料：快照在 fn 之前拍，先改就無法復原
            const newPdfFiles = [];
            const indexMap = new Map(); // 舊 fileIndex -> 新 fileIndex（整檔刪除時右側索引須重排）
            pdfFiles.forEach((file, oldIndex) => {
                const remainingPages = file.pages.filter(p => {
                    if (p.isChecked) {
                        deletedCount++;
                        return false;
                    }
                    return true;
                });
                if (remainingPages.length > 0) {
                    file.pages = remainingPages;
                    indexMap.set(oldIndex, newPdfFiles.length);
                    newPdfFiles.push(file);
                }
            });
            pdfFiles = newPdfFiles;
            lastSourceClickGlobalIndex = null;
            selectedPages = selectedPages.filter(p => p.type === 'divider' || p.type === 'blank' || indexMap.has(p.fileIndex));
            selectedPages.forEach(p => { if (p.type === 'page') p.fileIndex = indexMap.get(p.fileIndex); });
            // 來源被刪光的小節標題會變成孤兒（後面沒有內容頁），留著只會讓目錄多出空章節。
            selectedPages = pruneOrphanDividers(selectedPages);
            document.getElementById('selectAllSource').checked = false;
        });
        showNotification(`🗑️ 已刪除 ${deletedCount} 個頁面`, 'success');
    }

    function batchRotateSource(deg) {
        if (!pdfFiles.some(file => file.pages.some(p => p.isChecked))) {
            showNotification('⚠️ 請先勾選要旋轉的頁面 (左側來源)', 'info');
            return;
        }
        let rotatedCount = 0;
        applyEdit('旋轉來源頁面', () => {
            pdfFiles.forEach(file => {
                file.pages.forEach(page => {
                    if (!page.isChecked) return;
                    page.sourceRotation = ((page.sourceRotation || 0) + deg + 360) % 360;
                    rotatedCount++;
                });
            });
        }, { renderSource: false, renderTarget: false, renderFiles: false });
        applySourceRotationDom();
        showNotification(`↻ 已旋轉 ${rotatedCount} 個頁面`, 'success');
    }

    // --- 快速選取 (Source) ---

    function updateQuickSelectFileOptions() {
        const qsFileSelect = document.getElementById('qsFileSelect');
        if (!qsFileSelect) return;

        qsFileSelect.innerHTML = '';
        if (pdfFiles.length === 0) {
            const option = document.createElement('option');
            option.value = "-1"; option.text = "-- 請先載入檔案 --";
            qsFileSelect.appendChild(option);
            return;
        }

        const allOption = document.createElement('option');
        allOption.value = "-1"; allOption.text = "📂 所有已載入檔案";
        qsFileSelect.appendChild(allOption);

        pdfFiles.forEach((file, index) => {
            const option = document.createElement('option');
            option.value = index;
            option.text = `📄 ${index + 1}. ${file.name}`;
            qsFileSelect.appendChild(option);
        });
    }

    // 智慧勾選：以「取代」語意運作（等於一次篩選），
    // 只作用在選定的檔案上；沒被選到的檔案維持原狀，避免跨檔誤清。
    async function applyQuickSelection() {
        const fileIndexStr = document.getElementById('qsFileSelect').value;
        const type = document.getElementById('qsTypeSelect').value;
        const targetFileIndex = parseInt(fileIndexStr);

        if (pdfFiles.length === 0) {
            showNotification('請先載入 PDF 檔案', 'error');
            return;
        }

        const targetFiles = targetFileIndex === -1
            ? pdfFiles.map((file, index) => ({ file, index }))
            : (pdfFiles[targetFileIndex] ? [{ file: pdfFiles[targetFileIndex], index: targetFileIndex }] : []);

        if (targetFiles.length === 0) {
            showNotification('沒有符合條件的頁面', 'info');
            return;
        }

        // 先問一次，讓「取代」不會靜默吃掉使用者手動勾的頁面
        const alreadyChecked = targetFiles.reduce((n, { file }) => n + file.pages.filter(p => p.isChecked).length, 0);
        if (alreadyChecked > 0) {
            const scopeName = targetFileIndex === -1 ? '所有檔案' : `「${pdfFiles[targetFileIndex].name}」`;
            // eslint-disable-next-line no-alert
            const ok = await askConfirm(`${scopeName} 目前有 ${alreadyChecked} 頁已勾選，套用智慧勾選會先清除這些勾選。要繼續嗎？`);
            if (!ok) return;
        }

        let matchCount = 0;
        applyEdit('智慧勾選（來源）', () => {
            for (const { file } of targetFiles) {
                file.pages.forEach((page, pIndex) => {
                    const pageNum = page.pageNum;
                    let shouldCheck = false;
                    switch (type) {
                        case 'all': shouldCheck = true; break;
                        case 'odd': shouldCheck = (pageNum % 2 !== 0); break;
                        case 'even': shouldCheck = (pageNum % 2 === 0); break;
                        case 'first': shouldCheck = (pIndex === 0); break;
                        case 'last': shouldCheck = (pIndex === file.pages.length - 1); break;
                        case 'blank':
                            shouldCheck = page.contentBox === null ||
                                (page.contentBox === undefined && page.firstLine === `Page ${pageNum}`);
                            break;
                    }
                    page.isChecked = shouldCheck;
                    if (shouldCheck) matchCount++;
                });
            }
        }, { renderSource: false, renderTarget: false, renderFiles: false });

        syncSourceCheckDom();
        updateSelectedCountInfo();

        if (matchCount > 0) {
            showNotification(`已勾選 ${matchCount} 個頁面`, 'success');
        } else {
            showNotification('沒有符合條件的頁面（原有勾選已清除）', 'info');
        }
    }

    function clearAllSourceChecks() {
        pdfFiles.forEach(file => {
            file.pages.forEach(page => page.isChecked = false);
        });
        document.getElementById('selectAllSource').checked = false;
        syncSourceCheckDom();
        updateSelectedCountInfo();
    }

    // ======================================================
    // === 邏輯區塊：右側成品面板 (Target Panel)
    // ======================================================

    function setTargetViewMode(mode) {
        targetViewMode = mode;
        document.getElementById('targetGridViewBtn').classList.toggle('active', mode === 'grid');
        document.getElementById('targetListViewBtn').classList.toggle('active', mode === 'list');
        renderSelectedPages();
    }

    function setTargetThumbnailSize(size) {
        targetThumbnailSize = size;
        const container = document.getElementById('targetPanel');
        container.classList.remove('size-small', 'size-medium', 'size-large', 'size-xlarge');
        container.classList.add(`size-${size}`);
        
        document.querySelectorAll('#target-size-toggle button').forEach(btn => {
            btn.classList.toggle('active', btn.dataset.size === size);
        });
    }

    function renderSelectedPages() {
        if (selectedPages.length === 0) {
            selectedPagesContainer.className = 'selected-pages list-view';
            selectedPagesContainer.innerHTML = '<div class="empty-message"><span class="empty-icon">📋</span>尚未選擇任何頁面<div class="empty-hint">在左側勾選頁面後，點「➕ 加入右側」<br>或使用「⚡ 智慧勾選」快速選取</div></div>';
            const selectAllTarget = document.getElementById('selectAllTarget');
            if (selectAllTarget) selectAllTarget.checked = false; // 避免全選框殘留勾選態
            updateTargetSelectedInfo();
            return;
        }

        // 版面（list 的 flex-column 與 grid 的 CSS Grid）統一由 CSS class 控制
        selectedPagesContainer.className = `selected-pages ${targetViewMode}-view`;

        selectedPagesContainer.innerHTML = selectedPages.map((item, index) => {
             if (!item) return '';
             
             // 分隔線
             if (item.type === 'divider') {
                // 分隔線在任何模式下都應該佔滿整行
                // 「後面沒有內容頁」的小節不會出現在目錄上，先在畫面上標示出來。
                const empty = !isMeaningfulDivider(selectedPages, index);
                return `
                    <div class="selected-divider-item${empty ? ' empty-section' : ''}" data-index="${index}"
                         title="${empty ? '這個小節後面沒有內容頁，不會出現在產出的目錄上' : '小節標題'}">
                        <span class="drag-handle">::</span>
                         <div class="selected-divider-title">${esc(item.firstLine || 'New Section')}${empty ? '（空章節，不列入目錄）' : ''}</div>
                        <div class="page-actions">
                            <button type="button" class="btn btn-danger" onclick="removeSelectedPage(${index})">✕</button>
                        </div>
                    </div>`;
            }

            // 一般頁面
            const isBlank = item.type === 'blank';
            const title = esc(item.firstLine || (isBlank ? '空白頁' : `Page ${item.pageNum || '?'}`));
            const source = isBlank ? '插入的空白頁' : esc(`${item.fileName || 'Unknown File'} - 第 ${item.pageNum || '?'} 頁`);
            const fallbackText = isBlank ? '空白頁' : '無法預覽';
            const checkedAttr = item.isChecked ? 'checked' : '';
            const checkedClass = item.isChecked ? 'checked' : '';
            const rotationStyle = `transform: rotate(${item.rotation || 0}deg);`;
            const clickAction = `onclick="toggleTargetCheck(${index})"`;

            if (targetViewMode === 'grid') {
                return `
                <div class="selected-page-item grid-item ${checkedClass}" data-index="${index}" ${clickAction}>
                    <input type="checkbox" class="page-checkbox" ${checkedAttr} onclick="event.stopPropagation(); toggleTargetCheck(${index})">
                    <div class="canvas-wrapper">
                        ${item.thumb
                            ? `<img class="page-thumb-img" src="${item.thumb}" alt="第 ${index + 1} 張縮圖" loading="lazy" decoding="async" style="${rotationStyle}">`
                            : `<div class="thumb-fallback" style="${rotationStyle}">${fallbackText}</div>`}
                    </div>
                    <div class="page-info-grid">
                        <div class="page-num-badge">${index + 1}</div>
                        <div class="page-title-grid" title="${title}">${title}</div>
                    </div>
                </div>`;
            } else {
                // List Item 需要佔滿整行寬度
                return `
                <div class="selected-page-item list-item ${checkedClass}" data-index="${index}" ${clickAction}>
                    <span class="drag-handle">::</span>
                    <input type="checkbox" class="page-checkbox" ${checkedAttr} onclick="event.stopPropagation(); toggleTargetCheck(${index})">
                    <div class="list-thumb-wrapper">
                        ${item.thumb
                            ? `<img class="page-thumb-img" src="${item.thumb}" alt="第 ${index + 1} 張縮圖" loading="lazy" decoding="async" style="${rotationStyle}">`
                            : `<div class="thumb-fallback" style="${rotationStyle}">${fallbackText}</div>`}
                    </div>
                    <div class="selected-page-info">
                        <div class="selected-page-title">${index + 1}. ${title}</div>
                        <div class="selected-page-source">${source}</div>
                    </div>
                </div>`;
            }
        }).join('');

        // 縮圖是 data URL，由 <img> 直接呈現
        updateTargetSelectedInfo();
    }

    function toggleTargetCheck(index) {
        if (!selectedPages[index]) return;
        const checked = selectedPages[index].isChecked = !selectedPages[index].isChecked;
        const itemEl = selectedPagesContainer.querySelector(`[data-index="${index}"]`);
        if (itemEl) {
            itemEl.classList.toggle('checked', checked);
            const cb = itemEl.querySelector('.page-checkbox');
            if (cb) cb.checked = checked;
        } else {
            renderSelectedPages();
        }
        updateTargetSelectedInfo();
    }

    function toggleSelectAllTarget(checkbox) {
        const checked = checkbox.checked;
        selectedPages.forEach(p => {
            if (p.type !== 'divider') p.isChecked = checked;
        });
        syncTargetCheckDom();
        updateTargetSelectedInfo();
    }

    // --- 批次操作 (Target) ---

    function batchDeleteFromTarget() {
        if (!selectedPages.some(p => p && p.type !== 'divider' && p.isChecked)) {
            showNotification('請先勾選右側頁面', 'info');
            return;
        }
        const initialLen = selectedPages.length;
        applyEdit('從成品刪除頁面', () => {
            // 小節分隔線沒有 isChecked，不能被當成「未勾選」而意外刪掉；
            // 勾選語意只針對內容頁，分隔線一律保留。
            selectedPages = selectedPages.filter(p => p && (p.type === 'divider' || !p.isChecked));
        }, { renderSource: false, renderFiles: false });
        showNotification(`已從右側移除 ${initialLen - selectedPages.length} 頁`, 'success');
    }

    function batchRotateTarget(deg) {
        if (!selectedPages.some(p => p && p.isChecked && p.type !== 'divider')) {
            showNotification('請先勾選右側頁面', 'info');
            return;
        }
        applyEdit('旋轉成品頁面', () => {
            selectedPages.forEach(p => {
                if (p.isChecked && p.type !== 'divider') {
                    const current = p.rotation || 0;
                    p.rotation = (current + deg + 360) % 360;
                }
            });
        }, { renderSource: false, renderTarget: false, renderFiles: false });
        applyTargetRotationDom();
    }

    function removeSelectedPage(index) {
        applyEdit('移除單一頁面', () => {
            selectedPages.splice(index, 1);
        }, { renderSource: false, renderFiles: false });
    }

    // 與左側一致：智慧勾選＝一次篩選（取代現有勾選）。
    // 小節分隔線不佔「第幾張」的序號，所以頁序以內容頁自己的位置計算。
    async function applyTargetQuickSelection() {
        const type = document.getElementById('qsTargetTypeSelect').value;
        const pageItems = selectedPages.filter(p => p && p.type !== 'divider');
        if (pageItems.length === 0) {
            showNotification('右側還沒有任何頁面', 'info');
            return;
        }

        const alreadyChecked = selectedPages.filter(p => p && p.type !== 'divider' && p.isChecked).length;
        if (alreadyChecked > 0) {
            const ok = await askConfirm(`右側目前有 ${alreadyChecked} 頁已勾選，套用智慧勾選會先清除這些勾選。要繼續嗎？`);
            if (!ok) return;
        }

        let count = 0;
        applyEdit('智慧勾選（成品）', () => {
            pageItems.forEach((item, pos) => {
                let shouldCheck = false;
                switch (type) {
                    case 'all': shouldCheck = true; break;
                    case 'odd': shouldCheck = (pos % 2 === 0); break;   // 第 1,3,5... 張
                    case 'even': shouldCheck = (pos % 2 === 1); break;  // 第 2,4,6... 張
                    case 'first': shouldCheck = (pos === 0); break;
                    case 'last': shouldCheck = (pos === pageItems.length - 1); break;
                    case 'blank':
                        shouldCheck = item.type === 'blank' || item.contentBox === null ||
                            (item.contentBox === undefined && !!item.firstLine && /^Page \d+$/.test(item.firstLine));
                        break;
                }
                item.isChecked = shouldCheck;
                if (shouldCheck) count++;
            });
        }, { renderSource: false, renderTarget: false, renderFiles: false });

        syncTargetCheckDom();
        updateTargetSelectedInfo();
        showNotification(count > 0 ? `已勾選右側 ${count} 個頁面` : '沒有符合條件的頁面（原有勾選已清除）', count > 0 ? 'success' : 'info');
    }

    function clearSelectedPages() {
        if (selectedPages.length === 0) return;
        const btn = document.getElementById('clearSelectedBtn');
        if (!clearSelectedConfirmMode) {
            clearSelectedConfirmMode = true;
            btn.classList.add('confirm-mode');
            btn.textContent = '確定清空全部？';
            if (clearSelectedTimer) clearTimeout(clearSelectedTimer);
            clearSelectedTimer = setTimeout(() => {
                clearSelectedTimer = null;
                clearSelectedConfirmMode = false;
                btn.classList.remove('confirm-mode');
                btn.textContent = '🗑️ 清空全部';
            }, 3000);
            return;
        }
        if (clearSelectedTimer) { clearTimeout(clearSelectedTimer); clearSelectedTimer = null; }
        clearSelectedConfirmMode = false;
        btn.classList.remove('confirm-mode');
        btn.textContent = '🗑️ 清空全部';
        applyEdit('清空成品', () => {
            selectedPages = [];
        }, { renderSource: false, renderFiles: false });
    }

    async function addSectionDivider() {
        const title = await askText("請輸入小節標題：");
        if (title && title.trim()) {
            applyEdit('新增小節', () => {
                selectedPages.push({
                    type: 'divider',
                    firstLine: title.trim(),
                    id: Date.now()
                });
            }, { renderSource: false, renderFiles: false });
        }
    }

    // 空白頁：插在最後一個勾選的頁面之後，沒有勾選就加在最後。
    // firstLine 留空，才不會被當成目錄／書籤項目。
    function insertBlankPage() {
        let at = selectedPages.length;
        for (let i = selectedPages.length - 1; i >= 0; i--) {
            if (selectedPages[i] && selectedPages[i].isChecked) { at = i + 1; break; }
        }
        applyEdit('插入空白頁', () => {
            selectedPages.splice(at, 0, { type: 'blank', firstLine: null, thumb: null, rotation: 0 });
        }, { renderSource: false, renderFiles: false });
    }

    // 實際看得到的尺寸：CropBox 再套上 /Rotate
    function visibleSize(page) {
        const { width, height } = page.getCropBox();
        return page.getRotation().angle % 180 === 0 ? [width, height] : [height, width];
    }

    // 空白頁的尺寸跟前一頁一樣，沒有前一頁就用 A4
    function addBlankPdfPage(doc, prevPage, rotation) {
        const page = doc.addPage(prevPage ? visibleSize(prevPage) : [595.28, 841.89]);
        page.setRotation(PDFLib.degrees(rotation || 0));
        return page;
    }

    // ======================================================
    // === 邏輯區塊：拖曳排序 (Drag & Drop)
    // ======================================================

    // 使用 SortableJS：grid/list 皆準確，支援觸控與動畫。綁在容器上，初始化一次即可
    function setupDragAndDrop() {
        Sortable.create(selectedPagesContainer, {
            animation: 150,
            draggable: '.selected-page-item, .selected-divider-item',
            ghostClass: 'dragging',
            onEnd: (evt) => {
                if (evt.oldIndex === evt.newIndex) return;
                applyEdit('調整頁面順序', () => {
                    const [movedItem] = selectedPages.splice(evt.oldIndex, 1);
                    selectedPages.splice(evt.newIndex, 0, movedItem);
                }, { renderSource: false, renderFiles: false });
            }
        });
    }

    // ======================================================
    // === 邏輯區塊：目錄編輯 (TOC Editor)
    // ======================================================

    // 縮排 ↔ 階層：行首每 2 個空白算一層（上限 5 層，避免誤貼大段空白爆掉）
    // 目錄編輯器的行首語法：[roman-lower] 之類的標記代表「從這裡開始用這個編號方案」，
    // 只有頁面行會有作用；標記本身不佔行數。
    function schemeFromLine(rawLine) {
        // 標記後只吃掉一個分隔空白：其餘空白（以及標記前的空白）是縮排，代表階層
        const match = String(rawLine).match(/^([ \t]*)\[([a-z-]+)\][ \t]?/i);
        if (!match) return { scheme: null, rest: rawLine };
        const key = match[2].toLowerCase();
        if (!NUMBERING_SCHEMES[key]) return { scheme: null, rest: rawLine };
        return { scheme: key, rest: match[1] + String(rawLine).slice(match[0].length) };
    }

    function levelFromIndent(line) {
        const match = line.match(/^[ \t]*/);
        const indent = match ? match[0].replace(/\t/g, '  ').length : 0;
        return Math.min(5, Math.floor(indent / 2));
    }

    function openTocEditor() {
        const pageItems = selectedPages.filter(p => p && p.type !== 'divider');
        if (pageItems.length === 0) {
            showNotification('請先選擇至少一個頁面才能編輯目錄。', 'info');
            return;
        }
        const titles = pageItems
            .map(p => {
                // 有指定編號方案時帶出標記，使用者才看得到目前設定
                const tag = p.scheme ? `[${p.scheme}] ` : '';
                const label = p.firstLine || (p.type === 'blank' ? '(空白頁)' : `Page ${p.pageNum || '?'}`);
                return tag + '  '.repeat(p.level || 0) + label;
            })
            .join('\n');
        tocTextarea.value = titles;
        tocModal.showModal();
    }

    function closeTocEditor() {
        tocModal.close();
    }

    // 用來源 PDF 的書籤大綱預填目錄：這是「不用一行一行手打」的關鍵。
    // 以每頁的原始頁碼去對照來源書籤（書籤是標在頁上的，跟加入順序無關）。
    function prefillTocFromSource() {
        const pageItems = selectedPages.filter(p => p && p.type !== 'divider');
        if (pageItems.length === 0) {
            showNotification('請先選擇至少一個頁面。', 'info');
            return;
        }
        let hitCount = 0;
        const lines = pageItems.map(item => {
            const file = pdfFiles[item.fileIndex];
            const info = (item.type === 'page' && file && file.outlineMap && item.pageNum)
                ? file.outlineMap.get(item.pageNum - 1)
                : null;
            if (info) hitCount++;
            // 有來源書籤就用它（含階層），沒有的頁面沿用目前的標題、不縮排
            if (info) return '  '.repeat(info.level) + info.title;
            return item.firstLine || (item.type === 'blank' ? '(空白頁)' : `Page ${item.pageNum || '?'}`);
        });
        tocTextarea.value = lines.join('\n');
        if (hitCount === 0) {
            showNotification('來源 PDF 沒有書籤，已保留目前的標題。', 'info');
        } else {
            showNotification(`✅ 已帶入 ${hitCount}/${pageItems.length} 頁的來源書籤`, 'success');
        }
    }

    function saveToc() {
        const rawLines = tocTextarea.value.split('\n');
        const pageItems = selectedPages.filter(p => p && p.type !== 'divider');
        // 貼上時常多出結尾空行：只在行數超過時才去掉，刻意清空的最後一行不受影響
        while (rawLines.length > pageItems.length && rawLines[rawLines.length - 1].trim() === '') rawLines.pop();
        if (rawLines.length !== pageItems.length) {
            showNotification(`錯誤：目錄行數 (${rawLines.length}) 與選擇的頁數 (${pageItems.length}) 不符。`, 'error');
            return;
        }
        let titleIndex = 0;
        applyEdit('編輯目錄', () => {
            selectedPages.forEach(item => {
                if (item && item.type !== 'divider') {
                    const raw = rawLines[titleIndex] || '';
                    // 行首的 [scheme] 標記決定編號方案（同一小節內沿用，不佔行數）
                    const parsed = schemeFromLine(raw);
                    if (parsed.scheme) item.scheme = parsed.scheme;
                    else delete item.scheme;
                    const title = parsed.rest.replace(/^[ \t]+/, '').trim();
                    if (item.type === 'blank' && (title === '' || title === '(空白頁)')) {
                        item.firstLine = null;
                    } else {
                        item.firstLine = title || `Page ${item.pageNum || '?'}`;
                    }
                    item.level = levelFromIndent(parsed.rest);
                    titleIndex++;
                }
            });
        }, { renderSource: false, renderFiles: false });
        closeTocEditor();
    }

    function resetTocSettings() {
        document.getElementById('tocMainTitleSize').value = 20;
        document.getElementById('tocSectionSize').value = 14;
        document.getElementById('tocItemTitleSize').value = 12;
        document.getElementById('tocPageNumSize').value = 12;
        document.getElementById('tocLineHeight').value = 20;
        showNotification('✅ 已重設為預設值', 'success');
    }

    // ======================================================
    // === 邏輯區塊：PDF 生成與下載 (Generation)
    // ======================================================

    async function downloadGeneratedPDF() {
        if (!finalPdfBytes) {
            showNotification("沒有可下載的 PDF 檔案。", 'error');
            return;
        }

        const blob = new Blob([finalPdfBytes], { type: 'application/pdf' });
        const defaultFileName = `重組後的PDF_${todayText()}.pdf`;
        const answer = await askText("請確認檔案名稱：", defaultFileName);
        if (answer === null) return;
        const safeName = sanitizeFileName(answer.trim() || defaultFileName);
        downloadBlob(blob, /\.pdf$/i.test(safeName) ? safeName : safeName + '.pdf');
        closePreview();
    }

    function closePreview() {
        // 資源清理統一在 previewModal 的 'close' 事件處理
        if (previewModal.open) previewModal.close();
    }

    // 混合字型繪製：ASCII 用 Helvetica（抽取正確），CJK 用思源黑體。
    // 原因：pdf-lib + fontkit 對 CJK 字型的 ASCII 子集化會產生錯誤 glyph 對映
    // （渲染正常，但搜尋/複製會得到亂碼），拆開用標準字型則完全正常。
    // 內建字型沒有的符號：有相近的就換，純裝飾的（表情符號、Office 的私用區項目符號）略過；
    // 文字、標點、貨幣、數學符號會影響意思，保留方框並在生成後提示
    const GLYPH_SUBSTITUTES = {
        '☑': '✓', '✔': '✓', '✅': '✓', '☐': '□', '⬜': '□',
        '☒': '×', '✗': '×', '✘': '×', '✖': '×', '❌': '×',
        '►': '▶', '➜': '→', '➔': '→', '➡': '→', '⭐': '★',
    };

    function splitMixedRuns(text) {
        const runs = [];
        let cur = null;
        for (let ch of text) {
            // 控制字元（貼上的 Tab、壞 PDF 抽出的 \u0001…）Helvetica 編不了，會讓整份生成失敗
            if (ch < ' ' || ch === '\x7F') ch = ' ';
            if (ch > '\x7F' && cjkCodePoints && !cjkCodePoints.has(ch.codePointAt(0))) {
                if (GLYPH_SUBSTITUTES[ch]) ch = GLYPH_SUBSTITUTES[ch];
                else if (/\s/.test(ch)) ch = ' ';
                else if (!/[\p{L}\p{N}\p{P}\p{Sm}\p{Sc}]/u.test(ch)) continue;
            }
            const isAscii = ch.codePointAt(0) <= 0x7F;
            if (!cur || cur.ascii !== isAscii) {
                cur = { ascii: isAscii, s: ch };
                runs.push(cur);
            } else {
                cur.s += ch;
            }
        }
        return runs;
    }

    function mixedTextWidth(text, size, cjkFont, asciiFont) {
        let w = 0;
        for (const run of splitMixedRuns(text)) {
            w += (run.ascii ? asciiFont : cjkFont).widthOfTextAtSize(run.s, size);
        }
        return w;
    }

    // 沒有中文字型時的保險：Helvetica 只認 WinAnsi，遇到中文會直接丟錯。
    // 若放任它丟，該行會整條消失（錯誤被上層 catch 吞掉），使用者只看到空目錄；
    // 這裡主動換成 '?' 並在前面統一提一次警告。
    function sanitizeWinAnsi(text) {
        return String(text).replace(/[^\x20-\x7E\u00A0-\u00FF]/g, '?');
    }

    // opts.opacity / opts.rotate 直接轉給 drawText（浮水印與旋轉頁面標記用）。
    // opts.centerX：把 (x, y) 當成中心點，沿旋轉方向量出起點並逐段推進，避免旋轉多段文字斷裂。
    function drawMixedText(page, text, x, y, size, cjkFont, asciiFont, color, opts = {}) {
        const { cjkFontAvailable = true, opacity, rotate, centerX = false } = opts;
        const safeText = cjkFontAvailable ? String(text) : sanitizeWinAnsi(text);
        const runs = splitMixedRuns(safeText);
        const extra = {};
        if (typeof opacity === 'number') extra.opacity = opacity;
        if (rotate) extra.rotate = rotate;

        const angleDeg = (rotate && typeof rotate.angle === 'number') ? rotate.angle : 0;
        const rad = angleDeg * Math.PI / 180;
        const cos = Math.cos(rad);
        const sin = Math.sin(rad);

        let cx = x;
        let cy = y;
        let totalWidth = 0;
        if (centerX) {
            for (const run of runs) {
                const font = run.ascii ? asciiFont : cjkFont;
                try { totalWidth += font.widthOfTextAtSize(run.s, size); } catch (e) { /* 量不到就當 0 */ }
            }
            cx = x - (totalWidth / 2) * cos;
            cy = y - (totalWidth / 2) * sin;
        }
        let drawnWidth = 0;
        for (const run of runs) {
            const font = run.ascii ? asciiFont : cjkFont;
            if (!run.ascii && cjkCodePoints) {
                for (const ch of run.s) if (!cjkCodePoints.has(ch.codePointAt(0))) missingGlyphs.add(ch);
            }
            page.drawText(run.s, { x: cx, y: cy, size: size, font: font, color: color, ...extra });
            const w = font.widthOfTextAtSize(run.s, size);
            cx += w * cos;
            cy += w * sin;
            drawnWidth += w;
        }
        return drawnWidth; // 回傳總寬度
    }

    // ------------------------------------------------------
    // 把目錄寫成 PDF 書籤大綱（閱讀器左側的原生導覽）
    // ------------------------------------------------------

    // 中文書籤必須用 UTF-16BE + BOM 的 hex 字串：PDFString 走的是 PDFDocEncoding，
    // 直接塞中文會在閱讀器裡變成亂碼（實測會得到 ", à" 這種字）。
    function pdfTextString(text, PDFString, PDFHexString) {
        const str = String(text == null ? '' : text);
        if (/^[\x00-\x7F]*$/.test(str)) return PDFString.of(str);
        const bytes = [0xFE, 0xFF];
        for (const ch of str) {
            const cp = ch.codePointAt(0);
            if (cp < 0x10000) {
                bytes.push(cp >> 8, cp & 0xFF);
            } else {
                const v = cp - 0x10000;
                const hi = 0xD800 + (v >> 10), lo = 0xDC00 + (v & 0x3FF);
                bytes.push(hi >> 8, hi & 0xFF, lo >> 8, lo & 0xFF);
            }
        }
        return PDFHexString.of(bytes.map(b => b.toString(16).padStart(2, '0')).join(''));
    }

    // 把 [{title, level, page}] 攤平清單組成樹狀大綱節點。
    // 先配置 PDFRef 再互相連結：pdf-lib 的 context.obj() 遇到 PDFRef 會保留參考，
    // 但直接放未註冊的物件會被深拷貝，Next/Prev 的循環參考就會斷掉。
    function buildOutlineTree(doc, entries, PDFString, PDFHexString) {
        if (!entries || entries.length === 0) return null;
        const ctx = doc.context;
        // 傳進來的 level 是「目錄頁的縮排層級」，最淺的一項不一定是 0
        // （有小節標題時，內容頁是從 1 起算）。書籤樹必須以最淺的那一項當第 0 層，
        // 否則每一項都會因為「找不到 level-1 的父節點」而全部變成頂層。
        const minLevel = entries.reduce((min, entry, index) => (index === 0 ? (entry.level || 0) : Math.min(min, entry.level || 0)), 0);
        let prevLevel = 0;
        const items = entries.map((entry, index) => {
            const normalized = (entry.level || 0) - minLevel;
            const clamped = index === 0 ? 0 : Math.max(0, Math.min(normalized, prevLevel + 1));
            prevLevel = clamped;
            return {
                title: entry.title,
                level: clamped,
                dest: entry.page || null,
                ref: ctx.nextRef(),
                childIndexes: [],
            };
        });

        // 用堆疊把節點掛到正確的父層：stack 的最後一個是「目前的父節點」。
        // 只回到 stack[level-1] 上面，所以不會產生空的父層；level 0 就是頂層。
        const roots = [];
        const stack = []; // stack[i] = 第 i 層目前開啟的節點
        items.forEach((item) => {
            stack.length = Math.min(stack.length, item.level);
            if (item.level > 0 && stack.length === item.level) {
                stack[item.level - 1].childIndexes.push(item);
            } else {
                roots.push(item);
            }
            stack[item.level] = item;
        });

        const outlineRef = ctx.nextRef();
        const descendants = (item) => item.childIndexes.reduce((n, c) => n + 1 + descendants(c), 0);

        const write = (item, parentRef, prevRef, nextRef) => {
            const dict = {
                Title: pdfTextString(item.title, PDFString, PDFHexString),
                Parent: parentRef,
            };
            // 目標頁在成品裡可能被旋轉，用 'Fit' 讓閱讀器自己算，最可預期
            if (item.dest && item.dest.ref) dict.Dest = [item.dest.ref, 'Fit'];
            if (prevRef) dict.Prev = prevRef;
            if (nextRef) dict.Next = nextRef;
            if (item.childIndexes.length > 0) {
                dict.First = item.childIndexes[0].ref;
                dict.Last = item.childIndexes[item.childIndexes.length - 1].ref;
                dict.Count = descendants(item);
            }
            ctx.assign(item.ref, ctx.obj(dict));
        };

        const linkList = (siblings, parentRef) => {
            siblings.forEach((item, index) => {
                write(item, parentRef, siblings[index - 1] ? siblings[index - 1].ref : null,
                    siblings[index + 1] ? siblings[index + 1].ref : null);
                if (item.childIndexes.length > 0) linkList(item.childIndexes, item.ref);
            });
        };
        linkList(roots, outlineRef);

        ctx.assign(outlineRef, ctx.obj({
            Type: 'Outlines',
            First: roots[0].ref,
            Last: roots[roots.length - 1].ref,
            Count: roots.reduce((n, r) => n + 1 + descendants(r), 0),
        }));
        return outlineRef;
    }

    async function loadCjkFontBytes() {
        if (cachedCjkFontBytes) return cachedCjkFontBytes;
        const fontUrl = './fonts/NotoSansTC-Regular.ttf';
        const res = await fetch(fontUrl);
        if (!res.ok) throw new Error(`字型檔案 (${fontUrl}) 載入失敗！ status: ${res.status}`);
        const bytes = new Uint8Array(await res.arrayBuffer());
        cachedCjkFontBytes = bytes;
        return bytes;
    }

    function hasNonAscii(str) {
        return /[^\x00-\x7F]/.test(String(str || ''));
    }

    async function prepareFonts(doc, needCjk) {
        const { StandardFonts } = PDFLib;
        const asciiFont = await doc.embedFont(StandardFonts.Helvetica);
        if (!needCjk) {
            return { customFont: null, asciiFont, cjkFont: asciiFont, cjkFontAvailable: false };
        }
        try {
            if (typeof fontkit === 'undefined') throw new Error('fontkit 函式庫載入失敗');
            const fontBytes = await loadCjkFontBytes();
            doc.registerFontkit(fontkit);
            const customFont = await doc.embedFont(fontBytes, { subset: true });
            cjkCodePoints = cjkCodePoints || new Set(customFont.getCharacterSet());
            return { customFont, asciiFont, cjkFont: customFont, cjkFontAvailable: true };
        } catch (fontError) {
            console.error('中文字型載入失敗:', fontError);
            if (!warnedCjkUnavailable) {
                warnedCjkUnavailable = true;
                showNotification('警告：無法載入中文字型，中文將以「?」呈現。', 'error');
            }
            return { customFont: null, asciiFont, cjkFont: asciiFont, cjkFontAvailable: false };
        }
    }

    async function generatePDF() {
        if (isGenerating) return;
        if (typeof PDFLib === 'undefined' || typeof PDFLib.PDFDocument === 'undefined') {
            console.error("PDFLib not available in generatePDF");
            showNotification("錯誤：無法生成 PDF，編輯函式庫載入失敗。", 'error');
            return;
        }

        const { PDFDocument, rgb, PDFName, degrees } = PDFLib;

        // 生成要跑好幾秒，途中使用者仍可移除檔案、復原、排序；用快照才不會拿到別份檔案的頁
        const { pdfFiles, selectedPages } = makeSnapshot();
        const pageItems = selectedPages.filter(p => p && p.type !== 'divider');
        if (pageItems.length === 0) {
            setProgress('⚠️ 請至少選擇一個頁面', 'error', 3000);
            return;
        }

        isGenerating = true;
        warnedCjkUnavailable = false;
        missingGlyphs.clear();
        const generateBtn = document.getElementById('generateBtn');
        if (generateBtn) generateBtn.disabled = true;

        try {
            setProgress('⏳ 正在準備生成 PDF...');

            const addToc = addTocCheckbox.checked;
            const addMarks = !!(document.getElementById('addMarksCheckbox') || {}).checked;
            const marksConfig = addMarks ? readMarksConfig() : [];
            const addWatermark = !!(document.getElementById('addWatermarkCheckbox') || {}).checked;
            const wmConfig = addWatermark ? readWatermarkConfig() : { enabled: false };
            const wmRangeSpec = (document.getElementById('watermarkRange') || {}).value || '';
            const layoutConfig = readLayoutConfig();
            const impositionConfig = readImpositionConfig();
            const splitConfig = readSplitConfig();
            const compressConfig = readCompressConfig();
            const addBookmarks = !!(document.getElementById('addBookmarksCheckbox') || {}).checked;

            const dateText = todayText();
            const skipped = []; // 無法處理而沒進輸出的頁，結束時一起告知
            const reportSkipped = () => setProgress('⚠️ 已生成，但' + [
                skipped.length > 0 && `略過了 ${skipped.length} 頁：${skipped.slice(0, 5).join('、')}${skipped.length > 5 ? '…' : ''}`,
                missingGlyphs.size > 0 && `內建字型沒有這些字，會印成方框：${[...missingGlyphs].slice(0, 10).join('、')}${missingGlyphs.size > 10 ? '…' : ''}`,
            ].filter(Boolean).join('；'), 'error');

            // 建立 PDF-Lib 來源文件快取（拆檔與單檔模式共用）
            const pdfLibDocCache = new Map();

            // --- 依小節拆成多檔（打包 ZIP 下載）---
            // 直接走拆檔分支，避免先組完一整份單檔再丟棄
            if (splitConfig.enabled) {
                setProgress('正在拆成多檔...');
                const groups = groupPagesBySection(selectedPages);
                const names = buildSplitFileNames(groups, splitConfig, dateText);
                const zipped = [];
                for (let i = 0; i < groups.length; i++) {
                    setProgress(`正在產生第 ${i + 1}/${groups.length} 個檔案...`);
                    try {
                        const bytes = await buildSplitPdf(groups[i].items, {
                            layoutConfig, marksConfig, wmConfig, wmRangeSpec, compressConfig,
                            splitIndex: i + 1, splitTotal: groups.length, dateText, pdfLibDocCache, pdfFiles, skipped,
                        });
                        zipped.push({ name: names[i], data: bytes });
                    } catch (splitError) {
                        console.error(`產生「${names[i]}」失敗：`, splitError);
                    }
                }
                if (zipped.length === 0) {
                    showNotification('⚠️ 拆檔沒有產生任何檔案。', 'error');
                    setProgress('❌ 拆檔失敗', 'error', 5000);
                } else {
                    const zipBytes = buildZip(zipped);
                    lastExportZip = zipBytes;
                    const zipName = `重組後的PDF_${dateText}_${zipped.length}檔.zip`;
                    downloadBlob(new Blob([zipBytes], { type: 'application/zip' }), zipName);
                    showNotification(`✅ 已產生 ${zipped.length} 個檔案（ZIP）`, 'success');
                    const failedCount = groups.length - zipped.length;
                    if (failedCount > 0) setProgress(`⚠️ 有 ${failedCount} 個檔案產生失敗，沒有放進 ZIP`, 'error');
                    else if (skipped.length > 0 || missingGlyphs.size > 0) reportSkipped();
                    else setProgress('✅ 拆檔完成！', 'success', 5000);
                }
                return;
            }

            let newPdf = await PDFDocument.create();
            const copiers = new Map();

            // --- 合併內容頁 ---
            let contentEntries = []; // 依 selectedPages 順序，只放成功複製的內容頁
            let pageCounterForContent = 0;
            let currentSection = 0;
            let currentScheme = null;

            for (const item of selectedPages) {
                if (!item) continue;
                if (item.type === 'divider') {
                    currentSection++;
                    currentScheme = null;
                    continue;
                }
                pageCounterForContent++;
                setProgress(`正在合併頁面 (${pageCounterForContent}/${pageItems.length})...`);
                if (item.scheme) currentScheme = item.scheme;

                if (item.type === 'blank') {
                    const prev = contentEntries[contentEntries.length - 1];
                    contentEntries.push({
                        item,
                        page: addBlankPdfPage(newPdf, prev && prev.page, item.rotation),
                        section: currentSection,
                        scheme: currentScheme,
                    });
                    continue;
                }

                try {
                    const newPage = await copySourcePage(newPdf, item, pdfFiles[item.fileIndex].file, pdfLibDocCache, copiers);

                    if (layoutConfig.fit !== 'original') applyCropBox(newPage, item, layoutConfig);

                    contentEntries.push({
                        item,
                        page: newPage,
                        section: currentSection,
                        scheme: currentScheme,
                    });
                } catch (loadError) {
                    console.error(`處理「${item.fileName}」第 ${item.pageNum} 頁失敗：`, loadError);
                    skipped.push(`${item.fileName} 第 ${item.pageNum} 頁`);
                }
            }
            if (contentEntries.length === 0) throw new Error('沒有任何頁面可以輸出');

            reattachPageDests(contentEntries);

            // --- 統一頁面尺寸 ---
            if (layoutConfig.targetSize && contentEntries.length > 0) {
                setProgress('正在統一頁面尺寸...');
                for (const { page } of contentEntries) {
                    try {
                        scalePageToSize(page, layoutConfig.targetSize, PDFLib.concatTransformationMatrix,
                            PDFLib.pushGraphicsState, PDFLib.popGraphicsState);
                    } catch (sizeError) {
                        console.error('統一頁面尺寸失敗，保留原尺寸：', sizeError);
                    }
                }
            }

            // --- 一頁多張／騎馬釘拼版 ---
            const itemEntries = contentEntries;
            itemEntries.forEach((entry, index) => { entry.sheetIndex = index; });
            if (impositionConfig.enabled && contentEntries.length > 0) {
                itemEntries.forEach(entry => { entry.sheetIndex = undefined; });
                setProgress('正在拼版...');
                try {
                    contentEntries = await buildImposition(newPdf, contentEntries, impositionConfig, { rgb, PDFDocument });
                } catch (impError) {
                    console.error('拼版失敗，保留原頁面：', impError);
                    contentEntries = itemEntries;
                    itemEntries.forEach((entry, index) => { entry.sheetIndex = index; });
                    showNotification('⚠️ 拼版失敗，已保留原頁面。', 'error');
                }
            }

            // --- 大綱項目（目錄頁與書籤共用同一份）---
            const outlineEntries = [];
            {
                let contentIdx = 0;
                for (const [itemIndex, item] of selectedPages.entries()) {
                    if (!item) continue;
                    if (item.type === 'divider') {
                        // 後面緊接另一個小節的空章節：畫面上標示「不列入目錄」，這裡也要一致
                        if (isMeaningfulDivider(selectedPages, itemIndex)) outlineEntries.push({ kind: 'divider', title: item.firstLine || 'New Section', level: 0, contentIndex: -1 });
                    } else if (contentIdx < itemEntries.length && itemEntries[contentIdx].item === item) {
                        const contentItem = itemEntries[contentIdx].item;
                        const sheetIndex = itemEntries[contentIdx].sheetIndex;
                        const autoTitle = `Page ${contentItem.pageNum || '?'}`;
                        const title = contentItem.firstLine || autoTitle;
                        if (title && title !== autoTitle) {
                            outlineEntries.push({
                                kind: 'page',
                                title,
                                level: 1 + (contentItem.level || 0),
                                contentIndex: sheetIndex === undefined ? -1 : sheetIndex,
                            });
                        }
                        contentIdx++;
                    }
                }
                while (outlineEntries.length > 0 && outlineEntries[outlineEntries.length - 1].kind === 'divider') outlineEntries.pop();
            }

            // --- 目錄設定與頁數模擬（先算總目錄頁數與分節頁碼，目錄頁才能直接印出正確頁碼）---
            const shouldBuildToc = addToc && outlineEntries.length > 0;
            const TOC_CONFIG = {
                MAIN_TITLE_SIZE: clampNumber(document.getElementById('tocMainTitleSize').value, 12, 32, 20),
                SECTION_TITLE_SIZE: clampNumber(document.getElementById('tocSectionSize').value, 10, 24, 14),
                ITEM_TITLE_SIZE: clampNumber(document.getElementById('tocItemTitleSize').value, 8, 20, 12),
                ITEM_PAGENUM_SIZE: clampNumber(document.getElementById('tocPageNumSize').value, 8, 20, 12),
                LINE_HEIGHT: clampNumber(document.getElementById('tocLineHeight').value, 15, 40, TOC_LINE_HEIGHT_DEFAULT),
            };
            let totalTocPages = 0;
            if (shouldBuildToc) {
                let simY = 595 - 90;
                totalTocPages = 1;
                for (const item of outlineEntries) {
                    if (simY < 50) { totalTocPages++; simY = 595 - 90; }
                    simY -= (item.kind === 'divider') ? 35 : TOC_CONFIG.LINE_HEIGHT;
                }
                // 騎馬釘要雙面列印：目錄佔奇數頁會讓後面每張紙的正反面錯開，補一頁空白
                if (impositionConfig.saddle && totalTocPages % 2 !== 0) totalTocPages++;
            }

            // --- 分節編號 ---
            const hasSections = selectedPages.some(item => item && item.type === 'divider');
            itemEntries.forEach(entry => {
                entry.restartKey = hasSections ? `s${entry.section}` : 'all';
            });
            if (contentEntries !== itemEntries) {
                const firstOnSheet = new Map();
                for (const entry of itemEntries) {
                    if (entry.sheetIndex !== undefined && !firstOnSheet.has(entry.sheetIndex)) firstOnSheet.set(entry.sheetIndex, entry);
                }
                contentEntries.forEach((sheet, index) => {
                    const first = firstOnSheet.get(index);
                    sheet.restartKey = first ? first.restartKey : undefined;
                    sheet.scheme = first ? first.scheme : null;
                });
            }
            const pageLabels = computePageLabels(contentEntries);
            if (!hasSections) {
                contentEntries.forEach((entry, index) => { pageLabels[index] = String(index + 1 + totalTocPages); });
            }

            // --- 按需嵌入字型（沒有用到任何 CJK 疊字時不載入 6.8MB 中文字型，且啟用子集化）---
            const wmTargets = (wmConfig.enabled && contentEntries.length > 0)
                ? parsePageRange(wmRangeSpec, contentEntries.length)
                : new Set();
            let needCjk = shouldBuildToc;
            if (!needCjk && marksConfig.length > 0 && contentEntries.length > 0) {
                const totalPagesForCheck = contentEntries.length + totalTocPages;
                for (let index = 0; index < contentEntries.length && !needCjk; index++) {
                    const { item } = contentEntries[index];
                    for (const mark of marksConfig) {
                        const label = formatPageNumber(mark.format, {
                            n: pageLabels[index] !== undefined ? pageLabels[index] : index + 1 + totalTocPages,
                            total: totalPagesForCheck,
                            name: item.fileName || '',
                            date: dateText,
                        });
                        if (hasNonAscii(label)) { needCjk = true; break; }
                    }
                }
            }
            if (!needCjk && wmConfig.enabled && wmTargets.size > 0 && hasNonAscii(wmConfig.text)) {
                needCjk = true;
            }

            let fonts = null;
            if (shouldBuildToc || (marksConfig.length > 0 && contentEntries.length > 0) || (wmConfig.enabled && wmTargets.size > 0)) {
                if (needCjk) setProgress('正在載入中文字型...');
                try {
                    fonts = { ...(await prepareFonts(newPdf, needCjk)), rgb, degrees };
                } catch (embedError) {
                    console.error("Failed to embed fallback font:", embedError);
                    showNotification("致命錯誤：無法嵌入預設字型。", 'error');
                    setProgress('❌ 生成失敗：無法嵌入字型', 'error');
                    return;
                }
            }

            // --- 建立目錄頁 (TOC) ---
            const tocLinkData = [];
            let tocPageCount = 0;

            if (shouldBuildToc && fonts) {
                setProgress('正在建立目錄頁...');
                const { asciiFont, cjkFont, cjkFontAvailable } = fonts;
                const enc = cjkFontAvailable ? (t) => String(t) : sanitizeWinAnsi;
                const ellipsis = cjkFontAvailable ? '…' : '...';
                const tocItems = outlineEntries;

                let tocInsertIndex = 0;
                const newTocPage = () => {
                    const p = newPdf.insertPage(tocInsertIndex, [842, 595]); // 橫向 A4
                    tocInsertIndex++;
                    tocPageCount++;
                    drawMixedText(p, tocPageCount === 1 ? '目錄' : '目錄 (續)', 50, 595 - 50,
                        TOC_CONFIG.MAIN_TITLE_SIZE, cjkFont, asciiFont, rgb(0, 0, 0),
                        { cjkFontAvailable });
                    return p;
                };

                let tocPage = newTocPage();
                let yPosition = 595 - 90;

                for (const tocItem of tocItems) {
                    if (yPosition < 50) {
                        tocPage = newTocPage();
                        yPosition = 595 - 90;
                    }

                    const indent = Math.min((tocItem.level || 0) * 14, 120);

                    if (tocItem.kind === 'divider') {
                        yPosition -= 10;
                        let divTitle = enc(tocItem.title);
                        const divMaxW = tocPage.getWidth() - (50 + indent) - 50;
                        let divW = 0;
                        try { divW = mixedTextWidth(divTitle, TOC_CONFIG.SECTION_TITLE_SIZE, cjkFont, asciiFont); } catch (e) {}
                        while (divW > divMaxW && divTitle.length > 5) {
                            divTitle = (divTitle.endsWith(ellipsis) ? divTitle.slice(0, -ellipsis.length) : divTitle).slice(0, -1) + ellipsis;
                            try { divW = mixedTextWidth(divTitle, TOC_CONFIG.SECTION_TITLE_SIZE, cjkFont, asciiFont); } catch (e) { divW = 0; }
                        }
                        drawMixedText(tocPage, divTitle, 50 + indent, yPosition, TOC_CONFIG.SECTION_TITLE_SIZE,
                            cjkFont, asciiFont, rgb(0, 0, 0), { cjkFontAvailable });
                        yPosition -= 25;
                        continue;
                    }

                    const title = enc(tocItem.title);
                    const pageNumStr = enc(pageLabels[tocItem.contentIndex] !== undefined
                        ? pageLabels[tocItem.contentIndex]
                        : `${tocItem.contentIndex + 1 + totalTocPages}`);

                    const leftMargin = 70 + indent;
                    const rightMargin = 50;
                    const pageContentWidth = tocPage.getWidth() - leftMargin - rightMargin;

                    let pageNumWidth = 0;
                    try { pageNumWidth = mixedTextWidth(pageNumStr, TOC_CONFIG.ITEM_PAGENUM_SIZE, cjkFont, asciiFont); } catch (e) {}

                    let truncatedTitle = title;
                    let titleWidth = 0;
                    try { titleWidth = mixedTextWidth(truncatedTitle, TOC_CONFIG.ITEM_TITLE_SIZE, cjkFont, asciiFont); } catch (e) {}

                    const minDotSpace = 20;
                    while (titleWidth > 0 && pageContentWidth > 0 && (titleWidth + pageNumWidth + minDotSpace > pageContentWidth) && truncatedTitle.length > 5) {
                        truncatedTitle = (truncatedTitle.endsWith(ellipsis) ? truncatedTitle.slice(0, -ellipsis.length) : truncatedTitle).slice(0, -1) + ellipsis;
                        try { titleWidth = mixedTextWidth(truncatedTitle, TOC_CONFIG.ITEM_TITLE_SIZE, cjkFont, asciiFont); } catch (e) { titleWidth = 0; }
                    }

                    // 繪製標題
                    drawMixedText(tocPage, truncatedTitle, leftMargin, yPosition, TOC_CONFIG.ITEM_TITLE_SIZE,
                        cjkFont, asciiFont, rgb(0, 0, 0), { cjkFontAvailable });

                    // 繪製頁碼
                    drawMixedText(tocPage, pageNumStr, tocPage.getWidth() - rightMargin - pageNumWidth, yPosition,
                        TOC_CONFIG.ITEM_PAGENUM_SIZE, cjkFont, asciiFont, rgb(0, 0, 0), { cjkFontAvailable });

                    // 繪製點點
                    let dotWidth = 0;
                    const dotSize = Math.min(TOC_CONFIG.ITEM_TITLE_SIZE, TOC_CONFIG.ITEM_PAGENUM_SIZE);
                    try { dotWidth = asciiFont.widthOfTextAtSize('.', dotSize); } catch (e) {}

                    if (dotWidth > 0) {
                        const dotStartX = leftMargin + titleWidth + 5;
                        const dotEndX = tocPage.getWidth() - rightMargin - pageNumWidth - 5;
                        const availableDotSpace = dotEndX - dotStartX;
                        if (availableDotSpace > dotWidth) {
                            const numDots = Math.floor(availableDotSpace / dotWidth);
                            const dotString = '.'.repeat(numDots);
                            tocPage.drawText(dotString, {
                                x: dotStartX, y: yPosition,
                                size: dotSize, font: asciiFont, color: rgb(0, 0, 0), opacity: 0.5
                            });
                        }
                    }

                    // 儲存連結資訊
                    tocLinkData.push({
                        tocPage: tocPage,
                        targetContentPageIndex: tocItem.contentIndex,
                        linkRect: {
                            x: leftMargin - 5,
                            y: yPosition - 2,
                            width: pageContentWidth + 10,
                            height: Math.max(TOC_CONFIG.ITEM_TITLE_SIZE, TOC_CONFIG.ITEM_PAGENUM_SIZE) + 4
                        }
                    });

                    yPosition -= TOC_CONFIG.LINE_HEIGHT;
                }
                if (tocPageCount < totalTocPages) { // 騎馬釘補的空白頁
                    newPdf.insertPage(tocInsertIndex, [842, 595]);
                    tocPageCount++;
                }
            }

            // --- 頁面標記：頁首／頁尾／頁碼 ---
            if (marksConfig.length > 0 && contentEntries.length > 0 && fonts) {
                setProgress('正在加上頁面標記...');
                const totalPages = contentEntries.length + tocPageCount;
                contentEntries.forEach(({ page, item }, index) => {
                    drawMarksOnPage(page, item, marksConfig, {
                        n: pageLabels[index] !== undefined ? pageLabels[index] : index + 1 + tocPageCount,
                        total: totalPages,
                        name: item.fileName || '',
                        date: dateText,
                    }, fonts);
                });
            }

            // --- 浮水印／印章 ---
            if (wmConfig.enabled && contentEntries.length > 0 && fonts) {
                setProgress('正在加上浮水印...');
                contentEntries.forEach(({ page }, index) => {
                    if (!wmTargets.has(index + 1)) return;
                    try {
                        page.pushOperators(PDFLib.pushGraphicsState());
                        drawWatermarkOnPage(page, wmConfig, fonts);
                        page.pushOperators(PDFLib.popGraphicsState());
                    } catch (wmError) {
                        console.error('浮水印繪製失敗：', wmError);
                    }
                });
            }

            // --- 寫入書籤大綱（閱讀器左側的原生導覽）---
            if (addBookmarks && contentEntries.length > 0) {
                setProgress('正在寫入書籤大綱...');
                try {
                    const bookmarkEntries = outlineEntries.map(entry => ({
                        title: entry.title,
                        level: entry.level || 0,
                        page: entry.contentIndex >= 0 && contentEntries[entry.contentIndex]
                            ? contentEntries[entry.contentIndex].page : null,
                    }));

                    // 小節標題的目標頁指向該小節底下的第一頁，避免無效 dest 或空節點
                    const usable = [];
                    for (let i = 0; i < bookmarkEntries.length; i++) {
                        const entry = bookmarkEntries[i];
                        if (entry.page) {
                            usable.push(entry);
                        } else {
                            const nextWithPage = bookmarkEntries.slice(i + 1).find(next => next.page);
                            if (nextWithPage) usable.push({ ...entry, page: nextWithPage.page });
                        }
                    }
                    if (usable.length > 0) {
                        const { PDFString, PDFHexString } = PDFLib;
                        const outlineRef = buildOutlineTree(newPdf, usable, PDFString, PDFHexString);
                        if (outlineRef) {
                            newPdf.catalog.set(PDFName.of('Outlines'), outlineRef);
                            newPdf.catalog.set(PDFName.of('PageMode'), PDFName.of('UseOutlines'));
                        }
                    }
                } catch (outlineError) {
                    console.error('寫入書籤大綱失敗：', outlineError);
                    showNotification('⚠️ 書籤大綱寫入失敗，其餘內容仍會正常輸出。', 'error');
                }
            }

            // --- 建立目錄超連結 ---
            if (tocPageCount > 0 && tocLinkData.length > 0) {
                setProgress('正在建立目錄超連結...');
                const allPages = newPdf.getPages();

                for (const linkInfo of tocLinkData) {
                    if (linkInfo.targetContentPageIndex < 0) continue;
                    const targetPageIndex = tocPageCount + linkInfo.targetContentPageIndex;
                    if (targetPageIndex >= allPages.length) continue;
                    const targetPage = allPages[targetPageIndex];
                    const rect = linkInfo.linkRect;
                    try {
                        const annotRef = newPdf.context.register(newPdf.context.obj({
                            Type: 'Annot', Subtype: 'Link',
                            Rect: [rect.x, rect.y, rect.x + rect.width, rect.y + rect.height],
                            Border: [0, 0, 0], C: [0, 0, 1],
                            A: { S: 'GoTo', D: [targetPage.ref, 'Fit'] }
                        }));
                        if (typeof linkInfo.tocPage.node.addAnnot === 'function') {
                            linkInfo.tocPage.node.addAnnot(annotRef);
                        } else {
                            let annots = linkInfo.tocPage.node.lookup(PDFName.of('Annots'));
                            if (!annots || typeof annots.push !== 'function') {
                                annots = newPdf.context.obj([]);
                                linkInfo.tocPage.node.set(PDFName.of('Annots'), annots);
                            }
                            annots.push(annotRef);
                        }
                    } catch (linkError) {
                        console.error(`無法建立超連結 (目標頁 ${targetPageIndex + 1}):`, linkError);
                    }
                }
            }

            let compressStats = null;
            if (compressConfig) {
                setProgress('正在壓縮檔案大小...');
                compressStats = await optimizePdf(newPdf, compressConfig);
            } else if (impositionConfig.enabled) {
                // 拼版移除的原頁面物件還留在 context 裡，存檔會一起寫出（實測 2-up 變 3.7 倍大）
                await newPdf.flush();
                dropUnreachable(newPdf.context);
            }

            setProgress('正在儲存 PDF...');
            
            let pdfBytes = await newPdf.save();
            finalPdfBytes = pdfBytes;
            
            const blob = new Blob([finalPdfBytes], { type: 'application/pdf' });
            if (currentPreviewUrl) { URL.revokeObjectURL(currentPreviewUrl); currentPreviewUrl = null; }
            currentPreviewUrl = URL.createObjectURL(blob);

            document.getElementById('previewFrame').src = currentPreviewUrl;
            previewModal.showModal();
            
            if (skipped.length > 0 || missingGlyphs.size > 0) reportSkipped();
            else setProgress('✅ 預覽生成成功！（' + formatBytes(pdfBytes.length) + '）', 'success', 5000);
            if (compressStats) {
                showNotification(`🗜️ 已壓縮：合併 ${compressStats.merged} 個重複資源、移除 ${compressStats.removed} 個無用物件、重壓 ${compressStats.images} 張圖片，檔案 ${formatBytes(pdfBytes.length)}`, 'success');
            }

        } catch (error) {
            console.error('生成 PDF 時發生錯誤：', error);
            const errMsg = (error && error.message) ? error.message : String(error);
            setProgress('❌ 生成失敗：' + errMsg, 'error', 8000);
            showNotification('❌ 生成失敗：' + errMsg, 'error');
        } finally {
            isGenerating = false;
            if (generateBtn && !isLoadingFiles) generateBtn.disabled = false;
        }
    }
});
