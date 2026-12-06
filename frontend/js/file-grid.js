'use strict';
/**
 * file-grid.js – CoLearn Visual Document Browser
 * ─────────────────────────────────────────────────────────────────
 * Implements a two-level visual document browsing experience:
 *   Level 1: Microsoft Start Menu-style grouped category tiles (PDF, DOCX, PPTX, Images)
 *   Level 2: Windows File Explorer-style icon grid with desktop file layout
 *
 * Direct visual reference:
 *   - Reference 1: Microsoft Start 2x2 grouped tiles
 *   - Reference 2: Windows File Explorer large icon grid layout
 */

/* ═══════════════════════════════════════════════════════════════
   CATEGORY DEFINITIONS & CONSTANTS
   ═══════════════════════════════════════════════════════════════ */

const FL_CATS = {
  pdf: {
    key: 'pdf',
    label: 'PDF',
    fullLabel: 'PDF Documents',
    ext: ['pdf'],
    color: '#E53935',
    accentLight: '#FFEBEE',
  },
  docx: {
    key: 'docx',
    label: 'DOCX',
    fullLabel: 'Word Documents',
    ext: ['docx', 'doc', 'txt', 'rtf', 'odt', 'csv', 'xlsx', 'xls'],
    color: '#185ABD',
    accentLight: '#DCEBFA',
  },
  pptx: {
    key: 'pptx',
    label: 'PPTX',
    fullLabel: 'PowerPoint Presentations',
    ext: ['pptx', 'ppt', 'odp', 'key'],
    color: '#D24726',
    accentLight: '#FBE5DE',
  },
  image: {
    key: 'image',
    label: 'Images',
    fullLabel: 'Photos & Images',
    ext: ['jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp', 'svg', 'ico', 'tiff'],
    color: '#F5F5F5',
    accentLight: '#333333',
  },
};

// State
let _flRenames = {};
let _flCurrentFiles = [];
let _flCurrentSuiteId = null;
let _flCurrentExpandedCat = null;
let _flCtxMenu = null;

/* ═══════════════════════════════════════════════════════════════
   INITIALISATION
   ═══════════════════════════════════════════════════════════════ */

function fileGridInit() {
  _flCurrentSuiteId = (window.AppState && window.AppState.currentSuite) ? window.AppState.currentSuite.id : null;
  _loadLocalRenames(_flCurrentSuiteId);

  // Hook into pending-docs-list mutations to auto-refresh when document-service adds or removes files
  const pendingList = document.getElementById('pending-docs-list');
  if (pendingList && !pendingList._flObserving) {
    pendingList._flObserving = true;
    let _flMutationRaf = null;
    const mo = new MutationObserver(() => {
      if (_flMutationRaf) return;
      _flMutationRaf = requestAnimationFrame(() => {
        _flMutationRaf = null;
        renderFileGrid(_flCurrentFiles);
      });
    });
    mo.observe(pendingList, { childList: true, subtree: true });
  }

  // Bind keyboard Escape to collapse expanded view
  if (!window._flEscapeBound) {
    window._flEscapeBound = true;
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && _flCurrentExpandedCat) {
        closeCategoryExplorer();
      }
    });
  }

  // Close context menu on outside click (bind once)
  if (!window._flDocClickBound) {
    window._flDocClickBound = true;
    document.addEventListener('click', _closeFileCtxMenu);
  }
}

/* ═══════════════════════════════════════════════════════════════
   CATEGORIZATION & METADATA HELPERS
   ═══════════════════════════════════════════════════════════════ */

function _categorizeFiles(files) {
  const result = { pdf: [], docx: [], pptx: [], image: [] };

  for (const file of files) {
    const cat = _getFileCategory(file);
    if (result[cat]) {
      result[cat].push(file);
    } else {
      // Fallback: put in DOCX/General documents bucket so no file is lost
      result.docx.push(file);
    }
  }

  return result;
}

function _getFileCategory(file) {
  const mime = ((file && file.mimeType) || '').toLowerCase();
  const name = ((file && file.fileName) || '').toLowerCase();
  const ext = _getExt(name);

  if (ext === 'pdf' || mime.includes('pdf')) return 'pdf';
  if (['docx', 'doc', 'txt', 'rtf', 'odt', 'csv', 'xlsx', 'xls'].includes(ext) || mime.includes('word') || mime.includes('document')) return 'docx';
  if (['pptx', 'ppt', 'odp', 'key'].includes(ext) || mime.includes('presentation') || mime.includes('powerpoint')) return 'pptx';
  if (['jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp', 'svg', 'ico', 'tiff'].includes(ext) || mime.includes('image')) return 'image';

  // Unknown extensions fall into docx bucket as general document
  return 'docx';
}

function _getExt(fileName) {
  const parts = String(fileName || '').toLowerCase().split('.');
  return parts.length > 1 ? parts[parts.length - 1] : '';
}

