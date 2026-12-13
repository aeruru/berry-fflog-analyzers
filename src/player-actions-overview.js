import {
  ANALYZER_IDS,
  fadeReloadPreview,
  normalizeAnalyzer,
  playerActionsPreviewKey,
  saveAnalyzerPreview,
} from './analyzer-reload-preview.js';
import { showLbGaugeView } from './lb-gauge-view.js';

const PLAYER_ACTION_PIXELS_PER_SECOND = 50;
const SHOW_GCD_DOWNTIME_KEY = 'berry-player-actions-show-gcd-downtime';
const PLAYER_ACTION_BASE_GCD_MS = 2_500;
const PLAYER_ACTION_LOG_BATCH_MS = 45;
const PLAYER_ACTION_CAST_ANIMATION_LOCK_MS = 100;
const PLAYER_ACTION_GCD_COOLDOWN_GROUP = 58;
// Some jobs have an always-on recast reduction that is not represented by an
// FFLogs status window. Remove it from observed action intervals when inferring
// the player's stat-based GCD; action timestamps themselves remain unchanged.
const PLAYER_ACTION_JOB_SPEED_MODIFIERS = new Map([
  ['MNK', 0.80],
  ['NIN', 0.85],
]);
const PLAYER_ACTION_SPEED_STATUS_MODIFIERS = new Map([
  [738, 0.85], // Circle of Power (Ley Lines)
  [3689, 0.75], // Inspiration
  [1299, 0.87], // Fuka
  [3669, 0.85], // Swiftscaled
  [157, 0.80], // Presence of Mind
]);

export function isPlayerActionSpeedStatus(statusId) {
  return PLAYER_ACTION_SPEED_STATUS_MODIFIERS.has(statusId);
}
const PLAYER_ACTION_SPELL_SPEED_JOBS = new Set([
  'WHM', 'SCH', 'AST', 'SGE', 'BLM', 'SMN', 'RDM', 'PCT', 'BLU',
]);
const PLAYER_ACTION_TANK_JOBS = new Set(['PLD', 'WAR', 'DRK', 'GNB']);
const PLAYER_ACTION_DOT_STATUS_FAMILIES_BY_JOB = new Map([
  ['WHM', [['aero', 'aero ii', 'dia']]],
  ['SCH', [['bio', 'bio ii', 'biolysis']]],
  ['AST', [['combust', 'combust ii', 'combust iii']]],
  ['SGE', [['eukrasian dosis', 'eukrasian dosis ii', 'eukrasian dosis iii']]],
  ['MNK', [['demolish']]],
  ['DRG', [['chaos thrust', 'chaotic spring']]],
  ['SAM', [['higanbana']]],
  ['BRD', [
    ['venomous bite', 'caustic bite'],
    ['windbite', 'stormbite'],
  ]],
  ['BLM', [['thunder', 'thunder iii', 'high thunder']]],
]);
// Nominal durations in seconds for the main effect, before early consumption.
const MITIGATION_EFFECT_SECONDS = new Map(Object.entries({
  Addle: 15,
  Asylum: 24,
  'Dark Missionary': 15,
  'Deployment Tactics': 0,
  Dia: 30,
  'Divine Caress': 30,
  'Divine Veil': 30,
  Expedient: 20,
  Feint: 15,
  'Fey Illumination': 20,
  'Heart of Light': 15,
  Holos: 30,
  Kerachole: 15,
  'Liturgy of the Bell': 20,
  Panhaima: 15,
  Philosophia: 20,
  'Plenary Indulgence': 10,
  Reprisal: 15,
  'Sacred Soil': 15,
  'Shake It Off': 30,
  'Shield Samba': 15,
  'Summon Seraph': 22,
  Tactician: 15,
  Temperance: 20,
  Troubadour: 15,
}));

const WHM_AFFLATUS_ACTIONS = new Map([
  ['afflatus solace', 'Solace'],
  ['afflatus rapture', 'Rapture'],
  ['afflatus misery', 'Misery'],
]);
const LJ1_RAPTURE_START_MS = 50_000;
const LJ1_RAPTURE_END_MS = 75_000;
const LJ1_RAPTURE_REFERENCE_MS = 70_000;
const LJ1_RAPTURE_PLENARY_DURATION_MS = 10_800;
const LJ1_RAPTURE_HEALS = new Set(['afflatus rapture', 'medica', 'medica iii']);
const PLAYER_ACTION_EXPLICIT_GCDS = new Set([
  'eukrasia',
  'eukrasian diagnosis',
  'eukrasian prognosis',
  'eukrasian prognosis ii',
  'eukrasian dosis',
  'eukrasian dosis ii',
  'eukrasian dosis iii',
  'eukrasian dyskrasia',
  'phlegma',
  'phlegma ii',
  'phlegma iii',
  'pneuma',
]);
// Eukrasia and its transformed spells use short fixed recasts that Spell Speed
// does not modify.
const PLAYER_ACTION_FIXED_GCD_RECASTS = new Map([
  ['eukrasia', 1_000],
  ['eukrasian diagnosis', 1_500],
  ['eukrasian prognosis', 1_500],
  ['eukrasian prognosis ii', 1_500],
  ['eukrasian dosis', 1_500],
  ['eukrasian dosis ii', 1_500],
  ['eukrasian dosis iii', 1_500],
]);
const PLAYER_ACTION_BASE_GCD_OVERRIDES = new Set([
  'phlegma',
  'phlegma ii',
  'phlegma iii',
  'pneuma',
]);

const playerActionGameDataById = new Map();
// Deliberately session-only: each report remembers its own viewer controls until
// this page is reloaded, without making later visits load player-action data.
const reportPlayerActionViewStates = new Map();
const reportSpecialHardcodedViewStates = new Map();
// Player and zoom describe the same timeline context in both report views.
// Keep them shared while leaving each view's remaining controls independent.
const reportSharedTimelineViewStates = new Map();

