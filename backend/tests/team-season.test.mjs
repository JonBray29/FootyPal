import { afterEach, beforeEach, expect, jest, test } from '@jest/globals';
import request from 'supertest';

const teamId = '359';
const roster = (...ids) => ({
  sports: [{ leagues: [{ teams: ids.map((id) => ({ team: { id, name: `Team ${id}` } })) }] }],
});
const event = (id, date, completed = false) => ({
  id, date, competitions: [{
    status: { type: { completed } },
    competitors: [{ id: teamId, homeAway: 'home', score: '2' }, { id: '400', homeAway: 'away', score: '1' }],
  }],
});
const previous = event('101', '2026-12-28T15:00:00Z', true);
const upcoming = event('102', '2027-01-02T15:00:00Z');
const coreOnly = event('103', '2027-01-03T15:00:00Z');
const eventRef = (id) => `https://sports.core.api.espn.com/v2/sports/soccer/events/${id}`;

let app;
const RealDate = globalThis.Date;
let now;
const setClock = (time) => { now = RealDate.parse(time); };

beforeEach(async () => {
  jest.resetModules();
  ({ app } = await import('../dist/index.js'));
  setClock('2026-12-31T23:59:59Z');
  globalThis.Date = class extends RealDate {
    constructor(...args) { super(...(args.length ? args : [now])); }
    static now() { return now; }
  };
});

afterEach(() => {
  globalThis.Date = RealDate;
  jest.restoreAllMocks();
});

function mockEspn({ league = 'eng.1', defaultLeague = league, season = 2026, invalidFirst = false } = {}) {
  const lookup = { metadata: [], sites: [], core: [] };
  jest.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = new URL(input);
    const path = url.pathname;
    const ok = (data) => Response.json(data);
    if (path === `/v2/sports/soccer/teams/${teamId}`) {
      return ok({ id: teamId, defaultLeague: { $ref: `/leagues/${defaultLeague}` } });
    }
    const teams = path.match(/\/soccer\/([^/]+)\/teams$/);
    if (teams) return ok(teams[1] === league ? roster(teamId, '400') : roster());
    if (path.endsWith('/scoreboard')) return ok({ events: [] });
    if (path.endsWith('/standings')) return ok({});
    if (path === `/v2/sports/soccer/leagues/${league}`) {
      lookup.metadata.push(league);
      return ok({ season: { year: invalidFirst && lookup.metadata.length === 1 ? null : season } });
    }
    if (path === `/apis/site/v2/sports/soccer/${league}/teams/${teamId}/schedule`) {
      const key = url.searchParams.get('season');
      lookup.sites.push(key);
      return ok({ events: key === String(season) ? [previous, upcoming] : [] });
    }
    const core = path.match(new RegExp(`^/v2/sports/soccer/leagues/${league.replace('.', '\\.')}\/seasons/(\\d+)/teams/${teamId}/events$`));
    if (core) {
      lookup.core.push(core[1]);
      return ok({ items: core[1] === String(season) ? [upcoming, coreOnly].map(({ id }) => ({ $ref: eventRef(id) })) : [] });
    }
    if (url.href === eventRef(upcoming.id)) return ok(upcoming);
    if (url.href === eventRef(coreOnly.id)) return ok(coreOnly);
    throw new Error(`Unexpected ESPN request: ${input}`);
  });
  return lookup;
}

const getTeam = () => request(app).get(`/api/teams/${teamId}`);

test('keeps both fixture feeds on the same ESPN season across midnight UTC', async () => {
  const lookup = mockEspn();
  for (const time of ['2026-12-31T23:59:59Z', '2027-01-01T00:00:00Z']) {
    setClock(time);
    const response = await getTeam();
    expect(response.status).toBe(200);
    expect(response.body.previousMatches).toMatchObject([{ eventId: '101', homeTeamGoals: 2, awayTeamGoals: 1 }]);
    expect(response.body.upcomingFixtures.map(({ eventId }) => eventId)).toEqual(['102', '103']);
  }
  expect(lookup).toEqual({ metadata: ['eng.1'], sites: ['2026', '2026'], core: ['2026', '2026'] });
});

test('uses the team’s resolved league when the profile league is stale', async () => {
  const lookup = mockEspn({ defaultLeague: 'eng.2' });
  setClock('2027-01-01T00:00:00Z');
  expect((await getTeam()).status).toBe(200);
  expect(lookup).toEqual({ metadata: ['eng.1'], sites: ['2026'], core: ['2026'] });
});

test('takes the MLS key from ESPN rather than applying a cross-year rule', async () => {
  const lookup = mockEspn({ league: 'usa.1', season: 2027 });
  setClock('2027-01-01T00:00:00Z');
  expect((await getTeam()).status).toBe(200);
  expect(lookup).toEqual({ metadata: ['usa.1'], sites: ['2027'], core: ['2027'] });
});

test('does not cache malformed metadata or request fixtures using a guessed year', async () => {
  const lookup = mockEspn({ invalidFirst: true });
  expect((await getTeam()).status).toBe(502);
  expect(lookup).toEqual({ metadata: ['eng.1'], sites: [], core: [] });
  expect((await getTeam()).status).toBe(200);
  expect(lookup).toEqual({ metadata: ['eng.1', 'eng.1'], sites: ['2026'], core: ['2026'] });
});
