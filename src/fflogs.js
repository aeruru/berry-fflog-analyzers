import { getFflogsAccessToken } from './auth.js';
import {
  FFLOGS_GRAPHQL_ENDPOINT,
  REPORT_LOOKBACK_DAYS,
  REPORT_PAGE_SIZE,
} from './config.js';

const REPORT_LIST_QUERY = `
  query WeeklyReports(
    $userId: Int!
    $startTime: Float
    $endTime: Float
    $limit: Int!
    $page: Int!
  ) {
    reportData {
      reports(
        userID: $userId
        startTime: $startTime
        endTime: $endTime
        limit: $limit
        page: $page
      ) {
        current_page
        last_page
        has_more_pages
        data {
          code
          title
          startTime
          endTime
          zone {
            id
            name
          }
        }
      }
    }
  }
`;

const REPORT_FIGHTS_QUERY = `
  query ReportFights($code: String!) {
    reportData {
      report(code: $code) {
        code
        title
        startTime
        endTime
        zone {
          id
          name
        }
        fights {
          id
          encounterID
          name
          startTime
          endTime
          kill
          bossPercentage
          fightPercentage
          lastPhase
          lastPhaseIsIntermission
          friendlyPlayers
        }
        masterData {
          actors {
            id
            name
            type
            subType
          }
        }
      }
    }
  }
`;

const BASE_FIGHT_EVENT_FILTER = 'type = "death" OR type = "resurrect" OR type = "targetabilityupdate" OR type = "applydebuff" OR type = "refreshdebuff" OR type = "removedebuff" OR type = "applybuff" OR type = "refreshbuff" OR type = "removebuff" OR (type = "absorbed" AND target.disposition = "friendly") OR (type = "damage" AND target.disposition = "friendly") OR (type = "heal" AND target.disposition = "friendly")';
const DEATH_CAUSE_BUFF_NAMES = [
  'Rampart',
  'Guardian',
  'Damnation',
  'Shadowed Vigil',
  'Great Nebula',
];
const FIGHT_EVENTS_QUERY = `
  query FightEvents(
    $code: String!
    $fightIDs: [Int]!
    $filterExpression: String!
    $startTime: Float
    $endTime: Float
  ) {
    reportData {
      report(code: $code) {
        masterData {
          actors {
            id
            name
            type
            subType
          }
          abilities {
            gameID
            name
            icon
          }
        }
        fights(fightIDs: $fightIDs) {
          id
          startTime
          endTime
          friendlyPlayers
        }
        events(
          fightIDs: $fightIDs
          filterExpression: $filterExpression
          includeResources: true
          limit: 10000
          startTime: $startTime
          endTime: $endTime
        ) {
          data
          nextPageTimestamp
        }
      }
    }
  }
`;

export async function queryFflogs(query, variables = {}, { signal } = {}) {
  const accessToken = getFflogsAccessToken();
  if (!accessToken) {
    throw new Error('Not logged in to FFLogs.');
  }

  const response = await fetch(FFLOGS_GRAPHQL_ENDPOINT, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${accessToken}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ query, variables }),
    signal,
  });

  if (response.status === 429) {
    const retryAfter = response.headers.get('retry-after')?.trim();
    const now = Date.now();
    if (retryAfter) {
      const retryAt = /^\d+$/.test(retryAfter)
        ? now + Number(retryAfter) * 1000
        : Date.parse(retryAfter);
      if (Number.isFinite(retryAt) && retryAt > now && retryAt <= 8.64e15) {
        document.dispatchEvent(new CustomEvent('fflogs-rate-limit', { detail: retryAt }));
      }
    }
    throw new Error('FFLogs rate limit reached.');
  }

  if (!response.ok) {
    throw new Error(`FFLogs GraphQL endpoint returned ${response.status}.`);
  }

  const payload = await response.json();
  if (payload.errors?.length) {
    throw new Error(payload.errors.map((error) => error.message).join('; '));
  }

  if (!payload.data) {
    throw new Error('FFLogs returned no GraphQL data.');
  }

  return payload.data;
}

export function fetchCurrentFflogsUser(options) {
  return queryFflogs(`
    query CurrentUser {
      userData {
        currentUser {
          id
          name
        }
      }
    }
  `, {}, options).then((data) => data.userData.currentUser);
}

