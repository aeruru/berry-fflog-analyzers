// Displays the party's recorded limit gauge across pulls or at one fight-relative time.
import { queryFflogs } from './fflogs.js';

const UNITS_PER_BAR = 10_000;
const MAX_GAUGE = 3 * UNITS_PER_BAR;
const SVG_NS = 'http://www.w3.org/2000/svg';
const requests = new Map();

function loadGaugeEvents(reportCode, fights) {
  const fightIDs = fights.map((fight) => Number(fight.id));
  const start = Math.min(...fights.map((fight) => Number(fight.startTime)));
  const end = Math.max(...fights.map((fight) => Number(fight.endTime)));
  const key = JSON.stringify([reportCode, fightIDs, start, end]);
  if (!requests.has(key)) {
    requests.set(key, (async () => {
      const events = [];
      let cursor = start;
      while (cursor < end) {
        const data = await queryFflogs(`
          query LimitGauge($code: String!, $fightIDs: [Int]!, $start: Float!, $end: Float!, $filter: String!) {
            reportData {
              report(code: $code) {
                events(fightIDs: $fightIDs, startTime: $start, endTime: $end,
                  filterExpression: $filter, limit: 10000) {
                  data
                  nextPageTimestamp
                }
              }
            }
          }`, { code: reportCode, fightIDs, start: cursor, end, filter: 'type = "limitbreakupdate"' });
        const page = data.reportData?.report?.events;
        if (!Array.isArray(page?.data)) throw new Error('FFLogs did not return an event list.');
        events.push(...page.data);
        if (!(page?.nextPageTimestamp > cursor)) break;
        cursor = page.nextPageTimestamp;
      }
      return events;
    })().catch((error) => {
      requests.delete(key);
      throw error;
    }));
  }
  return requests.get(key);
}

function gaugePoints(events, start, end) {
  return events.flatMap((event) => {
    const time = Number(event.timestamp);
    const gauge = event.value;
    const value = Number(gauge);
    if (!Number.isFinite(time) || time < start || time > end || gauge == null
      || !Number.isFinite(value) || value < 0 || value > MAX_GAUGE) return [];
    return [[time - start, value]];
  }).sort(([first], [second]) => first - second);
}

function createGaugeBars(value) {
  const gauge = document.createElement('div');
  gauge.className = 'lb-gauge-bars';
  const bars = value / UNITS_PER_BAR;
  gauge.setAttribute('role', 'meter');
  gauge.setAttribute('aria-label', 'Limit break bars');
  gauge.setAttribute('aria-valuemin', '0');
  gauge.setAttribute('aria-valuemax', '3');
  gauge.setAttribute('aria-valuenow', String(bars));
  gauge.title = `${bars.toFixed(2)} / 3 bars`;
  for (let index = 0; index < 3; index += 1) {
    const segment = document.createElement('span');
    const fill = document.createElement('span');
    fill.style.width = `${Math.max(0, Math.min(1, bars - index)) * 100}%`;
    segment.append(fill);
    gauge.append(segment);
  }
  return gauge;
}

function createGaugeGraph(pulls, maxDuration) {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.classList.add('lb-gauge-graph');
  svg.setAttribute('viewBox', '0 0 800 90');
  svg.setAttribute('preserveAspectRatio', 'none');
  svg.setAttribute('role', 'img');
  svg.setAttribute('aria-label', 'Limit break gauge density across pulls, zero to three bars');
  const recorded = pulls.filter(({ points }) => points.length);
  const opacity = Math.min(0.65, 1.6 / Math.sqrt(recorded.length));
  for (const { points, duration } of recorded) {
    const trace = document.createElementNS(SVG_NS, 'path');
    const samples = [...points, [duration, points.at(-1)[1]]];
    const path = samples.map(([time, value], index) => {
      const x = time / maxDuration * 800;
      const y = 87 - value / MAX_GAUGE * 84;
      if (index === 0) return `M ${x} ${y}`;
      if (value < samples[index - 1][1]) return `H ${x} V ${y}`;
      return `L ${x} ${y}`;
    }).join(' ');
    trace.setAttribute('d', path);
    trace.style.opacity = opacity;
    svg.append(trace);
  }
  return svg;
}