function _getUploaderName(file) {
  file = file || {};
  const stored = file.uploadedByName || file.uploaderName || file.ownerName;
  if (stored && !['Unknown', 'Unknown uploader', 'Someone'].includes(stored)) return stored;
  const uid = file.uploaderUid || file.ownerUid;
  const state = window.AppState || {};
  if (uid && state.currentUser && state.currentUser.uid === uid) {
    return state.currentUser.name || state.currentUser.displayName || state.currentUser.username || 'You';
  }
  const members = (state.currentSuite && Array.isArray(state.currentSuite.members)) ? state.currentSuite.members : [];
  const member = uid && members.find(m => m.uid === uid || m.id === uid);
  return (member && (member.name || member.displayName || member.username)) || stored || (file.ownerEmail ? file.ownerEmail.split('@')[0] : '') || 'Unknown uploader';
}

function _getImageThumbnailUrl(file) {
  if (!file) return '';
  return file.thumbnail || file.driveThumbnailUrl || file.thumbnailLink || file.driveDownloadLink || file.driveWebViewLink || '';
}

/* ═══════════════════════════════════════════════════════════════
   EXACT DOCUMENT ICON SVGs
   ═══════════════════════════════════════════════════════════════ */

/**
 * Standard Red PDF Document Icon
 * Matches Windows desktop PDF icon: white folded page, drop shadow, red branding banner.
 */
function _renderPdfIcon(size) {
  if (size === 'small') {
    return `
      <svg width="34" height="42" viewBox="0 0 34 42" fill="none" xmlns="http://www.w3.org/2000/svg" class="win-icon-svg" aria-label="PDF Document">
        <path d="M4 2C4 1.44772 4.44772 1 5 1H24L31 8V40C31 40.5523 30.5523 41 30 41H5C4.44772 41 4 40.5523 4 40V2Z" fill="#FFFFFF"/>
        <path d="M24 1V8H31L24 1Z" fill="#D8D8D8"/>
        <line x1="8" y1="12" x2="20" y2="12" stroke="#CBD5E1" stroke-width="1.5" stroke-linecap="round"/>
        <line x1="8" y1="16" x2="26" y2="16" stroke="#CBD5E1" stroke-width="1.5" stroke-linecap="round"/>
        <rect x="4" y="24" width="27" height="12" rx="1.5" fill="#E53935"/>
        <text x="17.5" y="33" fill="#FFFFFF" font-family="'Segoe UI', Roboto, sans-serif" font-size="7.5" font-weight="900" text-anchor="middle" letter-spacing="0.5">PDF</text>
      </svg>`;
  }

  return `
    <svg width="58" height="70" viewBox="0 0 58 70" fill="none" xmlns="http://www.w3.org/2000/svg" class="win-icon-svg" aria-label="PDF Document">
      <defs>
        <filter id="pdf-sh" x="-2" y="0" width="62" height="74" filterUnits="userSpaceOnUse">
          <feDropShadow dx="0" dy="2" stdDeviation="2.5" flood-color="#000000" flood-opacity="0.45"/>
        </filter>
      </defs>
      <g filter="url(#pdf-sh)">
        <path d="M6 3C6 1.89543 6.89543 1 8 1H40L52 13V65C52 66.1046 51.1046 67 50 67H8C6.89543 67 6 66.1046 6 65V3Z" fill="#FFFFFF"/>
        <path d="M40 1V13H52L40 1Z" fill="#D0D0D0"/>
        <path d="M40 13H52L40 1V13Z" fill="#E2E2E2"/>
      </g>
      <line x1="14" y1="20" x2="34" y2="20" stroke="#CBD5E1" stroke-width="2" stroke-linecap="round"/>
      <line x1="14" y1="26" x2="44" y2="26" stroke="#CBD5E1" stroke-width="2" stroke-linecap="round"/>
      <line x1="14" y1="32" x2="38" y2="32" stroke="#CBD5E1" stroke-width="2" stroke-linecap="round"/>
      <rect x="6" y="42" width="46" height="19" rx="2" fill="#E53935"/>
      <text x="29" y="56" fill="#FFFFFF" font-family="'Segoe UI', Roboto, sans-serif" font-size="11.5" font-weight="900" text-anchor="middle" letter-spacing="1">PDF</text>
    </svg>`;
}

/**
 * Microsoft Word-style Blue Document Icon
 * Features Word blue branding (#185ABD), folded corner, and DOCX banner.
 */
