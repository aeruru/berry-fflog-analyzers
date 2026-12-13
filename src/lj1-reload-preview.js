const STORAGE_KEY = 'berry-lj1-reload-preview-v1';

export function saveLj1ReloadPreview(report, player, testData, timeline) {
  const rows = Array.from(timeline.querySelectorAll('.lj1-rapture-row'), (row) => ({
    label: row.querySelector('strong').textContent,
    met: row.querySelector('.lj1-rapture-result').checked,
    windows: Array.from(row.querySelectorAll('.lj1-rapture-plenary-range'), (range) => [
      parseFloat(range.style.left), parseFloat(range.style.width),
    ]),
    casts: Array.from(row.querySelectorAll('.player-actions-marker'), (marker) => (
      parseFloat(marker.style.left)
    )),
  }));
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({
      report: report.code, title: report.title, player, testData, rows,
    }));
  } catch {
    // Storage can be disabled or full. The live analyzer still works.
  }
}

export function createLj1ReloadPreview(report, player, testData) {
  const percent = (value) => Number.isFinite(value) && value >= 0 && value <= 100;
  let snapshot;
  try {
    snapshot = JSON.parse(localStorage.getItem(STORAGE_KEY));
  } catch {
    return null;
  }
  if (!snapshot || snapshot.report !== report || snapshot.player !== player
    || snapshot.testData !== testData || !Array.isArray(snapshot.rows)) return null;

  const preview = document.createElement('section');
  preview.className = 'lj1-reload-preview';
  const status = document.createElement('p');
  status.setAttribute('role', 'status');
  status.textContent = 'Restoring view…';
  const chart = document.createElement('div');
  chart.inert = true;
  const title = document.createElement('h3');
  title.textContent = `${snapshot.title || report} · ${player} · LJ1 Rapture`;
  chart.append(title);
  for (const row of snapshot.rows) {
    if (typeof row?.label !== 'string' || !Array.isArray(row.windows)
      || !Array.isArray(row.casts)) return null;
    const line = document.createElement('div');
    line.className = 'lj1-reload-preview-row';
    const label = document.createElement('span');
    label.textContent = `${row.label} ${row.met ? '✓' : '×'}`;
    const track = document.createElement('div');
    track.className = 'lj1-reload-preview-track';
    for (const window of row.windows) {
      if (!Array.isArray(window) || !window.every(percent) || window.length !== 2) continue;
      const range = document.createElement('span');
      range.className = 'lj1-rapture-plenary-range';
      range.style.left = `${window[0]}%`;
      range.style.width = `${window[1]}%`;
      track.append(range);
    }
    for (const position of row.casts.filter(percent)) {
      const tick = document.createElement('span');
      tick.className = 'lj1-reload-preview-cast';
      tick.style.left = `${position}%`;
      track.append(tick);
    }
    line.append(label, track);
    chart.append(line);
  }
  if (snapshot.rows.length === 0) {
    const empty = document.createElement('p');
    empty.textContent = 'No qualifying pull rows in the last loaded view.';
    chart.append(empty);
  }
  preview.append(status, chart);
  return preview;
}
