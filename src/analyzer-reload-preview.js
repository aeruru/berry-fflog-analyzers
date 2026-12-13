const STORAGE_KEY = 'berry-analyzer-reload-previews-v1';
const SVG = 'http://www.w3.org/2000/svg';
const HTML_TAGS = new Set('div section span p strong small b h3 h4 table thead tbody tr th td label input output img'.split(' '));
const SVG_TAGS = new Set(['svg', 'g', 'path', 'line', 'rect', 'circle', 'text', 'title', 'polyline']);
const ATTRIBUTES = new Set('class hidden title width height colspan rowspan scope alt viewBox preserveAspectRatio d x y x1 x2 y1 y2 cx cy r points'.split(' '));
const ANALYZER_ALIASES = new Map([
  ['lb gauge', 'lb-gauge'],
  ['gcd uptime in each phase', 'gcd-uptime-by-phase'],
  ['dot uptime in each phase', 'dot-uptime-by-phase'],
  ['dot timeline by boss', 'dot-boss-timeline'],
  ['death → raise tracker', 'death-raise-tracker'],
  ['death -> raise tracker', 'death-raise-tracker'],
  ['lucid dreaming timeline', 'lucid-dreaming-timeline'],
  ['afflatus tracker', 'afflatus-timeline'],
  ['forsaken lilies', 'forsaken-lilies'],
  ['lj1 rapture', 'lj1-rapture'],
  ['vw caress', 'vw-caress'],
  ['forsaken asylum', 'forsaken-asylum'],
  ['things cody berry is working on', 'cody-berry-practice'],
  ['gi3 raptures and medica 3s', 'gi3-raptures-and-medica-3s'],
  ['🏭 mitigation timeline', 'mitigation-timeline'],
  ['mitigation timeline', 'mitigation-timeline'],
]);
export const ANALYZER_IDS = new Set(ANALYZER_ALIASES.values());

export function normalizeAnalyzer(value) {
  const name = String(value ?? '').trim().toLowerCase();
  return ANALYZER_ALIASES.get(name) ?? (ANALYZER_IDS.has(name) ? name : '');
}

export function playerActionsPreviewKey(start, anchor, filters) {
  return JSON.stringify(['player-actions', start || '0:00', anchor || 'fight',
    filters.sortPullsByPullOrder ?? true, filters.highlightedAbilities || '',
    filters.hideUnhighlightedActions ?? false]);
}

export function fadeReloadPreview(preview) {
  if (!preview?.isConnected) return;
  if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
    preview.remove();
    return;
  }
  const cleanup = () => preview.remove();
  void preview.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 180 }).finished.then(cleanup, cleanup);
}

function snapshotKey(report, player, analyzer, testData) {
  return JSON.stringify([report, player.trim().toLowerCase(), analyzer, testData]);
}

function capture(node, childLimit = Infinity, compactTimeline = false) {
  if (node.nodeType === Node.TEXT_NODE) return node.textContent;
  const tag = node.localName;
  const svg = node.namespaceURI === SVG;
  if (!(svg ? SVG_TAGS : HTML_TAGS).has(tag)) return null;
  if (node.classList.contains('whm-practice-preview')) return null;
  const attributes = Array.from(node.attributes)
    .filter(({ name }) => ATTRIBUTES.has(name))
    .map(({ name, value }) => [name, value]);
  const styles = Array.from(node.style, (name) => [name, node.style.getPropertyValue(name)]);
  const control = tag === 'input' ? { type: node.type, checked: node.checked, value: node.value } : null;
  const image = tag === 'img' && node.src.startsWith(location.origin + '/')
    ? new URL(node.src).pathname : null;
  let visibleChildLimit = childLimit;
  if (compactTimeline) {
    if (node.classList.contains('player-actions-track')) visibleChildLimit = Math.min(childLimit, 48);
    if (node.matches('.player-actions-rows, .lj1-rapture-rows, tbody')) {
      visibleChildLimit = Math.min(childLimit, 4);
    }
  }
  const children = Array.from(node.childNodes).slice(0, visibleChildLimit)
    .map((child) => capture(child, Infinity, compactTimeline)).filter((child) => child !== null);
  return { tag, svg, attributes, styles, control, image, children };
}