export function createPlayerActionsOverview({
  getLinkedPlayerActionsFilters,
  getUsingTestData,
  attachFightEventStatusTooltip,
  createBestPullBadge,
  createFightEventStatusFallback,
  DANCING_MAD_ENCOUNTER_NAME,
  ensureReportFightDetails,
  FFLOGS_PSEUDO_ACTION_ID_MIN,
  filterReportFightsByOutcome,
  formatFightDuration,
  getEncounterRelativeTimestamp,
  getFightDuration,
  getLinkedHardcodedView,
  getLinkedPlayer,
  getLinkedPlayerActionsStart,
  getLinkedPlayerActionsPhaseAnchor,
  getMitigationJobs,
  isUnknownFflogsStatus,
  mapPartyMembersToPlanSlots,
  createMitigationHistoryCard,
  evaluatePartySlotMitigations,
  MITIGATION_GRACE_SECONDS,
  mitigationCastDistance,
  PARTY_SLOT_ORDER,
  resolveEncounterBossUntargetableWindows,
  resolveEncounterPhaseStarts,
  resolveEncounterTransitionDowntime,
  swappedTankAssignmentsByFight,
  updateNavigationQuery,
  DMU_ENCOUNTER_ID,
  getDancingMadMechanics,
  getDancingMadLilyUsages,
  getDancingMadMitigations,
  getFightDetails,
  getMitigationCooldowns,
  getSelectedReportPhase,
  updateWithSmoothHeight,
}) {
  async function showReportPlayerActionsOverview(report, button, host = null) {
    const isEmbedded = Boolean(host);
    const phaseFilter = getSelectedReportPhase();
    const fights = filterReportFightsByOutcome(report.fights ?? [], phaseFilter)
      .filter((fight) => Number(fight.encounterID) === DMU_ENCOUNTER_ID);
    const phaseFilterLabel = phaseFilter === 'all'
      ? 'All pulls'
      : phaseFilter === 'clears'
        ? 'Clears'
        : `Phase ${phaseFilter} wipes`;
  
    const dialog = document.createElement(isEmbedded ? 'section' : 'dialog');
    dialog.className = 'mitigation-overview-dialog player-actions-dialog';
    if (isEmbedded) dialog.classList.add('embedded-report-overview');
    dialog.setAttribute('aria-labelledby', 'player-actions-title');
    const header = document.createElement('div');
    header.className = 'mitigation-overview-header';
    const heading = document.createElement('h3');
    heading.id = 'player-actions-title';
    heading.textContent = 'Player actions by pull';
    header.append(heading);
    if (!isEmbedded) {
      const closeButton = document.createElement('button');
      closeButton.className = 'mitigation-overview-close';
      closeButton.type = 'button';
      closeButton.textContent = 'Close';
      closeButton.addEventListener('click', () => dialog.close());
      header.append(closeButton);
    }
  
    const content = document.createElement('div');
    content.className = 'mitigation-overview-content player-actions-content';
    const loading = document.createElement('p');
    loading.className = 'mitigation-overview-status';
    loading.textContent = `Loading player actions for ${phaseFilterLabel.toLowerCase()}…`;
    const progress = document.createElement('progress');
    progress.className = 'report-load-progress';
    progress.setAttribute('aria-label', 'Loading pull actions');
    content.append(loading, progress);
    const reloadPreview = host?.querySelector(':scope > .lj1-reload-preview');
    if (reloadPreview) content.append(reloadPreview);
    dialog.append(header, content);
    if (isEmbedded) {
      host.replaceChildren(dialog);
    } else {
      document.body.append(dialog);
      button.disabled = true;
      dialog.addEventListener('close', () => {
        button.disabled = false;
        dialog.remove();
      }, { once: true });
      dialog.addEventListener('click', (event) => {
        if (event.target === dialog) dialog.close();
      });
      dialog.showModal();
    }
  
    try {
      // Load one pull first so the roster and phase anchors become available
      // quickly. The expensive all-pull action load starts after the controls
      // are mounted and remains fully asynchronous.
      const seedFight = fights.find((fight) => (
        getFightDetails().get(`${report.code}:${fight.id}`)?.partyMembers?.length > 0
      )) ?? fights.at(-1);
      if (seedFight) {
        await ensureReportFightDetails(report, [seedFight], { playerActionsOnly: true });
      }
      const playerNames = [...new Set(fights.flatMap((fight) => {
        const state = getFightDetails().get(`${report.code}:${fight.id}`);
        return (state?.partyMembers ?? [])
          .filter((member) => member.role)
          .map((member) => member.name);
      }))].sort((first, second) => first.localeCompare(second));
      const abilityCatalog = createLoadedPlayerActionAbilityCatalog(fights, report);
      if (playerNames.length === 0) {
        progress.hidden = true;
        reloadPreview?.remove();
        loading.textContent = `No player action data is available for ${phaseFilterLabel.toLowerCase()}.`;
        return;
      }
  
      const controls = document.createElement('form');
      controls.className = 'player-actions-controls';
      const savedView = reportPlayerActionViewStates.get(report.code) ?? reloadPreview?.analyzerSettings;
      const linkedFilters = getLinkedPlayerActionsFilters(report.code);
      const sharedView = reportSharedTimelineViewStates.get(report.code) ?? {};
      const playerLabel = createPlayerActionsControlLabel('Player');
      const playerSelect = document.createElement('select');
      playerSelect.setAttribute('aria-label', 'Player');
      playerSelect.append(new Option('Choose player…', ''));
      for (const playerName of playerNames) playerSelect.append(new Option(playerName, playerName));
      const linkedPlayer = getLinkedPlayer?.(report.code, 'player-actions');
      const preferredPlayer = sharedView.player || linkedPlayer || savedView?.player;
      playerSelect.value = playerNames.find((name) => (
        name.toLowerCase() === String(preferredPlayer).toLowerCase()
      )) ?? '';
      playerLabel.append(playerSelect);
      const phaseAnchorLabel = createPlayerActionsControlLabel('Phase anchor');
      const phaseAnchorSelect = document.createElement('select');
      phaseAnchorSelect.setAttribute('aria-label', 'Phase anchor');
      phaseAnchorSelect.append(new Option('Fight start', 'fight'));
      for (let phase = 1; phase <= 5; phase += 1) {
        phaseAnchorSelect.append(new Option(`Phase ${phase}`, String(phase)));
      }
      const linkedPhaseAnchor = getLinkedPlayerActionsPhaseAnchor?.(report.code);
      const preferredPhaseAnchor = savedView?.phaseAnchor || linkedPhaseAnchor;
      phaseAnchorSelect.value = ['fight', '1', '2', '3', '4', '5'].includes(preferredPhaseAnchor)
        ? preferredPhaseAnchor
        : 'fight';
      phaseAnchorLabel.append(phaseAnchorSelect);
      const getMaximumAnchoredDuration = () => Math.max(0, ...fights.map((fight) => {
        const state = getFightDetails().get(`${report.code}:${fight.id}`);
        const anchorMs = getPlayerActionsPhaseAnchorMs(fight, state, phaseAnchorSelect.value);
        return Number.isFinite(anchorMs) ? getFightDuration(fight) - anchorMs : 0;
      }));
      const maximumFightDurationMs = getMaximumAnchoredDuration();
      const startControl = createPlayerActionsTimeControl(
        'Start',
        savedView?.start || getLinkedPlayerActionsStart?.(report.code) || '',
        maximumFightDurationMs,
        0,
      );
      const { label: startLabel, textInput: startInput, rangeInput: startRange } = startControl;
      const sortLabel = createPlayerActionsControlLabel('Sort pulls');
      const sortSelect = document.createElement('select');
      sortSelect.setAttribute('aria-label', 'Sort player action pulls');
      sortSelect.append(
        new Option('Pull order', 'order'),
        new Option('Pull length', 'length'),
      );
      sortSelect.value = !savedView && linkedFilters.sortPullsByPullOrder !== undefined
        ? linkedFilters.sortPullsByPullOrder ? 'order' : 'length'
        : ['order', 'length'].includes(savedView?.sort)
        ? savedView.sort
        : savedView?.showToEnd === true ? 'length' : 'order';
      sortLabel.append(sortSelect);
      const showGcdDowntimeLabel = document.createElement('label');
      showGcdDowntimeLabel.className = 'player-actions-show-to-end';
      const showGcdDowntimeCheckbox = document.createElement('input');
      showGcdDowntimeCheckbox.type = 'checkbox';
      showGcdDowntimeCheckbox.checked = true;
      try {
        showGcdDowntimeCheckbox.checked = localStorage.getItem(SHOW_GCD_DOWNTIME_KEY) !== 'false';
      } catch {
        // Keep the default if storage is unavailable.
      }
      showGcdDowntimeCheckbox.setAttribute('aria-label', 'Show GCD downtime');
      showGcdDowntimeLabel.append(showGcdDowntimeCheckbox, 'Show GCD downtime');
      const zoomLabel = createPlayerActionsControlLabel('Zoom');
      const zoomInput = document.createElement('input');
      zoomInput.type = 'range';
      zoomInput.min = '10';
      zoomInput.max = '80';
      zoomInput.step = '5';
      const sharedZoom = Number(sharedView.zoomLevel) * 10;
      zoomInput.value = String(Number.isFinite(sharedZoom) && sharedZoom > 0
        ? sharedZoom
        : Number(savedView?.zoom) || PLAYER_ACTION_PIXELS_PER_SECOND);
      zoomInput.setAttribute('aria-label', 'Player action timeline zoom');
      const zoomOutput = document.createElement('output');
      zoomOutput.textContent = `${zoomInput.value} px/s`;
      zoomLabel.classList.add('player-actions-zoom');
      zoomLabel.append(zoomInput, zoomOutput);
      const updateButton = document.createElement('button');
      updateButton.type = 'submit';
      updateButton.textContent = 'Update';
      const filterNotice = document.createElement('span');
      filterNotice.className = 'player-actions-filter-notice';
      filterNotice.textContent = `Phase filter: ${phaseFilterLabel}`;
      controls.append(
        playerLabel,
        phaseAnchorLabel,
        startLabel,
        zoomLabel,
        updateButton,
        sortLabel,
        showGcdDowntimeLabel,
        filterNotice,
      );
  
      const status = document.createElement('p');
      status.className = 'player-actions-status';
      const rows = document.createElement('div');
      rows.className = 'player-actions-rows';
      const durationFilter = document.createElement('label');
      durationFilter.className = 'player-actions-duration-filter';
      const durationFilterText = document.createElement('span');
      durationFilterText.textContent = 'Hide pulls before';
      const durationFilterControl = document.createElement('span');
      durationFilterControl.className = 'player-actions-duration-filter-control';
      const durationFilterInput = document.createElement('input');
      durationFilterInput.type = 'range';
      durationFilterInput.step = '1000';
      durationFilterInput.setAttribute('aria-label', 'Hide player action pulls before this time');
      let minimumDurationMs = Math.max(0, Number(savedView?.minimumDurationMs) || 0);
      const durationFilterOutput = document.createElement('output');
      durationFilterControl.append(durationFilterInput, durationFilterOutput);
      durationFilter.append(durationFilterText, durationFilterControl);
      const selectedAbilityIds = new Set((savedView?.selectedAbilityIds
        ?? linkedFilters.highlightedAbilities?.split(',') ?? [])
        .map(Number)
        .filter((abilityId) => Number.isSafeInteger(abilityId) && abilityId > 0));
      const abilityFilterState = {
        hideUnhighlighted: savedView?.hideUnhighlighted ?? linkedFilters.hideUnhighlightedActions ?? false,
      };
      let detailsReady = false;
      let detailsError = null;
      const { section: abilityFilter, renderSelected } = createPlayerActionsAbilityFilter({
        abilityCatalog,
        selectedAbilityIds,
        filterState: abilityFilterState,
        onChange: () => {
          saveView();
          render({ showErrors: false });
        },
      });
      const saveView = () => {
        if (reloadPreview?.isConnected && (
          playerSelect.value !== savedView?.player
          || startInput.value.trim() !== savedView?.start
          || phaseAnchorSelect.value !== savedView?.phaseAnchor
          || sortSelect.value !== savedView?.sort
          || abilityFilterState.hideUnhighlighted !== savedView?.hideUnhighlighted
          || [...selectedAbilityIds].join(',') !== savedView?.selectedAbilityIds?.join(',')
        )) reloadPreview.remove();
        reportPlayerActionViewStates.set(report.code, {
          player: playerSelect.value,
          phaseAnchor: phaseAnchorSelect.value,
          start: startInput.value,
          sort: sortSelect.value,
          zoom: Number(zoomInput.value),
          minimumDurationMs,
          selectedAbilityIds: [...selectedAbilityIds],
          hideUnhighlighted: abilityFilterState.hideUnhighlighted,
        });
        reportSharedTimelineViewStates.set(report.code, {
          player: playerSelect.value,
          zoomLevel: Number(zoomInput.value) / 10,
        });
        updateNavigationQuery({
          player: playerSelect.value || null,
          start: startInput.value.trim() || null,
          phaseAnchor: phaseAnchorSelect.value || null,
          sortPullsByPullOrder: sortSelect.value === 'order',
          highlightedAbilities: [...selectedAbilityIds].join(','),
          hideUnhighlightedActions: abilityFilterState.hideUnhighlighted,
        });
      };
      let previewSaveTimer;
      const render = ({ showErrors = true } = {}) => {
        clearTimeout(previewSaveTimer);
        const startMs = parseFightTimeInput(startInput.value);
        const maximumAnchoredDurationMs = getMaximumAnchoredDuration();
        const pixelsPerSecond = Number(zoomInput.value);
        minimumDurationMs = Math.max(startMs || 0, Math.min(minimumDurationMs, maximumAnchoredDurationMs));
        durationFilterInput.min = String(Math.max(0, startMs || 0));
        durationFilterInput.max = String(maximumAnchoredDurationMs);
        durationFilterInput.value = String(minimumDurationMs);
        durationFilterOutput.textContent = formatFightDuration(minimumDurationMs);
        startRange.max = String(maximumAnchoredDurationMs);
        if (!detailsReady) {
          if (detailsError) reloadPreview?.remove();
          status.className = `player-actions-status${detailsError ? ' error' : ''}`;
          status.textContent = detailsError
            ? `Could not load player actions: ${detailsError.message}`
            : 'Loading pull actions in the background… You can configure the view now.';
          updateWithSmoothHeight(rows, () => rows.replaceChildren());
          return;
        }
        if (!playerSelect.value
          || !Number.isFinite(startMs)
          || startMs < 0
          || startMs >= maximumAnchoredDurationMs) {
          reloadPreview?.remove();
          status.className = `player-actions-status${showErrors ? ' error' : ''}`;
          status.textContent = showErrors
            ? `Choose a player and enter a start before ${formatFightDuration(maximumAnchoredDurationMs)}.`
            : 'Choose a player and start time.';
          updateWithSmoothHeight(rows, () => rows.replaceChildren());
          return;
        }
        status.className = 'player-actions-status';
        startInput.value = formatFightDuration(startMs);
        syncPlayerActionsTimeControl(startControl, startMs);
        saveView();
        const defaultTrackWidth = Math.max(
          1,
          ((maximumAnchoredDurationMs - startMs) / 1000) * pixelsPerSecond,
        );
        rows.style.setProperty('--player-actions-track-width', `${defaultTrackWidth}px`);
        durationFilterControl.style.width = `${defaultTrackWidth}px`;
        const eligibleFights = fights
          .map((fight) => ({
            fight,
            anchorMs: getPlayerActionsPhaseAnchorMs(
              fight,
              getFightDetails().get(`${report.code}:${fight.id}`),
              phaseAnchorSelect.value,
            ),
          }))
          .map((entry) => ({
            ...entry,
            anchoredDurationMs: getFightDuration(entry.fight) - entry.anchorMs,
          }))
          .filter(({ anchorMs, anchoredDurationMs }) => Number.isFinite(anchorMs)
            && anchoredDurationMs >= minimumDurationMs
            && anchoredDurationMs > startMs)
          .sort((first, second) => sortSelect.value === 'length'
            ? first.anchoredDurationMs - second.anchoredDurationMs
              || Number(first.fight.id) - Number(second.fight.id)
            : Number(first.fight.id) - Number(second.fight.id));
        const anchorName = phaseAnchorSelect.value === 'fight'
          ? 'fight start'
          : `P${phaseAnchorSelect.value}`;
        const gcd = estimatePlayerGcd(fights, report, playerSelect.value);
        const sortDescription = sortSelect.value === 'length' ? 'shortest first' : 'pull order';
        status.textContent = `${eligibleFights.length} ${eligibleFights.length === 1 ? 'pull' : 'pulls'} shown from ${anchorName} + ${formatFightDuration(startMs)}, ${sortDescription}. ${formatPlayerGcdSummary(gcd)}.`;
        updateWithSmoothHeight(rows, () => {
          rows.replaceChildren(durationFilter, ...eligibleFights.map(({ fight, anchorMs, anchoredDurationMs }) => {
            const rowEndMs = getFightDuration(fight);
            const row = createPlayerActionsPullRow(
              report,
              fight,
              playerSelect.value,
              anchorMs + startMs,
              rowEndMs,
              anchorMs,
              {
                selectedAbilityIds,
                hideUnhighlighted: abilityFilterState.hideUnhighlighted,
              },
              gcd,
              showGcdDowntimeCheckbox.checked,
            );
            const width = Math.max(
              1,
              ((anchoredDurationMs - startMs) / 1000) * pixelsPerSecond,
            );
            row.style.setProperty('--player-actions-track-width', `${width}px`);
            return row;
          }));
          if (eligibleFights.length === 0) {
            const empty = document.createElement('p');
            empty.className = 'player-actions-empty';
            empty.textContent = 'No pulls reached the start of this time range.';
            rows.append(empty);
          }
          const identityWidth = Math.max(
            0,
            ...[...rows.querySelectorAll('.player-actions-pull')]
              .map((identity) => {
                const identityLeft = identity.getBoundingClientRect().left;
                return Math.max(
                  0,
                  ...[...identity.children]
                    .map((child) => child.getBoundingClientRect().right - identityLeft),
                );
              }),
          );
          rows.style.setProperty('--player-actions-identity-width', `${Math.ceil(identityWidth)}px`);
        });
        fadeReloadPreview(reloadPreview);
        const player = playerSelect.value;
        const key = playerActionsPreviewKey(startInput.value, phaseAnchorSelect.value, {
          sortPullsByPullOrder: sortSelect.value === 'order',
          highlightedAbilities: [...selectedAbilityIds].join(','),
          hideUnhighlightedActions: abilityFilterState.hideUnhighlighted,
        });
        if (phaseFilter === 'all') {
          previewSaveTimer = setTimeout(() => {
            if (!rows.isConnected) return;
            saveAnalyzerPreview(report, player, key, getUsingTestData(), rows,
              reportPlayerActionViewStates.get(report.code));
          }, 250);
        }
      };
      controls.addEventListener('submit', (event) => {
        event.preventDefault();
        render();
      });
      playerSelect.addEventListener('change', saveView);
      phaseAnchorSelect.addEventListener('change', () => {
        saveView();
        render({ showErrors: false });
      });
      sortSelect.addEventListener('change', () => {
        saveView();
        render({ showErrors: false });
      });
      showGcdDowntimeCheckbox.addEventListener('change', () => {
        try {
          localStorage.setItem(SHOW_GCD_DOWNTIME_KEY, String(showGcdDowntimeCheckbox.checked));
        } catch {
          // The checkbox still works for this open view.
        }
        render({ showErrors: false });
      });
      zoomInput.addEventListener('input', () => {
        zoomOutput.textContent = `${zoomInput.value} px/s`;
        saveView();
        render({ showErrors: false });
      });
      durationFilterInput.addEventListener('input', () => {
        minimumDurationMs = Number(durationFilterInput.value);
        saveView();
        render({ showErrors: false });
      });
      for (const control of [startControl]) {
        control.textInput.addEventListener('input', () => {
          const milliseconds = parseFightTimeInput(control.textInput.value);
          const currentMaximumMs = getMaximumAnchoredDuration();
          if (Number.isFinite(milliseconds)
            && milliseconds >= 0
            && milliseconds <= currentMaximumMs) {
            syncPlayerActionsTimeControl(control, milliseconds, { preserveText: true });
          } else {
            control.rangeInput.classList.add('unset');
          }
          saveView();
        });
        control.rangeInput.addEventListener('input', () => {
          syncPlayerActionsTimeControl(control, Number(control.rangeInput.value));
          saveView();
        });
      }
      if (reloadPreview) {
        const layer = document.createElement('div');
        layer.className = 'report-reload-preview-layer';
        layer.append(rows, reloadPreview);
        content.replaceChildren(controls, status, progress, layer, abilityFilter);
      } else {
        updateWithSmoothHeight(content, () => content.replaceChildren(controls, status, progress, rows, abilityFilter));
      }
      saveView();
      render({ showErrors: false });
      void (async () => {
        try {
          await ensureReportFightDetails(report, fights, {
            playerActionsOnly: true,
            onProgress: ({ completed, total, stage }) => {
              if (!dialog.isConnected) return;
              progress.max = Math.max(1, total);
              progress.value = completed;
              status.textContent = total ? `${stage} (${completed}/${total} pulls)` : stage;
            },
          });
          progress.removeAttribute('value');
          status.textContent = 'Loading action metadata…';
          await loadPlayerActionCategories(fights.flatMap((fight) =>
            getFightDetails().get(`${report.code}:${fight.id}`)?.actionCasts ?? []));
          const loadedCatalog = createLoadedPlayerActionAbilityCatalog(fights, report);
          abilityCatalog.splice(0, abilityCatalog.length, ...loadedCatalog);
          renderSelected();
          detailsReady = true;
        } catch (error) {
          detailsError = error;
        }
        if (dialog.isConnected) {
          progress.hidden = true;
          render({ showErrors: false });
        }
      })();
    } catch (error) {
      progress.hidden = true;
      reloadPreview?.remove();
      loading.textContent = `Could not load player actions: ${error.message}`;
    }
  }

  function clearSpecialHardcodedViewState(reportCode = null) {
    if (reportCode === null) {
      reportSpecialHardcodedViewStates.clear();
      reportSharedTimelineViewStates.clear();
    } else {
      reportSpecialHardcodedViewStates.delete(reportCode);
      reportSharedTimelineViewStates.delete(reportCode);
    }
  }

  async function showSpecialHardcodedViews(report, button, host = null, transfer = null) {
    const isEmbedded = Boolean(host);
    const fights = (report.fights ?? [])
      .filter((fight) => Number(fight.encounterID) === DMU_ENCOUNTER_ID)
      .sort((first, second) => Number(first.id) - Number(second.id));
    const dialog = document.createElement(isEmbedded ? 'section' : 'dialog');
    dialog.className = 'mitigation-overview-dialog special-views-dialog';
    if (isEmbedded) dialog.classList.add('embedded-report-overview');
    dialog.setAttribute('aria-labelledby', 'special-views-title');
    const header = document.createElement('div');
    header.className = 'mitigation-overview-header';
    const heading = document.createElement('h3');
    heading.id = 'special-views-title';
    heading.textContent = 'Analyzers';
    header.append(heading);
    if (!isEmbedded) {
      const closeButton = document.createElement('button');
      closeButton.className = 'mitigation-overview-close';
      closeButton.type = 'button';
      closeButton.textContent = 'Close';
      closeButton.addEventListener('click', () => dialog.close());
      header.append(closeButton);
    }

    const content = document.createElement('div');
    content.className = 'mitigation-overview-content special-views-content';
    const loading = document.createElement('p');
    loading.className = 'mitigation-overview-status';
    loading.textContent = 'Loading fight details…';
    content.append(loading);
    const linkedAnalyzer = normalizeAnalyzer(getLinkedHardcodedView?.(report.code));
    const linkedPlayerName = getLinkedPlayer?.(report.code, 'special-views');
    const testData = getUsingTestData();
    const reloadPreview = linkedAnalyzer
      ? host?.querySelector(':scope > .lj1-reload-preview')
      : null;
    if (reloadPreview) content.append(reloadPreview);
    dialog.append(header, content);
    if (isEmbedded) {
      host.replaceChildren(dialog);
    } else {
      document.body.append(dialog);
      button.disabled = true;
      dialog.addEventListener('close', () => {
        button.disabled = false;
        dialog.remove();
      }, { once: true });
      dialog.addEventListener('click', (event) => {
        if (event.target === dialog) dialog.close();
      });
      dialog.showModal();
    }

    try {
      // Populate the controls from an already-loaded pull when possible. Loading
      // every pull is deferred until a concrete view is selected so opening this
      // dialog on a live report never looks frozen behind an empty loading panel.
      const hasPartyData = () => fights.some((fight) => (
        getFightDetails().get(`${report.code}:${fight.id}`)?.partyMembers?.length > 0
      ));
      const linkedActor = report.masterData?.actors?.find((actor) => (
        actor.type === 'Player' && actor.name === linkedPlayerName
      ));
      const linkedPlayerFight = linkedActor && fights.findLast((fight) => (
        fight.friendlyPlayers?.some((id) => Number(id) === Number(linkedActor.id))
      ));
      if (linkedPlayerFight) {
        await ensureReportFightDetails(report, [linkedPlayerFight], { playerActionsOnly: true });
      } else if (!hasPartyData() && fights.length > 0) {
        await ensureReportFightDetails(report, [fights.at(-1)], { playerActionsOnly: true });
      }
      const playersByName = new Map();
      const collectPlayers = () => {
        for (const fight of fights) {
          const state = getFightDetails().get(`${report.code}:${fight.id}`);
          for (const member of state?.partyMembers ?? []) {
            if (member.role && !playersByName.has(member.name)) playersByName.set(member.name, member);
          }
        }
      };
      collectPlayers();
      const findTransferredPlayer = () => [...playersByName.keys()].find((name) => (
        name.toLowerCase() === String(transfer?.player ?? '').toLowerCase()
      ));
      if (transfer?.player && !findTransferredPlayer()) {
        const remaining = fights.filter((fight) => (
          !getFightDetails().get(`${report.code}:${fight.id}`)?.partyMembers?.length
        ));
        if (remaining.length) {
          await ensureReportFightDetails(report, remaining, { playerActionsOnly: true });
          collectPlayers();
        }
      }
      if (!dialog.isConnected) return;
      const playerNames = [...playersByName.keys()]
        .sort((first, second) => first.localeCompare(second));

      const savedView = reportSpecialHardcodedViewStates.get(report.code)
        ?? reloadPreview?.analyzerSettings ?? {};
      const sharedView = reportSharedTimelineViewStates.get(report.code) ?? {};
      const controls = document.createElement('div');
      controls.className = 'special-views-controls';
      const playerLabel = createPlayerActionsControlLabel('Player');
      const playerSelect = document.createElement('select');
      playerSelect.setAttribute('aria-label', 'Special view player');
      playerSelect.append(new Option('Choose player…', ''));
      for (const playerName of playerNames) playerSelect.append(new Option(playerName, playerName));
      const linkedPlayer = getLinkedPlayer?.(report.code, 'special-views');
      const preferredPlayer = transfer
        ? findTransferredPlayer() ?? playerNames.find((name) => transfer.job && playersByName.get(name).job === transfer.job)
        : sharedView.player || linkedPlayer || savedView.player;
      playerSelect.value = playerNames.find((name) => (
        name.toLowerCase() === String(preferredPlayer).toLowerCase()
      )) ?? '';
      playerLabel.append(playerSelect);
      const viewLabel = createPlayerActionsControlLabel('Analyzer');
      const viewSelect = document.createElement('select');
      viewSelect.setAttribute('aria-label', 'Job-tailored special view');
      const populateSpecialViews = (preferredView = '') => {
        const job = playersByName.get(playerSelect.value)?.job;
        viewSelect.replaceChildren(new Option('Choose view…', ''));
        viewSelect.append(new Option('LB Gauge', 'lb-gauge'));
        if (!playerSelect.value) {
          viewSelect.value = preferredView === 'lb-gauge' ? preferredView : '';
          return;
        }
        viewSelect.append(new Option('GCD uptime in each phase', 'gcd-uptime-by-phase'));
        viewSelect.append(new Option('Death → raise tracker', 'death-raise-tracker'));
        if (PLAYER_ACTION_DOT_STATUS_FAMILIES_BY_JOB.has(job)) {
          viewSelect.append(new Option('DoT uptime in each phase', 'dot-uptime-by-phase'));
          viewSelect.append(new Option('DoT timeline by boss', 'dot-boss-timeline'));
        }
        if (PLAYER_ACTION_SPELL_SPEED_JOBS.has(job)) {
          viewSelect.append(new Option('Lucid Dreaming timeline', 'lucid-dreaming-timeline'));
        }
        if (job === 'WHM') {
          viewSelect.append(new Option('Afflatus tracker', 'afflatus-timeline'));
          viewSelect.append(new Option('Forsaken lilies', 'forsaken-lilies'));
          viewSelect.append(new Option('LJ1 Rapture', 'lj1-rapture'));
          viewSelect.append(new Option('VW Caress', 'vw-caress'));
          viewSelect.append(new Option('GI3 Raptures and Medica 3s', 'gi3-raptures-and-medica-3s'));
          viewSelect.append(new Option('Forsaken Asylum', 'forsaken-asylum'));
          viewSelect.append(new Option('things Cody Berry is working on', 'cody-berry-practice'));
        }
        if (getDancingMadMitigations().some((mitigation) => getMitigationJobs(mitigation).includes(job))) {
          viewSelect.append(new Option('Mitigation timeline', 'mitigation-timeline'));
        }
        viewSelect.value = [...viewSelect.options].some((option) => option.value === preferredView)
          ? preferredView
          : '';
      };
      populateSpecialViews(transfer
        ? (playerSelect.value || (!transfer.player && transfer.view === 'lb-gauge') ? transfer.view : '')
        : playerSelect.value || linkedAnalyzer === 'lb-gauge' || savedView.view === 'lb-gauge'
        ? ANALYZER_IDS.has(savedView.view) ? savedView.view : linkedAnalyzer
        : '');
      viewLabel.append(viewSelect);
      const mitigationAssignmentLabel = createPlayerActionsControlLabel('Tank assignment');
      mitigationAssignmentLabel.classList.add('special-views-mitigation-assignment');
      mitigationAssignmentLabel.hidden = true;
      const mitigationAssignmentSelect = document.createElement('select');
      mitigationAssignmentSelect.setAttribute('aria-label', 'Mitigation timeline tank assignment');
      mitigationAssignmentSelect.append(
        new Option('Choose MT/OT…', ''),
        new Option('Main tank (MT)', 'MT'),
        new Option('Off tank (OT)', 'OT'),
      );
      mitigationAssignmentSelect.value = ['MT', 'OT'].includes(savedView.mitigationAssignment)
        ? savedView.mitigationAssignment
        : '';
      mitigationAssignmentLabel.append(mitigationAssignmentSelect);
      const mitigationAbilityLabel = createPlayerActionsControlLabel('Mitigation');
      mitigationAbilityLabel.classList.add('special-views-mitigation-ability');
      mitigationAbilityLabel.hidden = true;
      const mitigationAbilitySelect = document.createElement('select');
      mitigationAbilitySelect.setAttribute('aria-label', 'Mitigation timeline ability');
      mitigationAbilityLabel.append(mitigationAbilitySelect);
      const getPlayerPlanSlots = (playerName) => {
        const slots = new Set();
        for (const fight of fights) {
          const state = getFightDetails().get(`${report.code}:${fight.id}`);
          if (!state) continue;
          const partySlots = mapPartyMembersToPlanSlots(state.partyMembers ?? [], state.tankSlots);
          for (const slot of PARTY_SLOT_ORDER) {
            if (partySlots.get(slot)?.name === playerName) slots.add(slot);
          }
        }
        return slots;
      };
      const populateMitigationAbilities = (preferredAbility = '') => {
        const player = playersByName.get(playerSelect.value);
        const isTank = PLAYER_ACTION_TANK_JOBS.has(player?.job);
        const assignedSlots = isTank
          ? new Set(mitigationAssignmentSelect.value ? [mitigationAssignmentSelect.value] : [])
          : getPlayerPlanSlots(playerSelect.value);
        const observedAbilityIds = new Set();
        if (!isTank || mitigationAssignmentSelect.value) {
          for (const fight of fights) {
            const state = getFightDetails().get(`${report.code}:${fight.id}`);
            for (const cast of state?.mitigationCasts ?? []) {
              if (cast.source === playerSelect.value) observedAbilityIds.add(Number(cast.abilityId));
            }
          }
        }
        const choices = [];
        const seen = new Set();
        for (const mitigation of getDancingMadMitigations()) {
          const isAssigned = assignedSlots.has(mitigation.assignedTo)
            && getMitigationJobs(mitigation).includes(player?.job);
          const wasCast = observedAbilityIds.has(Number(mitigation.abilityId));
          if ((!isAssigned && !wasCast) || seen.has(mitigation.ability)) continue;
          seen.add(mitigation.ability);
          choices.push({ value: mitigation.ability, label: mitigation.nickname || mitigation.ability });
        }
        mitigationAbilitySelect.replaceChildren(
          new Option('Choose mitigation…', ''),
          ...choices.map(({ value, label }) => new Option(label, value)),
        );
        mitigationAbilitySelect.value = choices.some(({ value }) => value === preferredAbility)
          ? preferredAbility
          : '';
        mitigationAbilitySelect.disabled = choices.length === 0;
      };
      populateMitigationAbilities(savedView.mitigationAbility);
      const phaseAnchorLabel = createPlayerActionsControlLabel('Phase anchor');
      phaseAnchorLabel.classList.add('special-views-phase-anchor');
      phaseAnchorLabel.hidden = true;
      const phaseAnchorSelect = document.createElement('select');
      phaseAnchorSelect.setAttribute('aria-label', 'Special timeline phase anchor');
      phaseAnchorSelect.append(new Option('Fight start', 'fight'));
      for (let phase = 1; phase <= 5; phase += 1) {
        phaseAnchorSelect.append(new Option(`Phase ${phase}`, String(phase)));
      }
      phaseAnchorSelect.value = ['fight', '1', '2', '3', '4', '5'].includes(savedView.timelinePhaseAnchor)
        ? savedView.timelinePhaseAnchor
        : 'fight';
      phaseAnchorLabel.append(phaseAnchorSelect);
      const configurePhaseAnchors = (bossName = null) => {
        const previous = phaseAnchorSelect.value || savedView.timelinePhaseAnchor;
        const normalizedBoss = String(bossName ?? '').trim().toLocaleLowerCase();
        const options = normalizedBoss === 'chaos' || normalizedBoss === 'exdeath'
          ? [['Phase 3', '3']]
          : normalizedBoss === 'kefka'
            ? [['Phase 1', '1'], ['Phase 2', '2'], ['Phase 4', '4'], ['Phase 5', '5']]
            : [
              ['Fight start', 'fight'],
              ['Phase 1', '1'], ['Phase 2', '2'], ['Phase 3', '3'],
              ['Phase 4', '4'], ['Phase 5', '5'],
            ];
        phaseAnchorSelect.replaceChildren(...options.map(([label, value]) => new Option(label, value)));
        const allowedValues = new Set(options.map(([, value]) => value));
        phaseAnchorSelect.value = allowedValues.has(previous) ? previous : options[0][1];
        phaseAnchorSelect.disabled = options.length === 1;
      };
      const zoomLabel = createPlayerActionsControlLabel('Zoom');
      zoomLabel.classList.add('special-views-zoom');
      zoomLabel.hidden = true;
      const zoomInput = document.createElement('input');
      zoomInput.type = 'range';
      zoomInput.min = '1';
      zoomInput.max = '8';
      zoomInput.step = '0.5';
      const savedZoom = Number(savedView.timelineZoom ?? savedView.lucidZoom);
      const sharedZoom = Number(sharedView.zoomLevel);
      zoomInput.value = String(Number.isFinite(sharedZoom) && sharedZoom > 0
        ? sharedZoom
        : Number.isFinite(savedZoom) ? savedZoom : 2);
      let timelineMinimumDurationMs = Math.max(
        0,
        Number(savedView.timelineMinimumDurationMs ?? savedView.lucidMinimumDurationMs) || 0,
      );
      zoomInput.setAttribute('aria-label', 'Special timeline zoom');
      const zoomValue = document.createElement('output');
      zoomValue.textContent = `${Number(zoomInput.value).toFixed(1)} px/s`;
      zoomLabel.append(zoomInput, zoomValue);
      const afflatusDisplayLabel = createPlayerActionsControlLabel('Timeline coloring');
      afflatusDisplayLabel.classList.add('special-views-afflatus-display');
      afflatusDisplayLabel.hidden = true;
      const afflatusDisplaySelect = document.createElement('select');
      afflatusDisplaySelect.setAttribute('aria-label', 'Afflatus timeline coloring');
      afflatusDisplaySelect.append(
        new Option('Lilies', 'lilies'),
        new Option('Misery charges', 'misery'),
      );
      afflatusDisplaySelect.value = savedView.afflatusDisplayMode === 'misery'
        ? 'misery'
        : 'lilies';
      afflatusDisplayLabel.append(afflatusDisplaySelect);
      const bossLabel = createPlayerActionsControlLabel('Boss');
      bossLabel.classList.add('special-views-boss');
      bossLabel.hidden = true;
      const bossSelect = document.createElement('select');
      bossSelect.setAttribute('aria-label', 'DoT timeline boss');
      bossLabel.append(bossSelect);
      controls.append(
        playerLabel,
        viewLabel,
        mitigationAssignmentLabel,
        mitigationAbilityLabel,
        bossLabel,
        phaseAnchorLabel,
        zoomLabel,
        afflatusDisplayLabel,
      );

      const status = document.createElement('p');
      status.className = 'special-views-status';
      const progressPanel = document.createElement('div');
      progressPanel.className = 'special-views-loading-progress';
      progressPanel.hidden = true;
      const progressBar = document.createElement('progress');
      progressBar.max = 100;
      progressBar.value = 0;
      const progressLabel = document.createElement('span');
      progressPanel.append(progressBar, progressLabel);
      const results = document.createElement('div');
      results.className = 'special-views-results';
      let allDetailsPromise = null;
      let allMitigationDetailsPromise = null;
      let latestDetailsProgress = null;
      let latestMitigationProgress = null;
      const loadAllDetails = (includeMitigations = false, onProgress = null) => {
        const currentPromise = includeMitigations ? allMitigationDetailsPromise : allDetailsPromise;
        const latestProgress = includeMitigations ? latestMitigationProgress : latestDetailsProgress;
        if (latestProgress) onProgress?.(latestProgress);
        if (!currentPromise) {
          const promise = (async () => {
            await ensureReportFightDetails(report, fights, {
              playerActionsOnly: !includeMitigations,
              onProgress: (progress) => {
                const update = { phase: 'details', ...progress };
                if (includeMitigations) latestMitigationProgress = update;
                else latestDetailsProgress = update;
                onProgress?.(update);
              },
            });
            onProgress?.({ phase: 'actions', completed: 0, total: 1, stage: 'Loading action data' });
            await loadPlayerActionCategories(fights.flatMap((fight) => (
              getFightDetails().get(`${report.code}:${fight.id}`)?.actionCasts ?? []
            )));
            onProgress?.({ phase: 'actions', completed: 1, total: 1, stage: 'Action data ready' });
          })().catch((error) => {
            if (includeMitigations) allMitigationDetailsPromise = null;
            else allDetailsPromise = null;
            throw error;
          });
          if (includeMitigations) allMitigationDetailsPromise = promise;
          else allDetailsPromise = promise;
        }
        return includeMitigations ? allMitigationDetailsPromise : allDetailsPromise;
      };
      const updateLoadingProgress = (value, label) => {
        progressPanel.hidden = false;
        progressBar.value = Math.max(0, Math.min(100, value));
        progressLabel.textContent = label;
      };
      const hideLoadingProgress = () => {
        progressPanel.hidden = true;
      };
      const saveView = () => {
        reportSpecialHardcodedViewStates.set(report.code, {
          player: playerSelect.value,
          job: playersByName.get(playerSelect.value)?.job,
          view: viewSelect.value,
          timelinePhaseAnchor: phaseAnchorSelect.value,
          timelineZoom: Number(zoomInput.value),
          timelineMinimumDurationMs,
          afflatusDisplayMode: afflatusDisplaySelect.value,
          boss: bossSelect.value,
          mitigationAssignment: mitigationAssignmentSelect.value,
          mitigationAbility: mitigationAbilitySelect.value,
        });
        reportSharedTimelineViewStates.set(report.code, {
          player: playerSelect.value,
          zoomLevel: Number(zoomInput.value),
        });
        updateNavigationQuery({
          player: playerSelect.value || null,
          hardcodedView: viewSelect.value && (playerSelect.value || viewSelect.value === 'lb-gauge')
            ? viewSelect.options[viewSelect.selectedIndex].text
            : null,
        });
      };
      let renderVersion = 0;
      let mitigationRosterReady = false;
      const render = async () => {
        const version = ++renderVersion;
        const isLucidView = viewSelect.value === 'lucid-dreaming-timeline';
        const isAfflatusView = viewSelect.value === 'afflatus-timeline';
        const isForsakenLiliesView = viewSelect.value === 'forsaken-lilies';
        const isDeathView = viewSelect.value === 'death-raise-tracker';
        const isDotTimelineView = viewSelect.value === 'dot-boss-timeline';
        const isLj1RaptureView = viewSelect.value === 'lj1-rapture';
        const isVwCaressView = viewSelect.value === 'vw-caress';
        const isForsakenAsylumView = viewSelect.value === 'forsaken-asylum';
        const isCodyPracticeView = viewSelect.value === 'cody-berry-practice';
        const isGi3View = viewSelect.value === 'gi3-raptures-and-medica-3s';
        const isMitigationTimelineView = viewSelect.value === 'mitigation-timeline';
        const isTimelineView = isLucidView || isAfflatusView || isMitigationTimelineView;
        const isTank = PLAYER_ACTION_TANK_JOBS.has(playersByName.get(playerSelect.value)?.job);
        phaseAnchorLabel.hidden = !(isTimelineView || isDotTimelineView);
        zoomLabel.hidden = !(isTimelineView || isDotTimelineView || isForsakenLiliesView);
        bossLabel.hidden = !isDotTimelineView;
        afflatusDisplayLabel.hidden = !isAfflatusView;
        mitigationAssignmentLabel.hidden = !(isMitigationTimelineView && isTank);
        mitigationAbilityLabel.hidden = !isMitigationTimelineView;
        if (viewSelect.value !== linkedAnalyzer
          || (linkedAnalyzer !== 'lb-gauge'
            && playerSelect.value.toLowerCase() !== linkedPlayerName?.toLowerCase())) reloadPreview?.remove();
        if (reloadPreview?.parentNode !== results) results.replaceChildren();
        if (viewSelect.value === 'lb-gauge') {
          hideLoadingProgress();
          status.textContent = '';
          const gaugeHost = document.createElement('div');
          gaugeHost.hidden = reloadPreview?.parentNode === results;
          results.append(gaugeHost);
          await showLbGaugeView(report, fights, gaugeHost, testData, {
            createTimeControl: createPlayerActionsTimeControl,
            appendMechanicTicks(track, fight, durationMs) {
              const state = getFightDetails().get(`${report.code}:${fight.id}`);
              appendSpecialTimelineMechanicTicks(track, fight, state, durationMs);
            },
          });
          if (version !== renderVersion || !gaugeHost.isConnected) return;
          reloadPreview?.remove();
          gaugeHost.hidden = false;
          const gauge = gaugeHost.querySelector('.lb-gauge-panel');
          if (gauge?.querySelector('.lb-gauge-graph')) {
            saveAnalyzerPreview(report, '', 'lb-gauge', testData, gauge,
              reportSpecialHardcodedViewStates.get(report.code));
          }
          return;
        }
        if (!playerSelect.value) {
          hideLoadingProgress();
          status.textContent = 'Choose a player to see their job-tailored views.';
          return;
        }
        const player = playersByName.get(playerSelect.value);
        if (!viewSelect.value) {
          hideLoadingProgress();
          status.textContent = `Choose a ${player?.job ?? 'job'} view.`;
          return;
        }
        const selectedPlayer = playerSelect.value;
        if (isMitigationTimelineView && isTank && !mitigationAssignmentSelect.value) {
          reloadPreview?.remove();
          hideLoadingProgress();
          status.textContent = `Choose whether ${selectedPlayer} is MT or OT.`;
          return;
        }
        if (isMitigationTimelineView && !mitigationRosterReady) {
          status.textContent = `Finding ${selectedPlayer}'s mitigation assignments…`;
          updateLoadingProgress(2, 'Preparing fight details…');
          const preferredAbility = mitigationAbilitySelect.value
            || (savedView.player === selectedPlayer ? savedView.mitigationAbility : '');
          try {
            await loadAllDetails(true, ({ completed, total, stage }) => {
              if (version !== renderVersion || !dialog.isConnected) return;
              updateLoadingProgress(total ? (completed / total) * 100 : 100,
                total ? `${stage} (${completed}/${total})` : stage);
            });
            if (version !== renderVersion || !dialog.isConnected) return;
            mitigationRosterReady = true;
            populateMitigationAbilities(mitigationAbilitySelect.value || preferredAbility);
          } catch (error) {
            if (version !== renderVersion || !dialog.isConnected) return;
            reloadPreview?.remove();
            hideLoadingProgress();
            status.textContent = `Could not load mitigation assignments: ${error.message}`;
            return;
          }
        }
        if (isMitigationTimelineView && !mitigationAbilitySelect.value) {
          reloadPreview?.remove();
          hideLoadingProgress();
          status.textContent = mitigationAbilitySelect.disabled
            ? `No tracked mitigation casts or planned windows were found for ${selectedPlayer}.`
            : `Choose one of ${selectedPlayer}'s mitigations.`;
          return;
        }
        const metric = viewSelect.value === 'dot-uptime-by-phase' ? 'dot' : 'gcd';
        const metricLabel = metric === 'dot' ? 'DoT' : 'GCD';
        status.textContent = (isTimelineView || isDotTimelineView || isForsakenLiliesView)
          ? `Loading ${selectedPlayer}'s ${isDotTimelineView
            ? 'boss DoT'
            : isForsakenLiliesView
              ? 'Forsaken lilies'
            : isAfflatusView
              ? 'Afflatus'
              : isMitigationTimelineView
                ? mitigationAbilitySelect.options[mitigationAbilitySelect.selectedIndex]?.text ?? 'mitigation'
                : 'Lucid Dreaming'} timeline…`
          : isDeathView
            ? `Loading ${selectedPlayer}'s raised deaths…`
          : isGi3View
            ? `Loading ${selectedPlayer}'s GI3 actions…`
          : isCodyPracticeView
            ? `Loading ${selectedPlayer}'s practice views…`
          : isForsakenAsylumView
            ? `Loading ${selectedPlayer}'s Forsaken Asylums…`
          : isVwCaressView
            ? `Loading ${selectedPlayer}'s VW Caress timeline…`
          : isLj1RaptureView
            ? `Loading ${selectedPlayer}'s LJ1 Rapture timeline…`
          : `Loading ${selectedPlayer}'s ${metricLabel} uptime by phase…`;
        updateLoadingProgress(2, 'Preparing view…');
        await new Promise((resolve) => requestAnimationFrame(() => resolve()));
        try {
          await loadAllDetails(isMitigationTimelineView || isForsakenAsylumView || isCodyPracticeView, (progress) => {
            if (version !== renderVersion) return;
            if (progress.phase === 'actions') {
              updateLoadingProgress(progress.completed ? 88 : 78, progress.stage);
              return;
            }
            const ratio = progress.total > 0 ? progress.completed / progress.total : 1;
            const count = progress.total > 0 ? ` (${progress.completed}/${progress.total})` : '';
            updateLoadingProgress(5 + ratio * 70, `${progress.stage}${count}`);
          });
          if (version !== renderVersion || !dialog.isConnected) return;
          updateLoadingProgress(92, 'Rendering view…');
          await new Promise((resolve) => setTimeout(resolve, 0));
          if (version !== renderVersion || !dialog.isConnected) return;
          const gcd = estimatePlayerGcd(fights, report, selectedPlayer);
          if (isDotTimelineView) {
            const dotNames = new Set(PLAYER_ACTION_DOT_STATUS_FAMILIES_BY_JOB.get(player?.job)?.flat() ?? []);
            const bossNames = [...new Set(fights.flatMap((fight) => {
              const state = getFightDetails().get(`${report.code}:${fight.id}`);
              return (state?.playerDebuffEvents ?? [])
                .filter((event) => event.source === selectedPlayer
                  && dotNames.has(String(event.ability).toLocaleLowerCase())
                  && event.target)
                .map((event) => event.target);
            }))].sort((first, second) => first.localeCompare(second));
            const preferredBoss = bossSelect.value || savedView.boss;
            bossSelect.replaceChildren(...bossNames.map((name) => new Option(name, name)));
            bossSelect.value = bossNames.includes(preferredBoss) ? preferredBoss : (bossNames[0] ?? '');
            configurePhaseAnchors(bossSelect.value);
            saveView();
          } else if (isTimelineView) {
            configurePhaseAnchors();
            saveView();
          }
          status.textContent = isForsakenLiliesView
            ? `${selectedPlayer} (WHM) · complete Forsaken lily timelines.`
            : isTimelineView
            ? `${selectedPlayer} (${player?.job ?? 'unknown job'}) · ${isAfflatusView
              ? 'Afflatus tracker.'
              : isMitigationTimelineView
                ? `${mitigationAbilitySelect.options[mitigationAbilitySelect.selectedIndex]?.text ?? mitigationAbilitySelect.value} windows.`
                : 'Lucid Dreaming coverage.'}`
            : isDotTimelineView
              ? `${selectedPlayer} (${player?.job ?? 'unknown job'}) · DoTs on ${bossSelect.value || 'no matching boss'}.`
            : isDeathView
              ? `${selectedPlayer} (${player?.job ?? 'unknown job'}) · deaths they were raised from.`
            : isForsakenAsylumView || isCodyPracticeView || isGi3View
              ? ''
            : isVwCaressView
              ? `${selectedPlayer} (WHM) · VW Caress, 8:00–8:40.`
            : isLj1RaptureView
              ? `${selectedPlayer} (WHM) · LJ1 Rapture, 0:50–1:15.`
            : metric === 'gcd'
            ? `${selectedPlayer} (${player?.job ?? 'unknown job'}) · ${formatPlayerGcdSummary(gcd)}.`
            : `${selectedPlayer} (${player?.job ?? 'unknown job'}) · DoT uptime by phase.`;
          const liveResults = isCodyPracticeView
            ? createCodyPracticeView(report, fights, selectedPlayer, gcd)
            : isGi3View
              ? createGi3ActionsTimeline(report, fights, selectedPlayer, gcd)
            : isForsakenLiliesView
            ? createForsakenLiliesTimeline(
              report,
              fights,
              selectedPlayer,
              Number(zoomInput.value),
            )
            : isMitigationTimelineView
            ? createMitigationSpecialTimeline(
              report,
              fights,
              selectedPlayer,
              mitigationAbilitySelect.value,
              isTank ? mitigationAssignmentSelect.value : null,
              Number(zoomInput.value),
              phaseAnchorSelect.value,
            )
            : isTimelineView
            ? createSpecialActionTimeline(
              report,
              fights,
              selectedPlayer,
              Number(zoomInput.value),
              timelineMinimumDurationMs,
              (minimumDurationMs) => {
                timelineMinimumDurationMs = minimumDurationMs;
                saveView();
              },
              isAfflatusView ? 'afflatus' : 'lucid',
              afflatusDisplaySelect.value,
              phaseAnchorSelect.value,
              gcd?.durationMs ?? PLAYER_ACTION_BASE_GCD_MS,
            )
            : isDeathView
              ? createDeathRaiseTracker(report, fights, selectedPlayer, player?.job)
              : isForsakenAsylumView
                ? createForsakenAsylumTable(report, fights, selectedPlayer)
              : isVwCaressView
                ? createVwCaressTimeline(report, fights, selectedPlayer, gcd)
              : isLj1RaptureView
                ? createLj1RaptureTimeline(report, fights, selectedPlayer)
              : isDotTimelineView
                ? createBossDotTimeline(
                  report, fights, selectedPlayer, player?.job, bossSelect.value,
                  Number(zoomInput.value), phaseAnchorSelect.value,
                )
                : createUptimeByPhaseTable(report, fights, selectedPlayer, gcd, metric);
          if (reloadPreview?.parentNode === results && !reloadPreview.classList.contains('fading')
            && !window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
            results.style.minHeight = `${reloadPreview.offsetHeight}px`;
            results.replaceChildren(liveResults, reloadPreview);
            results.classList.add('preview-crossfade');
            reloadPreview.classList.add('fading');
            const fade = reloadPreview.animate([{ opacity: 1 }, { opacity: 0 }], {
              duration: 180,
              easing: 'ease-out',
            });
            void fade.finished.finally(() => {
              reloadPreview.remove();
              results.classList.remove('preview-crossfade');
              results.style.removeProperty('min-height');
            });
          } else {
            results.replaceChildren(liveResults);
          }
          saveView();
          saveAnalyzerPreview(
            report, selectedPlayer, viewSelect.value, testData, liveResults,
            reportSpecialHardcodedViewStates.get(report.code),
          );
          updateLoadingProgress(100, 'Ready');
          setTimeout(() => {
            if (version === renderVersion) hideLoadingProgress();
          }, 350);
        } catch (error) {
          if (version !== renderVersion || !dialog.isConnected) return;
          reloadPreview?.remove();
          hideLoadingProgress();
          status.textContent = `Could not load this view: ${error.message}`;
        }
      };
      playerSelect.addEventListener('change', () => {
        const currentView = viewSelect.value;
        populateSpecialViews(currentView);
        const player = playersByName.get(playerSelect.value);
        if (!PLAYER_ACTION_TANK_JOBS.has(player?.job)) mitigationAssignmentSelect.value = '';
        populateMitigationAbilities('');
        saveView();
        void render();
      });
      viewSelect.addEventListener('change', () => {
        populateMitigationAbilities(mitigationAbilitySelect.value || savedView.mitigationAbility);
        saveView();
        void render();
      });
      zoomInput.addEventListener('input', () => {
        zoomValue.textContent = `${Number(zoomInput.value).toFixed(1)} px/s`;
        saveView();
        if (['lucid-dreaming-timeline', 'afflatus-timeline', 'forsaken-lilies', 'dot-boss-timeline', 'mitigation-timeline'].includes(viewSelect.value)) {
          void render();
        }
      });
      phaseAnchorSelect.addEventListener('change', () => {
        timelineMinimumDurationMs = 0;
        saveView();
        if (['lucid-dreaming-timeline', 'afflatus-timeline', 'dot-boss-timeline', 'mitigation-timeline'].includes(viewSelect.value)) {
          void render();
        }
      });
      afflatusDisplaySelect.addEventListener('change', () => {
        saveView();
        if (viewSelect.value === 'afflatus-timeline') void render();
      });
      bossSelect.addEventListener('change', () => {
        saveView();
        if (viewSelect.value === 'dot-boss-timeline') void render();
      });
      mitigationAssignmentSelect.addEventListener('change', () => {
        populateMitigationAbilities('');
        saveView();
        if (viewSelect.value === 'mitigation-timeline') void render();
      });
      mitigationAbilitySelect.addEventListener('change', () => {
        saveView();
        if (viewSelect.value === 'mitigation-timeline') void render();
      });
      content.replaceChildren(controls, status, progressPanel, results);
      if (reloadPreview) results.append(reloadPreview);
      saveView();
      void render();
    } catch (error) {
      reloadPreview?.remove();
      loading.textContent = `Could not load special views: ${error.message}`;
    }
  }

  function createForsakenLiliesTimeline(report, fights, playerName, pixelsPerSecond) {
    const scroller = document.createElement('div');
    scroller.className = 'special-views-lucid-scroll';
    const rows = document.createElement('div');
    rows.className = 'special-views-lucid-rows forsaken-lilies-rows';
    const mechanicNames = ['For', 'FT1', 'FT2', 'FT3', 'FT4', 'FT5', 'FT6', 'FT7', 'FT8'];
    const mechanicDefinitions = mechanicNames.map((name) => getDancingMadMechanics().find((mechanic) => (
      Number(mechanic.phase) === 2 && mechanic.mechanic === name
    )));
    let visiblePulls = 0;
    let histogramDurationMs = 0;
    let histogramBoundaries = [];
    const histogramCounts = Array.from({ length: mechanicNames.length }, () => ({ used: 0, twice: 0 }));
    const afflatusAttempts = [];

    for (const fight of fights) {
      const state = getFightDetails().get(`${report.code}:${fight.id}`);
      const phaseStarts = resolveEncounterPhaseStarts(
        DANCING_MAD_ENCOUNTER_NAME,
        fight,
        state?.phaseReferenceEvents ?? [],
      );
      const mechanicTimes = mechanicDefinitions.map((mechanic) => (
        mechanic ? getEncounterRelativeTimestamp(mechanic, phaseStarts) : Number.NaN
      ));
      if (mechanicTimes.some((timestamp) => !Number.isFinite(timestamp))) continue;
      const startMs = mechanicTimes[0];
      const ft8Ms = mechanicTimes.at(-1);
      if (getFightDuration(fight) < ft8Ms + 15_000) continue;
      const endMs = ft8Ms + 10_000;
      const durationMs = endMs - startMs;
      const allCasts = (state?.actionCasts ?? [])
        .filter((action) => (
          action.source === playerName
          && action.eventType !== 'begincast'
          && WHM_AFFLATUS_ACTIONS.has(String(action.ability).toLocaleLowerCase())
        ))
        .map((action) => ({
          ability: String(action.ability).toLocaleLowerCase(),
          timestamp: Number(action.timestamp) - Number(fight.startTime),
        }))
        .filter((cast) => cast.timestamp >= 0 && cast.timestamp <= endMs)
        .sort((first, second) => first.timestamp - second.timestamp);
      const boundaries = [...mechanicTimes, endMs];
      if (histogramBoundaries.length === 0) {
        histogramDurationMs = durationMs;
        histogramBoundaries = boundaries.map((timestamp) => timestamp - startMs);
      }
      for (let index = 0; index < histogramCounts.length; index += 1) {
        const spends = allCasts.filter((cast) => {
          const action = WHM_AFFLATUS_ACTIONS.get(cast.ability);
          const isLilySpend = action === 'Solace' || action === 'Rapture';
          const isLastBlock = index === histogramCounts.length - 1;
          return isLilySpend
            && cast.timestamp >= boundaries[index]
            && (isLastBlock
              ? cast.timestamp <= boundaries[index + 1]
              : cast.timestamp < boundaries[index + 1]);
        }).length;
        if (spends >= 1) histogramCounts[index].used += 1;
        if (spends >= 2) histogramCounts[index].twice += 1;
      }
      afflatusAttempts.push({
        fight,
        state,
        anchorMs: startMs,
        durationMs,
        allCasts,
        casts: allCasts
          .filter((cast) => cast.timestamp >= startMs)
          .map((cast) => ({ ...cast, timestamp: cast.timestamp - startMs })),
      });

      const row = document.createElement('section');
      row.className = 'special-views-lucid-row forsaken-lilies-row';
      const identity = document.createElement('div');
      identity.className = 'special-views-lucid-pull';
      const pullNumber = document.createElement('strong');
      pullNumber.textContent = `Pull ${fight.id}`;
      identity.append(pullNumber, createBestPullBadge(fight));

      const track = document.createElement('div');
      track.className = 'special-views-lucid-track forsaken-lilies-track';
      track.style.width = `${(durationMs / 1000) * pixelsPerSecond}px`;
      appendAfflatusStateRanges(track, allCasts, endMs, 'lilies', startMs);
      for (let index = 0; index < mechanicNames.length; index += 1) {
        appendForsakenLiliesDivider(
          track,
          mechanicNames[index],
          mechanicTimes[index] - startMs,
          durationMs,
          index,
        );
      }
      appendForsakenLiliesDivider(track, '+10s', durationMs, durationMs, mechanicNames.length);

      for (const cast of allCasts.filter((action) => action.timestamp >= startMs)) {
        const castMs = cast.timestamp - startMs;
        const afflatusName = WHM_AFFLATUS_ACTIONS.get(cast.ability);
        const tick = document.createElement('span');
        tick.className = `special-views-lucid-tick afflatus ${afflatusName?.toLocaleLowerCase() ?? ''}`;
        tick.style.left = `${(castMs / durationMs) * 100}%`;
        tick.title = `Afflatus ${afflatusName} · ${formatPreciseFightDuration(cast.timestamp)}`;
        tick.setAttribute('aria-label', tick.title);
        tick.textContent = afflatusName?.[0] ?? '';
        track.append(tick);
      }
      appendCroppedTimelineHoverTime(track, startMs, durationMs);
      row.append(identity, track);
      rows.append(row);
      visiblePulls += 1;
    }

    if (visiblePulls > 0) {
      const histogram = createForsakenLiliesHistogram(
        histogramCounts,
        histogramBoundaries,
        histogramDurationMs,
        visiblePulls,
        pixelsPerSecond,
      );
      const graphWidth = (histogramDurationMs / 1000) * pixelsPerSecond;
      const gauge = createAfflatusSummaryRow(
        'Lily gauge by pull',
        'sketch',
        graphWidth,
      );
      renderAfflatusGaugeSketch(
        gauge.graph,
        afflatusAttempts,
        histogramDurationMs,
        graphWidth,
      );
      rows.prepend(histogram, gauge.row);
    } else {
      const empty = document.createElement('p');
      empty.className = 'special-views-empty';
      empty.textContent = 'No pulls completed Forsaken and continued at least 15 seconds past FT8.';
      rows.append(empty);
    }
    scroller.append(rows);
    return scroller;
  }

  function createForsakenLiliesHistogram(
    counts,
    boundaries,
    durationMs,
    ceiling,
    pixelsPerSecond,
  ) {
    const row = document.createElement('section');
    row.className = 'special-views-afflatus-summary-row forsaken-lilies-histogram-row';
    const label = document.createElement('strong');
    label.textContent = 'Lily spends';
    const graph = document.createElement('div');
    graph.className = 'forsaken-lilies-histogram';
    graph.style.width = `${(durationMs / 1000) * pixelsPerSecond}px`;
    graph.setAttribute('role', 'img');
    graph.setAttribute(
      'aria-label',
      `Forsaken lily-spend histogram; graph ceiling ${ceiling} shown pulls`,
    );
    const ceilingLine = document.createElement('span');
    ceilingLine.className = 'forsaken-lilies-histogram-ceiling-line';
    const ceilingLabel = document.createElement('span');
    ceilingLabel.className = 'forsaken-lilies-histogram-ceiling-label';
    ceilingLabel.textContent = `Ceiling ${ceiling}`;
    ceilingLine.append(ceilingLabel);
    graph.append(ceilingLine);

    for (let index = 0; index < counts.length; index += 1) {
      const startMs = boundaries[index];
      const endMs = boundaries[index + 1];
      const bar = document.createElement('span');
      bar.className = 'forsaken-lilies-histogram-bar';
      bar.style.left = `${(startMs / durationMs) * 100}%`;
      bar.style.width = `${((endMs - startMs) / durationMs) * 100}%`;
      bar.style.height = `${(counts[index].used / ceiling) * 100}%`;
      bar.title = `${counts[index].used}/${ceiling} used a lily · ${counts[index].twice}/${ceiling} used two or more`;
      const usedLabel = document.createElement('span');
      usedLabel.className = 'forsaken-lilies-histogram-value';
      usedLabel.textContent = String(counts[index].used);
      const twice = document.createElement('span');
      twice.className = 'forsaken-lilies-histogram-twice';
      twice.style.height = counts[index].used > 0
        ? `${(counts[index].twice / counts[index].used) * 100}%`
        : '0%';
      if (counts[index].twice > 0) {
        const twiceLabel = document.createElement('span');
        twiceLabel.textContent = String(counts[index].twice);
        twice.append(twiceLabel);
      }
      bar.append(twice);
      if (counts[index].used > 0) bar.append(usedLabel);
      graph.append(bar);
    }
    row.append(label, graph);
    return row;
  }

  function appendForsakenLiliesDivider(track, labelText, elapsedMs, durationMs, index) {
    const tick = document.createElement('span');
    tick.className = `special-views-mechanic-tick label-tier-${index % 2}`;
    if (elapsedMs === 0) tick.classList.add('timeline-start');
    if (elapsedMs === durationMs) tick.classList.add('timeline-end');
    tick.style.left = `${(elapsedMs / durationMs) * 100}%`;
    tick.title = labelText;
    tick.setAttribute('aria-label', labelText);
    const label = document.createElement('span');
    label.className = 'special-views-mechanic-label';
    label.textContent = labelText;
    tick.append(label);
    track.append(tick);
  }

  function appendCroppedTimelineHoverTime(track, startMs, durationMs) {
    const line = document.createElement('span');
    line.className = 'special-views-lucid-hover-line';
    const label = document.createElement('span');
    label.className = 'special-views-lucid-hover-time';
    track.addEventListener('mousemove', (event) => {
      const rectangle = track.getBoundingClientRect();
      const ratio = Math.max(0, Math.min(1, (event.clientX - rectangle.left) / rectangle.width));
      line.style.left = `${ratio * 100}%`;
      label.style.left = `${ratio * 100}%`;
      label.textContent = formatPreciseFightDuration(startMs + ratio * durationMs);
      track.classList.add('show-hover-time');
    });
    track.addEventListener('mouseleave', () => track.classList.remove('show-hover-time'));
    track.append(line, label);
  }

  function createCodyPracticeView(report, fights, playerName, gcd) {
    const view = document.createElement('div');
    view.className = 'whm-practice-view';
    const sections = [
      ['LJ1 Rapture', createLj1RaptureTimeline(report, fights, playerName)],
      ['Forsaken Asylum', createForsakenAsylumTable(report, fights, playerName)],
      ['VW Caress', createVwCaressTimeline(report, fights, playerName, gcd)],
    ];
    const gi3 = ['GI3 Raptures and Medica 3s', createGi3ActionsTimeline(report, fights, playerName, gcd)];
    for (const [title, content] of [sections[0], gi3, ...sections.slice(1)]) {
      const section = document.createElement('section');
      const heading = document.createElement('h4');
      heading.textContent = title;
      section.append(heading, content);
      view.append(section);
    }
    view.append(createPracticeSummary(report, fights, sections));
    return view;
  }

  function createGi3ActionsTimeline(report, fights, playerName, gcd) {
    const pixelsPerSecond = 15;
    const rows = document.createElement('div');
    rows.className = 'player-actions-rows';
    const abilityFilter = { selectedAbilityIds: new Set([16534, 37010]), hideUnhighlighted: false };
    for (const fight of [...fights].sort((first, second) => Number(first.id) - Number(second.id))) {
      const state = getFightDetails().get(`${report.code}:${fight.id}`);
      const phaseStarts = resolveEncounterPhaseStarts(
        DANCING_MAD_ENCOUNTER_NAME, fight, state?.phaseReferenceEvents ?? [],
      );
      const anchorMs = phaseStarts.get(1);
      const startMs = anchorMs + 176_000;
      const endMs = phaseStarts.get(2);
      if (!Number.isFinite(startMs) || !Number.isFinite(endMs)
        || endMs <= startMs || getFightDuration(fight) < endMs) continue;
      const row = createPlayerActionsPullRow(
        report, fight, playerName, startMs, endMs, anchorMs, abilityFilter, gcd, true,
      );
      row.style.setProperty('--player-actions-track-width',
        `${((endMs - startMs) / 1000) * pixelsPerSecond}px`);
      rows.append(row);
    }
    if (!rows.childElementCount) {
      const empty = document.createElement('p');
      empty.className = 'player-actions-empty';
      empty.textContent = 'No pulls reached P2 Begin.';
      rows.append(empty);
    }
    return rows;
  }

  function createPracticeSummary(report, fights, sections) {
    const section = document.createElement('section');
    const heading = document.createElement('h4');
    heading.textContent = 'Summary';
    const table = document.createElement('table');
    table.className = 'special-views-table whm-practice-summary';
    const header = table.createTHead().insertRow();
    for (const title of ['Pull', ...sections.map(([name]) => name)]) {
      const th = document.createElement('th');
      th.scope = 'col';
      th.textContent = title;
      header.append(th);
    }
    const sources = sections.map(([, content]) => new Map(
      [...content.querySelectorAll('[data-practice-pull]')].map((row) => [row.dataset.practicePull, row]),
    ));
    const body = table.createTBody();
    const lj1 = getDancingMadMechanics().find((entry) => Number(entry.phase) === 1 && entry.mechanic === 'LJ1');
    for (const fight of fights) {
      const state = getFightDetails().get(`${report.code}:${fight.id}`);
      const phaseStarts = resolveEncounterPhaseStarts(
        DANCING_MAD_ENCOUNTER_NAME, fight, state?.phaseReferenceEvents ?? [],
      );
      const lj1Ms = lj1 ? getEncounterRelativeTimestamp(lj1, phaseStarts) : NaN;
      if (!Number.isFinite(lj1Ms) || getFightDuration(fight) < lj1Ms) continue;
      const row = body.insertRow();
      const name = document.createElement('th');
      name.scope = 'row';
      name.textContent = `Pull ${fight.id}`;
      row.append(name);
      for (const source of sources) {
        const cell = row.insertCell();
        const original = source.get(String(fight.id));
        const check = original?.querySelector('.lj1-rapture-result');
        if (!check) continue;
        const trigger = document.createElement('span');
        trigger.className = 'whm-practice-preview-trigger';
        trigger.tabIndex = 0;
        trigger.setAttribute('aria-label', check.getAttribute('aria-label'));
        trigger.append(check.cloneNode());
        const preview = document.createElement('div');
        preview.className = 'whm-practice-preview';
        preview.setAttribute('aria-hidden', 'true');
        if (original.tagName === 'TR') {
          const previewTable = original.closest('table').cloneNode(false);
          previewTable.append(original.closest('table').tHead.cloneNode(true));
          const previewRow = original.cloneNode(true);
          previewRow.removeAttribute('tabindex');
          previewTable.createTBody().append(previewRow);
          preview.append(previewTable);
        } else {
          preview.append(original.querySelector('[class$="-track-wrap"]').cloneNode(true));
        }
        const positionPreview = () => {
          const anchor = trigger.getBoundingClientRect();
          const halfWidth = preview.offsetWidth / 2;
          const center = anchor.left + anchor.width / 2;
          const viewportWidth = document.documentElement.clientWidth;
          const constrainedCenter = Math.max(halfWidth + 8, Math.min(center, viewportWidth - halfWidth - 8));
          preview.style.setProperty('--preview-shift', `${constrainedCenter - center}px`);
        };
        trigger.addEventListener('mouseenter', positionPreview);
        trigger.addEventListener('focus', positionPreview);
        trigger.append(preview);
        cell.append(trigger);
      }
    }
    section.append(heading, table);
    return section;
  }

  function createForsakenAsylumTable(report, fights, playerName) {
    const forsaken = getDancingMadMechanics().find((entry) => Number(entry.phase) === 2 && entry.mechanic === 'For');
    const results = [];
    if (forsaken) {
      const isForsakenAsylum = (entry) => entry.ability === 'Asylum'
        && Number(entry.phase) === 2
        && Number(entry.startElapsedSeconds) <= forsaken.elapsedSeconds
        && Number(entry.endElapsedSeconds) >= forsaken.elapsedSeconds;
      const slots = new Set(getDancingMadMitigations().filter(isForsakenAsylum)
        .map((entry) => entry.assignedTo));
      for (const fight of fights) {
        const state = getFightDetails().get(`${report.code}:${fight.id}`);
        if (!state) continue;
        for (const slot of slots) {
          for (const result of evaluatePartySlotMitigations(fight, state, slot)) {
            if (result.player.name === playerName && isForsakenAsylum(result.mitigation)) {
              results.push({ fight, result });
            }
          }
        }
      }
    }
    if (results.length) {
      results.sort((first, second) => Number(first.fight.id) - Number(second.fight.id));
      const strip = document.createElement('div');
      strip.className = 'mitigation-overview-strip';
      strip.append(createMitigationHistoryCard(report, results[0].result.mitigation, results, ({ fight, result }) => {
        const state = getFightDetails().get(`${report.code}:${fight.id}`);
        const minimum = result.startMs - 3000;
        const maximum = result.endMs + 3000;
        const met = (state?.mitigationCasts ?? []).some((cast) => {
          const time = Number(cast.timestamp) - Number(fight.startTime);
          return Number(cast.abilityId) === Number(result.mitigation.abilityId)
            && (cast.source === playerName || cast.sourceId === result.player.id)
            && time >= minimum && time <= maximum;
        });
        return createPracticeTimingCheck(fight, 'Forsaken Asylum', met,
          `Asylum cast between ${formatPreciseFightDuration(minimum)} and ${formatPreciseFightDuration(maximum)}`);
      }));
      return strip;
    }
    const empty = document.createElement('p');
    empty.className = 'special-views-empty';
    empty.textContent = 'No pulls reached a Forsaken Asylum window for this player.';
    return empty;
  }

  function createPracticeTimingCheck(fight, name, met, windowLabel) {
    const check = document.createElement('input');
    check.type = 'checkbox';
    check.className = 'lj1-rapture-result';
    check.checked = met;
    check.disabled = true;
    check.setAttribute('aria-label', `Pull ${fight.id} ${name} requirement ${met ? 'met' : 'not met'}`);
    check.title = windowLabel;
    return check;
  }

  function createVwCaressTimeline(report, fights, playerName, gcd) {
    const startMs = 480_000;
    const endMs = 520_000;
    const durationMs = endMs - startMs;
    const wind = getDancingMadMechanics().find((entry) => entry.mechanic === 'BoA (Wind)');
    const scroller = document.createElement('div');
    scroller.className = 'lj1-rapture-scroll';
    const rows = document.createElement('div');
    rows.className = 'lj1-rapture-rows';
    for (const fight of fights) {
      const visibleEndMs = Math.min(endMs, getFightDuration(fight));
      if (visibleEndMs <= startMs) continue;
      const state = getFightDetails().get(`${report.code}:${fight.id}`);
      const row = document.createElement('section');
      row.className = 'lj1-rapture-row';
      const identity = document.createElement('div');
      identity.className = 'special-views-lucid-pull';
      const pullNumber = document.createElement('strong');
      pullNumber.textContent = `Pull ${fight.id}`;
      identity.append(pullNumber, createBestPullBadge(fight));
      const trackWrap = document.createElement('div');
      trackWrap.className = 'vw-caress-track-wrap';
      const track = document.createElement('div');
      track.className = 'player-actions-track lj1-rapture-track vw-caress-track';
      const metrics = calculatePlayerActionUptimeMetrics(fight, state, playerName, gcd, startMs, visibleEndMs);
      for (const [kind, label, windows] of [
        ['downtime', 'GCD downtime', metrics.gcdDowntimeWindows],
        ['dead', 'Dead', metrics.deadWindows],
      ]) {
        for (const [windowStart, windowEnd] of windows) {
          const from = Math.max(startMs, windowStart);
          const to = Math.min(visibleEndMs, windowEnd);
          if (to <= from) continue;
          const region = document.createElement('span');
          region.className = `player-actions-gcd-region ${kind}`;
          region.style.left = `${((from - startMs) / durationMs) * 100}%`;
          region.style.width = `${((to - from) / durationMs) * 100}%`;
          region.title = `${label} · ${formatPreciseFightDuration(from)}–${formatPreciseFightDuration(to)}`;
          track.append(region);
        }
      }
      const phaseStarts = resolveEncounterPhaseStarts(
        DANCING_MAD_ENCOUNTER_NAME, fight, state?.phaseReferenceEvents ?? [],
      );
      const windMs = wind ? getEncounterRelativeTimestamp(wind, phaseStarts) : NaN;
      let qualifyingCaress = false;
      for (const action of state?.actionCasts ?? []) {
        if (action.source !== playerName || action.eventType !== 'cast') continue;
        const ability = String(action.ability).trim().toLowerCase();
        if (ability !== 'temperance' && ability !== 'divine caress') continue;
        const elapsedMs = Number(action.timestamp) - Number(fight.startTime);
        if (ability === 'divine caress' && elapsedMs >= windMs && elapsedMs <= visibleEndMs) {
          qualifyingCaress = true;
        }
        if (!Number.isFinite(elapsedMs) || elapsedMs < startMs || elapsedMs > visibleEndMs) continue;
        const marker = document.createElement('span');
        marker.className = 'player-actions-marker';
        marker.classList.add(getPlayerActionMarkerCategory(action));
        marker.style.left = `${((elapsedMs - startMs) / durationMs) * 100}%`;
        marker.style.zIndex = '4';
        marker.append(createPlayerActionIcon(action, elapsedMs));
        track.append(marker);
      }
      identity.prepend(createPracticeTimingCheck(fight, 'VW Caress', qualifyingCaress,
        'Divine Caress cast between BoA (Wind) and 8:40'));
      if (Number.isFinite(windMs) && visibleEndMs >= windMs
        && (qualifyingCaress || visibleEndMs === endMs)) row.dataset.practicePull = String(fight.id);
      appendSpecialTimelineMechanicTicks(track, fight, state, durationMs, startMs, visibleEndMs, true);
      for (const [kind, label] of [['start', '8:00'], ['end', '8:40']]) {
        const endpoint = document.createElement('span');
        endpoint.className = `lj1-rapture-endpoint ${kind}`;
        endpoint.textContent = label;
        track.append(endpoint);
      }
      appendCroppedTimelineHoverTime(track, startMs, durationMs);
      trackWrap.append(track);
      row.append(identity, trackWrap);
      rows.append(row);
    }
    if (!rows.childElementCount) {
      const empty = document.createElement('p');
      empty.className = 'special-views-empty';
      empty.textContent = 'No pulls reached the 8:00–8:40 window.';
      rows.append(empty);
    }
    scroller.append(rows);
    return scroller;
  }

  function createLj1RaptureTimeline(report, fights, playerName) {
    const scroller = document.createElement('div');
    scroller.className = 'lj1-rapture-scroll';
    const rows = document.createElement('div');
    rows.className = 'lj1-rapture-rows';
    const legend = document.createElement('div');
    legend.className = 'lj1-rapture-legend';
    legend.innerHTML = `<span class="plenary">Plenary Indulgence (${LJ1_RAPTURE_PLENARY_DURATION_MS / 1000}s)</span><span class="reference">1:10 reference</span>`;
    rows.append(legend);
    let visiblePulls = 0;

    for (const fight of fights) {
      const fightDurationMs = getFightDuration(fight);
      if (fightDurationMs < LJ1_RAPTURE_END_MS) continue;
      const state = getFightDetails().get(`${report.code}:${fight.id}`);
      const playerIds = new Set((state?.partyMembers ?? [])
        .filter((member) => member.name === playerName)
        .map((member) => Number(member.id)));
      const diedDuringWindow = (state?.lifeEvents ?? []).some((event) => {
        if (event.type !== 'death' || !playerIds.has(Number(event.playerId))) return false;
        const elapsedMs = Number(event.timestamp) - Number(fight.startTime);
        return elapsedMs >= LJ1_RAPTURE_START_MS && elapsedMs <= LJ1_RAPTURE_END_MS;
      });
      if (diedDuringWindow) continue;
      const casts = (state?.actionCasts ?? [])
        .filter((action) => {
          if (action.source !== playerName || action.eventType !== 'cast') return false;
          const ability = String(action.ability).trim().toLocaleLowerCase();
          return ability === 'plenary indulgence'
            || LJ1_RAPTURE_HEALS.has(ability);
        })
        .map((action) => ({
          ...action,
          elapsedMs: Number(action.timestamp) - Number(fight.startTime),
        }))
        .filter((action) => action.elapsedMs >= LJ1_RAPTURE_START_MS
          && action.elapsedMs <= LJ1_RAPTURE_END_MS)
        .sort((first, second) => first.elapsedMs - second.elapsedMs);

      const row = document.createElement('section');
      row.className = 'lj1-rapture-row';
      const identity = document.createElement('div');
      identity.className = 'special-views-lucid-pull';
      const pullNumber = document.createElement('strong');
      pullNumber.textContent = `Pull ${fight.id}`;
      const phaseStarts = resolveEncounterPhaseStarts(
        DANCING_MAD_ENCOUNTER_NAME,
        fight,
        state?.phaseReferenceEvents ?? [],
      );
      const lj1Mechanic = getDancingMadMechanics().find((mechanic) => (
        Number(mechanic.phase) === 1 && mechanic.mechanic === 'LJ1'
      ));
      const lj1Ms = getEncounterRelativeTimestamp(lj1Mechanic ?? {}, phaseStarts);
      const plenaryWindows = casts
        .filter((cast) => String(cast.ability).trim().toLocaleLowerCase() === 'plenary indulgence')
        .map((cast) => [cast.elapsedMs, cast.elapsedMs + LJ1_RAPTURE_PLENARY_DURATION_MS]);
      const qualifyingHeal = casts.find((cast) => {
        const ability = String(cast.ability).trim().toLocaleLowerCase();
        return LJ1_RAPTURE_HEALS.has(ability)
          && cast.elapsedMs >= lj1Ms
          && cast.elapsedMs <= LJ1_RAPTURE_REFERENCE_MS
          && plenaryWindows.some(([start, end]) => cast.elapsedMs >= start && cast.elapsedMs <= end);
      });
      const result = document.createElement('input');
      result.type = 'checkbox';
      result.className = 'lj1-rapture-result';
      result.checked = Boolean(qualifyingHeal);
      result.disabled = true;
      result.setAttribute('aria-label', `Pull ${fight.id} LJ1 Rapture requirement ${qualifyingHeal ? 'met' : 'not met'}`);
      result.title = qualifyingHeal
        ? `${qualifyingHeal.ability} landed during Plenary between LJ1 and 1:10 · ${formatPreciseFightDuration(qualifyingHeal.elapsedMs)}`
        : 'No Rapture, Medica, or Medica III landed during Plenary between LJ1 and 1:10';
      identity.append(result, pullNumber, createBestPullBadge(fight));
      row.dataset.practicePull = String(fight.id);

      const trackWrap = document.createElement('div');
      trackWrap.className = 'lj1-rapture-track-wrap';
      const track = document.createElement('div');
      track.className = 'player-actions-track lj1-rapture-track';
      const reference = document.createElement('span');
      reference.className = 'lj1-rapture-reference';
      reference.style.left = `${((LJ1_RAPTURE_REFERENCE_MS - LJ1_RAPTURE_START_MS)
        / (LJ1_RAPTURE_END_MS - LJ1_RAPTURE_START_MS)) * 100}%`;
      reference.title = 'LJ1 reference · 1:10.0';
      const referenceLabel = document.createElement('span');
      referenceLabel.textContent = '1:10';
      reference.append(referenceLabel);
      track.append(reference);

      const stackCounts = new Map();
      for (const action of casts) {
        const ability = String(action.ability).trim().toLocaleLowerCase();
        const position = ((action.elapsedMs - LJ1_RAPTURE_START_MS)
          / (LJ1_RAPTURE_END_MS - LJ1_RAPTURE_START_MS)) * 100;
        if (ability === 'plenary indulgence') {
          const coverageEndMs = Math.min(
            LJ1_RAPTURE_END_MS,
            action.elapsedMs + LJ1_RAPTURE_PLENARY_DURATION_MS,
          );
          const coverage = document.createElement('span');
          coverage.className = 'lj1-rapture-plenary-range';
          coverage.style.left = `${position}%`;
          coverage.style.width = `${((coverageEndMs - action.elapsedMs)
            / (LJ1_RAPTURE_END_MS - LJ1_RAPTURE_START_MS)) * 100}%`;
          coverage.title = `Plenary Indulgence · ${formatPreciseFightDuration(action.elapsedMs)}–${formatPreciseFightDuration(coverageEndMs)}`;
          track.append(coverage);
        }
        const bucket = Math.round(action.elapsedMs / 250);
        const stackIndex = stackCounts.get(bucket) ?? 0;
        stackCounts.set(bucket, stackIndex + 1);
        const marker = document.createElement('span');
        marker.className = 'player-actions-marker';
        marker.classList.add(getPlayerActionMarkerCategory(action));
        marker.style.left = `${position}%`;
        marker.style.setProperty('--action-offset', `${stackIndex * -5}px`);
        marker.style.zIndex = String(4 + stackIndex);
        marker.append(createPlayerActionIcon(action, action.elapsedMs));
        track.append(marker);
      }

      for (const [label, elapsedMs] of [['0:50', LJ1_RAPTURE_START_MS], ['1:15', LJ1_RAPTURE_END_MS]]) {
        const endpoint = document.createElement('span');
        endpoint.className = `lj1-rapture-endpoint ${elapsedMs === LJ1_RAPTURE_START_MS ? 'start' : 'end'}`;
        endpoint.textContent = label;
        track.append(endpoint);
      }
      appendLj1RaptureHoverTime(track);
      trackWrap.append(track);
      row.append(identity, trackWrap);
      rows.append(row);
      visiblePulls += 1;
    }

    if (visiblePulls === 0) {
      const empty = document.createElement('p');
      empty.className = 'special-views-empty';
      empty.textContent = 'No pulls reached 1:15 without the selected WHM dying from 0:50–1:15.';
      rows.append(empty);
    }
    scroller.append(rows);
    return scroller;
  }

  function appendLj1RaptureHoverTime(track) {
    const line = document.createElement('span');
    line.className = 'player-actions-hover-line';
    const label = document.createElement('span');
    label.className = 'player-actions-hover-time';
    track.addEventListener('mousemove', (event) => {
      const rectangle = track.getBoundingClientRect();
      const ratio = Math.max(0, Math.min(1, (event.clientX - rectangle.left) / rectangle.width));
      const timestamp = LJ1_RAPTURE_START_MS
        + ratio * (LJ1_RAPTURE_END_MS - LJ1_RAPTURE_START_MS);
      line.style.left = `${ratio * 100}%`;
      label.style.left = `${ratio * 100}%`;
      label.textContent = formatPreciseFightDuration(timestamp);
      track.classList.add('show-hover-time');
    });
    track.addEventListener('mouseleave', () => track.classList.remove('show-hover-time'));
    track.append(line, label);
  }

  function createUptimeByPhaseTable(report, fights, playerName, gcd, metric) {
    const table = document.createElement('table');
    table.className = 'special-views-table';
    const head = document.createElement('thead');
    const headingRow = document.createElement('tr');
    for (const label of ['Pull', 'P1', 'P2', 'P3', 'P4', 'P5', 'Total']) {
      const cell = document.createElement('th');
      cell.scope = 'col';
      cell.textContent = label;
      headingRow.append(cell);
    }
    head.append(headingRow);
    const body = document.createElement('tbody');
    for (const fight of fights) {
      const state = getFightDetails().get(`${report.code}:${fight.id}`);
      const durationMs = getFightDuration(fight);
      const phaseStarts = resolveEncounterPhaseStarts(
        DANCING_MAD_ENCOUNTER_NAME,
        fight,
        state?.phaseReferenceEvents ?? [],
      );
      const starts = [...phaseStarts.entries()]
        .filter(([, startMs]) => Number.isFinite(startMs) && startMs < durationMs)
        .sort((first, second) => first[1] - second[1]);
      const row = document.createElement('tr');
      const pull = document.createElement('th');
      pull.scope = 'row';
      pull.textContent = `Pull ${fight.id}`;
      row.append(pull);
      for (let phase = 1; phase <= 5; phase += 1) {
        const phaseEntryIndex = starts.findIndex(([candidate]) => Number(candidate) === phase);
        const cell = document.createElement('td');
        if (phaseEntryIndex < 0) {
          cell.textContent = '—';
        } else {
          const startMs = starts[phaseEntryIndex][1];
          const endMs = starts[phaseEntryIndex + 1]?.[1] ?? durationMs;
          const metrics = calculatePlayerActionUptimeMetrics(
            fight,
            state,
            playerName,
            gcd,
            startMs,
            endMs,
          );
          const percent = metric === 'dot' ? metrics.dotPercent : metrics.gcdPercent;
          cell.textContent = Number.isFinite(percent)
            ? `${percent.toFixed(1)}%`
            : '—';
        }
        row.append(cell);
      }
      const totalCell = document.createElement('td');
      totalCell.className = 'special-views-total';
      const totalMetrics = calculatePlayerActionUptimeMetrics(
        fight,
        state,
        playerName,
        gcd,
        0,
        durationMs,
      );
      const totalPercent = metric === 'dot'
        ? totalMetrics.dotPercent
        : totalMetrics.gcdPercent;
      totalCell.textContent = Number.isFinite(totalPercent)
        ? `${totalPercent.toFixed(1)}%`
        : '—';
      row.append(totalCell);
      body.append(row);
    }
    table.append(head, body);
    const scroller = document.createElement('div');
    scroller.className = 'special-views-table-scroll';
    scroller.append(table);
    return scroller;
  }

  function createDeathRaiseTracker(report, fights, playerName, playerJob) {
    const table = document.createElement('table');
    table.className = 'special-views-table special-views-death-table';
    const head = document.createElement('thead');
    const headingRow = document.createElement('tr');
    for (const label of ['Pull', 'Death', 'Mechanic']) {
      const cell = document.createElement('th');
      cell.scope = 'col';
      cell.textContent = label;
      headingRow.append(cell);
    }
    head.append(headingRow);
    const body = document.createElement('tbody');
    let raisedDeathCount = 0;
    for (const fight of fights) {
      const state = getFightDetails().get(`${report.code}:${fight.id}`);
      const sameNamePlayers = (state?.partyMembers ?? [])
        .filter((member) => member.name === playerName);
      const player = sameNamePlayers.find((member) => member.job === playerJob)
        ?? sameNamePlayers.find((member) => member.role)
        ?? sameNamePlayers[0];
      if (!player) continue;
      const phaseStarts = resolveEncounterPhaseStarts(
        DANCING_MAD_ENCOUNTER_NAME,
        fight,
        state?.phaseReferenceEvents ?? [],
      );
      const lifeEvents = (state?.lifeEvents ?? [])
        .filter((event) => Number(event.playerId) === Number(player.id))
        .sort((first, second) => Number(first.timestamp) - Number(second.timestamp));
      for (let index = 0; index < lifeEvents.length; index += 1) {
        const death = lifeEvents[index];
        if (death.type !== 'death') continue;
        const candidates = lifeEvents.slice(index + 1);
        const nextDeathIndex = candidates.findIndex((event) => event.type === 'death');
        const beforeNextDeath = nextDeathIndex >= 0 ? candidates.slice(0, nextDeathIndex) : candidates;
        const raise = beforeNextDeath.find((event) => event.type === 'resurrect');
        if (!raise) continue;
        const deathMs = Number(death.timestamp) - Number(fight.startTime);
        const mechanic = getDancingMadMechanics().reduce((latest, candidate) => {
          const candidateMs = getEncounterRelativeTimestamp(candidate, phaseStarts);
          if (!Number.isFinite(candidateMs) || candidateMs > deathMs) return latest;
          if (!latest) return candidate;
          return candidateMs > getEncounterRelativeTimestamp(latest, phaseStarts) ? candidate : latest;
        }, null);
        const row = document.createElement('tr');
        const values = [
          `Pull ${fight.id}`,
          formatPreciseFightDuration(deathMs),
          mechanic?.mechanic ?? '—',
        ];
        values.forEach((value, valueIndex) => {
          const cell = document.createElement(valueIndex === 0 ? 'th' : 'td');
          if (valueIndex === 0) cell.scope = 'row';
          cell.textContent = value;
          row.append(cell);
        });
        body.append(row);
        raisedDeathCount += 1;
        index = lifeEvents.indexOf(raise);
      }
    }
    if (raisedDeathCount === 0) {
      const row = document.createElement('tr');
      const cell = document.createElement('td');
      cell.colSpan = 3;
      cell.className = 'special-views-empty';
      cell.textContent = 'No deaths followed by an accepted raise.';
      row.append(cell);
      body.append(row);
    }
    table.append(head, body);
    const scroller = document.createElement('div');
    scroller.className = 'special-views-table-scroll';
    scroller.append(table);
    return scroller;
  }

  function createBossDotTimeline(
    report,
    fights,
    playerName,
    job,
    bossName,
    pixelsPerSecond,
    phaseAnchor,
  ) {
    const families = PLAYER_ACTION_DOT_STATUS_FAMILIES_BY_JOB.get(job) ?? [];
    const scroller = document.createElement('div');
    scroller.className = 'special-views-lucid-scroll special-views-dot-scroll';
    const rows = document.createElement('div');
    rows.className = 'special-views-dot-rows';
    const legend = document.createElement('div');
    legend.className = 'special-views-dot-legend';
    for (const [label, className] of [
      ['DoT uptime', 'uptime'], ['DoT downtime', 'downtime'],
      ['Untargetable', 'untargetable'], ['Invulnerable', 'invulnerable'],
      ['DoT up during invulnerability', 'invulnerable-uptime'],
      ['DoT cast', 'cast'],
    ]) {
      const item = document.createElement('span');
      item.className = className;
      item.textContent = label;
      legend.append(item);
    }
    rows.append(legend);
    for (const fight of fights) {
      const state = getFightDetails().get(`${report.code}:${fight.id}`);
      const anchorMs = getPlayerActionsPhaseAnchorMs(fight, state, phaseAnchor);
      const fullDurationMs = getFightDuration(fight);
      if (!Number.isFinite(anchorMs) || fullDurationMs <= anchorMs) continue;
      const durationMs = fullDurationMs - anchorMs;
      const phaseStarts = resolveEncounterPhaseStarts(
        DANCING_MAD_ENCOUNTER_NAME,
        fight,
        state?.phaseReferenceEvents ?? [],
      );
      const shiftAndClipWindows = (windows) => mergeIntervals(windows.map(([start, end]) => [
        Math.max(0, start - anchorMs),
        Math.min(durationMs, end - anchorMs),
      ]));
      const bossIds = new Set((state?.enemyActors ?? [])
        .filter((actor) => actor.name === bossName)
        .map((actor) => Number(actor.id)));
      for (const event of state?.playerDebuffEvents ?? []) {
        if (event.target === bossName) bossIds.add(Number(event.targetId));
      }
      const targetableWindows = mergeIntervals([...bossIds].flatMap((actorId) => (
        buildActorTargetableWindows(
          state?.targetabilityEvents, actorId, Number(fight.startTime), Number(fight.endTime),
        ).map(([start, end]) => [start - Number(fight.startTime), end - Number(fight.startTime)])
      )));
      const effectiveTargetableWindows = targetableWindows.length > 0
        ? targetableWindows
        : [[0, fullDurationMs]];
      const untargetableWindows = shiftAndClipWindows([
        ...invertIntervals(effectiveTargetableWindows, 0, fullDurationMs),
        ...resolveEncounterBossUntargetableWindows(
          DANCING_MAD_ENCOUNTER_NAME,
          bossName,
          phaseStarts,
          fullDurationMs,
        ),
      ]);
      const invulnerabilityStatus = getBossInvulnerabilityStatus(bossName);
      const invulnerabilityWindows = shiftAndClipWindows(buildStatusWindows(
        (state?.enemyInvulnerabilityEvents ?? []).filter((event) => (
          event.target === playerName
          && String(event.ability).toLocaleLowerCase() === invulnerabilityStatus
        )),
        Number(fight.startTime),
        fullDurationMs,
      ));
      const row = document.createElement('section');
      row.className = 'special-views-dot-row';
      const identity = document.createElement('div');
      identity.className = 'special-views-lucid-pull';
      const pullNumber = document.createElement('strong');
      pullNumber.textContent = `Pull ${fight.id}`;
      identity.append(pullNumber, createBestPullBadge(fight));
      const lanes = document.createElement('div');
      lanes.className = 'special-views-dot-lanes';
      lanes.style.width = `${(durationMs / 1000) * pixelsPerSecond}px`;
      for (const family of families) {
        const lane = document.createElement('div');
        lane.className = 'special-views-dot-track';
        const familyNames = new Set(family.map((name) => name.toLocaleLowerCase()));
        const dotWindows = buildDotWindows(
          state?.playerDebuffEvents,
          playerName,
          familyNames,
          bossIds,
          bossName,
          Number(fight.startTime),
          fullDurationMs,
        ).map((interval) => ({
          ...interval,
          start: Math.max(0, interval.start - anchorMs),
          end: Math.min(durationMs, interval.end - anchorMs),
        })).filter((interval) => interval.end > interval.start);
        appendTimelineRange(lane, 0, durationMs, durationMs, 'downtime', 'DoT downtime');
        for (const interval of dotWindows) {
          appendTimelineRange(
            lane, interval.start, interval.end, durationMs, 'uptime',
            `${interval.ability} · ${formatPreciseFightDuration(interval.start)}–${formatPreciseFightDuration(interval.end)}`,
          );
        }
        for (const [start, end] of invulnerabilityWindows) {
          appendTimelineRange(lane, start, end, durationMs, 'invulnerable', 'Boss invulnerable');
          for (const dot of dotWindows) {
            const overlapStart = Math.max(start, dot.start);
            const overlapEnd = Math.min(end, dot.end);
            if (overlapEnd > overlapStart) {
              appendTimelineRange(
                lane, overlapStart, overlapEnd, durationMs, 'invulnerable-uptime',
                `${dot.ability} active while boss is invulnerable`,
              );
            }
          }
        }
        for (const [start, end] of untargetableWindows) {
          appendTimelineRange(lane, start, end, durationMs, 'untargetable', 'Boss untargetable');
        }
        appendBossDotCastTicks(
          lane,
          state?.playerDebuffEvents,
          playerName,
          familyNames,
          bossIds,
          bossName,
          Number(fight.startTime),
          anchorMs,
          durationMs,
        );
        const label = document.createElement('span');
        label.className = 'special-views-dot-lane-label';
        label.textContent = family.join(' / ');
        lane.append(label);
        appendLucidDreamingHoverTime(lane, durationMs);
        lanes.append(lane);
      }
      appendSpecialTimelineMechanicTicks(lanes, fight, state, durationMs, anchorMs);
      row.append(identity, lanes);
      rows.append(row);
    }
    scroller.append(rows);
    return scroller;
  }

  function appendBossDotCastTicks(
    lane,
    events,
    playerName,
    familyNames,
    bossIds,
    bossName,
    fightStart,
    anchorMs,
    durationMs,
  ) {
    for (const event of events ?? []) {
      if (event.source !== playerName
        || !familyNames.has(String(event.ability).toLocaleLowerCase())
        || (!bossIds.has(Number(event.targetId)) && event.target !== bossName)
        || !['applydebuff', 'refreshdebuff'].includes(event.eventType)) continue;
      const elapsedMs = Number(event.timestamp) - fightStart - anchorMs;
      if (!Number.isFinite(elapsedMs) || elapsedMs < 0 || elapsedMs > durationMs) continue;
      const tick = document.createElement('span');
      tick.className = 'special-views-dot-cast-tick';
      tick.style.left = `${(elapsedMs / durationMs) * 100}%`;
      tick.title = `${event.ability} on ${bossName} · ${formatPreciseFightDuration(elapsedMs)}`;
      lane.append(tick);
    }
  }

  function getBossInvulnerabilityStatus(bossName) {
    const normalizedBoss = String(bossName ?? '').trim().toLocaleLowerCase();
    if (normalizedBoss === 'chaos') return 'fated hero';
    if (normalizedBoss === 'exdeath') return 'epic hero';
    return '';
  }

  function buildDotWindows(events, playerName, familyNames, bossIds, bossName, fightStart, durationMs) {
    const relevant = (events ?? []).filter((event) => event.source === playerName
      && familyNames.has(String(event.ability).toLocaleLowerCase())
      && (bossIds.has(Number(event.targetId)) || event.target === bossName))
      .sort((first, second) => Number(first.timestamp) - Number(second.timestamp));
    const windows = [];
    let open = null;
    for (const event of relevant) {
      const timestamp = Math.max(0, Math.min(durationMs, Number(event.timestamp) - fightStart));
      if (event.eventType === 'removedebuff') {
        if (open && timestamp > open.start) windows.push({ ...open, end: timestamp });
        open = null;
      } else if (!open) {
        open = { start: timestamp, ability: event.ability };
      } else {
        open.ability = event.ability;
      }
    }
    if (open && durationMs > open.start) windows.push({ ...open, end: durationMs });
    return windows;
  }

  function buildStatusWindows(events, fightStart, durationMs) {
    const windows = [];
    let start = null;
    for (const event of [...events].sort((a, b) => Number(a.timestamp) - Number(b.timestamp))) {
      const timestamp = Math.max(0, Math.min(durationMs, Number(event.timestamp) - fightStart));
      if (event.eventType === 'removebuff' || event.eventType === 'removedebuff') {
        if (Number.isFinite(start) && timestamp > start) windows.push([start, timestamp]);
        start = null;
      } else if (!Number.isFinite(start)) {
        start = timestamp;
      }
    }
    if (Number.isFinite(start) && durationMs > start) windows.push([start, durationMs]);
    return windows;
  }

  function invertIntervals(intervals, rangeStart, rangeEnd) {
    const inverted = [];
    let cursor = rangeStart;
    for (const [start, end] of mergeIntervals(intervals)) {
      if (start > cursor) inverted.push([cursor, Math.min(start, rangeEnd)]);
      cursor = Math.max(cursor, end);
    }
    if (cursor < rangeEnd) inverted.push([cursor, rangeEnd]);
    return inverted.filter(([start, end]) => end > start);
  }

  function mergeIntervals(intervals) {
    const merged = [];
    for (const [start, end] of intervals
      .filter(([start, end]) => Number.isFinite(start) && Number.isFinite(end) && end > start)
      .sort((first, second) => first[0] - second[0])) {
      const previous = merged.at(-1);
      if (previous && start <= previous[1]) previous[1] = Math.max(previous[1], end);
      else merged.push([start, end]);
    }
    return merged;
  }

  function appendTimelineRange(track, start, end, durationMs, className, title) {
    if (!(end > start) || !(durationMs > 0)) return;
    const range = document.createElement('span');
    range.className = `special-views-dot-range ${className}`;
    range.style.left = `${(start / durationMs) * 100}%`;
    range.style.width = `${((end - start) / durationMs) * 100}%`;
    range.title = title;
    track.append(range);
  }

  function createMitigationSpecialTimeline(
    report,
    fights,
    playerName,
    abilityName,
    tankAssignment,
    pixelsPerSecond,
    phaseAnchor = 'fight',
  ) {
    const scroller = document.createElement('div');
    scroller.className = 'special-views-lucid-scroll special-views-mitigation-scroll';
    const rows = document.createElement('div');
    rows.className = 'special-views-lucid-rows';
    const selectedMitigations = getDancingMadMitigations().filter((mitigation) => (
      mitigation.ability === abilityName
    ));
    const abilityIds = new Set(selectedMitigations.map((mitigation) => Number(mitigation.abilityId)));
    const effectMs = MITIGATION_EFFECT_SECONDS.get(abilityName) * 1000;
    const cooldownMs = getMitigationCooldowns().get(abilityName) * 1000;

    for (const fight of fights) {
      const state = getFightDetails().get(`${report.code}:${fight.id}`);
      const anchorMs = getPlayerActionsPhaseAnchorMs(fight, state, phaseAnchor);
      const durationMs = getFightDuration(fight) - anchorMs;
      if (!Number.isFinite(anchorMs) || durationMs <= 0) continue;
      const player = (state?.partyMembers ?? []).find((member) => member.name === playerName);
      const partySlots = mapPartyMembersToPlanSlots(state?.partyMembers ?? [], state?.tankSlots);
      const assignedSlots = tankAssignment
        ? new Set([tankAssignment])
        : new Set(PARTY_SLOT_ORDER.filter((slot) => partySlots.get(slot)?.name === playerName));
      const phaseStarts = resolveEncounterPhaseStarts(
        DANCING_MAD_ENCOUNTER_NAME,
        fight,
        state?.phaseReferenceEvents ?? [],
      );
      const windows = selectedMitigations
        .filter((mitigation) => assignedSlots.has(mitigation.assignedTo))
        .filter((mitigation) => {
          const jobs = getMitigationJobs(mitigation);
          return jobs.length === 0 || jobs.includes(player?.job);
        })
        .map((mitigation) => {
          const phaseStartMs = phaseStarts.get(Number(mitigation.phase));
          if (!Number.isFinite(phaseStartMs)) return null;
          return {
            mitigation,
            startMs: phaseStartMs + Number(mitigation.startElapsedSeconds) * 1000 - anchorMs,
            endMs: phaseStartMs + Number(mitigation.endElapsedSeconds) * 1000 - anchorMs,
          };
        })
        .filter((window) => window && window.endMs >= 0 && window.startMs <= durationMs);

      const row = document.createElement('section');
      row.className = 'special-views-lucid-row special-views-mitigation-row';
      const identity = document.createElement('div');
      identity.className = 'special-views-lucid-pull';
      const pullNumber = document.createElement('strong');
      pullNumber.textContent = `Pull ${fight.id}`;
      identity.append(pullNumber, createBestPullBadge(fight));
      const track = document.createElement('div');
      track.className = 'special-views-lucid-track special-views-mitigation-track';
      track.style.width = `${(durationMs / 1000) * pixelsPerSecond}px`;

      for (const window of windows) {
        const clippedStart = Math.max(0, window.startMs);
        const clippedEnd = Math.min(durationMs, window.endMs);
        const range = document.createElement('span');
        range.className = 'special-views-mitigation-window';
        range.style.left = `${(clippedStart / durationMs) * 100}%`;
        range.style.width = `${((clippedEnd - clippedStart) / durationMs) * 100}%`;
        range.title = `${window.mitigation.nickname || window.mitigation.ability} window · ${formatPreciseFightDuration(window.startMs + anchorMs)}–${formatPreciseFightDuration(window.endMs + anchorMs)}`;
        track.append(range);
        for (const [timestamp, kind, label] of [
          [window.startMs, 'start', 'Window begins'],
          [window.endMs, 'end', 'Window ends'],
        ]) {
          if (timestamp < 0 || timestamp > durationMs) continue;
          const tick = document.createElement('span');
          tick.className = `special-views-mitigation-window-tick ${kind}`;
          tick.style.left = `${(timestamp / durationMs) * 100}%`;
          tick.title = `${label} · ${formatPreciseFightDuration(timestamp + anchorMs)}`;
          tick.setAttribute('aria-label', tick.title);
          track.append(tick);
        }
      }

      appendSpecialTimelineMechanicTicks(track, fight, state, durationMs, anchorMs);
      for (const cast of state?.mitigationCasts ?? []) {
        if (cast.source !== playerName || !abilityIds.has(Number(cast.abilityId))) continue;
        const elapsedMs = Number(cast.timestamp) - Number(fight.startTime);
        const usageMs = elapsedMs - anchorMs;
        if (!Number.isFinite(usageMs) || usageMs > durationMs) continue;

        for (const [kind, startMs, endMs] of [
          ['effect', usageMs, usageMs + effectMs],
          ['cooldown', usageMs + effectMs, usageMs + cooldownMs],
        ]) {
          const start = Math.max(0, startMs);
          const end = Math.min(durationMs, endMs);
          if (!(end > start)) continue;
          const range = document.createElement('span');
          range.className = `special-views-mitigation-span ${kind}`;
          range.style.left = `${(start / durationMs) * 100}%`;
          range.style.width = `${((end - start) / durationMs) * 100}%`;
          range.title = `${abilityName} ${kind} · ${formatPreciseFightDuration(startMs + anchorMs)}–${formatPreciseFightDuration(endMs + anchorMs)}`;
          track.append(range);
        }

        if (usageMs < 0) continue;
        const tick = document.createElement('span');
        tick.className = 'special-views-mitigation-cast';
        tick.style.left = `${(usageMs / durationMs) * 100}%`;
        tick.title = `${abilityName} · ${formatPreciseFightDuration(elapsedMs)}`;
        tick.setAttribute('aria-label', tick.title);
        track.append(tick);
      }

      const endLabel = document.createElement('span');
      endLabel.className = 'special-views-lucid-end';
      endLabel.textContent = formatFightDuration(durationMs);
      track.append(endLabel);
      appendLucidDreamingHoverTime(track, durationMs);
      row.append(identity, track);
      rows.append(row);
    }
    scroller.append(rows);
    return scroller;
  }

  function createSpecialActionTimeline(
    report,
    fights,
    playerName,
    pixelsPerSecond,
    minimumDurationMs,
    onMinimumDurationChange,
    mode,
    afflatusDisplayMode = 'lilies',
    phaseAnchor = 'fight',
    gcdDurationMs = PLAYER_ACTION_BASE_GCD_MS,
  ) {
    const scroller = document.createElement('div');
    scroller.className = 'special-views-lucid-scroll';
    const rows = document.createElement('div');
    rows.className = 'special-views-lucid-rows';
    const anchoredFights = fights.map((fight) => {
      const state = getFightDetails().get(`${report.code}:${fight.id}`);
      const anchorMs = getPlayerActionsPhaseAnchorMs(fight, state, phaseAnchor);
      return {
        fight,
        state,
        anchorMs,
        durationMs: Number.isFinite(anchorMs) ? getFightDuration(fight) - anchorMs : Number.NaN,
      };
    }).filter(({ durationMs }) => durationMs > 0);
    const maximumDurationMs = Math.max(0, ...anchoredFights.map(({ durationMs }) => durationMs));
    const maximumTrackWidth = (maximumDurationMs / 1000) * pixelsPerSecond;
    const thresholdRow = document.createElement('label');
    thresholdRow.className = 'special-views-lucid-threshold';
    const thresholdText = document.createElement('span');
    thresholdText.textContent = 'Hide pulls ending before';
    const thresholdControl = document.createElement('span');
    thresholdControl.className = 'special-views-lucid-threshold-control';
    thresholdControl.style.width = `${maximumTrackWidth}px`;
    const thresholdInput = document.createElement('input');
    thresholdInput.type = 'range';
    thresholdInput.min = '0';
    thresholdInput.max = String(maximumDurationMs);
    thresholdInput.step = '1000';
    thresholdInput.value = String(Math.min(minimumDurationMs, maximumDurationMs));
    thresholdInput.setAttribute('aria-label', 'Hide pulls ending before this time');
    const thresholdValue = document.createElement('output');
    thresholdValue.textContent = formatFightDuration(Number(thresholdInput.value));
    thresholdValue.style.left = maximumDurationMs > 0
      ? `${(Number(thresholdInput.value) / maximumDurationMs) * 100}%`
      : '0%';
    thresholdControl.append(thresholdInput, thresholdValue);
    thresholdRow.append(thresholdText, thresholdControl);
    rows.append(thresholdRow);
    const afflatusAttempts = [];
    for (const { fight, state, anchorMs, durationMs } of anchoredFights) {
      const allCasts = (state?.actionCasts ?? [])
        .filter((action) => {
          if (action.source !== playerName || action.eventType === 'begincast') return false;
          const ability = String(action.ability).toLocaleLowerCase();
          return mode === 'afflatus'
            ? WHM_AFFLATUS_ACTIONS.has(ability)
            : ability === 'lucid dreaming';
        })
        .map((action) => ({
          ability: String(action.ability).toLocaleLowerCase(),
          timestamp: Number(action.timestamp) - Number(fight.startTime),
        }))
        .filter((cast) => cast.timestamp >= 0 && cast.timestamp <= getFightDuration(fight))
        .sort((first, second) => first.timestamp - second.timestamp);
      const casts = allCasts
        .filter((cast) => cast.timestamp >= anchorMs)
        .map((cast) => ({ ...cast, timestamp: cast.timestamp - anchorMs }));
      if (mode === 'afflatus') {
        afflatusAttempts.push({ fight, state, durationMs, casts, allCasts, anchorMs });
      }
      const row = document.createElement('section');
      row.className = 'special-views-lucid-row';
      row.dataset.durationMs = String(durationMs);
      row.hidden = durationMs < Number(thresholdInput.value);
      const identity = document.createElement('div');
      identity.className = 'special-views-lucid-pull';
      const pullNumber = document.createElement('strong');
      pullNumber.textContent = `Pull ${fight.id}`;
      identity.append(pullNumber, createBestPullBadge(fight));
      const track = document.createElement('div');
      track.className = 'special-views-lucid-track';
      track.style.width = `${(durationMs / 1000) * pixelsPerSecond}px`;
      if (mode === 'afflatus') {
        appendAfflatusStateRanges(
          track,
          allCasts,
          getFightDuration(fight),
          afflatusDisplayMode,
          anchorMs,
        );
      }
      appendSpecialTimelineMechanicTicks(track, fight, state, durationMs, anchorMs);
      let coveredUntil = null;
      for (const cast of casts) {
        const castMs = cast.timestamp;
        if (mode === 'lucid') {
          if (Number.isFinite(coveredUntil) && castMs > coveredUntil) {
            appendLucidDreamingRange(track, coveredUntil, castMs, durationMs, 'gap');
          }
          const coverageEnd = Math.min(durationMs, castMs + 60_000);
          appendLucidDreamingRange(track, castMs, coverageEnd, durationMs, 'coverage');
          coveredUntil = Math.max(coveredUntil ?? 0, coverageEnd);
        }
        const tick = document.createElement('span');
        const afflatusName = WHM_AFFLATUS_ACTIONS.get(cast.ability);
        tick.className = mode === 'afflatus'
          ? `special-views-lucid-tick afflatus ${afflatusName?.toLocaleLowerCase() ?? ''}`
          : 'special-views-lucid-tick';
        tick.style.left = `${(castMs / durationMs) * 100}%`;
        tick.title = `${mode === 'afflatus' ? `Afflatus ${afflatusName}` : 'Lucid Dreaming'} · ${formatPreciseFightDuration(castMs)}`;
        tick.setAttribute('aria-label', tick.title);
        if (mode === 'afflatus') tick.textContent = afflatusName?.[0] ?? '';
        track.append(tick);
      }
      const endLabel = document.createElement('span');
      endLabel.className = 'special-views-lucid-end';
      endLabel.textContent = formatFightDuration(durationMs);
      track.append(endLabel);
      appendLucidDreamingHoverTime(track, durationMs);
      row.append(identity, track);
      rows.append(row);
    }
    let afflatusSummary = null;
    if (mode === 'afflatus') {
      afflatusSummary = createAfflatusSummaryGraphs(
        afflatusAttempts,
        maximumDurationMs,
        maximumTrackWidth,
        Number(thresholdInput.value),
        gcdDurationMs,
      );
      thresholdRow.after(afflatusSummary.element);
    }
    thresholdInput.addEventListener('input', () => {
      const thresholdMs = Number(thresholdInput.value);
      thresholdValue.textContent = formatFightDuration(thresholdMs);
      thresholdValue.style.left = maximumDurationMs > 0
        ? `${(thresholdMs / maximumDurationMs) * 100}%`
        : '0%';
      for (const row of rows.querySelectorAll('.special-views-lucid-row')) {
        row.hidden = Number(row.dataset.durationMs) < thresholdMs;
      }
      afflatusSummary?.render(thresholdMs);
      onMinimumDurationChange(thresholdMs);
    });
    scroller.append(rows);
    return scroller;
  }

  function createAfflatusSummaryGraphs(
    attempts,
    maximumDurationMs,
    maximumTrackWidth,
    initialThresholdMs,
    gcdDurationMs,
  ) {
    const element = document.createElement('div');
    element.className = 'special-views-afflatus-summaries';
    const density = createAfflatusSummaryRow(
      'Lily use density',
      'density',
      maximumTrackWidth,
    );
    const sketch = createAfflatusSummaryRow(
      'Lily gauge by pull',
      'sketch',
      maximumTrackWidth,
    );
    element.append(density.row, sketch.row);
    const render = (thresholdMs = initialThresholdMs) => {
      const visibleAttempts = attempts.filter(({ durationMs }) => durationMs >= thresholdMs);
      renderAfflatusUseDensity(
        density.graph,
        visibleAttempts,
        maximumDurationMs,
        gcdDurationMs,
      );
      renderAfflatusGaugeSketch(
        sketch.graph,
        visibleAttempts,
        maximumDurationMs,
        maximumTrackWidth,
      );
    };
    render(initialThresholdMs);
    return { element, render };
  }

  function createAfflatusSummaryRow(labelText, kind, width) {
    const row = document.createElement('section');
    row.className = 'special-views-afflatus-summary-row';
    const label = document.createElement('strong');
    label.textContent = labelText;
    const graph = document.createElement('div');
    graph.className = `special-views-afflatus-summary-graph ${kind}`;
    graph.style.width = `${width}px`;
    row.append(label, graph);
    return { row, graph };
  }

  function createAfflatusSummarySvg(label) {
    const svgNamespace = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(svgNamespace, 'svg');
    svg.setAttribute('viewBox', '0 0 1000 120');
    svg.setAttribute('preserveAspectRatio', 'none');
    svg.setAttribute('role', 'img');
    svg.setAttribute('aria-label', label);
    return svg;
  }

  function renderAfflatusUseDensity(
    graph,
    attempts,
    maximumDurationMs,
    gcdDurationMs,
  ) {
    const svgNamespace = 'http://www.w3.org/2000/svg';
    const svg = createAfflatusSummarySvg('Density of lily spends across the shown pulls');
    if (!(maximumDurationMs > 0)) {
      graph.replaceChildren(svg);
      return;
    }
    const spends = attempts.flatMap(({ casts }) => casts
      .filter((cast) => ['Solace', 'Rapture'].includes(WHM_AFFLATUS_ACTIONS.get(cast.ability)))
      .map((cast) => cast.timestamp))
      .map((timestamp) => ({
        timestamp,
        weight: 1 / Math.max(
          1,
          attempts.filter(({ durationMs }) => durationMs >= timestamp).length,
        ),
      }));
    const sampleCount = 501;
    const flatRadiusMs = Math.max(1, gcdDurationMs);
    const taperRadiusMs = flatRadiusMs * 0.5;
    const densities = Array.from({ length: sampleCount }, (_, index) => {
      const timestamp = (index / (sampleCount - 1)) * maximumDurationMs;
      return spends.reduce((total, spend) => {
        const distance = Math.abs(timestamp - spend.timestamp);
        if (distance <= flatRadiusMs) return total + spend.weight;
        if (distance >= flatRadiusMs + taperRadiusMs) return total;
        const taper = 1 - (distance - flatRadiusMs) / taperRadiusMs;
        return total + taper * spend.weight;
      }, 0);
    });
    const points = densities.map((value, index) => [
      (index / (sampleCount - 1)) * 1000,
      112 - (Math.min(3, value) / 3) * 104,
    ]);
    for (const value of [1, 2, 3]) {
      const y = 112 - (value / 3) * 104;
      const line = document.createElementNS(svgNamespace, 'line');
      line.classList.add('special-views-afflatus-density-guide');
      line.setAttribute('x1', '0');
      line.setAttribute('x2', '1000');
      line.setAttribute('y1', String(y));
      line.setAttribute('y2', String(y));
      svg.append(line);
    }
    const area = document.createElementNS(svgNamespace, 'path');
    area.classList.add('special-views-afflatus-density-area');
    area.setAttribute(
      'd',
      `M 0 112 ${points.map(([x, y]) => `L ${x.toFixed(2)} ${y.toFixed(2)}`).join(' ')} L 1000 112 Z`,
    );
    svg.append(area);
    appendPlannedLilyUsageTicks(svg, attempts, maximumDurationMs);
    graph.replaceChildren(svg);
    appendAfflatusDensityScale(graph);
    appendLucidDreamingHoverTime(graph, maximumDurationMs);
  }

  function appendAfflatusDensityScale(graph) {
    for (const value of [1, 2, 3]) {
      const label = document.createElement('span');
      label.className = 'special-views-afflatus-density-y-label';
      label.textContent = String(value);
      label.style.top = `${((112 - (value / 3) * 104) / 120) * 100}%`;
      graph.append(label);
    }
  }

  function resolvePlannedLilyUsageTimestamps(attempts, maximumDurationMs) {
    if (!(maximumDurationMs > 0) || attempts.length === 0) return [];
    const timestamps = [];
    for (const usage of getDancingMadLilyUsages()) {
      const resolvedTimes = attempts.map(({ fight, state, anchorMs, durationMs }) => {
        const phaseStarts = resolveEncounterPhaseStarts(
          DANCING_MAD_ENCOUNTER_NAME,
          fight,
          state?.phaseReferenceEvents ?? [],
        );
        const phaseStartMs = phaseStarts.get(Number(usage.phase));
        const timestamp = phaseStartMs + Number(usage.elapsedSeconds) * 1000 - anchorMs;
        return Number.isFinite(timestamp) && timestamp >= 0 && timestamp <= durationMs
          ? timestamp
          : Number.NaN;
      }).filter(Number.isFinite);
      if (resolvedTimes.length === 0) continue;
      const timestamp = resolvedTimes.reduce((sum, value) => sum + value, 0) / resolvedTimes.length;
      if (timestamp >= 0 && timestamp <= maximumDurationMs) timestamps.push(timestamp);
    }
    return timestamps.sort((first, second) => first - second);
  }

  function appendPlannedLilyUsageTicks(svg, attempts, maximumDurationMs) {
    const svgNamespace = 'http://www.w3.org/2000/svg';
    for (const timestamp of resolvePlannedLilyUsageTimestamps(attempts, maximumDurationMs)) {
      const x = (timestamp / maximumDurationMs) * 1000;
      const line = document.createElementNS(svgNamespace, 'line');
      line.classList.add('special-views-afflatus-planned-use');
      line.setAttribute('x1', x);
      line.setAttribute('x2', x);
      line.setAttribute('y1', '8');
      line.setAttribute('y2', '112');
      const title = document.createElementNS(svgNamespace, 'title');
      title.textContent = `Recommended lily use · ${formatPreciseFightDuration(timestamp)}`;
      line.append(title);
      svg.append(line);
    }
  }

  function createPlannedAfflatusGaugeOverlay(attempts, maximumDurationMs) {
    const svgNamespace = 'http://www.w3.org/2000/svg';
    const overlay = createAfflatusSummarySvg('Recommended lily gauge trajectory');
    overlay.classList.add('special-views-afflatus-recommended-overlay');
    const spends = resolvePlannedLilyUsageTimestamps(attempts, maximumDurationMs);
    const points = createAfflatusGaugePointsFromSpendTimestamps(spends, maximumDurationMs)
      .map(([timestamp, lilies]) => [
        (timestamp / maximumDurationMs) * 1000,
        112 - (lilies / 3) * 104,
      ]);
    const path = document.createElementNS(svgNamespace, 'path');
    path.classList.add('special-views-afflatus-recommended-line');
    path.setAttribute(
      'd',
      points.map(([x, y], index) => `${index === 0 ? 'M' : 'L'} ${x.toFixed(2)} ${y.toFixed(2)}`).join(' '),
    );
    const title = document.createElementNS(svgNamespace, 'title');
    title.textContent = 'Recommended lily gauge from planned usages';
    path.append(title);
    overlay.append(path);
    return overlay;
  }

  function renderAfflatusGaugeSketch(
    graph,
    attempts,
    maximumDurationMs,
    renderedWidth,
  ) {
    const svgNamespace = 'http://www.w3.org/2000/svg';
    const svg = createAfflatusSummarySvg('Smooth lily gauge traces for each shown pull');
    const renderVersion = Number(graph.dataset.renderVersion ?? 0) + 1;
    graph.dataset.renderVersion = String(renderVersion);
    graph.classList.add('loading');
    if (!(maximumDurationMs > 0)) {
      graph.replaceChildren(svg);
      graph.classList.remove('loading');
      return;
    }
    const attemptsWithPoints = [];
    for (const { fight, durationMs, casts, allCasts, anchorMs = 0 } of attempts) {
      const path = document.createElementNS(svgNamespace, 'path');
      const gaugePoints = anchorMs > 0
        ? createAnchoredAfflatusGaugePoints(allCasts, anchorMs, durationMs)
        : createAfflatusGaugePoints(casts, durationMs);
      attemptsWithPoints.push({ durationMs, gaugePoints });
      const points = gaugePoints.map(([timestamp, lilies]) => [
        (timestamp / maximumDurationMs) * 1000,
        112 - (lilies / 3) * 104,
      ]);
      path.classList.add('special-views-afflatus-gauge-line');
      path.setAttribute(
        'd',
        points.map(([x, y], index) => `${index === 0 ? 'M' : 'L'} ${x.toFixed(2)} ${y.toFixed(2)}`).join(' '),
      );
      const title = document.createElementNS(svgNamespace, 'title');
      title.textContent = `Pull ${fight.id}`;
      path.append(title);
      svg.append(path);
    }
    const recommendedOverlay = createPlannedAfflatusGaugeOverlay(attempts, maximumDurationMs);
    graph.replaceChildren(svg, recommendedOverlay);
    appendLucidDreamingHoverTime(graph, maximumDurationMs);
    void renderAfflatusGaugeDensity(
      graph,
      svg,
      attemptsWithPoints,
      maximumDurationMs,
      renderVersion,
      renderedWidth,
    );
  }

  async function renderAfflatusGaugeDensity(
    graph,
    fallbackSvg,
    attempts,
    maximumDurationMs,
    renderVersion,
    renderedWidth,
  ) {
    await new Promise((resolve) => setTimeout(resolve, 0));
    if (Number(graph.dataset.renderVersion) !== renderVersion || !graph.isConnected) return;
    // Match the backing raster to the rendered timeline width so one canvas
    // pixel remains one CSS pixel at every zoom level. The original connector's
    // center pixel plus two pixels on either side therefore always displays as 5px.
    const width = Math.max(1, graph.clientWidth || Math.round(renderedWidth) || 1000);
    const height = 120;
    const density = new Float32Array(width * height);
    const connectorDensity = new Float32Array(width * height);
    const sigma = 4;
    const radius = Math.ceil(sigma * 3);
    const gaussian = Array.from({ length: radius * 2 + 1 }, (_, index) => {
      const distance = index - radius;
      return Math.exp(-(distance * distance) / (2 * sigma * sigma));
    });
    for (let startX = 0; startX < width; startX += 80) {
      if (Number(graph.dataset.renderVersion) !== renderVersion || !graph.isConnected) return;
      if (startX > 0 && startX % 320 === 0) {
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
      const endX = Math.min(width, startX + 80);
      for (const { durationMs, gaugePoints } of attempts) {
        for (let x = startX; x < endX; x += 1) {
          const timestamp = (x / (width - 1)) * maximumDurationMs;
          if (timestamp > durationMs) continue;
          const lilies = interpolateAfflatusGauge(gaugePoints, timestamp);
          const centerY = Math.round(112 - (lilies / 3) * 104);
          for (let offset = -radius; offset <= radius; offset += 1) {
            const y = centerY + offset;
            if (y < 0 || y >= height) continue;
            density[y * width + x] += gaussian[offset + radius];
          }
        }
      }
    }
    // A lily spend creates two gauge points at the same timestamp: the value
    // immediately before the spend and the value immediately after it. Sampling
    // one gauge value per x-coordinate cannot represent that instantaneous drop,
    // so explicitly add its vertical segment to the density raster.
    for (const { gaugePoints } of attempts) {
      for (let index = 1; index < gaugePoints.length; index += 1) {
        const previous = gaugePoints[index - 1];
        const next = gaugePoints[index];
        if (previous[0] !== next[0] || previous[1] === next[1]) continue;
        const centerX = Math.round((next[0] / maximumDurationMs) * (width - 1));
        const firstY = Math.round(112 - (previous[1] / 3) * 104);
        const lastY = Math.round(112 - (next[1] / 3) * 104);
        const minimumY = Math.min(firstY, lastY);
        const maximumY = Math.max(firstY, lastY);
        for (let x = Math.max(0, centerX - 2); x <= Math.min(width - 1, centerX + 2); x += 1) {
          for (let centerY = minimumY; centerY <= maximumY; centerY += 1) {
            for (let offset = -radius; offset <= radius; offset += 1) {
              const y = centerY + offset;
              if (y < 0 || y >= height) continue;
              connectorDensity[y * width + x] += gaussian[offset + radius];
            }
          }
        }
      }
    }
    if (Number(graph.dataset.renderVersion) !== renderVersion || !fallbackSvg.isConnected) return;
    const canvas = document.createElement('canvas');
    canvas.className = 'special-views-afflatus-gauge-density';
    canvas.width = width;
    canvas.height = height;
    canvas.setAttribute('role', 'img');
    canvas.setAttribute('aria-label', 'Smoothed additive density of lily gauge values across shown pulls');
    const context = canvas.getContext('2d');
    if (!context) return;
    const image = context.createImageData(width, height);
    for (let index = 0; index < density.length; index += 1) {
      const amount = density[index];
      const connectorAmount = connectorDensity[index];
      if (amount <= 0.002 && connectorAmount <= 0.002) continue;
      const pixelIndex = index * 4;
      image.data[pixelIndex] = 96;
      image.data[pixelIndex + 1] = 165;
      image.data[pixelIndex + 2] = 250;
      const traceAlpha = 1 - Math.exp(-amount * 0.35);
      const connectorAlpha = 0.3 * (1 - Math.exp(-connectorAmount * 0.35));
      image.data[pixelIndex + 3] = Math.round(
        255 * (1 - (1 - traceAlpha) * (1 - connectorAlpha)),
      );
    }
    context.putImageData(image, 0, 0);
    fallbackSvg.replaceWith(canvas);
    graph.classList.remove('loading');
  }

  function interpolateAfflatusGauge(points, timestamp) {
    let previous = points[0] ?? [0, 3];
    for (let index = 1; index < points.length; index += 1) {
      const next = points[index];
      if (next[0] <= timestamp) {
        previous = next;
        continue;
      }
      if (next[0] === previous[0]) return next[1];
      const ratio = (timestamp - previous[0]) / (next[0] - previous[0]);
      return previous[1] + (next[1] - previous[1]) * ratio;
    }
    return previous[1];
  }

  function appendSpecialTimelineMechanicTicks(
    track, fight, state, durationMs, anchorMs = 0, fightEndMs = Infinity, showFightTime = false,
  ) {
    const phaseStarts = resolveEncounterPhaseStarts(
      DANCING_MAD_ENCOUNTER_NAME,
      fight,
      state?.phaseReferenceEvents ?? [],
    );
    let visibleMechanicIndex = 0;
    for (const mechanic of getDancingMadMechanics()) {
      const elapsedMs = getEncounterRelativeTimestamp(mechanic, phaseStarts) - anchorMs;
      if (!Number.isFinite(elapsedMs) || elapsedMs < 0 || elapsedMs > durationMs
        || elapsedMs + anchorMs > fightEndMs) continue;
      const tick = document.createElement('span');
      tick.className = `special-views-mechanic-tick label-tier-${visibleMechanicIndex % 2}`;
      tick.style.left = `${(elapsedMs / durationMs) * 100}%`;
      tick.title = `${mechanic.mechanic} · ${formatPreciseFightDuration(showFightTime ? elapsedMs + anchorMs : elapsedMs)}`;
      tick.setAttribute('aria-label', tick.title);
      const label = document.createElement('span');
      label.className = 'special-views-mechanic-label';
      label.textContent = mechanic.mechanic;
      tick.append(label);
      track.append(tick);
      visibleMechanicIndex += 1;
    }
  }

  function createAfflatusGaugePoints(casts, durationMs) {
    const spendTimestamps = casts.filter((cast) => (
      ['Solace', 'Rapture'].includes(WHM_AFFLATUS_ACTIONS.get(cast.ability))
    )).map((cast) => cast.timestamp);
    return createAfflatusGaugePointsFromSpendTimestamps(spendTimestamps, durationMs);
  }

  function createAfflatusGaugePointsFromSpendTimestamps(spendTimestamps, durationMs) {
    const points = [[0, 3]];
    let lilies = 3;
    let timestamp = 0;
    const appendRegeneration = (nextTimestamp) => {
      if (lilies < 3) {
        const cappedAt = timestamp + (3 - lilies) * 20_000;
        if (cappedAt < nextTimestamp) {
          points.push([cappedAt, 3]);
          lilies = 3;
          timestamp = cappedAt;
        }
      }
      lilies = Math.min(3, lilies + (nextTimestamp - timestamp) / 20_000);
      points.push([nextTimestamp, lilies]);
      timestamp = nextTimestamp;
    };
    for (const spendTimestamp of spendTimestamps) {
      appendRegeneration(spendTimestamp);
      lilies = Math.max(0, lilies - 1);
      points.push([spendTimestamp, lilies]);
    }
    appendRegeneration(durationMs);
    return points;
  }

  function createAnchoredAfflatusGaugePoints(casts, anchorMs, durationMs) {
    const fullPoints = createAfflatusGaugePoints(casts, anchorMs + durationMs);
    let anchorLilies = fullPoints[0]?.[1] ?? 3;
    for (let index = 0; index < fullPoints.length; index += 1) {
      const [timestamp, lilies] = fullPoints[index];
      if (timestamp <= anchorMs) {
        anchorLilies = lilies;
        continue;
      }
      const previous = fullPoints[index - 1];
      if (previous && previous[0] < anchorMs && timestamp > previous[0]) {
        const ratio = (anchorMs - previous[0]) / (timestamp - previous[0]);
        anchorLilies = previous[1] + (lilies - previous[1]) * ratio;
      }
      break;
    }
    return [
      [0, anchorLilies],
      ...fullPoints
        .filter(([timestamp]) => timestamp > anchorMs)
        .map(([timestamp, lilies]) => [timestamp - anchorMs, lilies]),
    ];
  }

  function appendAfflatusStateRanges(
    track,
    casts,
    fullDurationMs,
    displayMode,
    anchorMs = 0,
  ) {
    const durationMs = fullDurationMs - anchorMs;
    const events = casts.map((cast) => ({ ...cast, type: 'cast' }));
    for (let timestamp = 20_000; timestamp < fullDurationMs; timestamp += 20_000) {
      events.push({ timestamp, type: 'lily-generation' });
    }
    events.sort((first, second) => first.timestamp - second.timestamp
      || (first.type === 'lily-generation' ? -1 : 1));
    let lilies = 3;
    let miseryCharges = 0;
    let rangeStart = 0;
    for (const event of events) {
      if (event.timestamp > anchorMs) {
        appendAfflatusStateRange(
          track,
          Math.max(rangeStart, anchorMs) - anchorMs,
          event.timestamp - anchorMs,
          durationMs,
          displayMode,
          displayMode === 'misery' ? miseryCharges : lilies,
        );
      }
      if (event.type === 'lily-generation') {
        lilies = Math.min(3, lilies + 1);
      } else {
        const action = WHM_AFFLATUS_ACTIONS.get(event.ability);
        if (['Solace', 'Rapture'].includes(action)) {
          lilies = Math.max(0, lilies - 1);
          miseryCharges = Math.min(3, miseryCharges + 1);
        } else if (action === 'Misery') {
          miseryCharges = 0;
        }
      }
      rangeStart = event.timestamp;
    }
    appendAfflatusStateRange(
      track,
      Math.max(rangeStart, anchorMs) - anchorMs,
      durationMs,
      durationMs,
      displayMode,
      displayMode === 'misery' ? miseryCharges : lilies,
    );
  }

  function appendAfflatusStateRange(track, startMs, endMs, durationMs, displayMode, amount) {
    if (!(endMs > startMs)) return;
    const range = document.createElement('span');
    range.className = `special-views-afflatus-state ${displayMode} amount-${amount}`;
    range.style.left = `${(startMs / durationMs) * 100}%`;
    range.style.width = `${((endMs - startMs) / durationMs) * 100}%`;
    track.append(range);
  }

  function appendLucidDreamingHoverTime(track, durationMs) {
    const line = document.createElement('span');
    line.className = 'special-views-lucid-hover-line';
    const label = document.createElement('span');
    label.className = 'special-views-lucid-hover-time';
    track.addEventListener('mousemove', (event) => {
      const rectangle = track.getBoundingClientRect();
      const ratio = Math.max(0, Math.min(1, (event.clientX - rectangle.left) / rectangle.width));
      line.style.left = `${ratio * 100}%`;
      label.style.left = `${ratio * 100}%`;
      label.textContent = formatPreciseFightDuration(ratio * durationMs);
      track.classList.add('show-hover-time');
    });
    track.addEventListener('mouseleave', () => track.classList.remove('show-hover-time'));
    track.append(line, label);
  }

  function appendLucidDreamingRange(track, startMs, endMs, durationMs, kind) {
    if (!(endMs > startMs) || !(durationMs > 0)) return;
    const range = document.createElement('span');
    range.className = `special-views-lucid-range ${kind}`;
    range.style.left = `${(startMs / durationMs) * 100}%`;
    range.style.width = `${((endMs - startMs) / durationMs) * 100}%`;
    track.append(range);
  }
  
  function createLoadedPlayerActionAbilityCatalog(fights, report) {
    const abilitiesById = new Map();
    for (const fight of fights) {
      const actions = getFightDetails().get(`${report.code}:${fight.id}`)?.actionCasts ?? [];
      for (const action of actions) {
        const id = Number(action.abilityId);
        if (!Number.isFinite(id)
          || id >= FFLOGS_PSEUDO_ACTION_ID_MIN
          || !playerActionGameDataById.has(id)
          || abilitiesById.has(id)) continue;
        abilitiesById.set(id, {
          id,
          name: action.ability,
          icon: action.icon,
        });
      }
    }
    return [...abilitiesById.values()]
      .filter((ability) => ability.name)
      .sort((first, second) => first.name.localeCompare(second.name));
  }
  
  function rankPlayerActionAbilities(abilities, query) {
    const normalizedQuery = String(query ?? '').trim().toLocaleLowerCase();
    if (!normalizedQuery) return [];
    return abilities
      .map((ability) => ({
        ...ability,
        matchIndex: ability.name.toLocaleLowerCase().indexOf(normalizedQuery),
      }))
      .filter((ability) => ability.matchIndex >= 0)
      .sort((first, second) => first.matchIndex - second.matchIndex
        || first.name.localeCompare(second.name));
  }
  
  function createPlayerActionsAbilityFilter({
    abilityCatalog,
    selectedAbilityIds,
    filterState,
    onChange,
  }) {
    const section = document.createElement('section');
    section.className = 'player-actions-ability-filter';
    const heading = document.createElement('h4');
    heading.textContent = 'Highlight abilities';
    const form = document.createElement('form');
    form.className = 'player-actions-ability-search';
    const searchWrap = document.createElement('div');
    searchWrap.className = 'player-actions-ability-search-wrap';
    const searchInput = document.createElement('input');
    searchInput.type = 'search';
    searchInput.placeholder = 'Search loaded abilities…';
    searchInput.autocomplete = 'off';
    searchInput.setAttribute('aria-label', 'Search loaded abilities');
    searchInput.setAttribute('aria-autocomplete', 'list');
    const results = document.createElement('div');
    results.className = 'player-actions-ability-results';
    results.setAttribute('role', 'listbox');
    results.tabIndex = -1;
    results.hidden = true;
    const resultToggles = new Map();
  
    const positionResults = () => {
      if (results.hidden || !searchWrap.isConnected) return;
      const anchor = searchWrap.getBoundingClientRect();
      const viewportGap = 8;
      const popupGap = 4;
      const maximumHeight = 260;
      const spaceBelow = Math.max(0, window.innerHeight - anchor.bottom - popupGap - viewportGap);
      const spaceAbove = Math.max(0, anchor.top - popupGap - viewportGap);
      const desiredHeight = Math.min(maximumHeight, results.scrollHeight);
      const opensUpward = desiredHeight > spaceBelow && spaceAbove > spaceBelow;
      const availableHeight = opensUpward ? spaceAbove : spaceBelow;
      results.classList.toggle('opens-upward', opensUpward);
      results.style.left = `${anchor.left}px`;
      results.style.width = `${anchor.width}px`;
      results.style.maxHeight = `${Math.min(maximumHeight, availableHeight)}px`;
      results.style.top = opensUpward
        ? `${Math.max(viewportGap, anchor.top - popupGap - Math.min(desiredHeight, availableHeight))}px`
        : `${anchor.bottom + popupGap}px`;
    };
  
    const createAbilityImage = (ability) => {
      if (!ability.icon || isUnknownFflogsStatus(ability.name, ability.icon)) {
        const fallback = createFightEventStatusFallback(ability.name);
        fallback.classList.add('player-actions-ability-image');
        return fallback;
      }
      const image = document.createElement('img');
      image.className = 'player-actions-ability-image';
      image.src = ability.icon;
      image.alt = '';
      image.loading = 'lazy';
      return image;
    };
    const hideResults = () => {
      results.hidden = true;
      results.replaceChildren();
      resultToggles.clear();
    };
    const renderResults = () => {
      if (!searchWrap.contains(document.activeElement)) return;
      const matches = rankPlayerActionAbilities(abilityCatalog, searchInput.value).slice(0, 30);
      resultToggles.clear();
      results.replaceChildren(...matches.map((ability) => {
        const option = document.createElement('div');
        option.className = 'player-actions-ability-result';
        option.setAttribute('role', 'option');
        const choice = document.createElement('button');
        choice.type = 'button';
        choice.className = 'player-actions-ability-result-choice';
        choice.append(createAbilityImage(ability), ability.name);
        choice.addEventListener('click', () => {
          searchInput.value = ability.name;
          searchInput.focus();
          hideResults();
        });
        const add = document.createElement('button');
        add.type = 'button';
        add.className = 'player-actions-ability-result-add';
        const updateToggle = () => {
          const selected = selectedAbilityIds.has(ability.id);
          option.setAttribute('aria-selected', String(selected));
          add.classList.toggle('remove', selected);
          add.textContent = selected ? '×' : '+';
          add.title = `${selected ? 'Remove' : 'Add'} ${ability.name}`;
          add.setAttribute('aria-label', add.title);
        };
        resultToggles.set(ability.id, updateToggle);
        updateToggle();
        add.addEventListener('click', () => {
          if (selectedAbilityIds.has(ability.id)) selectedAbilityIds.delete(ability.id);
          else selectedAbilityIds.add(ability.id);
          visibilityCheckbox.disabled = false;
          renderSelected();
          onChange();
        });
        option.append(choice, add);
        return option;
      }));
      results.hidden = matches.length === 0;
      positionResults();
    };
    searchInput.addEventListener('input', renderResults);
    searchInput.addEventListener('focus', renderResults);
    searchWrap.addEventListener('focusout', (event) => {
      if (!searchWrap.contains(event.relatedTarget)) hideResults();
    });
    searchWrap.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && !results.hidden) {
        searchInput.focus();
        hideResults();
      }
    });
    searchWrap.append(searchInput, results);
    const visibilityLabel = document.createElement('label');
    visibilityLabel.className = 'player-actions-hide-unhighlighted';
    const visibilityCheckbox = document.createElement('input');
    visibilityCheckbox.type = 'checkbox';
    visibilityCheckbox.checked = filterState.hideUnhighlighted;
    visibilityCheckbox.setAttribute('aria-label', 'Hide unhighlighted actions');
    visibilityLabel.append(visibilityCheckbox, 'Hide unhighlighted actions');
    form.append(searchWrap, visibilityLabel);
    const selectedList = document.createElement('div');
    selectedList.className = 'player-actions-selected-abilities';
  
    const renderSelected = () => {
      for (const updateToggle of resultToggles.values()) updateToggle();
      const selected = [...selectedAbilityIds].map((id) => (
        abilityCatalog.find((ability) => ability.id === id) ?? { id, name: `Ability ${id}` }
      ));
      selectedList.replaceChildren(...selected.map((ability) => {
        const item = document.createElement('span');
        item.className = 'player-actions-selected-ability';
        if (ability.icon) item.append(createAbilityImage(ability));
        item.append(ability.name);
        const remove = document.createElement('button');
        remove.type = 'button';
        remove.textContent = '×';
        remove.title = `Remove ${ability.name}`;
        remove.setAttribute('aria-label', `Remove ${ability.name}`);
        remove.addEventListener('click', () => {
          selectedAbilityIds.delete(ability.id);
          visibilityCheckbox.checked = filterState.hideUnhighlighted;
          renderSelected();
          onChange();
        });
        item.append(remove);
        return item;
      }));
      if (selected.length === 0) {
        const empty = document.createElement('span');
        empty.className = 'player-actions-selected-empty';
        empty.textContent = 'No abilities highlighted.';
        selectedList.append(empty);
      }
    };
    form.addEventListener('submit', (event) => {
      event.preventDefault();
    });
    visibilityCheckbox.addEventListener('change', () => {
      filterState.hideUnhighlighted = visibilityCheckbox.checked;
      onChange();
    });
    const positionController = new AbortController();
    document.addEventListener('scroll', positionResults, {
      capture: true,
      signal: positionController.signal,
    });
    window.addEventListener('resize', positionResults, { signal: positionController.signal });
    queueMicrotask(() => section.closest('dialog')?.addEventListener(
      'close',
      () => positionController.abort(),
      { once: true },
    ));
    section.append(heading, form, selectedList);
    renderSelected();
    return { section, renderSelected };
  }
  
  function createPlayerActionsControlLabel(text) {
    const label = document.createElement('label');
    label.className = 'player-actions-control-label';
    const caption = document.createElement('span');
    caption.textContent = text;
    label.append(caption);
    return label;
  }
  
  function createPlayerActionsTimeControl(labelText, value, maximumMs, unsetValueMs) {
    const label = createPlayerActionsControlLabel(labelText);
    label.classList.add('player-actions-time-control');
    const fields = document.createElement('span');
    fields.className = 'player-actions-time-fields';
    const textInput = document.createElement('input');
    textInput.type = 'text';
    textInput.inputMode = 'numeric';
    textInput.value = value;
    textInput.placeholder = 'm:ss';
    textInput.setAttribute('aria-label', `Time range ${labelText.toLowerCase()} text`);
    const rangeInput = document.createElement('input');
    rangeInput.type = 'range';
    rangeInput.min = '0';
    rangeInput.max = String(maximumMs);
    rangeInput.step = '100';
    rangeInput.value = String(unsetValueMs);
    rangeInput.className = 'unset';
    rangeInput.setAttribute('aria-label', `Time range ${labelText.toLowerCase()} slider`);
    fields.append(textInput, rangeInput);
    label.append(fields);
    const control = { label, textInput, rangeInput };
    const milliseconds = parseFightTimeInput(value);
    if (Number.isFinite(milliseconds) && milliseconds >= 0 && milliseconds <= maximumMs) {
      syncPlayerActionsTimeControl(control, milliseconds, { preserveText: true });
    }
    return control;
  }
  
  function syncPlayerActionsTimeControl(control, milliseconds, { preserveText = false } = {}) {
    control.rangeInput.value = String(milliseconds);
    control.rangeInput.classList.remove('unset');
    if (!preserveText) control.textInput.value = formatFightDuration(milliseconds);
  }
  
  function getPlayerActionsPhaseAnchorMs(fight, state, phaseAnchor) {
    if (phaseAnchor === 'fight') return 0;
    const phase = Number(phaseAnchor);
    if (!Number.isInteger(phase) || phase < 1 || phase > 5) return Number.NaN;
    const phaseStarts = resolveEncounterPhaseStarts(
      DANCING_MAD_ENCOUNTER_NAME,
      fight,
      state?.phaseReferenceEvents ?? [],
    );
    return phaseStarts.get(phase) ?? Number.NaN;
  }
  
  // FFLogs' ability `type` is a damage/healing school, not FFXIV's action
  // category. Resolve the real category in bulk so healing abilities such as
  // Asylum are not mistaken for spells. A failed lookup falls back gracefully.
  async function loadPlayerActionCategories(actions) {
    const unknownIds = [...new Set(actions
      .map((action) => Number(action.abilityId))
      .filter((abilityId) => Number.isFinite(abilityId)
        && !playerActionGameDataById.has(abilityId)))];
    const pseudoActionIds = unknownIds.filter((abilityId) => abilityId >= FFLOGS_PSEUDO_ACTION_ID_MIN);
    for (const abilityId of pseudoActionIds) {
      playerActionGameDataById.set(abilityId, { category: 'Ability' });
    }
    const xivapiActionIds = unknownIds.filter((abilityId) => abilityId < FFLOGS_PSEUDO_ACTION_ID_MIN);
    const chunks = [];
    for (let index = 0; index < xivapiActionIds.length; index += 100) {
      chunks.push(xivapiActionIds.slice(index, index + 100));
    }
    await Promise.all(chunks.map(async (abilityIds) => {
      try {
        const params = new URLSearchParams({
          rows: abilityIds.join(','),
          fields: 'ActionCategory.Name,Recast100ms,CooldownGroup,AdditionalCooldownGroup',
        });
        const response = await fetch(`https://v2.xivapi.com/api/sheet/Action?${params}`);
        if (!response.ok) {
          console.warn('XIVAPI action-category request returned an error.', {
            abilityIds,
            status: response.status,
            statusText: response.statusText,
            responseBody: await response.text(),
          });
          return;
        }
        const payload = await response.json();
        for (const row of payload.rows ?? []) {
          const abilityId = Number(row.row_id);
          const category = row.fields?.ActionCategory?.fields?.Name;
          if (Number.isFinite(abilityId) && category) {
            playerActionGameDataById.set(abilityId, {
              category,
              recastMs: Number(row.fields?.Recast100ms) * 100,
              cooldownGroup: Number(row.fields?.CooldownGroup),
              additionalCooldownGroup: Number(row.fields?.AdditionalCooldownGroup),
            });
          }
        }
      } catch (error) {
        console.warn('Failed to load XIVAPI action categories.', {
          abilityIds,
          error,
        });
        // The timeline remains usable with FFLogs' best-effort fallback styling.
      }
    }));
  }
  
  function getPlayerActionGameData(action) {
    const loaded = playerActionGameDataById.get(Number(action.abilityId));
    if (loaded) return loaded;
    const category = action.category;
    const normalizedCategory = String(category ?? '').trim().toLowerCase();
    const isFallbackGcd = normalizedCategory === 'spell' || normalizedCategory === 'weaponskill';
    return {
      category,
      recastMs: isFallbackGcd ? PLAYER_ACTION_BASE_GCD_MS : Number.NaN,
      cooldownGroup: isFallbackGcd ? PLAYER_ACTION_GCD_COOLDOWN_GROUP : Number.NaN,
      additionalCooldownGroup: Number.NaN,
    };
  }
  
  function getPlayerActionMarkerCategory(action) {
    // FFLogs/test fixtures may include an actionCategory hint, but the game-data
    // category is authoritative whenever XIVAPI returned one for this action ID.
    const category = getPlayerActionGameData(action).category;
    const normalizedCategory = String(category ?? '').trim().toLowerCase();
    if (normalizedCategory === 'auto-attack') return 'auto-attack';
    if (normalizedCategory === 'spell' || normalizedCategory === 'weaponskill') {
      return 'spell-or-weaponskill';
    }
    // FFLogs represents consumables with pseudo-action IDs that have no Action
    // sheet row. Non-GCD/unresolved actions therefore share the Ability treatment;
    // only authoritative Spell and Weaponskill categories use the baseline style.
    return 'ability';
  }
  
  function isPlayerActionGcd(action) {
    const data = getPlayerActionGameData(action);
    // The primary cooldown group determines whether the action is on the GCD.
    // Eukrasia is the known exception: it uses its own short primary recast and
    // may reference the normal GCD group differently across XIVAPI data versions.
    // ActionCategory cannot guard this generally because FFXIV categorizes
    // magical oGCD abilities as Spells, so keep the exception name-specific.
    const ability = String(action.ability ?? '').trim().toLowerCase();
    return data.cooldownGroup === PLAYER_ACTION_GCD_COOLDOWN_GROUP
      || PLAYER_ACTION_EXPLICIT_GCDS.has(ability);
  }

  function getPlayerActionFixedGcdRecast(action) {
    return PLAYER_ACTION_FIXED_GCD_RECASTS.get(
      String(action.ability ?? '').trim().toLowerCase(),
    );
  }
  
  function getPlayerActionSpeedType(action) {
    const category = String(getPlayerActionGameData(action).category ?? '').trim().toLowerCase();
    if (category === 'spell') return 'spellSpeed';
    if (category === 'weaponskill') return 'skillSpeed';
    return null;
  }
  
  function getPlayerPrimarySpeedType(fights, report, playerName) {
    for (const fight of fights) {
      const member = getFightDetails().get(`${report.code}:${fight.id}`)?.partyMembers
        ?.find((entry) => entry.name === playerName);
      if (member?.job) {
        return PLAYER_ACTION_SPELL_SPEED_JOBS.has(member.job) ? 'spellSpeed' : 'skillSpeed';
      }
    }
    return null;
  }
  
  function getSpeedStatAdjustedDuration(speedStat, baseDurationMs = PLAYER_ACTION_BASE_GCD_MS) {
    if (!Number.isFinite(speedStat)) return Number.NaN;
    const attributeMultiplier = 1_000 - Math.floor(130 * (speedStat - 420) / 2_780);
    const adjustedDuration = Math.floor(attributeMultiplier * baseDurationMs / 1_000);
    return Math.floor(adjustedDuration / 10) * 10;
  }
  
  function getProvidedPlayerGcd(fights, report, playerName, speedType) {
    if (!speedType) return null;
    for (const fight of fights) {
      const state = getFightDetails().get(`${report.code}:${fight.id}`);
      const attributes = state?.playerSpeedAttributes
        ?.find((entry) => entry.source === playerName);
      const speedStat = Number(attributes?.[speedType]);
      if (!Number.isFinite(speedStat)) continue;
      const durationMs = getSpeedStatAdjustedDuration(speedStat);
      if (Number.isFinite(durationMs)) return { durationMs, estimated: false, sampleCount: 0 };
    }
    return null;
  }
  
  function getPlayerJob(fightState, playerName) {
    return fightState?.partyMembers?.find((entry) => entry.name === playerName)?.job ?? null;
  }
  
  function buildPlayerSpeedModifierWindows(events, playerName) {
    const windowsByStatus = new Map();
    for (const event of events ?? []) {
      if (event.target !== playerName) continue;
      let windows = windowsByStatus.get(event.statusId);
      if (!windows) {
        windows = [];
        windowsByStatus.set(event.statusId, windows);
      }
      const openWindow = windows.at(-1);
      if (event.eventType === 'removebuff') {
        if (openWindow && openWindow.end === null) openWindow.end = event.timestamp;
      } else if (!openWindow || openWindow.end !== null) {
        windows.push({ start: event.timestamp, end: null });
      }
    }
    return windowsByStatus;
  }
  
  function getPlayerSpeedModifierAtTimestamp(windowsByStatus, job, timestamp) {
    let modifier = PLAYER_ACTION_JOB_SPEED_MODIFIERS.get(job) ?? 1;
    for (const [statusId, windows] of windowsByStatus) {
      if (windows.some((window) => window.start < timestamp
        && timestamp <= (window.end ?? Number.POSITIVE_INFINITY))) {
        modifier *= PLAYER_ACTION_SPEED_STATUS_MODIFIERS.get(statusId) ?? 1;
      }
    }
    return modifier;
  }
  
  function collectCompletedPlayerGcds(actions, speedType) {
    const { visibleActions, castSpans } = pairPlayerActionEvents(actions);
    const completedSpansByEnd = new Map(castSpans
      .filter((span) => span.outcome === 'completed')
      .map((span) => [span.end, span]));
    const gcds = visibleActions
      .filter((action) => action.eventType === 'cast'
        && isPlayerActionGcd(action)
        && (!speedType || getPlayerActionSpeedType(action) === speedType))
      .map((action) => {
        const span = completedSpansByEnd.get(action);
        return {
          action,
          timestamp: Number(span?.begin.timestamp ?? action.timestamp),
          completionTimestamp: Number(action.timestamp),
          castDurationMs: Number(span?.begin.duration),
        };
      })
      .filter((entry) => Number.isFinite(entry.timestamp))
      .sort((first, second) => first.timestamp - second.timestamp);
    return gcds.filter((entry, index) => {
      const previous = gcds[index - 1];
      if (!previous) return true;
      const sameAbility = String(previous.action.ability ?? '').trim().toLowerCase()
        === String(entry.action.ability ?? '').trim().toLowerCase();
      const completionGap = Math.abs(previous.completionTimestamp - entry.completionTimestamp);
      const sameBatch = completionGap <= PLAYER_ACTION_LOG_BATCH_MS;
      const castAndEffectPair = completionGap <= 2_000
        && Number.isFinite(previous.castDurationMs) !== Number.isFinite(entry.castDurationMs);
      return !sameAbility || (!sameBatch && !castAndEffectPair);
    });
  }
  
  function estimateGcdFromIntervals(intervals) {
    if (intervals.length < 3) return null;
    const batches = new Map();
    for (const interval of intervals) {
      const batch = Math.floor(interval / PLAYER_ACTION_LOG_BATCH_MS);
      batches.set(batch, (batches.get(batch) ?? 0) + 1);
    }
    const modeBatch = [...batches.entries()]
      .reduce((best, entry) => entry[1] > best[1] ? entry : best)[0];
    let weightedTotal = 0;
    let sampleCount = 0;
    for (let batch = modeBatch - 2; batch <= modeBatch + 2; batch += 1) {
      const count = batches.get(batch) ?? 0;
      if (count === 0) continue;
      const midpoint = batch * PLAYER_ACTION_LOG_BATCH_MS + (PLAYER_ACTION_LOG_BATCH_MS - 1) / 2;
      weightedTotal += midpoint * count;
      sampleCount += count;
    }
    if (sampleCount < 3) return null;
    return {
      durationMs: Math.round((weightedTotal / sampleCount) / 10) * 10,
      estimated: true,
      sampleCount,
    };
  }
  
  function estimatePlayerGcd(fights, report, playerName) {
    const speedType = getPlayerPrimarySpeedType(fights, report, playerName);
    const provided = getProvidedPlayerGcd(fights, report, playerName, speedType);
    if (provided) return provided;
    const intervals = [];
    for (const fight of fights) {
      const state = getFightDetails().get(`${report.code}:${fight.id}`);
      const actions = (state?.actionCasts ?? [])
        .filter((action) => action.source === playerName);
      const speedModifierWindows = buildPlayerSpeedModifierWindows(
        state?.playerSpeedStatusEvents,
        playerName,
      );
      const playerJob = getPlayerJob(state, playerName);
      const gcds = collectCompletedPlayerGcds(actions, speedType);
      for (let index = 1; index < gcds.length; index += 1) {
        const previous = gcds[index - 1];
        const current = gcds[index];
        const gameData = getPlayerActionGameData(previous.action);
        const fixedRecastMs = getPlayerActionFixedGcdRecast(previous.action);
        const ability = String(previous.action.ability ?? '').trim().toLowerCase();
        const baseRecastMs = fixedRecastMs
          ?? (PLAYER_ACTION_BASE_GCD_OVERRIDES.has(ability) ? PLAYER_ACTION_BASE_GCD_MS : null)
          ?? (Number.isFinite(gameData.recastMs) && gameData.recastMs > 0
            ? gameData.recastMs
            : PLAYER_ACTION_BASE_GCD_MS);
        const hasLongCast = Number.isFinite(previous.castDurationMs)
          && previous.castDurationMs >= PLAYER_ACTION_BASE_GCD_MS;
        const intervalBaseMs = hasLongCast ? previous.castDurationMs : baseRecastMs;
        const rawIntervalMs = current.timestamp - previous.timestamp
          - (hasLongCast ? PLAYER_ACTION_CAST_ANIMATION_LOCK_MS : 0);
        const speedModifier = Number.isFinite(fixedRecastMs)
          ? 1
          : getPlayerSpeedModifierAtTimestamp(
            speedModifierWindows,
            playerJob,
            previous.timestamp,
          );
        // Normalize job/status haste out of the logged interval so intervals from
        // different jobs and temporary speed-buff windows estimate the same GCD.
        const normalizedIntervalMs = rawIntervalMs
          / (intervalBaseMs / PLAYER_ACTION_BASE_GCD_MS)
          / speedModifier;
        if (normalizedIntervalMs >= 1_000 && normalizedIntervalMs <= 4_000) {
          intervals.push(normalizedIntervalMs);
        }
      }
    }
    return estimateGcdFromIntervals(intervals);
  }
  
  function formatPlayerGcdSummary(gcd) {
    if (!gcd) return 'GCD unavailable';
    const duration = `${(gcd.durationMs / 1_000).toFixed(2)}s`;
    return gcd.estimated
      ? `Estimated GCD: ${duration} (${gcd.sampleCount} samples)`
      : `GCD: ${duration} (FFLogs stats)`;
  }
  
  function parseFightTimeInput(value) {
    const match = String(value ?? '').trim().match(/^(?:(\d+):)?(\d+(?:\.\d+)?)$/);
    if (!match) return Number.NaN;
    const seconds = Number(match[2]);
    if (match[1] === undefined) return Number.isFinite(seconds) ? seconds * 1000 : Number.NaN;
    const minutes = Number(match[1]);
    if (!Number.isFinite(minutes) || !Number.isFinite(seconds) || seconds >= 60) return Number.NaN;
    return (minutes * 60 + seconds) * 1000;
  }
  
  const PLAYER_ACTION_CANCEL_EVENT_TYPES = new Set([
    'cancelcast', 'castcancel', 'cancelledcast', 'castcancelled',
  ]);
  
  function pairPlayerActionEvents(actions) {
    const visibleActions = [];
    const castSpans = [];
    const pendingBySource = new Map();
    const sortedActions = [...actions].sort((first, second) => first.timestamp - second.timestamp);
  
    const finishPending = (pending, endAction, outcome) => {
      if (!pending) return;
      castSpans.push({ begin: pending, end: endAction, outcome });
      const sourceKey = String(pending.sourceId ?? pending.source);
      const sourcePending = pendingBySource.get(sourceKey) ?? [];
      sourcePending.splice(sourcePending.indexOf(pending), 1);
    };
  
    for (const action of sortedActions) {
      const eventType = action.eventType ?? 'cast';
      const sourceKey = String(action.sourceId ?? action.source);
      const sourcePending = pendingBySource.get(sourceKey) ?? [];
      if (eventType === 'begincast') {
        for (const pending of [...sourcePending]) finishPending(pending, action, 'cancelled');
        sourcePending.push(action);
        pendingBySource.set(sourceKey, sourcePending);
        visibleActions.push(action);
        continue;
      }
  
      const matchingPending = [...sourcePending].reverse().find((pending) => (
        Number(pending.abilityId) === Number(action.abilityId)
      ));
      if (PLAYER_ACTION_CANCEL_EVENT_TYPES.has(eventType)) {
        finishPending(matchingPending, action, 'cancelled');
        continue;
      }
  
      if (eventType === 'cast') {
        for (const pending of [...sourcePending]) {
          finishPending(pending, action, pending === matchingPending ? 'completed' : 'cancelled');
        }
        visibleActions.push(action);
      }
    }
  
    return { visibleActions, castSpans };
  }
  
  function appendPlayerActionMechanicTicks(track, fight, state, startMs, endMs, displayAnchorMs = 0) {
    const phaseStarts = resolveEncounterPhaseStarts(
      DANCING_MAD_ENCOUNTER_NAME,
      fight,
      state?.phaseReferenceEvents ?? [],
    );
    let visibleMechanicIndex = 0;
    for (const mechanic of getDancingMadMechanics()) {
      const elapsedMs = getEncounterRelativeTimestamp(mechanic, phaseStarts);
      if (elapsedMs < startMs || elapsedMs > endMs) continue;
      const position = ((elapsedMs - startMs) / (endMs - startMs)) * 100;
      const tick = document.createElement('span');
      tick.className = 'player-actions-mechanic-tick';
      tick.classList.add(`label-tier-${visibleMechanicIndex % 2}`);
      tick.style.left = `${position}%`;
      tick.title = `${mechanic.mechanic} · ${formatPreciseFightDuration(elapsedMs - displayAnchorMs)}`;
      tick.setAttribute('aria-label', tick.title);
      const label = document.createElement('span');
      label.className = 'player-actions-mechanic-label';
      label.textContent = mechanic.mechanic;
      tick.append(label);
      track.append(tick);
      visibleMechanicIndex += 1;
    }
  }

  function calculatePlayerActionUptimeMetrics(
    fight,
    state,
    playerName,
    gcd,
    shownStartMs,
    shownEndMs,
  ) {
    const fightStart = Number(fight.startTime);
    const fightDuration = getFightDuration(fight);
    if (!Number.isFinite(fightStart) || fightDuration <= 0) {
      return {
        gcdPercent: null,
        dotPercent: null,
        gcdDowntimeWindows: [],
        untargetableWindows: [],
        deadWindows: [],
      };
    }
    // Uptime describes only the slice currently shown in the timeline, not the whole pull.
    const rangeStartMs = Math.max(0, Number(shownStartMs) || 0);
    const rangeEndMs = Math.min(
      fightDuration,
      Number.isFinite(Number(shownEndMs)) ? Number(shownEndMs) : fightDuration,
    );
    const rangeDurationMs = rangeEndMs - rangeStartMs;
    if (rangeDurationMs <= 0) {
      return {
        gcdPercent: null,
        dotPercent: null,
        gcdDowntimeWindows: [],
        untargetableWindows: [],
        deadWindows: [],
      };
    }
    const player = (state?.partyMembers ?? []).find((member) => member.name === playerName);
    const actions = (state?.actionCasts ?? []).filter((action) => action.source === playerName);
    const phaseStarts = resolveEncounterPhaseStarts(
      DANCING_MAD_ENCOUNTER_NAME,
      fight,
      state?.phaseReferenceEvents ?? [],
    );
    const observedUntargetableWindows = buildGlobalUntargetableWindows(
      state?.targetabilityEvents,
      fightStart,
      fightStart + fightDuration,
    ).map(([start, end]) => [start - fightStart, end - fightStart]);
    const configuredTransitionWindows = resolveEncounterTransitionDowntime(
      DANCING_MAD_ENCOUNTER_NAME,
      phaseStarts,
      fightDuration,
    );
    const untargetableWindows = [
      ...observedUntargetableWindows,
      ...configuredTransitionWindows,
    ];
    const deadWindows = buildPlayerDeadWindows(
      state?.lifeEvents,
      actions,
      player,
      fightStart,
      fightStart + fightDuration,
    ).map(([start, end]) => [start - fightStart, end - fightStart]);
    const actionableDurationMs = rangeDurationMs - measureMergedIntervalDuration(
      untargetableWindows,
      rangeStartMs,
      rangeEndMs,
    );
    const speedModifierWindows = buildPlayerSpeedModifierWindows(
      state?.playerSpeedStatusEvents,
      playerName,
    );
    const gcdIntervals = collectCompletedPlayerGcds(actions, null).flatMap((entry) => {
      const castStartMs = entry.timestamp - fightStart;
      if (isTimestampInIntervals(castStartMs, untargetableWindows)) return [];
      const gameData = getPlayerActionGameData(entry.action);
      const fixedRecastMs = getPlayerActionFixedGcdRecast(entry.action);
      const ability = String(entry.action.ability ?? '').trim().toLowerCase();
      const baseRecastMs = fixedRecastMs
        ?? (PLAYER_ACTION_BASE_GCD_OVERRIDES.has(ability) ? PLAYER_ACTION_BASE_GCD_MS : null)
        ?? (Number.isFinite(gameData.recastMs) && gameData.recastMs > 0
          ? gameData.recastMs
          : PLAYER_ACTION_BASE_GCD_MS);
      const speedType = getPlayerActionSpeedType(entry.action);
      const statScale = !Number.isFinite(fixedRecastMs)
        && speedType && Number.isFinite(gcd?.durationMs)
        ? gcd.durationMs / PLAYER_ACTION_BASE_GCD_MS
        : 1;
      const hasteScale = Number.isFinite(fixedRecastMs)
        ? 1
        : getPlayerSpeedModifierAtTimestamp(
          speedModifierWindows,
          player?.job,
          entry.timestamp,
        );
      const recastMs = baseRecastMs * statScale * hasteScale;
      const occupiedMs = Number.isFinite(entry.castDurationMs)
        ? Math.max(recastMs, entry.castDurationMs + PLAYER_ACTION_CAST_ANIMATION_LOCK_MS)
        : recastMs;
      const intervalStartMs = entry.timestamp - fightStart;
      return [[intervalStartMs, intervalStartMs + occupiedMs]];
    });
    const gcdOccupiedMs = gcdIntervals.reduce((total, interval) => (
      total + measureIntervalOutsideWindows(
        interval,
        untargetableWindows,
        rangeStartMs,
        rangeEndMs,
      )
    ), 0);
    const gcdPercent = gcdIntervals.length > 0 && actionableDurationMs > 0
      ? Math.min(100, (gcdOccupiedMs / actionableDurationMs) * 100)
      : null;
    const gcdDowntimeWindows = gcdIntervals.length > 0
      ? buildUncoveredIntervals(
        [...gcdIntervals, ...untargetableWindows, ...deadWindows],
        rangeStartMs,
        rangeEndMs,
      )
      : [];
    const dotPercent = calculatePlayerDotUptimePercent(
      state?.playerDebuffEvents,
      playerName,
      player?.job,
      fightStart,
      fightDuration,
      rangeStartMs,
      rangeEndMs,
      state?.targetabilityEvents,
    );
    return {
      gcdPercent,
      dotPercent,
      gcdDowntimeWindows,
      untargetableWindows,
      deadWindows,
    };
  }

  function calculatePlayerDotUptimePercent(
    debuffEvents,
    playerName,
    job,
    fightStart,
    fightDuration,
    rangeStartMs,
    rangeEndMs,
    targetabilityEvents,
  ) {
    const families = PLAYER_ACTION_DOT_STATUS_FAMILIES_BY_JOB.get(job);
    if (!families) return null;
    const playerEvents = (debuffEvents ?? []).filter((event) => event.source === playerName);
    const familyPercents = families.map((family) => {
      const statusNames = new Set(family.map((name) => name.toLocaleLowerCase()));
      const openByTarget = new Map();
      const intervalsByTarget = new Map();
      const getTargetIntervals = (targetId) => {
        if (!intervalsByTarget.has(targetId)) intervalsByTarget.set(targetId, []);
        return intervalsByTarget.get(targetId);
      };
      for (const event of playerEvents) {
        if (!statusNames.has(String(event.ability ?? '').toLocaleLowerCase())) continue;
        const targetId = Number(event.targetId);
        const elapsedMs = Number(event.timestamp) - fightStart;
        if (!Number.isFinite(elapsedMs)) continue;
        if (event.eventType === 'removedebuff') {
          const startMs = openByTarget.get(targetId);
          if (Number.isFinite(startMs)) getTargetIntervals(targetId).push([startMs, elapsedMs]);
          openByTarget.delete(targetId);
        } else if (!openByTarget.has(targetId)) {
          openByTarget.set(targetId, elapsedMs);
        }
      }
      for (const [targetId, startMs] of openByTarget) {
        getTargetIntervals(targetId).push([startMs, fightDuration]);
      }
      const targetIds = new Set([
        ...intervalsByTarget.keys(),
        ...(targetabilityEvents ?? []).map((event) => Number(event.actorId)),
      ]);
      const targetPercents = [];
      for (const targetId of targetIds) {
        const intervals = intervalsByTarget.get(targetId) ?? [];
        let targetableWindows = buildActorTargetableWindows(
          targetabilityEvents,
          targetId,
          fightStart,
          fightStart + fightDuration,
        ).map(([start, end]) => [start - fightStart, end - fightStart]);
        // Some payloads omit targetability events for ordinary enemies. A DoT
        // interval proves that target existed during this viewed phase, but does
        // not make it part of phases before or after its appearance.
        if (targetableWindows.length === 0
          && intervals.some(([start, end]) => end > rangeStartMs && start < rangeEndMs)) {
          targetableWindows = [[rangeStartMs, rangeEndMs]];
        }
        const targetableDurationMs = measureMergedIntervalDuration(
          targetableWindows,
          rangeStartMs,
          rangeEndMs,
        );
        if (targetableDurationMs <= 0) continue;
        const dottedTargetableIntervals = intervals.flatMap(([dotStart, dotEnd]) => (
          targetableWindows.map(([targetStart, targetEnd]) => (
            [Math.max(dotStart, targetStart), Math.min(dotEnd, targetEnd)]
          ))
        ));
        const statusUptimeMs = measureMergedIntervalDuration(
          dottedTargetableIntervals,
          rangeStartMs,
          rangeEndMs,
        );
        targetPercents.push((statusUptimeMs / targetableDurationMs) * 100);
      }
      return targetPercents.length > 0
        ? targetPercents.reduce((sum, percent) => sum + percent, 0) / targetPercents.length
        : 0;
    });
    return familyPercents.reduce((sum, percent) => sum + percent, 0) / familyPercents.length;
  }

  function buildGlobalUntargetableWindows(events, fightStart, fightEnd) {
    const actorStates = new Map();
    const windows = [];
    let windowStart = null;
    const orderedEvents = [...(events ?? [])]
      .sort((first, second) => Number(first.timestamp) - Number(second.timestamp));
    for (const event of orderedEvents) {
      const timestamp = Math.max(fightStart, Math.min(fightEnd, Number(event.timestamp)));
      if (!Number.isFinite(timestamp) || !Number.isFinite(Number(event.actorId))) continue;
      const wasGloballyUntargetable = actorStates.size > 0
        && [...actorStates.values()].every((isTargetable) => !isTargetable);
      actorStates.set(Number(event.actorId), event.isTargetable === true);
      const isGloballyUntargetable = actorStates.size > 0
        && [...actorStates.values()].every((isTargetable) => !isTargetable);
      if (!wasGloballyUntargetable && isGloballyUntargetable) windowStart = timestamp;
      if (wasGloballyUntargetable && !isGloballyUntargetable && Number.isFinite(windowStart)) {
        windows.push([windowStart, timestamp]);
        windowStart = null;
      }
    }
    if (Number.isFinite(windowStart)) windows.push([windowStart, fightEnd]);
    return windows.filter(([start, end]) => end > start);
  }

  function buildPlayerDeadWindows(lifeEvents, actions, player, fightStart, fightEnd) {
    if (!Number.isFinite(Number(player?.id))) return [];
    const lifeTransitions = (lifeEvents ?? [])
      .filter((event) => Number(event.playerId) === Number(player.id));
    // FFLogs does not consistently emit a resurrect event. A later action from
    // the same player is definitive proof that their dead interval has ended.
    const proofOfLife = (actions ?? [])
      .filter((action) => Number(action.sourceId) === Number(player.id)
        || action.source === player.name)
      .map((action) => ({ type: 'alive', timestamp: Number(action.timestamp) }));
    const transitions = [...lifeTransitions, ...proofOfLife]
      .sort((first, second) => Number(first.timestamp) - Number(second.timestamp));
    const windows = [];
    let deathStart = null;
    for (const event of transitions) {
      const timestamp = Math.max(fightStart, Math.min(fightEnd, Number(event.timestamp)));
      if (!Number.isFinite(timestamp)) continue;
      if (event.type === 'death' && !Number.isFinite(deathStart)) {
        deathStart = timestamp;
      } else if (['resurrect', 'alive'].includes(event.type) && Number.isFinite(deathStart)) {
        if (timestamp > deathStart) windows.push([deathStart, timestamp]);
        deathStart = null;
      }
    }
    if (Number.isFinite(deathStart) && fightEnd > deathStart) {
      windows.push([deathStart, fightEnd]);
    }
    return windows;
  }

  function buildActorTargetableWindows(events, actorId, fightStart, fightEnd) {
    const actorEvents = (events ?? [])
      .filter((event) => Number(event.actorId) === Number(actorId))
      .sort((first, second) => Number(first.timestamp) - Number(second.timestamp));
    if (actorEvents.length === 0) return [];
    const windows = [];
    // A targetability update describes the new state. Infer the state before the
    // first update as its opposite: a first `false` closes a window that began at
    // pull start, while a first `true` opens a window at that event's timestamp.
    const wasTargetableBeforeFirstUpdate = actorEvents[0].isTargetable === false;
    let isTargetable = wasTargetableBeforeFirstUpdate;
    let windowStart = isTargetable ? fightStart : null;
    for (const event of actorEvents) {
      const timestamp = Math.max(fightStart, Math.min(fightEnd, Number(event.timestamp)));
      if (!Number.isFinite(timestamp)) continue;
      if (event.isTargetable && !isTargetable) {
        windowStart = timestamp;
        isTargetable = true;
      } else if (!event.isTargetable && isTargetable) {
        if (Number.isFinite(windowStart) && timestamp > windowStart) {
          windows.push([windowStart, timestamp]);
        }
        windowStart = null;
        isTargetable = false;
      }
    }
    if (isTargetable && Number.isFinite(windowStart) && fightEnd > windowStart) {
      windows.push([windowStart, fightEnd]);
    }
    return windows;
  }

  function isTimestampInIntervals(timestamp, intervals) {
    return intervals.some(([start, end]) => timestamp >= start && timestamp < end);
  }

  function measureIntervalOutsideWindows(interval, windows, minimum, maximum) {
    const clippedStart = Math.max(minimum, interval[0]);
    const clippedEnd = Math.min(maximum, interval[1]);
    if (!(clippedEnd > clippedStart)) return 0;
    return (clippedEnd - clippedStart) - measureMergedIntervalDuration(
      windows,
      clippedStart,
      clippedEnd,
    );
  }

  function measureMergedIntervalDuration(intervals, minimum, maximum) {
    const normalized = intervals
      .map(([start, end]) => [Math.max(minimum, start), Math.min(maximum, end)])
      .filter(([start, end]) => Number.isFinite(start) && Number.isFinite(end) && end > start)
      .sort((first, second) => first[0] - second[0] || first[1] - second[1]);
    let duration = 0;
    let mergedStart = null;
    let mergedEnd = null;
    for (const [start, end] of normalized) {
      if (mergedStart === null) {
        mergedStart = start;
        mergedEnd = end;
      } else if (start <= mergedEnd) {
        mergedEnd = Math.max(mergedEnd, end);
      } else {
        duration += mergedEnd - mergedStart;
        mergedStart = start;
        mergedEnd = end;
      }
    }
    if (mergedStart !== null) duration += mergedEnd - mergedStart;
    return duration;
  }

  function buildUncoveredIntervals(intervals, minimum, maximum) {
    const covered = intervals
      .map(([start, end]) => [Math.max(minimum, start), Math.min(maximum, end)])
      .filter(([start, end]) => Number.isFinite(start) && Number.isFinite(end) && end > start)
      .sort((first, second) => first[0] - second[0] || first[1] - second[1]);
    const uncovered = [];
    let cursor = minimum;
    for (const [start, end] of covered) {
      if (start > cursor) uncovered.push([cursor, start]);
      cursor = Math.max(cursor, end);
      if (cursor >= maximum) break;
    }
    if (cursor < maximum) uncovered.push([cursor, maximum]);
    return uncovered;
  }

  function createPlayerActionUptimeMetrics({ gcdPercent, dotPercent }) {
    const wrapper = document.createElement('span');
    wrapper.className = 'player-actions-uptime-metrics';
    const addMetric = (label, percent, description) => {
      const metric = document.createElement('span');
      metric.className = `player-actions-uptime-metric ${label.toLowerCase()}`;
      metric.textContent = `${label} ${Number.isFinite(percent) ? `${percent.toFixed(1)}%` : '—'}`;
      metric.title = Number.isFinite(percent)
        ? `${description}: ${percent.toFixed(1)}%`
        : `${description}: not applicable or unavailable`;
      wrapper.append(metric);
    };
    addMetric('GCD', gcdPercent, 'GCD uptime');
    if (dotPercent !== null) addMetric('DoT', dotPercent, 'DoT uptime');
    return wrapper;
  }
  
  function createPlayerActionsPullRow(
    report,
    fight,
    playerName,
    startMs,
    endMs,
    displayAnchorMs = 0,
    abilityFilter = { selectedAbilityIds: new Set(), hideUnhighlighted: false },
    gcd = null,
    showGcdDowntime = false,
  ) {
    const row = document.createElement('section');
    row.className = 'player-actions-row';
    const identity = document.createElement('div');
    identity.className = 'player-actions-pull';
    const pullNumber = document.createElement('strong');
    pullNumber.textContent = `Pull ${fight.id}`;
    const state = getFightDetails().get(`${report.code}:${fight.id}`);
    const uptimeMetrics = calculatePlayerActionUptimeMetrics(
      fight, state, playerName, gcd, startMs, endMs,
    );
    identity.append(
      pullNumber,
      createBestPullBadge(fight),
      createPlayerActionUptimeMetrics(uptimeMetrics),
    );
  
    const trackWrap = document.createElement('div');
    trackWrap.className = 'player-actions-track-wrap';
    const track = document.createElement('div');
    track.className = 'player-actions-track';
    const appendRegion = (regionType, regionLabel, [regionStartMs, regionEndMs]) => {
      const clippedStartMs = Math.max(startMs, regionStartMs);
      const clippedEndMs = Math.min(endMs, regionEndMs);
      if (clippedEndMs <= clippedStartMs) return;
      const region = document.createElement('span');
      region.className = `player-actions-gcd-region ${regionType}`;
      region.style.left = `${((clippedStartMs - startMs) / (endMs - startMs)) * 100}%`;
      region.style.width = `${((clippedEndMs - clippedStartMs) / (endMs - startMs)) * 100}%`;
      region.title = `${regionLabel} · ${formatPreciseFightDuration(clippedStartMs - displayAnchorMs)}–${formatPreciseFightDuration(clippedEndMs - displayAnchorMs)}`;
      track.append(region);
    };
    if (showGcdDowntime) {
      for (const window of uptimeMetrics.gcdDowntimeWindows) {
        appendRegion('downtime', 'GCD downtime', window);
      }
    }
    for (const window of uptimeMetrics.untargetableWindows) {
      appendRegion('untargetable', 'Untargetable', window);
    }
    for (const window of uptimeMetrics.deadWindows) {
      appendRegion('dead', 'Dead', window);
    }
    const playerActions = (state?.actionCasts ?? []).filter((cast) => cast.source === playerName);
    const { visibleActions, castSpans } = pairPlayerActionEvents(playerActions);
    const actions = visibleActions.filter((cast) => {
      const elapsedMs = cast.timestamp - Number(fight.startTime);
      const isSelected = abilityFilter.selectedAbilityIds.has(Number(cast.abilityId));
      return elapsedMs >= startMs
        && elapsedMs <= endMs
        && (!abilityFilter.hideUnhighlighted || isSelected);
    });
    // Collapse empty action lanes. When only oGCDs remain, they move down to the
    // baseline instead of leaving a GCD-sized hole beneath them.
    const hasGcdActions = actions.some(
      (action) => getPlayerActionMarkerCategory(action) === 'spell-or-weaponskill',
    );
    const hasOgcdActions = actions.some(
      (action) => getPlayerActionMarkerCategory(action) === 'ability',
    );
    row.classList.toggle('no-gcd-actions', !hasGcdActions);
    row.classList.toggle('no-ogcd-actions', !hasOgcdActions);
    appendPlayerActionMechanicTicks(track, fight, state, startMs, endMs, displayAnchorMs);
    for (const castSpan of castSpans) {
      const isSelected = abilityFilter.selectedAbilityIds.has(Number(castSpan.begin.abilityId));
      if (abilityFilter.hideUnhighlighted && !isSelected) continue;
      const beginMs = castSpan.begin.timestamp - Number(fight.startTime);
      const endCastMs = castSpan.end.timestamp - Number(fight.startTime);
      const clippedStart = Math.max(startMs, beginMs);
      const clippedEnd = Math.min(endMs, endCastMs);
      if (clippedEnd <= clippedStart) continue;
      const span = document.createElement('span');
      span.className = `player-actions-cast-span ${castSpan.outcome}`;
      span.classList.add(getPlayerActionMarkerCategory(castSpan.begin));
      if (isSelected && !abilityFilter.hideUnhighlighted) span.classList.add('highlighted');
      span.style.left = `${((clippedStart - startMs) / (endMs - startMs)) * 100}%`;
      span.style.width = `${((clippedEnd - clippedStart) / (endMs - startMs)) * 100}%`;
      span.title = `${castSpan.begin.ability} · ${castSpan.outcome} · ${formatPreciseFightDuration(beginMs - displayAnchorMs)}–${formatPreciseFightDuration(endCastMs - displayAnchorMs)}`;
      track.append(span);
    }
    const stackCounts = new Map();
    for (const action of actions) {
      const isSelected = abilityFilter.selectedAbilityIds.has(Number(action.abilityId));
      const elapsedMs = action.timestamp - Number(fight.startTime);
      const position = ((elapsedMs - startMs) / (endMs - startMs)) * 100;
      const bucket = Math.round(elapsedMs / 250);
      const stackIndex = stackCounts.get(bucket) ?? 0;
      stackCounts.set(bucket, stackIndex + 1);
      const marker = document.createElement('span');
      marker.className = 'player-actions-marker';
      marker.classList.add(getPlayerActionMarkerCategory(action));
      if (isSelected && !abilityFilter.hideUnhighlighted) marker.classList.add('highlighted');
      if (action.eventType === 'begincast') marker.classList.add('begin-cast');
      marker.style.left = `${position}%`;
      marker.style.setProperty('--action-offset', `${stackIndex * -5}px`);
      marker.style.zIndex = String(3 + stackIndex);
      const timingDescription = getTrackedPlayerActionTimingDescription(
        report,
        fight,
        state,
        playerName,
        action,
        elapsedMs,
      );
      marker.append(createPlayerActionIcon(action, elapsedMs - displayAnchorMs, timingDescription));
      track.append(marker);
    }
    const hoverLine = document.createElement('span');
    hoverLine.className = 'player-actions-hover-line';
    const hoverTime = document.createElement('span');
    hoverTime.className = 'player-actions-hover-time';
    track.addEventListener('mousemove', (event) => {
      const rectangle = track.getBoundingClientRect();
      const ratio = Math.max(0, Math.min(1, (event.clientX - rectangle.left) / rectangle.width));
      const hoveredMs = startMs + ratio * (endMs - startMs);
      hoverLine.style.left = `${ratio * 100}%`;
      hoverTime.style.left = `${ratio * 100}%`;
      hoverTime.textContent = formatPreciseFightDuration(hoveredMs - displayAnchorMs);
      track.classList.add('show-hover-time');
    });
    track.addEventListener('mouseleave', () => track.classList.remove('show-hover-time'));
    track.append(hoverLine, hoverTime);
    trackWrap.append(track);
    row.append(identity, trackWrap);
    return row;
  }

  function createPlayerActionTimelinePreview(
    report,
    fight,
    playerName,
    startMs,
    endMs,
    { windowStartMs = null, windowEndMs = null } = {},
  ) {
    const fightDuration = getFightDuration(fight);
    const clippedStartMs = Math.max(0, Number(startMs) || 0);
    const clippedEndMs = Math.min(fightDuration, Number(endMs) || fightDuration);
    const row = createPlayerActionsPullRow(
      report,
      fight,
      playerName,
      clippedStartMs,
      clippedEndMs,
      0,
      { selectedAbilityIds: new Set(), hideUnhighlighted: false },
      null,
      true,
    );
    row.classList.add('mitigation-player-actions-row');
    row.style.setProperty('--player-actions-identity-width', '132px');
    row.style.setProperty('--player-actions-track-width', '560px');
    const identity = row.querySelector('.player-actions-pull');
    identity?.replaceChildren();
    const player = document.createElement('strong');
    player.textContent = playerName;
    const range = document.createElement('span');
    range.textContent = `${formatPreciseFightDuration(clippedStartMs)}–${formatPreciseFightDuration(clippedEndMs)}`;
    identity?.append(player, range);
    const track = row.querySelector('.player-actions-track');
    const appendWindowTick = (timestamp, kind, label) => {
      const elapsedMs = Number(timestamp);
      if (!track || !Number.isFinite(elapsedMs)
        || elapsedMs < clippedStartMs || elapsedMs > clippedEndMs) return;
      const tick = document.createElement('span');
      tick.className = `mitigation-window-tick ${kind}`;
      tick.style.left = `${((elapsedMs - clippedStartMs) / (clippedEndMs - clippedStartMs)) * 100}%`;
      tick.title = `${label} · ${formatPreciseFightDuration(elapsedMs)}`;
      tick.setAttribute('aria-label', tick.title);
      track.append(tick);
    };
    appendWindowTick(windowStartMs, 'start', 'Window begins');
    appendWindowTick(windowEndMs, 'end', 'Window ends');
    return row;
  }
  
  function getTrackedPlayerActionTimingDescription(report, fight, state, playerName, action, elapsedMs) {
    if (action.eventType === 'begincast') return null;
    const abilityMitigations = getDancingMadMitigations().filter((mitigation) => (
      Number(mitigation.abilityId) === Number(action.abilityId)
    ));
    if (abilityMitigations.length === 0) return null;
  
    const fightKey = `${report.code}:${fight.id}`;
    const tanksSwapped = swappedTankAssignmentsByFight.get(fightKey) === true;
    const tankSlots = tanksSwapped
      ? { MT: state?.tankSlots?.OT ?? null, OT: state?.tankSlots?.MT ?? null }
      : state?.tankSlots;
    const partySlots = mapPartyMembersToPlanSlots(state?.partyMembers ?? [], tankSlots);
    const player = (state?.partyMembers ?? []).find((member) => member.name === playerName);
    const assignedSlots = PARTY_SLOT_ORDER.filter((slot) => partySlots.get(slot)?.name === playerName);
    const phaseStarts = resolveEncounterPhaseStarts(
      DANCING_MAD_ENCOUNTER_NAME,
      fight,
      state?.phaseReferenceEvents ?? [],
    );
    const windows = abilityMitigations
      .filter((mitigation) => assignedSlots.includes(mitigation.assignedTo))
      .filter((mitigation) => {
        const requiredJobs = getMitigationJobs(mitigation);
        return requiredJobs.length === 0 || requiredJobs.includes(player?.job);
      })
      .map((mitigation) => {
        const phaseStartMs = phaseStarts.get(Number(mitigation.phase));
        if (!Number.isFinite(phaseStartMs)) return null;
        return {
          mitigation,
          startMs: phaseStartMs + Number(mitigation.startElapsedSeconds) * 1000,
          endMs: phaseStartMs + Number(mitigation.endElapsedSeconds) * 1000,
        };
      })
      .filter(Boolean)
      .filter((window) => window.startMs <= getFightDuration(fight))
      .sort((first, second) => first.startMs - second.startMs || first.endMs - second.endMs);
  
    const associatedWindow = windows
      .map((window, index) => ({
        ...window,
        index,
        distanceMs: mitigationCastDistance(elapsedMs, window.startMs, window.endMs),
      }))
      .filter((window) => window.distanceMs <= MITIGATION_GRACE_SECONDS * 1000)
      .sort((first, second) => first.distanceMs - second.distanceMs)[0] ?? null;
  
    let timingText = "Didn't enter into any window";
    if (associatedWindow && elapsedMs < associatedWindow.startMs) {
      timingText = `${formatTooltipSeconds((associatedWindow.startMs - elapsedMs) / 1000)} early`;
    } else if (associatedWindow && elapsedMs > associatedWindow.endMs) {
      timingText = `${formatTooltipSeconds((elapsedMs - associatedWindow.endMs) / 1000)} late`;
    } else if (associatedWindow) {
      timingText = `On time (${formatTooltipSeconds((elapsedMs - associatedWindow.startMs) / 1000)} through ${formatTooltipSecondAdjective((associatedWindow.endMs - associatedWindow.startMs) / 1000)} window)`;
    }
  
    if (action.ability === 'Dia') return timingText;
    const cooldownSeconds = getMitigationCooldowns().get(action.ability);
    if (!Number.isFinite(cooldownSeconds) || cooldownSeconds <= 0) return timingText;
    const nextWindow = associatedWindow
      ? windows[associatedWindow.index + 1]
      : windows.find((window) => window.startMs > elapsedMs);
    if (!nextWindow) return timingText;
  
    const cooldownEndMs = elapsedMs + cooldownSeconds * 1000;
    if (cooldownEndMs <= nextWindow.startMs) return timingText;
    if (cooldownEndMs <= nextWindow.endMs) {
      return `${timingText}. Caused the mit to be on cooldown until ${formatTooltipSeconds((nextWindow.endMs - cooldownEndMs) / 1000)} before the next window's maximum.`;
    }
    return `${timingText}. Caused the mit to be on cooldown until ${formatTooltipSeconds((cooldownEndMs - nextWindow.endMs) / 1000)} after the next window's maximum.`;
  }
  
  function formatTooltipSeconds(seconds) {
    const rounded = Math.round(Math.max(0, Number(seconds) || 0) * 10) / 10;
    const value = Number.isInteger(rounded) ? rounded.toFixed(0) : rounded.toFixed(1);
    return `${value} ${rounded === 1 ? 'second' : 'seconds'}`;
  }
  
  function formatTooltipSecondAdjective(seconds) {
    const rounded = Math.round(Math.max(0, Number(seconds) || 0) * 10) / 10;
    const value = Number.isInteger(rounded) ? rounded.toFixed(0) : rounded.toFixed(1);
    return `${value}-second`;
  }
  
  function createPlayerActionIcon(action, elapsedMs, timingDescription = null) {
    const eventSuffix = action.eventType === 'begincast' ? ' · begins' : '';
    const timingSuffix = timingDescription ? ` · ${timingDescription}` : '';
    const label = `${action.ability}${eventSuffix} · ${formatPreciseFightDuration(elapsedMs)}${timingSuffix}`;
    if (!action.icon || isUnknownFflogsStatus(action.ability, action.icon)) {
      const fallback = createFightEventStatusFallback(label);
      fallback.classList.add('player-action-icon');
      return fallback;
    }
    const icon = document.createElement('img');
    icon.className = 'player-action-icon';
    icon.src = action.icon;
    icon.alt = '';
    icon.loading = 'lazy';
    attachFightEventStatusTooltip(icon, label);
    icon.addEventListener('error', () => {
      const fallback = createFightEventStatusFallback(label);
      fallback.classList.add('player-action-icon');
      icon.replaceWith(fallback);
    }, { once: true });
    return icon;
  }
  
  function formatPreciseFightDuration(milliseconds) {
    const totalSeconds = Math.max(0, Number(milliseconds) || 0) / 1000;
    const minutes = Math.floor(totalSeconds / 60);
    const seconds = totalSeconds - minutes * 60;
    return `${minutes}:${seconds.toFixed(1).padStart(4, '0')}`;
  }
  
  return {
    clearSpecialHardcodedViewState,
    getAnalyzerSelection: (reportCode) => reportSpecialHardcodedViewStates.get(reportCode),
    createPlayerActionTimelinePreview,
    showReportPlayerActionsOverview,
    showSpecialHardcodedViews,
  };
}