export async function fetchReportByCode(code, options) {
  const data = await queryFflogs(REPORT_FIGHTS_QUERY, { code }, options);
  return data.reportData.report;
}

export async function fetchFightEventDetails(
  code,
  fightIds,
  mitigationAbilityIds = [],
  phaseEventReferences = [],
  options,
) {
  const normalizedFightIds = (Array.isArray(fightIds) ? fightIds : [fightIds])
    .map(Number)
    .filter(Number.isFinite);
  const mitigationFilters = mitigationAbilityIds
    .filter(Number.isFinite)
    .map((abilityId) => `(type = "cast" AND ability.id = ${abilityId})`);
  const phaseEventFilters = phaseEventReferences.map((reference) => {
    const eventType = String(reference.eventType ?? '').replace(/\s+/g, '').toLowerCase();
    const ability = escapeFflogsFilterString(reference.ability);
    const target = escapeFflogsFilterString(reference.target);
    const conditions = [`type = "${eventType}"`];
    if (ability) conditions.push(`ability.name = "${ability}"`);
    if (target) conditions.push(`target.name = "${target}"`);
    return `(${conditions.join(' AND ')})`;
  });
  const assignmentFilters = [
    '(type = "cast" AND ability.name = "Revolting Ruin III")',
    '(type = "cast" AND source.disposition = "friendly")',
    '(type = "begincast" AND source.disposition = "friendly")',
    '(type = "combatantinfo" AND source.disposition = "friendly")',
  ];
  // Only the defensive statuses used by programmed death explanations are fetched;
  // this keeps the shared fight-event response much smaller than all buff traffic.
  const deathCauseBuffFilters = DEATH_CAUSE_BUFF_NAMES.flatMap((abilityName) => [
    `(type = "applybuff" AND ability.name = "${escapeFflogsFilterString(abilityName)}")`,
    `(type = "refreshbuff" AND ability.name = "${escapeFflogsFilterString(abilityName)}")`,
    `(type = "removebuff" AND ability.name = "${escapeFflogsFilterString(abilityName)}")`,
  ]);
  const bossInvulnerabilityFilters = ['Epic Hero', 'Fated Hero'].flatMap((abilityName) => [
    `(type = "applydebuff" AND ability.name = "${abilityName}")`,
    `(type = "refreshdebuff" AND ability.name = "${abilityName}")`,
    `(type = "removedebuff" AND ability.name = "${abilityName}")`,
  ]);
  const filterExpression = [
    BASE_FIGHT_EVENT_FILTER,
    ...mitigationFilters,
    ...phaseEventFilters,
    ...assignmentFilters,
    ...deathCauseBuffFilters,
    ...bossInvulnerabilityFilters,
  ].join(' OR ');
  let report = null;
  let eventEndTime = null;
  const events = await collectFflogsEventPages(async (startTime) => {
    const data = await queryFflogs(FIGHT_EVENTS_QUERY, {
      code,
      fightIDs: normalizedFightIds,
      filterExpression,
      startTime,
      endTime: eventEndTime,
    }, options);
    const page = data.reportData.report;
    if (!report) report = page;
    if (eventEndTime === null) {
      const fightEndTimes = (page.fights ?? []).map((fight) => Number(fight.endTime));
      eventEndTime = Math.max(...fightEndTimes.filter(Number.isFinite));
      if (!Number.isFinite(eventEndTime)) eventEndTime = null;
    }
    const firstFightStart = Math.min(...(report.fights ?? []).map((fight) => Number(fight.startTime)));
    const nextPage = page.events?.nextPageTimestamp;
    const fraction = nextPage == null ? 1 : (Number(nextPage) - firstFightStart) / (eventEndTime - firstFightStart);
    if (Number.isFinite(fraction)) options?.onEventProgress?.(Math.max(0, Math.min(1, fraction)));
    return page.events;
  });

  return {
    ...report,
    events: {
      ...report.events,
      data: events,
      nextPageTimestamp: null,
    },
  };
}

export async function collectFflogsEventPages(fetchPage) {
  let startTime = null;
  const events = [];
  const seenPageTimestamps = new Set();

  do {
    const page = await fetchPage(startTime);
    events.push(...(page?.data ?? []));
    const nextPageTimestamp = Number(page?.nextPageTimestamp) || null;
    if (nextPageTimestamp !== null) {
      if (seenPageTimestamps.has(nextPageTimestamp)) {
        throw new Error(`FFLogs repeated event page timestamp ${nextPageTimestamp}.`);
      }
      seenPageTimestamps.add(nextPageTimestamp);
    }
    startTime = nextPageTimestamp;
  } while (startTime !== null);

  return events;
}