function _renderDocxIcon(size) {
  if (size === 'small') {
    return `
      <svg width="34" height="42" viewBox="0 0 34 42" fill="none" xmlns="http://www.w3.org/2000/svg" class="win-icon-svg" aria-label="Word Document">
        <path d="M4 2C4 1.44772 4.44772 1 5 1H24L31 8V40C31 40.5523 30.5523 41 30 41H5C4.44772 41 4 40.5523 4 40V2Z" fill="#FFFFFF"/>
        <path d="M24 1V8H31L24 1Z" fill="#D8D8D8"/>
        <line x1="8" y1="12" x2="20" y2="12" stroke="#CBD5E1" stroke-width="1.5" stroke-linecap="round"/>
        <line x1="8" y1="16" x2="26" y2="16" stroke="#CBD5E1" stroke-width="1.5" stroke-linecap="round"/>
        <rect x="4" y="24" width="27" height="12" rx="1.5" fill="#185ABD"/>
        <text x="17.5" y="33" fill="#FFFFFF" font-family="'Segoe UI', Roboto, sans-serif" font-size="7" font-weight="900" text-anchor="middle" letter-spacing="0.4">DOCX</text>
      </svg>`;
  }

  return `
    <svg width="58" height="70" viewBox="0 0 58 70" fill="none" xmlns="http://www.w3.org/2000/svg" class="win-icon-svg" aria-label="Word Document">
      <defs>
        <filter id="docx-sh" x="-2" y="0" width="62" height="74" filterUnits="userSpaceOnUse">
          <feDropShadow dx="0" dy="2" stdDeviation="2.5" flood-color="#000000" flood-opacity="0.45"/>
        </filter>
      </defs>
      <g filter="url(#docx-sh)">
        <path d="M6 3C6 1.89543 6.89543 1 8 1H40L52 13V65C52 66.1046 51.1046 67 50 67H8C6.89543 67 6 66.1046 6 65V3Z" fill="#FFFFFF"/>
        <path d="M40 1V13H52L40 1Z" fill="#D0D0D0"/>
        <path d="M40 13H52L40 1V13Z" fill="#E2E2E2"/>
      </g>
      <line x1="14" y1="20" x2="34" y2="20" stroke="#CBD5E1" stroke-width="2" stroke-linecap="round"/>
      <line x1="14" y1="26" x2="44" y2="26" stroke="#CBD5E1" stroke-width="2" stroke-linecap="round"/>
      <line x1="14" y1="32" x2="40" y2="32" stroke="#CBD5E1" stroke-width="2" stroke-linecap="round"/>
      <rect x="6" y="42" width="46" height="19" rx="2" fill="#185ABD"/>
      <text x="29" y="56" fill="#FFFFFF" font-family="'Segoe UI', Roboto, sans-serif" font-size="11" font-weight="900" text-anchor="middle" letter-spacing="0.5">DOCX</text>
    </svg>`;
}

/**
 * Microsoft PowerPoint-style Red/Orange Document Icon
 * Features terracotta branding (#D24726), presentation pie graphic, and PPTX banner.
 * Clearly distinct from the PDF red icon.
 */
function _renderPptxIcon(size) {
  if (size === 'small') {
    return `
      <svg width="34" height="42" viewBox="0 0 34 42" fill="none" xmlns="http://www.w3.org/2000/svg" class="win-icon-svg" aria-label="PowerPoint Presentation">
        <path d="M4 2C4 1.44772 4.44772 1 5 1H24L31 8V40C31 40.5523 30.5523 41 30 41H5C4.44772 41 4 40.5523 4 40V2Z" fill="#FFFFFF"/>
        <path d="M24 1V8H31L24 1Z" fill="#D8D8D8"/>
        <circle cx="17.5" cy="16" r="5" fill="#FDBA74"/>
        <path d="M17.5 11 A 5 5 0 0 1 22.5 16 L 17.5 16 Z" fill="#D24726"/>
        <rect x="4" y="24" width="27" height="12" rx="1.5" fill="#D24726"/>
        <text x="17.5" y="33" fill="#FFFFFF" font-family="'Segoe UI', Roboto, sans-serif" font-size="7" font-weight="900" text-anchor="middle" letter-spacing="0.4">PPTX</text>
      </svg>`;
  }

  return `
    <svg width="58" height="70" viewBox="0 0 58 70" fill="none" xmlns="http://www.w3.org/2000/svg" class="win-icon-svg" aria-label="PowerPoint Presentation">
      <defs>
        <filter id="pptx-sh" x="-2" y="0" width="62" height="74" filterUnits="userSpaceOnUse">
          <feDropShadow dx="0" dy="2" stdDeviation="2.5" flood-color="#000000" flood-opacity="0.45"/>
        </filter>
      </defs>
      <g filter="url(#pptx-sh)">
        <path d="M6 3C6 1.89543 6.89543 1 8 1H40L52 13V65C52 66.1046 51.1046 67 50 67H8C6.89543 67 6 66.1046 6 65V3Z" fill="#FFFFFF"/>
        <path d="M40 1V13H52L40 1Z" fill="#D0D0D0"/>
        <path d="M40 13H52L40 1V13Z" fill="#E2E2E2"/>
      </g>
      <!-- Presentation Graphic -->
      <path d="M17 31 A 7.5 7.5 0 0 1 24.5 23.5 V 31 Z" fill="#F97316"/>
      <path d="M24.5 31 V 23.5 A 7.5 7.5 0 1 1 17 31 Z" fill="#D24726"/>
      <line x1="30" y1="24" x2="42" y2="24" stroke="#CBD5E1" stroke-width="2" stroke-linecap="round"/>
      <line x1="30" y1="29" x2="40" y2="29" stroke="#CBD5E1" stroke-width="2" stroke-linecap="round"/>
      <rect x="6" y="42" width="46" height="19" rx="2" fill="#D24726"/>
      <text x="29" y="56" fill="#FFFFFF" font-family="'Segoe UI', Roboto, sans-serif" font-size="11" font-weight="900" text-anchor="middle" letter-spacing="0.5">PPTX</text>
    </svg>`;
}