function restore(model) {
  if (typeof model === 'string') return document.createTextNode(model);
  if (!(model.svg ? SVG_TAGS : HTML_TAGS).has(model.tag)) throw new Error('Invalid preview element');
  const node = model.svg ? document.createElementNS(SVG, model.tag) : document.createElement(model.tag);
  for (const [name, value] of model.attributes) {
    if (ATTRIBUTES.has(name)) node.setAttribute(name, value);
  }
  for (const [name, value] of model.styles) {
    // Analyzer geometry uses numeric CSS values. Keep cached CSS from loading resources.
    if (/^[-a-z]+$/i.test(name) && /^[-\w\s%.,#]+$/.test(value)) node.style.setProperty(name, value);
  }
  if (model.control && model.tag === 'input') {
    node.type = ['checkbox', 'range'].includes(model.control.type) ? model.control.type : 'text';
    node.checked = model.control.checked;
    node.value = model.control.value;
    node.disabled = true;
  }
  if (model.tag === 'img' && typeof model.image === 'string' && /^\/assets\/[\w./-]+$/.test(model.image)) {
    node.src = model.image;
  }
  for (const child of model.children) node.append(restore(child));
  return node;
}

export function saveAnalyzerPreview(report, player, analyzer, testData, results, settings) {
  try {
    const key = snapshotKey(report.code, player, analyzer, testData);
    const isPlayerActions = analyzer.startsWith('["player-actions",');
    const isMitigationGraphs = analyzer.startsWith('mitigation-graphs:');
    const childLimit = isMitigationGraphs ? 8 : isPlayerActions ? 6 : Infinity;
    const snapshot = {
      key, title: report.title, model: capture(results, childLimit, isPlayerActions), settings,
    };
    if ((isPlayerActions || isMitigationGraphs) && snapshot.model) {
      while (snapshot.model.children.length > 1 && JSON.stringify(snapshot).length > 240_000) {
        snapshot.model.children.pop();
      }
    }
    if (snapshot.model && JSON.stringify(snapshot).length > 240_000) {
      snapshot.model = capture(results, 8, true);
    }
    if (!snapshot.model || JSON.stringify(snapshot).length > 240_000) {
      const summary = document.createElement('div');
      for (const heading of results.querySelectorAll(':scope > section > h4')) {
        const caption = document.createElement('h4');
        caption.textContent = heading.textContent;
        summary.append(caption);
      }
      snapshot.model = capture(summary);
    }
    localStorage.removeItem('berry-lj1-reload-preview-v1');
    localStorage.setItem(STORAGE_KEY, JSON.stringify(snapshot));
  } catch {
    // The live view remains usable when storage is unavailable.
  }
}

export function createAnalyzerPreview(report, player, analyzer, testData) {
  if (!report || !analyzer || (!player && analyzer !== 'lb-gauge')) return null;
  try {
    const key = snapshotKey(report, player, analyzer, testData);
    localStorage.removeItem('berry-lj1-reload-preview-v1');
    const stored = JSON.parse(localStorage.getItem(STORAGE_KEY));
    const snapshot = Array.isArray(stored) ? stored[0] : stored;
    if (snapshot?.key !== key) {
      if (Array.isArray(stored)) {
        if (snapshot) localStorage.setItem(STORAGE_KEY, JSON.stringify(snapshot));
        else localStorage.removeItem(STORAGE_KEY);
      }
      return null;
    }
    const preview = document.createElement('section');
    preview.className = 'lj1-reload-preview';
    preview.analyzerSettings = snapshot.settings;
    const status = document.createElement('p');
    status.setAttribute('role', 'status');
    status.textContent = 'Restoring view…';
    const content = document.createElement('div');
    content.inert = true;
    const heading = document.createElement('h3');
    heading.textContent = `${snapshot.title || report}${player ? ` · ${player}` : ''}`;
    if (!snapshot.model || snapshot.model.tag === 'p') {
      // Older snapshots can contain a flattened dump of the whole view.
      content.append(heading);
    } else {
      content.append(heading, restore(snapshot.model));
    }
    preview.append(status, content);
    localStorage.removeItem(STORAGE_KEY);
    return preview;
  } catch {
    return null;
  }
}

