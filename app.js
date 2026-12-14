/* ==========================================================================
   Offline Comic Reader PWA - Core Application (Zero-build ES6+)
   Optimized for iPhone Safari Standalone PWA
   ========================================================================== */

(() => {
  'use strict';

  // ========================================================================
  // CONSTANTS & UTILITIES
  // ========================================================================

  const APP_VERSION = 'v2.2';
  const DB_NAME = 'OfflineComicReaderDB';
  const DB_VERSION = 1;
  const STORE_BOOKS = 'books';
  const STORE_PAGES = 'pages';
  const STORE_SETTINGS = 'settings';

  const SUPPORTED_IMAGE_EXT = new Set(['jpg', 'jpeg', 'png', 'webp', 'gif']);
  const PRELOAD_RADIUS = 2; // Strictly load currentPage ± 2 (max 5 ObjectURLs in RAM)
  const IDB_WRITE_BATCH_SIZE = 12;

  const collator = new Intl.Collator(undefined, { sensitivity: 'base' });

  function getFileExtension(path) {
    const clean = String(path || '').split('?')[0].split('#')[0];
    const dot = clean.lastIndexOf('.');
    return dot > 0 ? clean.slice(dot + 1).toLowerCase() : '';
  }

  function getMimeFromFilename(path) {
    const ext = getFileExtension(path);
    switch (ext) {
      case 'jpg':
      case 'jpeg':
        return 'image/jpeg';
      case 'png':
        return 'image/png';
      case 'webp':
        return 'image/webp';
      case 'gif':
        return 'image/gif';
      default:
        return 'application/octet-stream';
    }
  }

  /**
   * Filter out system hidden files (__MACOSX, .DS_Store, ._*, Thumbs.db, etc.)
   * and allow only supported comic image extensions.
   */
  function isValidComicImagePath(rawPath) {
    if (!rawPath) return false;
    const normalized = String(rawPath).replace(/\\/g, '/').trim();
    if (!normalized || normalized.endsWith('/')) return false;

    const segments = normalized.split('/').filter(Boolean);
    if (segments.length === 0) return false;

    for (const seg of segments) {
      const lower = seg.toLowerCase();
      if (lower === '__macosx' || lower === 'thumbs.db' || lower === 'desktop.ini') {
        return false;
      }
      if (seg.startsWith('.')) {
        return false;
      }
    }

    const ext = getFileExtension(segments[segments.length - 1]);
    return SUPPORTED_IMAGE_EXT.has(ext);
  }

  /**
   * Natural string comparison (ensures 2.jpg < 10.jpg, ch2 < ch10).
   */
  function naturalTokenCompare(a, b) {
    const tokensA = String(a).match(/(\d+|\D+)/g) || [];
    const tokensB = String(b).match(/(\d+|\D+)/g) || [];
    const len = Math.min(tokensA.length, tokensB.length);

    for (let i = 0; i < len; i++) {
      const ta = tokensA[i];
      const tb = tokensB[i];
      if (ta === tb) continue;

      const isNumA = /^\d+$/.test(ta);
      const isNumB = /^\d+$/.test(tb);

      if (isNumA && isNumB) {
        // Compare arbitrarily large integers safely
        const trimmedA = ta.replace(/^0+/, '') || '0';
        const trimmedB = tb.replace(/^0+/, '') || '0';
        if (trimmedA.length !== trimmedB.length) {
          return trimmedA.length - trimmedB.length;
        }
        if (trimmedA !== trimmedB) {
          return trimmedA < trimmedB ? -1 : 1;
        }
        // Tie-breaker: fewer leading zeros vs more (deterministic)
        if (ta.length !== tb.length) {
          return ta.length - tb.length;
        }
      } else {
        const cmp = collator.compare(ta, tb);
        if (cmp !== 0) return cmp;
      }
    }

    return tokensA.length - tokensB.length;
  }

  /**
   * Natural path comparison segment-by-segment so nested chapter folders sort properly.
   */
  function naturalPathCompare(pathA, pathB) {
    const segsA = String(pathA || '').replace(/\\/g, '/').split('/').filter(Boolean);
    const segsB = String(pathB || '').replace(/\\/g, '/').split('/').filter(Boolean);
    const len = Math.min(segsA.length, segsB.length);

    for (let i = 0; i < len; i++) {
      const cmp = naturalTokenCompare(segsA[i], segsB[i]);
      if (cmp !== 0) return cmp;
    }

    return segsA.length - segsB.length;
  }

  function stripArchiveExtension(filename) {
    return String(filename || '未命名漫畫').replace(/\.(zip|cbz|7z|cb7|rar|cbr)$/i, '').trim() || '未命名漫畫';
  }

  function formatBytes(bytes) {
    const num = Number(bytes) || 0;
    if (num < 1024) return `${num} B`;
    if (num < 1024 * 1024) return `${(num / 1024).toFixed(1)} KB`;
    if (num < 1024 * 1024 * 1024) return `${(num / (1024 * 1024)).toFixed(1)} MB`;
    return `${(num / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  }

  function generateBookId() {
    const rand = Math.random().toString(36).slice(2, 9);
    return `book_${Date.now()}_${rand}`;
  }

  function yieldToUI() {
    return new Promise((resolve) => setTimeout(resolve, 0));
  }

  function isZoomedIn() {
    return Boolean(window.visualViewport && window.visualViewport.scale > 1.05);
  }

  async function detectArchiveType(file) {
    const ext = getFileExtension(file.name);
    if (ext === 'zip' || ext === 'cbz') return 'zip';
    if (ext === '7z' || ext === 'cb7') return 'libarchive';
    if (ext === 'rar' || ext === 'cbr') return 'libarchive';

    // Fallback: inspect file magic bytes so files without extensions on iOS Files still work
    try {
      const h = new Uint8Array(await file.slice(0, 8).arrayBuffer());
      // ZIP: PK\x03\x04 or PK\x05\x06
      if (h.length >= 4 && h[0] === 0x50 && h[1] === 0x4b && (h[2] === 0x03 || h[2] === 0x05) && (h[3] === 0x04 || h[3] === 0x06)) {
        return 'zip';
      }
      // 7z: 37 7A BC AF 27 1C
      if (h.length >= 6 && h[0] === 0x37 && h[1] === 0x7a && h[2] === 0xbc && h[3] === 0xaf && h[4] === 0x27 && h[5] === 0x1c) {
        return 'libarchive';
      }
      // RAR (v4/v5): Rar!\x1A\x07
      if (h.length >= 6 && h[0] === 0x52 && h[1] === 0x61 && h[2] === 0x72 && h[3] === 0x21 && h[4] === 0x1a && h[5] === 0x07) {
        return 'libarchive';
      }
    } catch {
      // Ignore read errors
    }
    return null;
  }

  let libarchiveModulePromise = null;

  async function getLibarchiveArchiveClass() {
    if (!libarchiveModulePromise) {
      // libarchive.js, worker-bundle.js, and libarchive.wasm live in the same folder,
      // so worker-bundle.js resolves automatically via import.meta.url on any subpath.
      libarchiveModulePromise = import('./vendor/libarchive/libarchive.js').then((mod) => mod.Archive);
    }
    return libarchiveModulePromise;
  }

  function flattenLibarchiveTree(node, prefix = '', out = []) {
    if (!node || typeof node !== 'object') return out;
    for (const [key, val] of Object.entries(node)) {
      if (!val) continue;
      const fullPath = prefix ? `${prefix}/${key}` : key;
      if (val instanceof File || val instanceof Blob) {
        out.push({ path: fullPath, file: val });
      } else if (typeof val === 'object') {
        flattenLibarchiveTree(val, fullPath, out);
      }
    }
    return out;
  }

  /**
   * Resize the first page Blob into a lightweight JPEG thumbnail (~20-40KB)
   * so the bookshelf loads instantaneously with minimal memory.
   */
  async function createCoverThumbnail(imageBlob, maxWidth = 360) {
    if (!imageBlob) return null;
    const tempUrl = URL.createObjectURL(imageBlob);
    try {
      const img = await new Promise((resolve, reject) => {
        const el = new Image();
        el.onload = () => resolve(el);
        el.onerror = () => reject(new Error('Image decode failed'));
        el.src = tempUrl;
      });

      const naturalW = img.naturalWidth || maxWidth;
      const naturalH = img.naturalHeight || Math.round(maxWidth * 1.5);
      const scale = Math.min(1, maxWidth / naturalW);
      const targetW = Math.max(1, Math.round(naturalW * scale));
      const targetH = Math.max(1, Math.round(naturalH * scale));

      const canvas = document.createElement('canvas');
      canvas.width = targetW;
      canvas.height = targetH;
      const ctx = canvas.getContext('2d');
      if (!ctx) return imageBlob;
      ctx.drawImage(img, 0, 0, targetW, targetH);

      const thumbBlob = await new Promise((resolve) => {
        canvas.toBlob((blob) => resolve(blob), 'image/jpeg', 0.82);
      });
      return thumbBlob || imageBlob;
    } catch {
      return imageBlob;
    } finally {
      URL.revokeObjectURL(tempUrl);
    }
  }

  // ========================================================================
  // INDEXEDDB STORAGE LAYER (CHUNKED PER-PAGE BLOBS)
  // ========================================================================

  class ComicDatabase {
    constructor() {
      this.dbPromise = null;
    }

    open() {
      if (this.dbPromise) return this.dbPromise;

      this.dbPromise = new Promise((resolve, reject) => {
        const req = indexedDB.open(DB_NAME, DB_VERSION);

        req.onupgradeneeded = (event) => {
          const db = event.target.result;

          if (!db.objectStoreNames.contains(STORE_BOOKS)) {
            const bookStore = db.createObjectStore(STORE_BOOKS, { keyPath: 'id' });
            bookStore.createIndex('lastReadAt', 'lastReadAt', { unique: false });
            bookStore.createIndex('createdAt', 'createdAt', { unique: false });
          }

          if (!db.objectStoreNames.contains(STORE_PAGES)) {
            const pageStore = db.createObjectStore(STORE_PAGES, {
              keyPath: ['bookId', 'pageIndex']
            });
            pageStore.createIndex('byBookId', 'bookId', { unique: false });
          }

          if (!db.objectStoreNames.contains(STORE_SETTINGS)) {
            db.createObjectStore(STORE_SETTINGS, { keyPath: 'key' });
          }
        };

        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error || new Error('無法開啟 IndexedDB'));
      });

      return this.dbPromise;
    }

    async getAllBooks() {
      const db = await this.open();
      return new Promise((resolve, reject) => {
        const tx = db.transaction(STORE_BOOKS, 'readonly');
        const req = tx.objectStore(STORE_BOOKS).getAll();
        req.onsuccess = () => {
          const list = req.result || [];
          list.sort((a, b) => {
            const favDiff = (b.isFavorite ? 1 : 0) - (a.isFavorite ? 1 : 0);
            if (favDiff !== 0) return favDiff;
            return (b.lastReadAt || b.createdAt || 0) - (a.lastReadAt || a.createdAt || 0);
          });
          resolve(list);
        };
        req.onerror = () => reject(req.error);
      });
    }

    async getBook(bookId) {
      const db = await this.open();
      return new Promise((resolve, reject) => {
        const tx = db.transaction(STORE_BOOKS, 'readonly');
        const req = tx.objectStore(STORE_BOOKS).get(bookId);
        req.onsuccess = () => resolve(req.result || null);
        req.onerror = () => reject(req.error);
      });
    }

    async putBook(bookRecord) {
      const db = await this.open();
      return new Promise((resolve, reject) => {
        const tx = db.transaction(STORE_BOOKS, 'readwrite');
        tx.objectStore(STORE_BOOKS).put(bookRecord);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
    }

    async putPagesBatch(pageRecords) {
      if (!pageRecords.length) return;
      const db = await this.open();
      return new Promise((resolve, reject) => {
        const tx = db.transaction(STORE_PAGES, 'readwrite');
        const store = tx.objectStore(STORE_PAGES);
        for (const rec of pageRecords) {
          store.put(rec);
        }
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
    }

    async getPageBlob(bookId, pageIndex) {
      const db = await this.open();
      return new Promise((resolve, reject) => {
        const tx = db.transaction(STORE_PAGES, 'readonly');
        const req = tx.objectStore(STORE_PAGES).get([bookId, pageIndex]);
        req.onsuccess = () => resolve(req.result ? req.result.blob : null);
        req.onerror = () => reject(req.error);
      });
    }

    async updateBookFields(bookId, fields) {
      const db = await this.open();
      return new Promise((resolve, reject) => {
        const tx = db.transaction(STORE_BOOKS, 'readwrite');
        const store = tx.objectStore(STORE_BOOKS);
        const getReq = store.get(bookId);
        getReq.onsuccess = () => {
          const book = getReq.result;
          if (!book) return;
          Object.assign(book, fields);
          store.put(book);
        };
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
    }

    async updateProgress(bookId, currentPage) {
      const db = await this.open();
      return new Promise((resolve, reject) => {
        const tx = db.transaction(STORE_BOOKS, 'readwrite');
        const store = tx.objectStore(STORE_BOOKS);
        const getReq = store.get(bookId);
        getReq.onsuccess = () => {
          const book = getReq.result;
          if (!book) return;
          book.currentPage = currentPage;
          book.lastReadAt = Date.now();
          store.put(book);
        };
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
    }

    async deleteBook(bookId) {
      const db = await this.open();
      return new Promise((resolve, reject) => {
        const tx = db.transaction([STORE_BOOKS, STORE_PAGES], 'readwrite');
        tx.objectStore(STORE_BOOKS).delete(bookId);

        const pageStore = tx.objectStore(STORE_PAGES);
        const range = IDBKeyRange.bound([bookId, 0], [bookId, Number.MAX_SAFE_INTEGER]);
        pageStore.delete(range);

        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
    }

    async clearAllData() {
      const db = await this.open();
      return new Promise((resolve, reject) => {
        const tx = db.transaction([STORE_BOOKS, STORE_PAGES], 'readwrite');
        tx.objectStore(STORE_BOOKS).clear();
        tx.objectStore(STORE_PAGES).clear();
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
    }

    async getSetting(key, fallbackValue) {
      const db = await this.open();
      return new Promise((resolve) => {
        const tx = db.transaction(STORE_SETTINGS, 'readonly');
        const req = tx.objectStore(STORE_SETTINGS).get(key);
        req.onsuccess = () => resolve(req.result ? req.result.value : fallbackValue);
        req.onerror = () => resolve(fallbackValue);
      });
    }

    async setSetting(key, value) {
      const db = await this.open();
      return new Promise((resolve, reject) => {
        const tx = db.transaction(STORE_SETTINGS, 'readwrite');
        tx.objectStore(STORE_SETTINGS).put({ key, value });
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
    }
  }

  // ========================================================================
  // MEMORY-BOUNDED PAGE OBJECTURL WINDOW MANAGER (current ± 2)
  // ========================================================================

  class PageWindowManager {
    constructor(db, radius = PRELOAD_RADIUS) {
      this.db = db;
      this.radius = radius;
      this.bookId = null;
      this.totalPages = 0;
      this.urls = new Map(); // pageIndex -> objectURL
      this.inFlight = new Map(); // pageIndex -> Promise<string | null>
      this.preloadImgs = new Map(); // pageIndex -> HTMLImageElement (single-page pre-decode)
      this.generation = 0;
      this.windowMin = 0;
      this.windowMax = -1;
      this.onLoaded = null;
      this.onEvicted = null;
    }

    init(bookId, totalPages, { onLoaded, onEvicted } = {}) {
      this.clearAll();
      this.bookId = bookId;
      this.totalPages = totalPages;
      this.onLoaded = onLoaded || null;
      this.onEvicted = onEvicted || null;
    }

    getUrl(pageIndex) {
      return this.urls.get(pageIndex) || null;
    }

    getActiveCount() {
      return this.urls.size;
    }

    /**
     * Enforce strict [centerIndex - radius, centerIndex + radius] memory window.
     * Revokes out-of-window URLs immediately and prioritizes loading centerIndex first.
     */
    updateWindow(centerIndex, preDecode = false) {
      if (!this.bookId || this.totalPages <= 0) return;

      const minIdx = Math.max(0, centerIndex - this.radius);
      const maxIdx = Math.min(this.totalPages - 1, centerIndex + this.radius);
      this.windowMin = minIdx;
      this.windowMax = maxIdx;

      // 1. Immediately evict and revoke ObjectURLs outside [minIdx, maxIdx]
      for (const [idx, url] of Array.from(this.urls.entries())) {
        if (idx < minIdx || idx > maxIdx) {
          this.urls.delete(idx);
          const preImg = this.preloadImgs.get(idx);
          if (preImg) {
            preImg.src = '';
            this.preloadImgs.delete(idx);
          }
          if (this.onEvicted) this.onEvicted(idx);
          URL.revokeObjectURL(url);
        }
      }

      // 2. Build priority load order: center, +1, -1, +2, -2
      const order = [centerIndex];
      for (let d = 1; d <= this.radius; d++) {
        if (centerIndex + d <= maxIdx) order.push(centerIndex + d);
        if (centerIndex - d >= minIdx) order.push(centerIndex - d);
      }

      const currentGen = this.generation;
      for (const idx of order) {
        if (this.urls.has(idx)) {
          if (this.onLoaded) this.onLoaded(idx, this.urls.get(idx));
          continue;
        }
        this.loadPage(idx, currentGen, minIdx, maxIdx, preDecode);
      }
    }

    loadPage(pageIndex, gen, minIdx, maxIdx, preDecode) {
      if (this.inFlight.has(pageIndex)) return this.inFlight.get(pageIndex);

      const bookId = this.bookId;
      const promise = (async () => {
        try {
          const blob = await this.db.getPageBlob(bookId, pageIndex);
          // Discard if book closed/changed or page fell outside current active window
          if (
            gen !== this.generation ||
            bookId !== this.bookId ||
            !blob ||
            pageIndex < this.windowMin ||
            pageIndex > this.windowMax
          ) {
            return null;
          }
          const url = URL.createObjectURL(blob);
          this.urls.set(pageIndex, url);

          if (preDecode) {
            const img = new Image();
            img.decoding = 'async';
            img.src = url;
            this.preloadImgs.set(pageIndex, img);
          }

          if (this.onLoaded) this.onLoaded(pageIndex, url);
          return url;
        } catch (err) {
          console.error('[PageWindowManager] Failed loading page', pageIndex, err);
          return null;
        } finally {
          this.inFlight.delete(pageIndex);
        }
      })();

      this.inFlight.set(pageIndex, promise);
      return promise;
    }

    async ensurePage(pageIndex) {
      if (this.urls.has(pageIndex)) return this.urls.get(pageIndex);
      if (this.inFlight.has(pageIndex)) return this.inFlight.get(pageIndex);
      return this.loadPage(
        pageIndex,
        this.generation,
        Math.max(0, pageIndex - this.radius),
        Math.min(this.totalPages - 1, pageIndex + this.radius),
        false
      );
    }

    clearAll() {
      this.generation += 1;
      for (const [idx, url] of this.urls.entries()) {
        if (this.onEvicted) this.onEvicted(idx);
        URL.revokeObjectURL(url);
      }
      this.urls.clear();
      for (const img of this.preloadImgs.values()) {
        img.src = '';
      }
      this.preloadImgs.clear();
      this.inFlight.clear();
      this.bookId = null;
      this.totalPages = 0;
    }
  }

  // ========================================================================
  // MAIN APPLICATION STATE & DOM REFERENCES
  // ========================================================================

  const db = new ComicDatabase();
  const pageManager = new PageWindowManager(db, PRELOAD_RADIUS);

  const state = {
    books: [],
    coverUrls: new Map(), // bookId -> objectURL
    activeBook: null,
    sheetBook: null,
    currentPage: 0, // 0-based
    defaultReadingMode: 'single',
    defaultReadingDirection: 'rtl',
    readingMode: 'single', // 'single' | 'webtoon'
    readingDirection: 'rtl', // 'rtl' (日漫右翻) | 'ltr' (美漫左翻)
    readerBrightness: 100, // 30..100
    readerWarmFilter: false,
    showCornerBadge: true,
    hudVisible: true,
    isImporting: false,
    progressSaveTimer: null,
    webtoonSlots: [],
    webtoonScrollRaf: null,
    webtoonProgrammaticScrollUntil: 0,
    lastTouchTapAt: 0,
    swRegistration: null
  };

  const dom = {
    // Views
    bookshelfView: document.getElementById('bookshelf-view'),
    readerView: document.getElementById('reader-view'),

    // Bookshelf
    offlineStatus: document.getElementById('offline-status'),
    btnStorage: document.getElementById('btn-storage'),
    btnImportArchive: document.getElementById('btn-import-archive'),
    btnImportFolder: document.getElementById('btn-import-folder'),
    btnImportImages: document.getElementById('btn-import-images'),
    inputArchive: document.getElementById('input-archive'),
    inputFolder: document.getElementById('input-folder'),
    inputImages: document.getElementById('input-images'),
    librarySummary: document.getElementById('library-summary'),
    librarySize: document.getElementById('library-size'),
    iosInstallBanner: document.getElementById('ios-install-banner'),
    btnDismissBanner: document.getElementById('btn-dismiss-banner'),
    booksGrid: document.getElementById('books-grid'),
    emptyState: document.getElementById('empty-state'),

    // Reader
    readerTopBar: document.getElementById('reader-top-bar'),
    readerBottomBar: document.getElementById('reader-bottom-bar'),
    btnBack: document.getElementById('btn-back'),
    readerBookTitle: document.getElementById('reader-book-title'),
    btnToggleDirection: document.getElementById('btn-toggle-direction'),
    btnToggleMode: document.getElementById('btn-toggle-mode'),
    btnReaderOptions: document.getElementById('btn-reader-options'),
    readerStage: document.getElementById('reader-stage'),
    singleStage: document.getElementById('single-stage'),
    singlePageImg: document.getElementById('single-page-img'),
    singleLoader: document.getElementById('single-loader'),
    webtoonStage: document.getElementById('webtoon-stage'),
    readerDimOverlay: document.getElementById('reader-dim-overlay'),
    readerWarmOverlay: document.getElementById('reader-warm-overlay'),
    readerCornerBadge: document.getElementById('reader-corner-badge'),
    readerPageCounter: document.getElementById('reader-page-counter'),
    readerPercent: document.getElementById('reader-percent'),
    btnPrevStep: document.getElementById('btn-prev-step'),
    btnNextStep: document.getElementById('btn-next-step'),
    pageSlider: document.getElementById('page-slider'),

    // Progress Modal
    progressOverlay: document.getElementById('progress-overlay'),
    progressTitle: document.getElementById('progress-title'),
    progressDetail: document.getElementById('progress-detail'),
    progressBarFill: document.getElementById('progress-bar-fill'),
    progressPercent: document.getElementById('progress-percent'),

    // Title Modal
    titleModal: document.getElementById('title-modal'),
    titleModalHeading: document.getElementById('title-modal-heading'),
    titleModalSub: document.getElementById('title-modal-sub'),
    titleInput: document.getElementById('title-input'),
    btnTitleCancel: document.getElementById('btn-title-cancel'),
    btnTitleConfirm: document.getElementById('btn-title-confirm'),

    // Reader Options Sheet
    readerOptionsModal: document.getElementById('reader-options-modal'),
    btnReaderOptionsClose: document.getElementById('btn-reader-options-close'),
    brightnessValue: document.getElementById('brightness-value'),
    brightnessSlider: document.getElementById('brightness-slider'),
    toggleWarmFilter: document.getElementById('toggle-warm-filter'),
    toggleCornerBadge: document.getElementById('toggle-corner-badge'),
    btnSetCurrentCover: document.getElementById('btn-set-current-cover'),

    // Book Action Sheet
    bookSheetModal: document.getElementById('book-sheet-modal'),
    bookSheetTitle: document.getElementById('book-sheet-title'),
    btnSheetFavorite: document.getElementById('btn-sheet-favorite'),
    btnSheetRename: document.getElementById('btn-sheet-rename'),
    btnSheetDelete: document.getElementById('btn-sheet-delete'),
    btnSheetCancel: document.getElementById('btn-sheet-cancel'),

    // Storage Modal
    storageModal: document.getElementById('storage-modal'),
    btnStorageClose: document.getElementById('btn-storage-close'),
    statBooks: document.getElementById('stat-books'),
    statPages: document.getElementById('stat-pages'),
    statComicsSize: document.getElementById('stat-comics-size'),
    statQuota: document.getElementById('stat-quota'),
    statVersion: document.getElementById('stat-version'),
    statSw: document.getElementById('stat-sw'),
    btnCheckUpdate: document.getElementById('btn-check-update'),
    btnClearAllBooks: document.getElementById('btn-clear-all-books'),
    btnResetSwCache: document.getElementById('btn-reset-sw-cache'),

    // Confirm Modal
    confirmModal: document.getElementById('confirm-modal'),
    confirmTitle: document.getElementById('confirm-title'),
    confirmMessage: document.getElementById('confirm-message'),
    btnConfirmCancel: document.getElementById('btn-confirm-cancel'),
    btnConfirmOk: document.getElementById('btn-confirm-ok'),

    // Toast
    toastContainer: document.getElementById('toast-container')
  };

  // ========================================================================
  // UI HELPERS (TOAST, MODALS, PROGRESS)
  // ========================================================================

  function showToast(message, { isError = false, duration = 2400 } = {}) {
    const toast = document.createElement('div');
    toast.className = `toast${isError ? ' toast-error' : ''}`;
    toast.textContent = message;
    dom.toastContainer.appendChild(toast);

    setTimeout(() => {
      toast.classList.add('toast-out');
      setTimeout(() => toast.remove(), 220);
    }, duration);
  }

  function showProgress(title, detail, percent = 0) {
    dom.progressTitle.textContent = title;
    dom.progressDetail.textContent = detail;
    const clamped = Math.max(0, Math.min(100, Math.round(percent)));
    dom.progressBarFill.style.width = `${clamped}%`;
    dom.progressPercent.textContent = `${clamped}%`;
    dom.progressOverlay.classList.remove('hidden');
  }

  function hideProgress() {
    dom.progressOverlay.classList.add('hidden');
  }

  function showConfirm({ title, message, okText = '確認' }) {
    return new Promise((resolve) => {
      dom.confirmTitle.textContent = title;
      dom.confirmMessage.textContent = message;
      dom.btnConfirmOk.textContent = okText;
      dom.confirmModal.classList.remove('hidden');

      const cleanup = (result) => {
        dom.confirmModal.classList.add('hidden');
        dom.btnConfirmOk.removeEventListener('click', onOk);
        dom.btnConfirmCancel.removeEventListener('click', onCancel);
        dom.confirmModal.removeEventListener('click', onBackdrop);
        resolve(result);
      };

      const onOk = () => cleanup(true);
      const onCancel = () => cleanup(false);
      const onBackdrop = (e) => {
        if (e.target === dom.confirmModal) cleanup(false);
      };

      dom.btnConfirmOk.addEventListener('click', onOk);
      dom.btnConfirmCancel.addEventListener('click', onCancel);
      dom.confirmModal.addEventListener('click', onBackdrop);
    });
  }

  function promptTextDialog({ heading, sub, defaultValue, confirmText = '確認' }) {
    return new Promise((resolve) => {
      dom.titleModalHeading.textContent = heading;
      dom.titleModalSub.textContent = sub;
      dom.btnTitleConfirm.textContent = confirmText;
      dom.titleInput.value = defaultValue;
      dom.titleModal.classList.remove('hidden');
      setTimeout(() => {
        dom.titleInput.focus();
        dom.titleInput.select();
      }, 40);

      const cleanup = (result) => {
        dom.titleModal.classList.add('hidden');
        dom.btnTitleConfirm.removeEventListener('click', onConfirm);
        dom.btnTitleCancel.removeEventListener('click', onCancel);
        dom.titleInput.removeEventListener('keydown', onKeydown);
        dom.titleModal.removeEventListener('click', onBackdrop);
        resolve(result);
      };

      const onConfirm = () => {
        const val = dom.titleInput.value.trim();
        cleanup(val || defaultValue);
      };
      const onCancel = () => cleanup(null);
      const onKeydown = (e) => {
        if (e.key === 'Enter') onConfirm();
        if (e.key === 'Escape') onCancel();
      };
      const onBackdrop = (e) => {
        if (e.target === dom.titleModal) onCancel();
      };

      dom.btnTitleConfirm.addEventListener('click', onConfirm);
      dom.btnTitleCancel.addEventListener('click', onCancel);
      dom.titleInput.addEventListener('keydown', onKeydown);
      dom.titleModal.addEventListener('click', onBackdrop);
    });
  }

  function promptBookTitle(defaultTitle, imageCount) {
    return promptTextDialog({
      heading: '為這本漫畫命名',
      sub: `已選取 ${imageCount} 張圖片（依檔名自然排序），請輸入書名：`,
      defaultValue: defaultTitle,
      confirmText: '開始匯入'
    });
  }

  // ========================================================================
  // BOOKSHELF RENDERING & MANAGEMENT
  // ========================================================================

  function revokeCoverUrls() {
    for (const url of state.coverUrls.values()) {
      URL.revokeObjectURL(url);
    }
    state.coverUrls.clear();
  }

  async function refreshBookshelf() {
    try {
      state.books = await db.getAllBooks();
      renderBookshelf();
    } catch (err) {
      console.error('[Bookshelf] Failed to load books:', err);
      showToast('讀取書櫃資料失敗', { isError: true });
    }
  }

  function renderBookshelf() {
    revokeCoverUrls();
    dom.booksGrid.innerHTML = '';

    const totalBooks = state.books.length;
    const totalSize = state.books.reduce((sum, b) => sum + (b.sizeBytes || 0), 0);
    dom.librarySummary.textContent = `共 ${totalBooks} 本漫畫`;
    dom.librarySize.textContent = `本機佔用 ${formatBytes(totalSize)}`;

    if (totalBooks === 0) {
      dom.emptyState.classList.remove('hidden');
      dom.booksGrid.classList.add('hidden');
      return;
    }

    dom.emptyState.classList.add('hidden');
    dom.booksGrid.classList.remove('hidden');

    const frag = document.createDocumentFragment();

    for (const book of state.books) {
      const card = document.createElement('article');
      card.className = 'book-card';
      card.dataset.bookId = book.id;
      card.setAttribute('tabindex', '0');
      card.setAttribute('role', 'button');
      card.setAttribute('aria-label', `閱讀 ${book.title}`);

      const currentDisplay = Math.min(book.totalPages, (book.currentPage || 0) + 1);
      const pct = book.totalPages > 0 ? Math.round((currentDisplay / book.totalPages) * 100) : 0;

      // Cover wrapper
      const coverWrap = document.createElement('div');
      coverWrap.className = 'book-cover-wrap';

      if (book.coverBlob) {
        const coverUrl = URL.createObjectURL(book.coverBlob);
        state.coverUrls.set(book.id, coverUrl);
        const img = document.createElement('img');
        img.className = 'book-cover';
        img.src = coverUrl;
        img.alt = `${book.title} 封面`;
        img.loading = 'lazy';
        img.decoding = 'async';
        coverWrap.appendChild(img);
      } else {
        const placeholder = document.createElement('div');
        placeholder.className = 'book-cover-placeholder';
        placeholder.textContent = '無封面';
        coverWrap.appendChild(placeholder);
      }

      // Page badge
      const badge = document.createElement('span');
      badge.className = 'book-badge';
      badge.textContent = `${currentDisplay} / ${book.totalPages}`;
      coverWrap.appendChild(badge);

      // Progress bar
      const track = document.createElement('div');
      track.className = 'book-progress-track';
      const fill = document.createElement('div');
      fill.className = 'book-progress-fill';
      fill.style.width = `${pct}%`;
      track.appendChild(fill);
      coverWrap.appendChild(track);

      // Favorite Star button (top-left)
      const favBtn = document.createElement('button');
      favBtn.className = `book-fav-btn${book.isFavorite ? ' is-fav' : ''}`;
      favBtn.type = 'button';
      favBtn.setAttribute('aria-label', book.isFavorite ? `取消收藏 ${book.title}` : `收藏 ${book.title}`);
      favBtn.title = book.isFavorite ? '取消最愛' : '釘選最愛';
      favBtn.innerHTML = `<svg viewBox="0 0 24 24" width="15" height="15" fill="${book.isFavorite ? 'currentColor' : 'none'}" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"></polygon></svg>`;
      favBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        handleToggleFavorite(book);
      });
      coverWrap.appendChild(favBtn);

      // More actions button (top-right: Favorite / Rename / Delete)
      const moreBtn = document.createElement('button');
      moreBtn.className = 'book-more-btn';
      moreBtn.type = 'button';
      moreBtn.setAttribute('aria-label', `管理 ${book.title}`);
      moreBtn.title = '更多操作';
      moreBtn.innerHTML = `<svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor" aria-hidden="true"><circle cx="5" cy="12" r="2"></circle><circle cx="12" cy="12" r="2"></circle><circle cx="19" cy="12" r="2"></circle></svg>`;
      moreBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        openBookActionSheet(book);
      });
      coverWrap.appendChild(moreBtn);

      // Info section
      const info = document.createElement('div');
      info.className = 'book-info';

      const titleEl = document.createElement('h3');
      titleEl.className = 'book-title';
      titleEl.textContent = book.title;

      const subEl = document.createElement('div');
      subEl.className = 'book-sub';
      subEl.innerHTML = `<span>${pct}%</span><span>${formatBytes(book.sizeBytes || 0)}</span>`;

      info.appendChild(titleEl);
      info.appendChild(subEl);

      card.appendChild(coverWrap);
      card.appendChild(info);

      card.addEventListener('click', () => openReader(book.id));
      card.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          openReader(book.id);
        }
      });

      frag.appendChild(card);
    }

    dom.booksGrid.appendChild(frag);
  }

  function openBookActionSheet(book) {
    state.sheetBook = book;
    dom.bookSheetTitle.textContent = book.title;
    dom.btnSheetFavorite.textContent = book.isFavorite ? '☆ 取消最愛釘選' : '★ 釘選為最愛';
    dom.bookSheetModal.classList.remove('hidden');
  }

  function closeBookActionSheet() {
    dom.bookSheetModal.classList.add('hidden');
    state.sheetBook = null;
  }

  async function handleToggleFavorite(book) {
    const nextFav = !book.isFavorite;
    try {
      await db.updateBookFields(book.id, { isFavorite: nextFav });
      showToast(nextFav ? `已將「${book.title}」釘選到最前` : '已取消最愛釘選');
      await refreshBookshelf();
    } catch (err) {
      console.error('[Favorite] Failed:', err);
      showToast('更新收藏狀態失敗', { isError: true });
    }
  }

  async function handleRenameBook(book) {
    const nextTitle = await promptTextDialog({
      heading: '重新命名書本',
      sub: '請輸入新的漫畫名稱：',
      defaultValue: book.title,
      confirmText: '儲存名稱'
    });
    if (!nextTitle || nextTitle === book.title) return;

    try {
      await db.updateBookFields(book.id, { title: nextTitle });
      showToast('書名已更新');
      await refreshBookshelf();
    } catch (err) {
      console.error('[Rename] Failed:', err);
      showToast('重新命名失敗', { isError: true });
    }
  }

  async function handleDeleteBook(book) {
    const confirmed = await showConfirm({
      title: '刪除漫畫',
      message: `確定要從本機書櫃刪除「${book.title}」嗎？此操作無法復原。`,
      okText: '刪除'
    });
    if (!confirmed) return;

    try {
      await db.deleteBook(book.id);
      showToast(`已刪除「${book.title}」`);
      await refreshBookshelf();
    } catch (err) {
      console.error('[Delete] Failed:', err);
      showToast('刪除失敗，請再試一次', { isError: true });
    }
  }

  // ========================================================================
  // IMPORT PIPELINE (ZIP/CBZ + 7Z/CB7/RAR/CBR + FOLDER + MULTI-IMAGE)
  // ========================================================================

  async function importZipArchive(file, prefix) {
    if (typeof window.JSZip === 'undefined') {
      throw new Error('JSZip 尚未載入完成，請確認網路連線後重新整理一次以建立離線快取');
    }

    let zip;
    try {
      zip = await window.JSZip.loadAsync(file);
    } catch (err) {
      console.error('[Import ZIP] JSZip loadAsync failed:', err);
      showToast(`無法解壓「${file.name}」，檔案可能損毀或受密碼保護`, { isError: true });
      return false;
    }

    const imageEntries = [];
    zip.forEach((relativePath, entry) => {
      if (!entry.dir && isValidComicImagePath(relativePath)) {
        imageEntries.push({ path: relativePath, entry });
      }
    });

    if (imageEntries.length === 0) {
      showToast(`「${file.name}」內找不到支援的圖片格式`, { isError: true });
      return false;
    }

    imageEntries.sort((a, b) => naturalPathCompare(a.path, b.path));

    const bookId = generateBookId();
    const title = stripArchiveExtension(file.name);
    const totalPages = imageEntries.length;
    let totalSizeBytes = 0;
    let coverBlob = null;
    let batch = [];

    for (let i = 0; i < totalPages; i++) {
      const item = imageEntries[i];
      const pct = 5 + ((i + 1) / totalPages) * 90;
      showProgress(
        `${prefix}解壓並儲存「${title}」`,
        `處理第 ${i + 1} / ${totalPages} 頁…`,
        pct
      );

      const bytes = await item.entry.async('uint8array');
      const mime = getMimeFromFilename(item.path);
      const blob = new Blob([bytes], { type: mime });
      totalSizeBytes += blob.size;

      if (i === 0) {
        coverBlob = await createCoverThumbnail(blob);
      }

      batch.push({
        bookId,
        pageIndex: i,
        name: item.path,
        blob
      });

      if (batch.length >= IDB_WRITE_BATCH_SIZE || i === totalPages - 1) {
        await db.putPagesBatch(batch);
        batch = [];
        await yieldToUI();
      }
    }

    showProgress(`${prefix}完成建立書櫃項目…`, title, 98);
    const now = Date.now();
    await db.putBook({
      id: bookId,
      title,
      coverBlob,
      totalPages,
      currentPage: 0,
      sizeBytes: totalSizeBytes,
      createdAt: now,
      lastReadAt: now
    });

    return true;
  }

  async function importLibarchiveFile(file, prefix) {
    const title = stripArchiveExtension(file.name);
    showProgress(`${prefix}載入 7z/RAR 解壓引擎…`, `準備解壓 ${file.name}`, 5);

    let Archive;
    try {
      Archive = await getLibarchiveArchiveClass();
    } catch (err) {
      console.error('[Import 7z/RAR] Failed to load libarchive.js:', err);
      showToast('無法載入 7z/RAR 解壓引擎，請確認網路連線後重新整理以建立離線快取', { isError: true, duration: 3800 });
      return false;
    }

    let archive = null;
    try {
      showProgress(`${prefix}解析壓縮檔結構…`, `${file.name}（大檔解壓需數秒，請稍候）`, 12);
      archive = await Archive.open(file);

      let encrypted = false;
      try {
        encrypted = (await archive.hasEncryptedData()) === true;
      } catch {
        encrypted = false;
      }
      if (encrypted) {
        showToast(`「${file.name}」有密碼保護，目前不支援加密壓縮檔`, { isError: true, duration: 3600 });
        return false;
      }

      showProgress(`${prefix}正在解壓「${title}」…`, 'WebAssembly 背景解壓中，請勿關閉頁面…', 25);
      const extractedTree = await archive.extractFiles();
      const rawEntries = flattenLibarchiveTree(extractedTree);

      const imageEntries = rawEntries.filter((item) => isValidComicImagePath(item.path));
      if (imageEntries.length === 0) {
        showToast(`「${file.name}」內找不到支援的圖片格式`, { isError: true });
        return false;
      }

      imageEntries.sort((a, b) => naturalPathCompare(a.path, b.path));

      const bookId = generateBookId();
      const totalPages = imageEntries.length;
      let totalSizeBytes = 0;
      let coverBlob = null;
      let batch = [];

      for (let i = 0; i < totalPages; i++) {
        const item = imageEntries[i];
        const pct = 45 + ((i + 1) / totalPages) * 52;
        showProgress(
          `${prefix}儲存「${title}」`,
          `寫入第 ${i + 1} / ${totalPages} 頁…`,
          pct
        );

        const mime = getMimeFromFilename(item.path);
        const blob = item.file.type === mime ? item.file : new Blob([item.file], { type: mime });
        totalSizeBytes += blob.size;

        if (i === 0) {
          coverBlob = await createCoverThumbnail(blob);
        }

        batch.push({
          bookId,
          pageIndex: i,
          name: item.path,
          blob
        });

        if (batch.length >= IDB_WRITE_BATCH_SIZE || i === totalPages - 1) {
          await db.putPagesBatch(batch);
          batch = [];
          await yieldToUI();
        }
      }

      showProgress(`${prefix}完成建立書櫃項目…`, title, 98);
      const now = Date.now();
      await db.putBook({
        id: bookId,
        title,
        coverBlob,
        totalPages,
        currentPage: 0,
        sizeBytes: totalSizeBytes,
        createdAt: now,
        lastReadAt: now
      });

      return true;
    } catch (err) {
      console.error('[Import 7z/RAR] Extraction error:', err);
      showToast(`解壓「${file.name}」失敗：檔案可能損毀、加密或超出 Safari 記憶體上限`, { isError: true, duration: 4000 });
      return false;
    } finally {
      if (archive) {
        await archive.close().catch(() => {});
      }
    }
  }

  async function handleArchiveFiles(fileList) {
    if (state.isImporting || !fileList || fileList.length === 0) return;

    const files = Array.from(fileList);
    state.isImporting = true;
    let importedCount = 0;

    try {
      for (let fIdx = 0; fIdx < files.length; fIdx++) {
        const file = files[fIdx];
        const prefix = files.length > 1 ? `(${fIdx + 1}/${files.length}) ` : '';
        showProgress(`${prefix}檢查壓縮檔格式…`, `讀取 ${file.name}`, 2);

        const archiveType = await detectArchiveType(file);
        if (!archiveType) {
          showToast(`略過不支援的檔案：${file.name}（支援 zip/cbz/7z/cb7/rar/cbr）`, { isError: true });
          continue;
        }

        let ok = false;
        if (archiveType === 'zip') {
          ok = await importZipArchive(file, prefix);
        } else {
          ok = await importLibarchiveFile(file, prefix);
        }

        if (ok) importedCount += 1;
      }

      if (importedCount > 0) {
        await refreshBookshelf();
        showToast(importedCount === 1 ? '漫畫匯入完成！' : `成功匯入 ${importedCount} 本漫畫！`);
      }
    } catch (err) {
      console.error('[Import Archive] Error:', err);
      showToast(`匯入失敗：${err.message || '儲存空間可能不足'}`, { isError: true, duration: 3500 });
    } finally {
      hideProgress();
      state.isImporting = false;
    }
  }

  async function handleFolderOrImageFiles(fileList, { isFolderMode }) {
    if (state.isImporting || !fileList || fileList.length === 0) return;

    const rawFiles = Array.from(fileList);
    const validFiles = rawFiles
      .map((file) => ({
        file,
        sortPath: file.webkitRelativePath || file.name
      }))
      .filter((item) => isValidComicImagePath(item.sortPath));

    if (validFiles.length === 0) {
      showToast('找不到支援的圖片格式（jpg / png / webp / gif）', { isError: true });
      return;
    }

    // Natural sort by full relative path + filename
    validFiles.sort((a, b) => naturalPathCompare(a.sortPath, b.sortPath));

    // Determine book title
    let title = '';
    if (isFolderMode) {
      const firstRel = validFiles[0].file.webkitRelativePath || '';
      const rootFolder = firstRel.split('/')[0];
      title = rootFolder ? rootFolder.trim() : '';
    }

    if (!title) {
      const nowDate = new Date();
      const dateStr = `${nowDate.getFullYear()}/${String(nowDate.getMonth() + 1).padStart(2, '0')}/${String(nowDate.getDate()).padStart(2, '0')}`;
      const defaultTitle = `匯入漫畫 ${dateStr}`;
      const entered = await promptBookTitle(defaultTitle, validFiles.length);
      if (entered === null) return; // User cancelled
      title = entered;
    }

    state.isImporting = true;

    try {
      const bookId = generateBookId();
      const totalPages = validFiles.length;
      let totalSizeBytes = 0;
      let coverBlob = null;
      let batch = [];

      for (let i = 0; i < totalPages; i++) {
        const { file, sortPath } = validFiles[i];
        const pct = 5 + ((i + 1) / totalPages) * 90;
        showProgress(`匯入「${title}」`, `儲存第 ${i + 1} / ${totalPages} 頁…`, pct);

        const mime = file.type || getMimeFromFilename(sortPath);
        const blob = file.type ? file : new Blob([await file.arrayBuffer()], { type: mime });
        totalSizeBytes += blob.size;

        if (i === 0) {
          coverBlob = await createCoverThumbnail(blob);
        }

        batch.push({
          bookId,
          pageIndex: i,
          name: sortPath,
          blob
        });

        if (batch.length >= IDB_WRITE_BATCH_SIZE || i === totalPages - 1) {
          await db.putPagesBatch(batch);
          batch = [];
          await yieldToUI();
        }
      }

      showProgress('完成建立書櫃項目…', title, 98);
      const now = Date.now();
      await db.putBook({
        id: bookId,
        title,
        coverBlob,
        totalPages,
        currentPage: 0,
        sizeBytes: totalSizeBytes,
        createdAt: now,
        lastReadAt: now
      });

      await refreshBookshelf();
      showToast(`已匯入「${title}」（共 ${totalPages} 頁）`);
    } catch (err) {
      console.error('[Import Images] Error:', err);
      showToast(`匯入失敗：${err.message || '儲存空間可能不足'}`, { isError: true, duration: 3500 });
    } finally {
      hideProgress();
      state.isImporting = false;
    }
  }

  // ========================================================================
  // COMIC READER CONTROLLER
  // ========================================================================

  async function openReader(bookId) {
    const book = await db.getBook(bookId);
    if (!book || book.totalPages <= 0) {
      showToast('無法開啟此漫畫，請重新匯入', { isError: true });
      return;
    }

    state.activeBook = book;
    state.currentPage = Math.max(0, Math.min(book.totalPages - 1, book.currentPage || 0));
    state.readingMode = book.readingMode || state.defaultReadingMode;
    state.readingDirection = book.readingDirection || state.defaultReadingDirection;
    state.hudVisible = true;

    // Push history entry so iOS swipe-back returns cleanly to bookshelf
    try {
      window.history.pushState({ view: 'reader', bookId }, '');
    } catch {
      // Ignore history errors in restricted environments
    }

    dom.bookshelfView.classList.add('hidden');
    dom.readerView.classList.remove('hidden');
    dom.readerView.classList.remove('hud-hidden');
    dom.readerBookTitle.textContent = book.title;

    dom.pageSlider.min = '1';
    dom.pageSlider.max = String(book.totalPages);
    dom.pageSlider.value = String(state.currentPage + 1);

    applyReaderDisplayFilters();
    updateReaderHudLabels();
    setupReaderModeView();
  }

  async function closeReader({ fromPopState = false } = {}) {
    if (!state.activeBook) return;
    closeReaderOptionsSheet();

    // Persist latest progress immediately before closing
    flushProgressSave();
    const bookId = state.activeBook.id;
    const pageToSave = state.currentPage;
    db.updateProgress(bookId, pageToSave).catch(() => {});

    // Cleanup all active ObjectURLs & webtoon DOM
    pageManager.clearAll();
    dom.singlePageImg.removeAttribute('src');
    dom.webtoonStage.innerHTML = '';
    state.webtoonSlots = [];
    state.activeBook = null;

    dom.readerView.classList.add('hidden');
    dom.readerView.classList.remove('mode-single', 'mode-webtoon', 'hud-hidden');
    dom.bookshelfView.classList.remove('hidden');
    window.scrollTo(0, 0);

    if (!fromPopState && window.history.state && window.history.state.view === 'reader') {
      try {
        window.history.back();
      } catch {
        // Ignore
      }
    }

    await refreshBookshelf();
  }

  function updateReaderHudLabels() {
    if (!state.activeBook) return;
    const total = state.activeBook.totalPages;
    const displayPage = state.currentPage + 1;
    const pct = Math.round((displayPage / total) * 100);

    dom.readerPageCounter.textContent = `${displayPage} / ${total}`;
    dom.readerPercent.textContent = `${pct}%`;
    dom.readerCornerBadge.textContent = `${displayPage} / ${total}`;
    dom.readerCornerBadge.classList.toggle('hidden', !state.showCornerBadge);
    dom.pageSlider.value = String(displayPage);

    dom.btnToggleMode.textContent = state.readingMode === 'webtoon' ? '條漫' : '單頁';
    dom.btnToggleDirection.textContent = state.readingDirection === 'rtl' ? '日漫右翻' : '美漫左翻';
    dom.btnToggleDirection.classList.toggle('hidden', state.readingMode === 'webtoon');
  }

  function applyReaderDisplayFilters() {
    const clamped = Math.max(30, Math.min(100, Number(state.readerBrightness) || 100));
    state.readerBrightness = clamped;
    const dimOpacity = (100 - clamped) / 100;
    dom.readerDimOverlay.style.backgroundColor = `rgba(0, 0, 0, ${dimOpacity.toFixed(2)})`;
    dom.readerWarmOverlay.classList.toggle('hidden', !state.readerWarmFilter);
    dom.readerCornerBadge.classList.toggle('hidden', !state.showCornerBadge);

    dom.brightnessSlider.value = String(clamped);
    dom.brightnessValue.textContent = `${clamped}%`;
    dom.toggleWarmFilter.checked = Boolean(state.readerWarmFilter);
    dom.toggleCornerBadge.checked = Boolean(state.showCornerBadge);
  }

  function openReaderOptionsSheet() {
    if (!state.activeBook) return;
    applyReaderDisplayFilters();
    dom.btnSetCurrentCover.textContent = `將第 ${state.currentPage + 1} 頁設為本書封面`;
    dom.readerOptionsModal.classList.remove('hidden');
  }

  function closeReaderOptionsSheet() {
    dom.readerOptionsModal.classList.add('hidden');
  }

  async function handleSetCurrentPageAsCover() {
    if (!state.activeBook) return;
    const bookId = state.activeBook.id;
    const pageIdx = state.currentPage;

    closeReaderOptionsSheet();
    try {
      const blob = await db.getPageBlob(bookId, pageIdx);
      if (!blob) {
        showToast('無法讀取目前頁面圖片', { isError: true });
        return;
      }
      const coverBlob = await createCoverThumbnail(blob);
      await db.updateBookFields(bookId, { coverBlob });
      state.activeBook.coverBlob = coverBlob;
      showToast(`已將第 ${pageIdx + 1} 頁設為本書封面！`);
    } catch (err) {
      console.error('[SetCover] Failed:', err);
      showToast('設定封面失敗', { isError: true });
    }
  }

  function setHudVisible(visible) {
    state.hudVisible = Boolean(visible);
    dom.readerView.classList.toggle('hud-hidden', !state.hudVisible);
  }

  function toggleHud() {
    setHudVisible(!state.hudVisible);
  }

  function scheduleProgressSave() {
    if (!state.activeBook) return;
    if (state.progressSaveTimer) clearTimeout(state.progressSaveTimer);
    const bookId = state.activeBook.id;
    const page = state.currentPage;
    state.progressSaveTimer = setTimeout(() => {
      state.progressSaveTimer = null;
      db.updateProgress(bookId, page).catch(() => {});
    }, 250);
  }

  function flushProgressSave() {
    if (state.progressSaveTimer) {
      clearTimeout(state.progressSaveTimer);
      state.progressSaveTimer = null;
    }
    if (state.activeBook) {
      db.updateProgress(state.activeBook.id, state.currentPage).catch(() => {});
    }
  }

  function setupReaderModeView() {
    if (!state.activeBook) return;
    const book = state.activeBook;

    pageManager.clearAll();
    dom.singlePageImg.removeAttribute('src');
    dom.webtoonStage.innerHTML = '';
    state.webtoonSlots = [];

    if (state.readingMode === 'single') {
      dom.readerView.classList.add('mode-single');
      dom.readerView.classList.remove('mode-webtoon');
      dom.singleStage.classList.remove('hidden');
      dom.webtoonStage.classList.add('hidden');
      window.scrollTo(0, 0);

      pageManager.init(book.id, book.totalPages, {
        onLoaded: (idx, url) => {
          if (state.readingMode === 'single' && idx === state.currentPage) {
            applySinglePageImage(url);
          }
        }
      });

      renderSinglePage(state.currentPage);
    } else {
      dom.readerView.classList.remove('mode-single');
      dom.readerView.classList.add('mode-webtoon');
      dom.singleStage.classList.add('hidden');
      dom.webtoonStage.classList.remove('hidden');

      buildWebtoonSlots(book.totalPages);

      pageManager.init(book.id, book.totalPages, {
        onLoaded: (idx, url) => mountWebtoonSlotImage(idx, url),
        onEvicted: (idx) => unmountWebtoonSlotImage(idx)
      });

      // Scroll directly to saved currentPage and hydrate ±2 window
      scrollToWebtoonPage(state.currentPage, { instant: true });
    }

    updateReaderHudLabels();
  }

  // ---- Single-Page Mode ----

  function applySinglePageImage(url) {
    if (!url) return;
    if (dom.singlePageImg.src !== url) {
      dom.singlePageImg.src = url;
    }
    dom.singlePageImg.classList.remove('is-loading');
    dom.singleLoader.classList.add('hidden');
  }

  async function renderSinglePage(pageIndex) {
    if (!state.activeBook) return;
    const total = state.activeBook.totalPages;
    const target = Math.max(0, Math.min(total - 1, pageIndex));

    state.currentPage = target;
    updateReaderHudLabels();
    scheduleProgressSave();

    // Update strict ±2 window & pre-decode neighbors
    pageManager.updateWindow(target, true);

    const cachedUrl = pageManager.getUrl(target);
    if (cachedUrl) {
      applySinglePageImage(cachedUrl);
    } else {
      dom.singlePageImg.classList.add('is-loading');
      dom.singleLoader.classList.remove('hidden');
      const url = await pageManager.ensurePage(target);
      if (state.activeBook && state.readingMode === 'single' && state.currentPage === target && url) {
        applySinglePageImage(url);
      }
    }
  }

  function stepPage(delta) {
    if (!state.activeBook) return;
    const next = state.currentPage + delta;
    if (next < 0) {
      showToast('已經是第一頁');
      return;
    }
    if (next >= state.activeBook.totalPages) {
      showToast('已經是最後一頁');
      return;
    }

    if (state.readingMode === 'single') {
      renderSinglePage(next);
    } else {
      scrollToWebtoonPage(next, { instant: false });
    }
  }

  // ---- Webtoon (Vertical Scroll) Mode ----

  function buildWebtoonSlots(totalPages) {
    const frag = document.createDocumentFragment();
    const slots = [];

    for (let i = 0; i < totalPages; i++) {
      const slot = document.createElement('div');
      slot.className = 'webtoon-slot';
      slot.dataset.pageIndex = String(i);

      const placeholder = document.createElement('div');
      placeholder.className = 'webtoon-slot-placeholder';
      placeholder.textContent = `P.${i + 1}`;
      slot.appendChild(placeholder);

      slots.push(slot);
      frag.appendChild(slot);
    }

    state.webtoonSlots = slots;
    dom.webtoonStage.appendChild(frag);
  }

  function mountWebtoonSlotImage(pageIndex, url) {
    const slot = state.webtoonSlots[pageIndex];
    if (!slot || !url) return;

    let img = slot.querySelector('img');
    if (!img) {
      img = document.createElement('img');
      img.alt = `第 ${pageIndex + 1} 頁`;
      img.decoding = 'async';
      img.onload = () => {
        if (img.naturalWidth > 0 && img.naturalHeight > 0) {
          // Lock exact natural aspect ratio so height never shifts when evicted!
          slot.style.aspectRatio = `${img.naturalWidth} / ${img.naturalHeight}`;
          slot.classList.add('has-aspect', 'is-loaded');
        }
      };
      slot.appendChild(img);
    }

    if (img.src !== url) {
      img.src = url;
    }
  }

  function unmountWebtoonSlotImage(pageIndex) {
    const slot = state.webtoonSlots[pageIndex];
    if (!slot) return;
    const img = slot.querySelector('img');
    if (img) {
      img.removeAttribute('src');
      img.remove();
    }
    slot.classList.remove('is-loaded');
  }

  function scrollToWebtoonPage(pageIndex, { instant = true } = {}) {
    if (!state.activeBook) return;
    const total = state.activeBook.totalPages;
    const target = Math.max(0, Math.min(total - 1, pageIndex));

    state.currentPage = target;
    updateReaderHudLabels();
    scheduleProgressSave();

    // Hydrate target ± 2 immediately
    pageManager.updateWindow(target, false);

    const slot = state.webtoonSlots[target];
    if (slot) {
      state.webtoonProgrammaticScrollUntil = Date.now() + 450;
      slot.scrollIntoView({ behavior: instant ? 'auto' : 'smooth', block: 'start' });
    }
  }

  function detectWebtoonCurrentPage() {
    if (!state.activeBook || state.readingMode !== 'webtoon') return;
    if (Date.now() < state.webtoonProgrammaticScrollUntil) return;
    const slots = state.webtoonSlots;
    if (!slots.length) return;

    const anchorY = window.innerHeight * 0.4;
    let bestIdx = state.currentPage;
    let bestDist = Infinity;

    // Binary search for the slot overlapping or closest to anchorY (O(log N) even for 500 pages)
    let lo = 0;
    let hi = slots.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const rect = slots[mid].getBoundingClientRect();
      if (rect.top <= anchorY && rect.bottom >= anchorY) {
        bestIdx = mid;
        bestDist = 0;
        break;
      }
      const dist = rect.top > anchorY ? rect.top - anchorY : anchorY - rect.bottom;
      if (dist < bestDist) {
        bestDist = dist;
        bestIdx = mid;
      }
      if (rect.bottom < anchorY) {
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }

    if (bestIdx !== state.currentPage) {
      state.currentPage = bestIdx;
      updateReaderHudLabels();
      scheduleProgressSave();
    }

    // Keep window tightly synced to currentPage ± 2
    pageManager.updateWindow(bestIdx, false);
  }

  function onWindowScroll() {
    if (!state.activeBook || state.readingMode !== 'webtoon') return;
    if (state.webtoonScrollRaf) return;
    state.webtoonScrollRaf = requestAnimationFrame(() => {
      state.webtoonScrollRaf = null;
      detectWebtoonCurrentPage();
    });
  }

  // ---- Single-Page Gestures (Touch Swipe + Tap Zones + Pinch-to-Zoom Guard) ----

  function setupSingleStageGestures() {
    let startX = 0;
    let startY = 0;
    let startTime = 0;
    let multiTouchDetected = false;
    let tracking = false;

    const handleTapAtX = (clientX) => {
      if (isZoomedIn()) {
        // When zoomed in, center tap still toggles HUD without accidental page turns
        toggleHud();
        return;
      }

      const width = window.innerWidth || 1;
      const ratio = clientX / width;

      if (ratio < 0.30) {
        // Left zone
        stepPage(state.readingDirection === 'rtl' ? 1 : -1);
      } else if (ratio > 0.70) {
        // Right zone
        stepPage(state.readingDirection === 'rtl' ? -1 : 1);
      } else {
        // Center zone: smooth HUD toggle
        toggleHud();
      }
    };

    dom.singleStage.addEventListener('touchstart', (e) => {
      if (e.touches.length > 1) {
        multiTouchDetected = true;
        tracking = false;
        return;
      }
      if (e.touches.length === 1) {
        const t = e.touches[0];
        startX = t.clientX;
        startY = t.clientY;
        startTime = Date.now();
        tracking = true;
      }
    }, { passive: true });

    dom.singleStage.addEventListener('touchmove', (e) => {
      if (e.touches.length > 1) {
        multiTouchDetected = true;
        tracking = false;
      }
    }, { passive: true });

    dom.singleStage.addEventListener('touchend', (e) => {
      if (multiTouchDetected) {
        if (e.touches.length === 0) multiTouchDetected = false;
        tracking = false;
        return;
      }
      if (!tracking || e.changedTouches.length === 0) return;
      tracking = false;

      const t = e.changedTouches[0];
      const dx = t.clientX - startX;
      const dy = t.clientY - startY;
      const absDx = Math.abs(dx);
      const absDy = Math.abs(dy);
      const elapsed = Date.now() - startTime;

      // Ignore horizontal swipes while user is zoomed in (allow native panning)
      if (!isZoomedIn() && absDx > 45 && absDx > absDy * 1.35 && elapsed < 700) {
        state.lastTouchTapAt = Date.now();
        if (state.readingDirection === 'rtl') {
          // Japanese manga (RTL): swipe left->right (dx > 0) turns to next page
          stepPage(dx > 0 ? 1 : -1);
        } else {
          // Western comic (LTR): swipe right->left (dx < 0) turns to next page
          stepPage(dx < 0 ? 1 : -1);
        }
        return;
      }

      // Single clean tap
      if (absDx < 12 && absDy < 12 && elapsed < 350) {
        state.lastTouchTapAt = Date.now();
        handleTapAtX(t.clientX);
      }
    }, { passive: true });

    // Desktop / pointer click fallback
    dom.singleStage.addEventListener('click', (e) => {
      if (Date.now() - state.lastTouchTapAt < 500) return;
      handleTapAtX(e.clientX);
    });
  }

  function setupWebtoonTapGesture() {
    let startX = 0;
    let startY = 0;
    let startTime = 0;
    let multiTouch = false;

    dom.webtoonStage.addEventListener('touchstart', (e) => {
      if (e.touches.length > 1) {
        multiTouch = true;
        return;
      }
      multiTouch = false;
      startX = e.touches[0].clientX;
      startY = e.touches[0].clientY;
      startTime = Date.now();
    }, { passive: true });

    dom.webtoonStage.addEventListener('touchend', (e) => {
      if (multiTouch) {
        if (e.touches.length === 0) multiTouch = false;
        return;
      }
      if (!e.changedTouches.length) return;
      const t = e.changedTouches[0];
      const dist = Math.hypot(t.clientX - startX, t.clientY - startY);
      if (dist < 10 && Date.now() - startTime < 320) {
        state.lastTouchTapAt = Date.now();
        toggleHud();
      }
    }, { passive: true });

    dom.webtoonStage.addEventListener('click', () => {
      if (Date.now() - state.lastTouchTapAt < 500) return;
      toggleHud();
    });
  }

  // ========================================================================
  // STORAGE MODAL & CACHE MANAGEMENT
  // ========================================================================

  async function openStorageModal() {
    dom.storageModal.classList.remove('hidden');

    const totalBooks = state.books.length;
    const totalPages = state.books.reduce((sum, b) => sum + (b.totalPages || 0), 0);
    const totalBytes = state.books.reduce((sum, b) => sum + (b.sizeBytes || 0), 0);

    dom.statBooks.textContent = `${totalBooks} 本`;
    dom.statPages.textContent = `${totalPages} 頁`;
    dom.statComicsSize.textContent = formatBytes(totalBytes);
    if (dom.statVersion) {
      dom.statVersion.textContent = `${APP_VERSION}（支援 ZIP / 7Z / RAR）`;
    }

    if (navigator.storage && typeof navigator.storage.estimate === 'function') {
      try {
        const est = await navigator.storage.estimate();
        const used = formatBytes(est.usage || 0);
        const quota = est.quota ? formatBytes(est.quota) : '依裝置空間動態分配';
        dom.statQuota.textContent = `${used} / ${quota}`;
      } catch {
        dom.statQuota.textContent = 'Safari 未提供配額詳情';
      }
    } else {
      dom.statQuota.textContent = '依裝置空間動態分配';
    }

    if ('serviceWorker' in navigator && navigator.serviceWorker.controller) {
      dom.statSw.textContent = '已啟用（可完全離線）';
    } else if ('serviceWorker' in navigator) {
      dom.statSw.textContent = '註冊中／需 HTTPS 或 localhost';
    } else {
      dom.statSw.textContent = '此瀏覽器不支援';
    }
  }

  function closeStorageModal() {
    dom.storageModal.classList.add('hidden');
  }

  // ========================================================================
  // SERVICE WORKER & IOS STANDALONE DETECTION
  // ========================================================================

  async function registerServiceWorker() {
    if (!('serviceWorker' in navigator)) {
      dom.offlineStatus.textContent = '本機模式';
      return;
    }

    try {
      const hadController = Boolean(navigator.serviceWorker.controller);
      let reloading = false;
      const reg = await navigator.serviceWorker.register('./sw.js', { scope: './' });
      state.swRegistration = reg;

      const updateStatus = () => {
        if (navigator.serviceWorker.controller || reg.active) {
          dom.offlineStatus.textContent = navigator.onLine
            ? `離線快取已就緒 · ${APP_VERSION}`
            : `離線閱讀中 · ${APP_VERSION}`;
          dom.offlineStatus.classList.add('is-ready');
        } else {
          dom.offlineStatus.textContent = '正在建立離線快取…';
        }
      };

      updateStatus();
      navigator.serviceWorker.addEventListener('controllerchange', () => {
        updateStatus();
        // Auto-reload once when upgrading from an older SW while on bookshelf
        if (hadController && !reloading && !state.activeBook && !state.isImporting) {
          reloading = true;
          window.location.reload();
        }
      });
      window.addEventListener('online', updateStatus);
      window.addEventListener('offline', updateStatus);

      // Proactively check for updates on launch when online
      if (navigator.onLine) {
        reg.update().catch(() => {});
      }
    } catch (err) {
      console.warn('[SW] Registration skipped or failed:', err);
      dom.offlineStatus.textContent = '本機儲存模式';
    }
  }

  function setupIosInstallHint() {
    const isStandalone =
      window.matchMedia('(display-mode: standalone)').matches ||
      window.navigator.standalone === true;
    const isIos = /iPad|iPhone|iPod/.test(navigator.userAgent) ||
      (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
    const dismissed = localStorage.getItem('comic_reader_dismiss_ios_hint') === '1';

    if (isIos && !isStandalone && !dismissed) {
      dom.iosInstallBanner.classList.remove('hidden');
    }

    dom.btnDismissBanner.addEventListener('click', () => {
      dom.iosInstallBanner.classList.add('hidden');
      try {
        localStorage.setItem('comic_reader_dismiss_ios_hint', '1');
      } catch {
        // Ignore storage errors
      }
    });
  }

  // ========================================================================
  // EVENT BINDINGS & BOOTSTRAP
  // ========================================================================

  function bindEvents() {
    // Import triggers
    dom.btnImportArchive.addEventListener('click', () => {
      dom.inputArchive.value = '';
      dom.inputArchive.click();
    });

    dom.btnImportFolder.addEventListener('click', () => {
      dom.inputFolder.value = '';
      dom.inputFolder.click();
    });

    dom.btnImportImages.addEventListener('click', () => {
      dom.inputImages.value = '';
      dom.inputImages.click();
    });

    dom.inputArchive.addEventListener('change', (e) => {
      handleArchiveFiles(e.target.files);
    });

    dom.inputFolder.addEventListener('change', (e) => {
      handleFolderOrImageFiles(e.target.files, { isFolderMode: true });
    });

    dom.inputImages.addEventListener('change', (e) => {
      handleFolderOrImageFiles(e.target.files, { isFolderMode: false });
    });

    // Storage modal
    dom.btnStorage.addEventListener('click', openStorageModal);
    dom.btnStorageClose.addEventListener('click', closeStorageModal);
    dom.storageModal.addEventListener('click', (e) => {
      if (e.target === dom.storageModal) closeStorageModal();
    });

    dom.btnCheckUpdate.addEventListener('click', async () => {
      closeStorageModal();
      if (!navigator.onLine) {
        showToast('目前為離線狀態，請連線後再檢查更新', { isError: true });
        return;
      }

      showToast('正在檢查並套用最新版本…');
      try {
        if (state.swRegistration) {
          await state.swRegistration.update();
          if (state.swRegistration.waiting) {
            state.swRegistration.waiting.postMessage({ type: 'SKIP_WAITING' });
          }
        }
        if ('caches' in window) {
          const keys = await caches.keys();
          await Promise.all(keys.map((k) => caches.delete(k)));
        }
      } catch (err) {
        console.warn('[CheckUpdate] Warning:', err);
      }
      setTimeout(() => window.location.reload(), 300);
    });

    dom.btnClearAllBooks.addEventListener('click', async () => {
      closeStorageModal();
      const ok = await showConfirm({
        title: '清除所有漫畫與進度',
        message: '確定要清空書櫃中所有漫畫檔案與閱讀進度嗎？此操作無法復原。',
        okText: '全部清除'
      });
      if (!ok) return;

      try {
        await db.clearAllData();
        await refreshBookshelf();
        showToast('已清除全部漫畫與進度');
      } catch (err) {
        console.error('[ClearAll] Error:', err);
        showToast('清除失敗', { isError: true });
      }
    });

    dom.btnResetSwCache.addEventListener('click', async () => {
      closeStorageModal();
      if ('caches' in window) {
        try {
          if (navigator.serviceWorker && navigator.serviceWorker.controller) {
            navigator.serviceWorker.controller.postMessage({ type: 'RESET_SHELL_CACHE' });
          } else {
            const keys = await caches.keys();
            await Promise.all(keys.map((k) => caches.delete(k)));
          }
          showToast('已重置離線快取，重新整理即可套用最新版本');
        } catch (err) {
          console.error('[ResetCache] Error:', err);
          showToast('重置快取失敗', { isError: true });
        }
      } else {
        showToast('目前瀏覽器不支援 Cache API');
      }
    });

    // Reader controls
    dom.btnBack.addEventListener('click', () => {
      closeReaderOptionsSheet();
      closeReader();
    });

    dom.btnToggleMode.addEventListener('click', async () => {
      state.readingMode = state.readingMode === 'single' ? 'webtoon' : 'single';
      state.defaultReadingMode = state.readingMode;
      if (state.activeBook) {
        state.activeBook.readingMode = state.readingMode;
        db.updateBookFields(state.activeBook.id, { readingMode: state.readingMode }).catch(() => {});
      }
      await db.setSetting('readingMode', state.readingMode).catch(() => {});
      setupReaderModeView();
      showToast(state.readingMode === 'webtoon' ? '已切換為條漫模式（本書已記住）' : '已切換為單頁模式（本書已記住）');
    });

    dom.btnToggleDirection.addEventListener('click', async () => {
      state.readingDirection = state.readingDirection === 'rtl' ? 'ltr' : 'rtl';
      state.defaultReadingDirection = state.readingDirection;
      if (state.activeBook) {
        state.activeBook.readingDirection = state.readingDirection;
        db.updateBookFields(state.activeBook.id, { readingDirection: state.readingDirection }).catch(() => {});
      }
      await db.setSetting('readingDirection', state.readingDirection).catch(() => {});
      updateReaderHudLabels();
      showToast(
        state.readingDirection === 'rtl'
          ? '日漫右翻（本書已記住）'
          : '美漫左翻（本書已記住）'
      );
    });

    // Reader options bottom sheet (Brightness, Warm Filter, Corner Badge, Set Cover)
    dom.btnReaderOptions.addEventListener('click', openReaderOptionsSheet);
    dom.btnReaderOptionsClose.addEventListener('click', closeReaderOptionsSheet);
    dom.readerOptionsModal.addEventListener('click', (e) => {
      if (e.target === dom.readerOptionsModal) closeReaderOptionsSheet();
    });

    dom.brightnessSlider.addEventListener('input', (e) => {
      state.readerBrightness = Number(e.target.value) || 100;
      applyReaderDisplayFilters();
    });

    dom.brightnessSlider.addEventListener('change', (e) => {
      state.readerBrightness = Number(e.target.value) || 100;
      db.setSetting('readerBrightness', state.readerBrightness).catch(() => {});
    });

    dom.toggleWarmFilter.addEventListener('change', (e) => {
      state.readerWarmFilter = Boolean(e.target.checked);
      applyReaderDisplayFilters();
      db.setSetting('readerWarmFilter', state.readerWarmFilter).catch(() => {});
    });

    dom.toggleCornerBadge.addEventListener('change', (e) => {
      state.showCornerBadge = Boolean(e.target.checked);
      applyReaderDisplayFilters();
      db.setSetting('showCornerBadge', state.showCornerBadge).catch(() => {});
    });

    dom.btnSetCurrentCover.addEventListener('click', handleSetCurrentPageAsCover);

    // Bookshelf book action sheet
    dom.btnSheetCancel.addEventListener('click', closeBookActionSheet);
    dom.bookSheetModal.addEventListener('click', (e) => {
      if (e.target === dom.bookSheetModal) closeBookActionSheet();
    });

    dom.btnSheetFavorite.addEventListener('click', () => {
      const target = state.sheetBook;
      closeBookActionSheet();
      if (target) handleToggleFavorite(target);
    });

    dom.btnSheetRename.addEventListener('click', () => {
      const target = state.sheetBook;
      closeBookActionSheet();
      if (target) handleRenameBook(target);
    });

    dom.btnSheetDelete.addEventListener('click', () => {
      const target = state.sheetBook;
      closeBookActionSheet();
      if (target) handleDeleteBook(target);
    });

    dom.btnPrevStep.addEventListener('click', () => stepPage(-1));
    dom.btnNextStep.addEventListener('click', () => stepPage(1));

    // Slider scrubbing
    dom.pageSlider.addEventListener('input', (e) => {
      if (!state.activeBook) return;
      const targetIdx = Math.max(0, Math.min(state.activeBook.totalPages - 1, Number(e.target.value) - 1));
      const total = state.activeBook.totalPages;
      const displayPage = targetIdx + 1;
      dom.readerPageCounter.textContent = `${displayPage} / ${total}`;
      dom.readerCornerBadge.textContent = `${displayPage} / ${total}`;
      dom.readerPercent.textContent = `${Math.round((displayPage / total) * 100)}%`;

      if (state.readingMode === 'single') {
        renderSinglePage(targetIdx);
      }
    });

    dom.pageSlider.addEventListener('change', (e) => {
      if (!state.activeBook) return;
      const targetIdx = Math.max(0, Math.min(state.activeBook.totalPages - 1, Number(e.target.value) - 1));
      if (state.readingMode === 'single') {
        renderSinglePage(targetIdx);
      } else {
        scrollToWebtoonPage(targetIdx, { instant: true });
      }
    });

    // Keyboard shortcuts (iPad external keyboard & desktop testing)
    window.addEventListener('keydown', (e) => {
      if (!state.activeBook) return;
      if (e.key === 'Escape') {
        if (!dom.readerOptionsModal.classList.contains('hidden')) {
          closeReaderOptionsSheet();
        } else {
          closeReader();
        }
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        stepPage(state.readingDirection === 'rtl' ? 1 : -1);
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        stepPage(state.readingDirection === 'rtl' ? -1 : 1);
      } else if (e.key === ' ') {
        e.preventDefault();
        toggleHud();
      }
    });

    // Scroll tracking for Webtoon mode
    window.addEventListener('scroll', onWindowScroll, { passive: true });

    // iOS Safari swipe-back / history popstate
    window.addEventListener('popstate', () => {
      if (state.activeBook) {
        closeReader({ fromPopState: true });
      }
    });

    // Persist progress safely on iOS app switch / backgrounding
    window.addEventListener('pagehide', flushProgressSave);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') {
        flushProgressSave();
      }
    });

    setupSingleStageGestures();
    setupWebtoonTapGesture();
  }

  async function init() {
    try {
      await db.open();
      state.defaultReadingMode = await db.getSetting('readingMode', 'single');
      state.defaultReadingDirection = await db.getSetting('readingDirection', 'rtl');
      state.readingMode = state.defaultReadingMode;
      state.readingDirection = state.defaultReadingDirection;
      state.readerBrightness = await db.getSetting('readerBrightness', 100);
      state.readerWarmFilter = await db.getSetting('readerWarmFilter', false);
      state.showCornerBadge = await db.getSetting('showCornerBadge', true);
    } catch (err) {
      console.error('[Init] DB init failed:', err);
      showToast('本機資料庫初始化失敗，請確認未處於私密瀏覽模式', { isError: true, duration: 4000 });
    }

    bindEvents();
    applyReaderDisplayFilters();
    setupIosInstallHint();
    await refreshBookshelf();
    registerServiceWorker();
  }

  document.addEventListener('DOMContentLoaded', init);
})();