/**
 * Image Document Icon or Thumbnail
 * Uses real image thumbnail when available; falls back to clean light image-sheet icon.
 */
function _renderImageIcon(file, size) {
  const thumbUrl = _getImageThumbnailUrl(file);

  if (thumbUrl && size !== 'small') {
    return `
      <div class="win-img-thumb-frame">
        <img src="${_esc(thumbUrl)}" alt="${_esc(file.fileName || 'Image')}" class="win-img-thumb" loading="lazy"
             onerror="this.parentElement.outerHTML=_renderImageFallbackSvg('large');"/>
      </div>`;
  }

  if (thumbUrl && size === 'small') {
    return `
      <div class="ms-mini-thumb-wrap">
        <img src="${_esc(thumbUrl)}" alt="" class="ms-mini-thumb" loading="lazy"
             onerror="this.parentElement.outerHTML=_renderImageFallbackSvg('small');"/>
      </div>`;
  }

  return _renderImageFallbackSvg(size);
}

function _renderImageFallbackSvg(size) {
  if (size === 'small') {
    return `
      <svg width="34" height="42" viewBox="0 0 34 42" fill="none" xmlns="http://www.w3.org/2000/svg" class="win-icon-svg" aria-label="Image File">
        <path d="M4 2C4 1.44772 4.44772 1 5 1H24L31 8V40C31 40.5523 30.5523 41 30 41H5C4.44772 41 4 40.5523 4 40V2Z" fill="#F8FAFC"/>
        <path d="M24 1V8H31L24 1Z" fill="#E2E8F0"/>
        <circle cx="12" cy="18" r="2.5" fill="#F59E0B"/>
        <path d="M9 34L15 26L20 31L23 28L27 34H9Z" fill="#64748B"/>
        <rect x="4" y="36" width="27" height="4" fill="#94A3B8"/>
      </svg>`;
  }

  return `
    <svg width="58" height="70" viewBox="0 0 58 70" fill="none" xmlns="http://www.w3.org/2000/svg" class="win-icon-svg" aria-label="Image File">
      <defs>
        <filter id="img-sh" x="-2" y="0" width="62" height="74" filterUnits="userSpaceOnUse">
          <feDropShadow dx="0" dy="2" stdDeviation="2.5" flood-color="#000000" flood-opacity="0.35"/>
        </filter>
      </defs>
      <g filter="url(#img-sh)">
        <path d="M6 3C6 1.89543 6.89543 1 8 1H40L52 13V65C52 66.1046 51.1046 67 50 67H8C6.89543 67 6 66.1046 6 65V3Z" fill="#F8FAFC"/>
        <path d="M40 1V13H52L40 1Z" fill="#E2E8F0"/>
        <path d="M40 13H52L40 1V13Z" fill="#CBD5E1"/>
      </g>
      <rect x="12" y="18" width="34" height="42" rx="3" fill="#F1F5F9" stroke="#E2E8F0" stroke-width="1.5"/>
      <circle cx="21" cy="28" r="3.5" fill="#F59E0B"/>
      <path d="M15 54L23 41L29 48L34 43L43 54H15Z" fill="#64748B"/>
    </svg>`;
}

function _renderFileIcon(cat, file, size) {
  if (cat === 'pdf') return _renderPdfIcon(size);
  if (cat === 'docx') return _renderDocxIcon(size);
  if (cat === 'pptx') return _renderPptxIcon(size);
  if (cat === 'image') return _renderImageIcon(file, size);
  return _renderDocxIcon(size);
}

/* ═══════════════════════════════════════════════════════════════
   MAIN RENDER — SCREEN 1 & SCREEN 2
   ═══════════════════════════════════════════════════════════════ */

/**
 * Main entry point called after files are loaded from REST or realtime listeners.
 * Renders the Microsoft Start category tiles and updates the expanded File Explorer view if open.
 */