function escapeFflogsFilterString(value) {
  return String(value ?? '').replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

async function fetchAccountReportIndex(userId, { startTime, endTime } = {}, options) {
  const reports = [];
  let page = 1;

  // FFLogs paginates the user's report index separately from the full fight data.
  // Gather every index page first so the UI never silently omits older reports.
  while (true) {
    const data = await queryFflogs(REPORT_LIST_QUERY, {
      userId: Number(userId),
      startTime,
      endTime,
      limit: REPORT_PAGE_SIZE,
      page,
    }, options);
    const result = data.reportData.reports;
    reports.push(...(result.data ?? []));

    if (!result.has_more_pages && page >= (result.last_page ?? page)) {
      break;
    }

    page += 1;
  }
  return reports.sort((first, second) => second.startTime - first.startTime);
}

export async function findLatestPlayerReport(userId, playerName, isDmuPull, recentReports, onProgress) {
  const checkedCodes = new Set();
  const normalizedName = playerName.toLowerCase();
  async function findMatch(reports) {
    const pending = reports.filter((report) => !checkedCodes.has(report.code));
    let completed = 0;
    onProgress?.({ completed, total: pending.length });
    async function matchReport(report) {
      if (report.fights && !report.fights.some(isDmuPull)) return null;
      const details = userId === null || report.masterData ? report : await fetchReportByCode(report.code);
      const actors = details?.masterData?.actors ?? details?.testActors ?? [];
      const playerIds = new Set(actors
        .filter((actor) => actor.type === 'Player' && actor.name?.toLowerCase() === normalizedName)
        .map((actor) => Number(actor.id)));
      return details?.fights?.some((fight) => isDmuPull(fight)
        && fight.friendlyPlayers?.some((id) => playerIds.has(Number(id)))) ? details : null;
    }
    // Await each newest-first batch before considering older reports.
    for (let index = 0; index < pending.length; index += 4) {
      const matches = await Promise.all(pending.slice(index, index + 4).map(async (report) => {
        const match = await matchReport(report);
        checkedCodes.add(report.code);
        completed += 1;
        onProgress?.({ completed, total: pending.length });
        return match;
      }));
      const newestMatch = matches.find(Boolean);
      if (newestMatch) return newestMatch;
    }
    return null;
  }
  return findMatch([...recentReports].sort((a, b) => b.startTime - a.startTime));
}

export async function fetchWeeklyReports(userId, { cachedReports = [], ...options } = {}) {
  const endTime = Date.now();
  const startTime = endTime - (REPORT_LOOKBACK_DAYS * 24 * 60 * 60 * 1000);
  const reports = await fetchAccountReportIndex(userId, { startTime, endTime }, options);

  // Report-list records do not contain fights. Reuse fight lists for unchanged reports,
  // and hydrate only new or updated reports with a small concurrency cap.
  const cachedReportsByCode = new Map(cachedReports.map((report) => [report.code, report]));
  const hydratedReports = await mapWithConcurrency(reports, 4, async (report) => {
    const cachedReport = cachedReportsByCode.get(report.code);
    if (cachedReport
      && Number(cachedReport.startTime) === Number(report.startTime)
      && Number(cachedReport.endTime) === Number(report.endTime)
      && Array.isArray(cachedReport.fights)) {
      return { ...report, fights: cachedReport.fights };
    }
    const data = await queryFflogs(REPORT_FIGHTS_QUERY, { code: report.code }, options);
    return data.reportData.report;
  });

  return hydratedReports
    .filter((report) => report?.fights?.length > 0)
    .sort((first, second) => second.startTime - first.startTime);
}

async function mapWithConcurrency(items, concurrency, mapper) {
  const results = new Array(items.length);
  let nextIndex = 0;

  // Workers share the next index rather than creating every request at once; this keeps
  // FFLogs traffic bounded while preserving the input order in the result array.
  async function worker() {
    while (nextIndex < items.length) {
      const index = nextIndex;
      nextIndex += 1;
      results[index] = await mapper(items[index], index);
    }
  }

  await Promise.all(
    Array.from({ length: Math.min(concurrency, items.length) }, () => worker()),
  );
  return results;
}