export async function showLbGaugeView(report, fights, host, testData, {
  createTimeControl,
  appendMechanicTicks,
}) {
  const panel = document.createElement('section');
  panel.className = 'lb-gauge-panel';
  const heading = document.createElement('h3');
  heading.textContent = 'LB Gauge';
  const controls = document.createElement('div');
  controls.className = 'player-actions-controls lb-gauge-controls';
  const maximumMs = Math.floor(Math.max(0, ...fights.map((fight) => (
    Number(fight.endTime) - Number(fight.startTime)
  ))) / 1000) * 1000;
  const { label, textInput: time, rangeInput: timeSlider } = createTimeControl('Fight time', '00:00', maximumMs, 0);
  timeSlider.step = '1000';
  const zoomLabel = document.createElement('label');
  zoomLabel.textContent = 'Zoom ';
  zoomLabel.hidden = true;
  const zoom = document.createElement('input');
  zoom.type = 'range';
  zoom.min = '1';
  zoom.max = '8';
  zoom.step = '0.25';
  zoom.value = '1';
  zoomLabel.append(zoom);
  const status = document.createElement('p');
  status.setAttribute('role', 'status');
  const results = document.createElement('div');
  controls.append(label, zoomLabel);
  panel.append(heading, controls, status, results);
  host.replaceChildren(panel);
  if (!fights.length || testData) {
    label.hidden = true;
    status.textContent = fights.length
      ? 'Limit break gauge events are not available in test data.'
      : 'No pulls match the current filter.';
    return;
  }

  status.textContent = 'Loading limit break gauge events…';
  time.disabled = true;
  timeSlider.disabled = true;
  try {
    const events = await loadGaugeEvents(report.code, fights);
    if (!panel.isConnected) return;
    const pulls = fights.map((fight) => ({
      fight,
      duration: Number(fight.endTime) - Number(fight.startTime),
      points: gaugePoints(events, Number(fight.startTime), Number(fight.endTime)),
    }));
    if (!pulls.some(({ points }) => points.length)) {
      label.hidden = true;
      status.textContent = events.length
        ? 'FFLogs returned limit break events, but no gauge values could be read.'
        : 'FFLogs returned no limit break gauge events for these pulls.';
      if (events.length) {
        const details = document.createElement('details');
        const summary = document.createElement('summary');
        summary.textContent = 'Show gauge event fields';
        const sample = document.createElement('pre');
        const describe = (event) => Object.fromEntries(Object.entries(event)
          .filter(([key]) => !/id$|name|timestamp/i.test(key))
          .map(([key, value]) => [key, value && typeof value === 'object'
            ? describe(value)
            : typeof value === 'number' ? value : typeof value]));
        sample.textContent = JSON.stringify(events.slice(0, 3).map(describe), null, 2);
        details.append(summary, sample);
        results.append(details);
      }
      return;
    }
    const maxDuration = Math.max(...pulls.map(({ duration }) => duration));
    const referenceFight = pulls.find(({ duration }) => duration === maxDuration).fight;
    const render = () => {
      results.replaceChildren();
      zoomLabel.hidden = true;
      const parsed = /^(\d+):([0-5]\d)$/.exec(time.value.trim());
      if (!parsed) {
        status.textContent = 'Enter a fight time as minutes:seconds.';
        return;
      }
      const elapsed = (Number(parsed[1]) * 60 + Number(parsed[2])) * 1000;
      timeSlider.value = String(elapsed);
      status.textContent = elapsed === 0 ? 'Gauge density across pulls' : 'Gauge at the selected time';
      if (elapsed === 0) {
        const scroll = document.createElement('div');
        scroll.className = 'lb-gauge-scroll';
        const graph = document.createElement('div');
        graph.className = 'lb-gauge-plot';
        graph.style.width = `${Number(zoom.value) * 100}%`;
        graph.append(createGaugeGraph(pulls, maxDuration));
        appendMechanicTicks(graph, referenceFight, maxDuration);
        scroll.append(graph);
        results.append(scroll);
        zoomLabel.hidden = false;
        zoom.oninput = () => { graph.style.width = `${Number(zoom.value) * 100}%`; };
        return;
      }
      for (const { fight, duration, points } of pulls) {
        const row = document.createElement('div');
        row.className = 'lb-gauge-row';
        const name = document.createElement('strong');
        name.textContent = `Pull ${fight.id}`;
        row.append(name);
        const sample = points.findLast(([timestamp]) => timestamp <= elapsed);
        if (sample && elapsed <= duration) {
          row.append(createGaugeBars(sample[1]));
        } else {
          const missing = document.createElement('span');
          missing.textContent = elapsed > duration ? 'Pull ended before this time' : 'No gauge data at this time';
          row.append(missing);
        }
        results.append(row);
      }
    };
    time.disabled = false;
    timeSlider.disabled = false;
    time.addEventListener('input', render);
    timeSlider.addEventListener('input', () => {
      const seconds = Number(timeSlider.value) / 1000;
      time.value = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
      render();
    });
    render();
  } catch (error) {
    status.textContent = `Could not load limit break gauge: ${error.message}`;
  }
}