function renderFileGrid(files) {
  _flCurrentFiles = Array.isArray(files) ? files : [];
  _flCurrentSuiteId = (window.AppState && window.AppState.currentSuite) ? window.AppState.currentSuite.id : null;

  // Mirror Drive status
  const driveConnected = (typeof _driveConnected !== 'undefined' && _driveConnected === true) || (window.DocumentService && window.DocumentService.driveConnected === true);
  const homeBanner = document.getElementById('drive-connect-banner-home');
  if (homeBanner) homeBanner.style.display = driveConnected ? 'none' : 'flex';

  // Sort newest first
  const sorted = [..._flCurrentFiles].sort((a, b) => {
    return new Date(b.uploadedAt || 0) - new Date(a.uploadedAt || 0);
  });

  const categorized = _categorizeFiles(sorted);
  const gridSig = `${_flCurrentSuiteId || ''}:${driveConnected ? 1 : 0}:` +
    sorted.map(f => `${f.id || f.fileId || ''}:${f.fileName || f.name || ''}:${f.uploadedAt || ''}`).join('|');

  // Render Screen 1: Microsoft Start 2x2 Category Overview in #ms-category-grid (Documents view)
  const docsGrid = document.getElementById('ms-category-grid');
  if (docsGrid && docsGrid.dataset.renderSig !== gridSig) {
    docsGrid.dataset.renderSig = gridSig;
    docsGrid.innerHTML = _buildStartGridHtml(categorized, false);
  }

  // Also render into Suite Overview's #ws-file-category-grid
  const overviewGrid = document.getElementById('ws-file-category-grid');
  if (overviewGrid && overviewGrid.dataset.renderSig !== gridSig) {
    overviewGrid.dataset.renderSig = gridSig;
    overviewGrid.innerHTML = _buildStartGridHtml(categorized, true);
  }

  // Update Screen 2 if currently viewing an expanded category
  if (_flCurrentExpandedCat) {
    _renderExplorerCategoryView(_flCurrentExpandedCat, categorized[_flCurrentExpandedCat] || []);
  }
}

/**
 * Builds the Microsoft Start-style 2x2 grouped tiles grid (Reference 1)
 */
function _buildStartGridHtml(categorized, isSuiteOverview) {
  const catKeys = ['pdf', 'docx', 'pptx', 'image'];
  let html = '';

  for (const catKey of catKeys) {
    const def = FL_CATS[catKey];
    const files = categorized[catKey] || [];
    const count = files.length;
    const previewFiles = files.slice(0, 4);

    let slotsHtml = '';
    for (let i = 0; i < 4; i++) {
      if (i === 3 && count > 4) {
        // Overflow pill
        slotsHtml += `
          <div class="ms-preview-slot" title="${count - 3} more ${def.label} documents">
            <div class="ms-preview-overflow">+${count - 3}</div>
          </div>`;
      } else if (i < previewFiles.length) {
        const file = previewFiles[i];
        const uploader = _getUploaderName(file);
        const displayName = getLocalFileName(file.id, file.fileName);
        slotsHtml += `
          <div class="ms-preview-slot" title="${_esc(displayName)}&#10;Uploaded by ${_esc(uploader)}">
            <div class="ms-preview-icon-wrap">
              ${_renderFileIcon(catKey, file, 'small')}
            </div>
          </div>`;
      } else {
        slotsHtml += `<div class="ms-preview-slot empty"></div>`;
      }
    }

    const clickAction = isSuiteOverview
      ? `openCategoryExplorer('${catKey}', true)`
      : `openCategoryExplorer('${catKey}', false)`;

    const emptyPlaceholder = count === 0
      ? `<div class="ms-tile-empty-placeholder">
           <span class="material-symbols-outlined" style="color:${def.color}">folder_open</span>
           <span>No files</span>
         </div>`
      : `<div class="ms-tile-previews">${slotsHtml}</div>`;

    html += `
      <div class="ms-start-tile-wrapper" onclick="${clickAction}" role="button" tabindex="0"
           aria-label="Open ${def.fullLabel} category, ${count} file${count === 1 ? '' : 's'}"
           onkeydown="if(event.key==='Enter'||event.key===' '){${clickAction};event.preventDefault();}">
        <div class="ms-start-tile">
          ${emptyPlaceholder}
        </div>
        <div class="ms-tile-label-group">
          <span class="ms-tile-title">${def.label}</span>
          <span class="ms-tile-count">${count} file${count === 1 ? '' : 's'}</span>
        </div>
      </div>`;
  }

  return html;
}

/* ═══════════════════════════════════════════════════════════════
   EXPANSION & EXPLORER VIEW (SCREEN 2)
   ═══════════════════════════════════════════════════════════════ */

/**
 * Opens the Windows File Explorer-style category browsing view.
 * @param {string} catKey - 'pdf', 'docx', 'pptx', 'image'
 * @param {boolean} fromOverview - whether called from Suite Overview
 */
