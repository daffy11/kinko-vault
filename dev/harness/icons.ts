// Obsidian の setIcon (Lucide アイコン名) を innerHTML を使わず SVG DOM で再現

const SVG_NS = 'http://www.w3.org/2000/svg';

const ICON_PATHS: Record<string, string[]> = {
  'dices': ['M2 10h12v12H2z', 'M17.9 14l3.5-3.5a2 2 0 0 0 0-3L16.5 2.6a2 2 0 0 0-3 0L10 6.1', 'M6 18h.01', 'M10 14h.01', 'M15 6h.01', 'M18 9h.01'],
  'external-link': ['M15 3h6v6', 'M10 14L21 3', 'M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6'],
  'layout-template': ['M3 3h18v7H3z', 'M3 14h9v7H3z', 'M16 14h5v7h-5z'],
  'credit-card': ['M2 5h20v14H2z', 'M2 10h20'],
  'landmark': ['M3 22h18', 'M6 18v-7', 'M10 18v-7', 'M14 18v-7', 'M18 18v-7', 'M12 2l8 5H4z'],
  'wifi': ['M12 20h.01', 'M2 8.8a15 15 0 0 1 20 0', 'M5 12.9a10 10 0 0 1 14 0', 'M8.5 16.4a5 5 0 0 1 7 0'],
  'id-card': ['M2 5h20v14H2z', 'M16 10h2', 'M16 14h2', 'M9 11m-2 0a2 2 0 1 0 4 0a2 2 0 1 0 -4 0', 'M6.2 15a3 3 0 0 1 5.6 0'],
  lock: ['M5 11h14v10H5z', 'M8 11V7a4 4 0 0 1 8 0v4'],
  shield: ['M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z'],
  'shield-plus': ['M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z', 'M12 8v6', 'M9 11h6'],
  'shield-check': ['M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z', 'M9 12l2 2 4-4'],
  'shield-off': ['M19.7 14a6.9 6.9 0 0 0 .3-2V5l-8-3-3.2 1.2', 'M4.7 4.7 4 5v7c0 6 8 10 8 10a20 20 0 0 0 5.6-4', 'M2 2l20 20'],
  vault: ['M3 5h18v14H3z', 'M12 12m-3 0a3 3 0 1 0 6 0a3 3 0 1 0 -6 0', 'M7 9h.01', 'M17 9h.01', 'M7 15h.01', 'M17 15h.01'],
  eye: ['M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7z', 'M12 12m-3 0a3 3 0 1 0 6 0a3 3 0 1 0 -6 0'],
  'eye-off': ['M17.94 17.94A10.9 10.9 0 0 1 12 19c-6.5 0-10-7-10-7a18.5 18.5 0 0 1 5.06-5.94', 'M9.9 4.24A10.9 10.9 0 0 1 12 5c6.5 0 10 7 10 7a18.5 18.5 0 0 1-2.16 3.19', 'M2 2l20 20'],
  search: ['M11 11m-7 0a7 7 0 1 0 14 0a7 7 0 1 0 -14 0', 'M21 21l-4.35-4.35'],
  x: ['M18 6L6 18', 'M6 6l12 12'],
  'file-plus': ['M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z', 'M14 2v6h6', 'M12 12v6', 'M9 15h6'],
  'folder-plus': ['M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z', 'M12 11v6', 'M9 14h6'],
  upload: ['M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4', 'M17 8l-5-5-5 5', 'M12 3v12'],
  'image-plus': ['M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h7', 'M16 5h6', 'M19 2v6', 'M21 15l-5-5L5 21'],
  folder: ['M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z'],
  'folder-open': ['M2 7a2 2 0 0 1 2-2h5l2 2h9a2 2 0 0 1 2 2v1H6l-4 9V7z', 'M4 19l3-9h15l-3 9H4z'],
  'file-text': ['M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z', 'M14 2v6h6', 'M8 13h8', 'M8 17h6'],
  image: ['M3 5h18v14H3z', 'M8.5 10m-1.5 0a1.5 1.5 0 1 0 3 0a1.5 1.5 0 1 0 -3 0', 'M21 15l-5-5L5 19'],
  'file-spreadsheet': ['M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z', 'M14 2v6h6', 'M8 13h8', 'M8 17h8', 'M12 11v8'],
  music: ['M9 18V5l12-2v13', 'M6 18m-3 0a3 3 0 1 0 6 0a3 3 0 1 0 -6 0', 'M18 16m-3 0a3 3 0 1 0 6 0a3 3 0 1 0 -6 0'],
  film: ['M3 5h18v14H3z', 'M7 5v14', 'M17 5v14', 'M3 12h18'],
  file: ['M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z', 'M14 2v6h6'],
  'chevron-down': ['M6 9l6 6 6-6'],
  'chevron-right': ['M9 18l6-6-6-6'],
  pencil: ['M17 3a2.8 2.8 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5z'],
  'folder-input': ['M2 9V5a2 2 0 0 1 2-2h4l2 3h10a2 2 0 0 1 2 2v11a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2v-2', 'M2 13h10', 'M9 10l3 3-3 3'],
  'trash-2': ['M3 6h18', 'M8 6V4h8v2', 'M6 6l1 14h10l1-14', 'M10 11v6', 'M14 11v6'],
  'arrow-left': ['M19 12H5', 'M12 19l-7-7 7-7'],
  'refresh-cw': ['M21 12a9 9 0 1 1-2.64-6.36', 'M21 3v6h-6'],
  settings: ['M12 12m-3 0a3 3 0 1 0 6 0a3 3 0 1 0 -6 0', 'M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.09a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.09a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z'],
  'key-round': ['M2 18v3c0 .6.4 1 1 1h4v-3h3v-3h2l1.4-1.4a6.5 6.5 0 1 0-4-4Z', 'M16.5 7.5m-1 0a1 1 0 1 0 2 0a1 1 0 1 0 -2 0'],
  home: ['M3 10.5L12 3l9 7.5', 'M5 9.5V20h14V9.5'],
  'plus': ['M5 12h14', 'M12 5v14'],
  'more-horizontal': ['M5 12h.01', 'M12 12h.01', 'M19 12h.01'],
  'arrow-up-down': ['M21 16l-4 4-4-4', 'M17 20V4', 'M3 8l4-4 4 4', 'M7 4v16'],
  'arrow-up-narrow-wide': ['M3 8l4-4 4 4', 'M7 4v16', 'M11 12h4', 'M11 16h7', 'M11 20h10'],
  'arrow-down-wide-narrow': ['M3 16l4 4 4-4', 'M7 20V4', 'M11 4h10', 'M11 8h7', 'M11 12h4'],
  'file-type': ['M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z', 'M14 2v6h6', 'M9 13v-1h6v1', 'M12 12v6', 'M11 18h2'],
  'copy': ['M9 9h12v12H9z', 'M5 15H3V3h12v2'],
  'check': ['M20 6L9 17l-5-5'],
  'git-fork': ['M12 18m-3 0a3 3 0 1 0 6 0a3 3 0 1 0 -6 0', 'M6 6m-3 0a3 3 0 1 0 6 0a3 3 0 1 0 -6 0', 'M18 6m-3 0a3 3 0 1 0 6 0a3 3 0 1 0 -6 0', 'M18 9v2c0 .6-.4 1-1 1H7c-.6 0-1-.4-1-1V9', 'M12 12v3'],
  'git-merge': ['M18 18m-3 0a3 3 0 1 0 6 0a3 3 0 1 0 -6 0', 'M6 6m-3 0a3 3 0 1 0 6 0a3 3 0 1 0 -6 0', 'M6 21V9a9 9 0 0 0 9 9'],
  'book-open': ['M12 7v14', 'M3 18V4h6a3 3 0 0 1 3 3 3 3 0 0 1 3-3h6v14h-6a3 3 0 0 0-3 3 3 3 0 0 0-3-3z'],
  'alert-triangle': ['M12 3l10 17H2z', 'M12 9v5', 'M12 17h.01'],
  'import': ['M12 3v12', 'M8 11l4 4 4-4', 'M8 5H4a2 2 0 0 0-2 2v10a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2h-4'],
  'square-pen': ['M12 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7', 'M18.4 2.6a2 2 0 0 1 3 3L12 15l-4 1 1-4z'],
  'history': ['M3 12a9 9 0 1 0 3-6.7L3 8', 'M3 3v5h5', 'M12 7v5l4 2'],
  'share': ['M4 12v8h16v-8', 'M16 6l-4-4-4 4', 'M12 2v13'],
  'timer': ['M10 2h4', 'M12 14l3-3', 'M12 14m-8 0a8 8 0 1 0 16 0a8 8 0 1 0 -16 0'],
  'undo-2': ['M9 14L4 9l5-5', 'M4 9h10.5a5.5 5.5 0 0 1 0 11H11'],
  'redo-2': ['M15 14l5-5-5-5', 'M20 9H9.5a5.5 5.5 0 0 0 0 11H13'],
  'check-square': ['M3 3h18v18H3z', 'M8 12l3 3 5-6'],
  'list': ['M8 6h13', 'M8 12h13', 'M8 18h13', 'M3 6h.01', 'M3 12h.01', 'M3 18h.01'],
  'heading': ['M6 4v16', 'M18 4v16', 'M6 12h12'],
  'bold': ['M6 12h9a4 4 0 0 1 0 8H6V4h8a4 4 0 0 1 0 8'],
  'indent-increase': ['M3 8l4 4-4 4', 'M21 12H11', 'M21 6H11', 'M21 18H11'],
  'indent-decrease': ['M7 8l-4 4 4 4', 'M21 12H11', 'M21 6H11', 'M21 18H11'],
  'link': ['M10 13a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7-7l-1.7 1.7', 'M14 11a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7 7l1.7-1.7'],
  'code': ['M16 18l6-6-6-6', 'M8 6l-6 6 6 6'],
  'quote': ['M3 21c3 0 7-1 7-8V5H4v7h4c0 3-1 5-5 5z', 'M14 21c3 0 7-1 7-8V5h-6v7h4c0 3-1 5-5 5z'],
  'zoom-in': ['M11 11m-8 0a8 8 0 1 0 16 0a8 8 0 1 0 -16 0', 'M21 21l-4.3-4.3', 'M11 8v6', 'M8 11h6'],
  'zoom-out': ['M11 11m-8 0a8 8 0 1 0 16 0a8 8 0 1 0 -16 0', 'M21 21l-4.3-4.3', 'M8 11h6'],
  'chevron-up': ['M18 15l-6-6-6 6'],
  'text-search': ['M21 6H3', 'M10 12H3', 'M10 18H3', 'M17 15m-3 0a3 3 0 1 0 6 0a3 3 0 1 0 -6 0', 'M21 19l-1.9-1.9'],
  'replace': ['M14 4h6v6h-6z', 'M4 14h6v6H4z', 'M4 10V8a4 4 0 0 1 4-4h2', 'M20 14v2a4 4 0 0 1-4 4h-2'],
  'maximize': ['M8 3H3v5', 'M16 3h5v5', 'M21 16v5h-5', 'M3 16v5h5'],
};

export function setHarnessIcon(el: HTMLElement, icon: string): void {
  while (el.firstChild) {
    el.removeChild(el.firstChild);
  }
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');

  const paths = ICON_PATHS[icon] ?? ICON_PATHS['file'] ?? [];
  for (const d of paths) {
    const p = document.createElementNS(SVG_NS, 'path');
    p.setAttribute('d', d);
    svg.appendChild(p);
  }
  el.appendChild(svg);
}