function openCategoryExplorer(catKey, fromOverview) {
  _flCurrentExpandedCat = catKey;

  // If clicked from Suite Overview, switch to Documents view
  if (fromOverview && typeof window.setWSState === 'function') {
    window.setWSState('docs');
  }

  const def = FL_CATS[catKey] || FL_CATS.pdf;
  const sorted = [..._flCurrentFiles].sort((a, b) => {
    return new Date(b.uploadedAt || 0) - new Date(a.uploadedAt || 0);
  });
  const categorized = _categorizeFiles(sorted);
  const files = categorized[catKey] || [];

  _renderExplorerCategoryView(catKey, files);

  // Switch screens
  const screenOverview = document.getElementById('doc-screen-overview');
  const screenExplorer = document.getElementById('doc-screen-explorer');
  if (screenOverview) {
    screenOverview.style.display = 'none';
    screenOverview.classList.remove('doc-screen-entering');
  }
  if (screenExplorer) {
    screenExplorer.style.display = 'block';
    screenExplorer.classList.remove('doc-screen-entering');
    // Trigger smooth entering animation
    void screenExplorer.offsetWidth;
    screenExplorer.classList.add('doc-screen-entering');
    screenExplorer.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }
}

/**
 * Renders the expanded category files in Windows File Explorer icon-grid layout (Reference 2).
 */
function _renderExplorerCategoryView(catKey, files) {
  const def = FL_CATS[catKey] || FL_CATS.pdf;
  const crumbCat = document.getElementById('win-crumb-category');
  const countBadge = document.getElementById('win-category-count-badge');
  const uploadBtnLabel = document.getElementById('win-upload-btn-label');
  const grid = document.getElementById('win-explorer-grid');

  if (crumbCat) crumbCat.textContent = def.label;
  if (countBadge) countBadge.textContent = `${files.length} file${files.length === 1 ? '' : 's'}`;
  if (uploadBtnLabel) uploadBtnLabel.textContent = `Upload ${def.label}`;

  if (!grid) return;

  if (files.length === 0) {
    const catIcons = {
      pdf: 'picture_as_pdf',
      docx: 'description',
      pptx: 'slideshow',
      image: 'image',
    };
    const catIcon = catIcons[catKey] || 'upload_file';

    grid.innerHTML = `
      <div class="win-explorer-empty">
        <div class="win-empty-icon-halo win-empty-${_esc(catKey)}">
          <span class="material-symbols-outlined">${catIcon}</span>
        </div>
        <div class="win-explorer-empty-title">No ${def.label} documents yet</div>
        <div class="win-explorer-empty-sub">Upload your first ${def.label} study material to this suite.</div>
        <button type="button" onclick="handleDocumentUpload()" class="win-empty-upload-btn" title="Upload ${def.label}">
          <span class="material-symbols-outlined">cloud_upload</span>
          <span>Upload ${def.label}</span>
        </button>
      </div>`;
    return;
  }

  const isHostOrAdmin = _isHostOrAdmin();
  const currentUid = (window.AppState && window.AppState.currentUser) ? window.AppState.currentUser.uid : null;

  let html = '';
  for (const file of files) {
    const displayName = getLocalFileName(file.id, file.fileName);
    const uploaderName = _getUploaderName(file);
    const canDelete = isHostOrAdmin || (file.ownerUid && file.ownerUid === currentUid) || (file.uploaderUid && file.uploaderUid === currentUid);

    html += `
      <div class="win-file-item" data-file-id="${_esc(file.id)}"
           onclick="_handleFileClick(event, '${_esc(file.id)}')"
           ondblclick="_previewFile('${_esc(file.id)}')"
           oncontextmenu="_showFileCtxMenu(event, '${_esc(file.id)}')"
           role="button" tabindex="0"
           title="${_esc(file.fileName || 'Untitled')}&#10;Uploaded by ${_esc(uploaderName)}"
           onkeydown="if(event.key==='Enter'){_previewFile('${_esc(file.id)}');}">
        <div class="win-file-icon-wrap">
          ${_renderFileIcon(catKey, file, 'large')}
        </div>
        <div class="win-file-name" title="${_esc(file.fileName || 'Untitled')}">
          ${_esc(displayName)}
        </div>
        <div class="win-file-uploader" title="Uploaded by ${_esc(uploaderName)}">
          Uploaded by <strong>${_esc(uploaderName)}</strong>
        </div>
        <div class="win-file-actions">
          <button type="button" class="win-act-btn" onclick="event.stopPropagation();_previewFile('${_esc(file.id)}');" title="Preview document">
            <span class="material-symbols-outlined">visibility</span>
          </button>
          ${file.driveDownloadLink ? `
            <a class="win-act-btn" href="${_esc(file.driveDownloadLink)}" target="_blank" download onclick="event.stopPropagation();" title="Download">
              <span class="material-symbols-outlined">download</span>
            </a>` : ''}
          ${canDelete ? `
            <button type="button" class="win-act-btn win-act-danger" onclick="event.stopPropagation();_deleteFile('${_esc(file.id)}');" title="Delete">
              <span class="material-symbols-outlined">delete</span>
            </button>` : ''}
        </div>
      </div>`;
  }

  grid.innerHTML = html;
}

/**
 * Collapses the expanded File Explorer view and returns to the 4 Microsoft Start category tiles.
 */
function closeCategoryExplorer() {
  _flCurrentExpandedCat = null;
  const screenOverview = document.getElementById('doc-screen-overview');
  const screenExplorer = document.getElementById('doc-screen-explorer');
  if (screenExplorer) {
    screenExplorer.style.display = 'none';
    screenExplorer.classList.remove('doc-screen-entering');
  }
  if (screenOverview) {
    screenOverview.style.display = 'block';
    screenOverview.classList.remove('doc-screen-entering');
    void screenOverview.offsetWidth;
    screenOverview.classList.add('doc-screen-entering');
  }
  _closeFileCtxMenu();
}

function _handleFileClick(event, fileId) {
  // Deselect other items
  document.querySelectorAll('.win-file-item.selected').forEach(el => el.classList.remove('selected'));
  const current = event.currentTarget;
  if (current) current.classList.add('selected');
}

/* ═══════════════════════════════════════════════════════════════
   FILE ACTIONS & CONTEXT MENU
   ═══════════════════════════════════════════════════════════════ */

function _previewFile(fileId) {
  const file = _flCurrentFiles.find(f => f.id === fileId);
  if (!file) return;

  // Use DocumentRenderer overlay or fallback viewer
  if (typeof DocumentRenderer !== 'undefined' && typeof DocumentRenderer.renderDocumentOverlay === 'function') {
    DocumentRenderer.renderDocumentOverlay(file);
  } else if (typeof openDriveFileViewer === 'function') {
    openDriveFileViewer(file);
  } else if (file.driveWebViewLink) {
    window.open(file.driveWebViewLink, '_blank');
  }
}

function _deleteFile(fileId) {
  const file = _flCurrentFiles.find(f => f.id === fileId);
  if (!file) return;
  const name = getLocalFileName(fileId, file.fileName);
  if (!confirm(`Delete "${name}"? This cannot be undone.`)) return;

  const suiteId = _flCurrentSuiteId;
  if (typeof window.deleteDriveFile === 'function') {
    window.deleteDriveFile(fileId, suiteId);
  } else {
    fileGridFetch(`/api/drive/files/${fileId}`, {
      method: 'DELETE',
      body: JSON.stringify({ suiteId }),
      headers: { 'Content-Type': 'application/json' },
    }).then(res => {
      if (res && res.success) {
        if (typeof showToast === 'function') showToast('main-toast', 'File deleted', 'success');
        _flCurrentFiles = _flCurrentFiles.filter(f => f.id !== fileId);
        renderFileGrid(_flCurrentFiles);
      } else {
        if (typeof showToast === 'function') showToast('main-toast', (res && res.error) || 'Delete failed', 'error');
      }
    }).catch(err => {
      if (typeof showToast === 'function') showToast('main-toast', 'Delete failed: ' + err.message, 'error');
    });
  }
}

function _promptRename(fileId) {
  const file = _flCurrentFiles.find(f => f.id === fileId);
  if (!file) return;

  const current = getLocalFileName(fileId, file.fileName);
  const newName = prompt('Rename file:', current);
  if (!newName || newName.trim() === '' || newName.trim() === current) return;

  const trimmed = newName.trim();
  const origExt = _getExt(file.fileName);
  const newExt = _getExt(trimmed);
  const finalName = (origExt && !newExt) ? `${trimmed}.${origExt}` : trimmed;

  renameDriveFileById(fileId, finalName);
}

function _showFileCtxMenu(event, fileId) {
  event.preventDefault();
  event.stopPropagation();
  _closeFileCtxMenu();

  const file = _flCurrentFiles.find(f => f.id === fileId);
  if (!file) return;

  const isHostOrAdmin = _isHostOrAdmin();
  const currentUid = (window.AppState && window.AppState.currentUser) ? window.AppState.currentUser.uid : null;
  const canDelete = isHostOrAdmin || (file.ownerUid && file.ownerUid === currentUid) || (file.uploaderUid && file.uploaderUid === currentUid);
  const canRename = isHostOrAdmin || (file.ownerUid && file.ownerUid === currentUid) || (file.uploaderUid && file.uploaderUid === currentUid);

  const menu = document.createElement('div');
  menu.id = 'win-file-ctx-menu';
  menu.className = 'win-ctx-menu';
  menu.style.cssText = `
    position: fixed;
    top: ${event.clientY}px;
    left: ${event.clientX}px;
    z-index: 2500;
  `;

  const items = [];
  if (file.driveEmbedUrl || file.driveWebViewLink) {
    items.push({ label: '👁️  Preview', action: () => _previewFile(fileId) });
  }
  if (file.driveDownloadLink) {
    items.push({ label: '⬇️  Download', action: () => window.open(file.driveDownloadLink, '_blank') });
  }
  if (canRename) {
    items.push({ label: '✏️  Rename', action: () => _promptRename(fileId) });
  }
  if (items.length > 0 && canDelete) {
    items.push({ sep: true });
  }
  if (canDelete) {
    items.push({ label: '🗑️  Delete', action: () => _deleteFile(fileId), danger: true });
  }

  menu.innerHTML = items.map(item => {
    if (item.sep) return '<div class="win-ctx-sep"></div>';
    return `<button type="button" class="win-ctx-item${item.danger ? ' danger' : ''}">${item.label}</button>`;
  }).join('');

  const btns = menu.querySelectorAll('button.win-ctx-item');
  const actionItems = items.filter(i => !i.sep);
  btns.forEach((btn, i) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      _closeFileCtxMenu();
      actionItems[i].action();
    });
  });

  document.body.appendChild(menu);
  _flCtxMenu = menu;

  // Viewport bounds detection
  requestAnimationFrame(() => {
    const rect = menu.getBoundingClientRect();
    if (rect.right > window.innerWidth) menu.style.left = `${Math.max(10, window.innerWidth - rect.width - 10)}px`;
    if (rect.bottom > window.innerHeight) menu.style.top = `${Math.max(10, window.innerHeight - rect.height - 10)}px`;
  });
}

function _closeFileCtxMenu() {
  if (_flCtxMenu) {
    _flCtxMenu.remove();
    _flCtxMenu = null;
  }
}

/* ═══════════════════════════════════════════════════════════════
   RENAME PERSISTENCE & LOCAL OVERRIDES
   ═══════════════════════════════════════════════════════════════ */

function renameDriveFileById(fileId, newName) {
  const file = _flCurrentFiles.find(f => f.id === fileId);
  if (!file) return;

  setLocalFileName(fileId, newName);
  renderFileGrid(_flCurrentFiles);

  const suiteId = _flCurrentSuiteId;
  fileGridFetch(`/api/drive/files/${fileId}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: newName, suiteId }),
  }).then(res => {
    if (res && res.success) {
      delete _flRenames[fileId];
      _saveLocalRenames(suiteId);
      if (typeof showToast === 'function') showToast('main-toast', `Renamed to "${newName}"`, 'success');
    } else {
      if (typeof showToast === 'function') showToast('main-toast', (res && res.error) || 'Rename failed', 'error');
    }
  }).catch(err => {
    if (typeof showToast === 'function') showToast('main-toast', 'Rename failed: ' + err.message, 'error');
  });
}

function getLocalFileName(fileId, fallback) {
  return _flRenames[fileId] || fallback || 'Untitled';
}

function setLocalFileName(fileId, name) {
  _flRenames[fileId] = name;
  _saveLocalRenames(_flCurrentSuiteId);
}

function _loadLocalRenames(suiteId) {
  if (!suiteId) return;
  try {
    const raw = localStorage.getItem(`colearn_renames_${suiteId}`);
    _flRenames = raw ? JSON.parse(raw) : {};
  } catch (e) {
    _flRenames = {};
  }
}

function _saveLocalRenames(suiteId) {
  if (!suiteId) return;
  try {
    localStorage.setItem(`colearn_renames_${suiteId}`, JSON.stringify(_flRenames));
  } catch (e) {}
}

/* ═══════════════════════════════════════════════════════════════
   HELPERS & PERMISSIONS
   ═══════════════════════════════════════════════════════════════ */

function _isHostOrAdmin() {
  const role = (window.AppState && window.AppState.wsRole) || 'member';
  return role === 'host' || role === 'admin';
}

function _esc(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function fileGridFetch(path, options = {}) {
  const headers = Object.assign({}, options.headers || {});
  const state = window.AppState || {};
  const uid = state.currentUser ? state.currentUser.uid : null;
  const token = state.currentUser ? state.currentUser.token : null;

  if (uid) headers['X-FS-UID'] = uid;
  if (token) headers['Authorization'] = `Bearer ${token}`;

  const base = (window.CONFIG && window.CONFIG.API_BASE) || '';
  const cleanPath = path.startsWith('/') ? path : `/${path}`;
  const credentialsMode = options.credentials || (window.CONFIG && window.CONFIG.IS_CROSS_ORIGIN ? 'include' : 'same-origin');

  return fetch(`${base}${cleanPath}`, {
    ...options,
    credentials: credentialsMode,
    headers,
  }).then(r => r.json());
}

/* ═══════════════════════════════════════════════════════════════
   EXPOSE TO WINDOW & BACKWARD COMPATIBILITY
   ═══════════════════════════════════════════════════════════════ */

window.fileGridInit          = fileGridInit;
window.renderFileGrid        = renderFileGrid;
window.openCategoryExplorer  = openCategoryExplorer;
window.closeCategoryExplorer = closeCategoryExplorer;
window.openCategoryModal     = openCategoryExplorer; // Alias for backward compatibility
window.closeCategoryModal    = closeCategoryExplorer; // Alias for backward compatibility
window.getLocalFileName      = getLocalFileName;
window.setLocalFileName      = setLocalFileName;
window.renameDriveFileById   = renameDriveFileById;
window._previewFile          = _previewFile;
window._deleteFile           = _deleteFile;
window._showFileCtxMenu      = _showFileCtxMenu;
window._closeFileCtxMenu     = _closeFileCtxMenu;
window._handleFileClick      = _handleFileClick;
