import express from "express";
import { healthRouter } from "./health.js";
import { GameNotFoundError, getGame, getLiveGame } from "./game.js";
import { SUPPORTED_LEAGUES } from "./constants.js";
import {
    LeaguePositionType,
    type ILeagueStanding,
    type ITeam,
    type ITeamFixture,
    type ITeamSimple
} from "./interfaces.js";
import type {
    IEspnTeamResponse,
    IEspnTeamDetailResponse,
    IEspnStandingsResponse,
    IEspnScheduleResponse,
    IEspnTeamEventsResponse,
    IEspnCoreEventResponse
} from "./espn-interfaces.js";

export const app = express();

app.use((req, res, next) => {
    res.setHeader("Access-Control-Allow-Origin", "http://127.0.0.1:8765");
    next();
});

app.use(express.json());
app.use("/health", healthRouter);

const leagueTeamsCache = new Map<string, { teams: ITeam[]; expiresAt: number }>();
const LEAGUE_TEAMS_CACHE_TTL_MS = 6 * 60 * 60 * 1000;

const leagueSeasonCache = new Map<string, { year: number; expiresAt: number }>();
const LEAGUE_SEASON_CACHE_TTL_MS = 60 * 60 * 1000;

async function getLeagueSeasonYear(leagueSlug: string): Promise<number> {
    const cached = leagueSeasonCache.get(leagueSlug);
    if (cached && cached.expiresAt > Date.now()) return cached.year;

    // ESPN's season identifier follows the league, not the UTC calendar year.
    const response = await fetch(
        `https://sports.core.api.espn.com/v2/sports/soccer/leagues/${encodeURIComponent(leagueSlug)}`,
        { signal: AbortSignal.timeout(10000) }
    );
    if (!response.ok) throw new Error("ESPN league season lookup failed");
    const data: { season?: { year?: unknown } } | null = await response.json();
    const year = data?.season?.year;
    if (typeof year !== "number" || !Number.isInteger(year) || year < 1900 || year > 9999) {
        throw new Error("Invalid ESPN league season");
    }

    leagueSeasonCache.set(leagueSlug, { year, expiresAt: Date.now() + LEAGUE_SEASON_CACHE_TTL_MS });
    return year;
}

async function getLeagueTeams(leagueSlug: string): Promise<ITeam[]> {
    const cached = leagueTeamsCache.get(leagueSlug);
    if (cached && cached.expiresAt > Date.now()) return cached.teams;

    const response = await fetch(
        `https://site.api.espn.com/apis/site/v2/sports/soccer/${encodeURIComponent(leagueSlug)}/teams`,
        { signal: AbortSignal.timeout(10000) }
    );
    if (!response.ok) throw new Error("ESPN team list failed");
    const data: IEspnTeamResponse = await response.json();
    const teams: ITeam[] = data.sports?.flatMap(
        (sport) => sport.leagues?.flatMap(
            (entry) => entry.teams?.flatMap(({ team }) =>
                team?.id && team.name
                    ? [{ id: team.id, name: team.name, abbreviation: team.abbreviation ?? null, logos: team.logos ?? [] }]
                    : []
            ) ?? []
        ) ?? []
    ) ?? [];
    leagueTeamsCache.set(leagueSlug, { teams, expiresAt: Date.now() + LEAGUE_TEAMS_CACHE_TTL_MS });
    return teams;
}

/**
 * GET /api/leagues
 * Lists the domestic leagues supported by FootyPal.
 * Returns an array of { name, slug, ref }; use the slug to request a league's teams.
 */
app.get("/api/leagues", (_req, res) => {
    res.json(SUPPORTED_LEAGUES);
});

/**
 * GET /api/leagues/:slug/teams
 * Fetches teams for a supported ESPN league slug, such as eng.1.
 * Returns an array of { id, name, abbreviation, logos }; IDs are numeric strings.
 * Returns 404 for an unsupported league and 502 if ESPN cannot supply the data.
 */
app.get("/api/leagues/:slug/teams", async (req, res) => {
    const league = SUPPORTED_LEAGUES.find(({ slug }) => slug === req.params.slug);

    if (!league) {
        res.status(404).json({ error: "League not found" });
        return;
    }

    try {
        res.json(await getLeagueTeams(league.slug));
    } catch {
        res.status(502).json({ error: "Unable to retrieve teams from ESPN" });
    }
});

/**
 * GET /api/teams/:teamId
 * Fetches a team's profile, branding, venue, league standings and season fixtures.
 * The league is resolved from the supported league rosters if ESPN's team profile
 * default league is stale.
 * Returns compact home/away team objects in previousMatches, upcomingFixtures and
 * liveGame. Completed/live matches include available scores; liveGame is otherwise null.
 * Previous matches are newest first; upcoming fixtures are soonest first.
 * Returns 400 for a nonnumeric ID, 404 for a missing team and 502 for ESPN failures.
 */
app.get("/api/teams/:teamId", async (req, res) => {
    if (!/^\d+$/.test(req.params.teamId)) {
        res.status(400).json({ error: "Team ID must be numeric" });
        return;
    }

    try {
        const response = await fetch(
            `http://sports.core.api.espn.com/v2/sports/soccer/teams/${encodeURIComponent(req.params.teamId)}`,
            { signal: AbortSignal.timeout(10000) }
        );

        if (response.status === 404) {
            res.status(404).json({ error: "Team not found" });
            return;
        }
        if (!response.ok) throw new Error("ESPN team details failed");
        const data: IEspnTeamDetailResponse = await response.json();
        const team = data;
        if (!team?.id) throw new Error("Invalid ESPN team details");
        const color = (value?: string) => (value && /^[0-9a-f]{6}$/i.test(value) ? `#${value}` : null);

        const defaultLeagueSlug = team.defaultLeague?.$ref?.match(/\/leagues\/([^/?]+)/)?.[1];
        let leagueSlug = defaultLeagueSlug ?? "";
        let leagueTeamOptions: ITeam[] = leagueSlug ? await getLeagueTeams(leagueSlug) : [];
        if (!leagueTeamOptions.some(({ id }) => id === team.id)) {
            const otherLeagues = await Promise.all(SUPPORTED_LEAGUES
                .filter(({ slug }) => slug !== defaultLeagueSlug)
                .map(async (league) => {
                    try {
                        return { slug: league.slug, teams: await getLeagueTeams(league.slug) };
                    } catch {
                        return null;
                    }
                }));
            const actualLeague = otherLeagues.find((candidate) => candidate?.teams.some(({ id }) => id === team.id));
            if (actualLeague) {
                leagueSlug = actualLeague.slug;
                leagueTeamOptions = actualLeague.teams;
            }
        }
        const liveGame = leagueSlug ? await getLiveGame(team.id, leagueSlug) : null;
        let standings: ILeagueStanding[] = [];
        if (leagueSlug) {
            const standingsResponse = await fetch(
                `https://site.api.espn.com/apis/v2/sports/soccer/${encodeURIComponent(leagueSlug)}/standings`,
                { signal: AbortSignal.timeout(10000) }
            );
            if (!standingsResponse.ok) throw new Error("ESPN league standings failed");
            const standingsData: IEspnStandingsResponse = await standingsResponse.json();
            const groups = standingsData.children?.flatMap((group) => [group, ...(group.children ?? [])]) ?? [];
            const entries = [
                ...(standingsData.standings?.entries ?? []),
                ...groups.flatMap((group) => group.standings?.entries ?? [])
            ];
            const positionType = (description?: string): LeaguePositionType => {
                if (!description) return LeaguePositionType.NONE;
                const text = description.toLowerCase();
                if (text.includes("relegat")) return LeaguePositionType.RELEGATION;
                if (text.includes("champions league")) return LeaguePositionType.CHAMPIONS_LEAGUE;
                if (text.includes("europa league")) return LeaguePositionType.EUROPA_LEAGUE;
                if (text.includes("conference league")) return LeaguePositionType.CONFERENCE_LEAGUE;
                if (text.includes("playoff") || text.includes("play-off")) return LeaguePositionType.PLAYOFF;
                if (text.includes("promotion")) return LeaguePositionType.PROMOTION;
                return LeaguePositionType.OTHER;
            };
            const statValue = (entry: (typeof entries)[number], name: string) =>
                entry.stats?.find((stat) => stat.name === name)?.value ?? 0;
            standings = entries.flatMap((entry) => {
                const teamName = entry.team?.displayName ?? entry.team?.name;
                const position = entry.note?.rank ?? statValue(entry, "rank");
                if (!teamName || !position) return [];
                return [
                    {
                        position,
                        positionType: positionType(entry.note?.description),
                        teamName,
                        gamesPlayed: statValue(entry, "gamesPlayed"),
                        won: statValue(entry, "wins"),
                        drew: statValue(entry, "ties"),
                        lost: statValue(entry, "losses"),
                        goalsFor: statValue(entry, "pointsFor"),
                        goalsAgainst: statValue(entry, "pointsAgainst"),
                        goalDifference: statValue(entry, "pointDifferential"),
                        points: statValue(entry, "points")
                    }
                ];
            });
        }

        const previousMatches: ITeamFixture[] = [];
        const upcomingFixtures: ITeamFixture[] = [];
        if (leagueSlug) {
            const season = await getLeagueSeasonYear(leagueSlug);
            const teamsById = new Map<string, ITeamSimple>();
            for (const item of leagueTeamOptions) {
                teamsById.set(item.id, {
                    id: item.id,
                    name: item.name,
                    abbreviation: item.abbreviation,
                    logo: item.logos.find((logo) => logo.rel?.includes("default"))?.href ?? item.logos[0]?.href ?? null
                });
            }

            const scheduleResponse = await fetch(
                `https://site.api.espn.com/apis/site/v2/sports/soccer/${encodeURIComponent(leagueSlug)}/teams/${encodeURIComponent(team.id)}/schedule?season=${season}&seasontype=1`,
                { signal: AbortSignal.timeout(10000) }
            );
            if (!scheduleResponse.ok) throw new Error("ESPN team schedule failed");
            const schedule: IEspnScheduleResponse = await scheduleResponse.json();
            for (const event of schedule.events ?? []) {
                if (event.id === liveGame?.eventId) continue;
                const competition = event.competitions?.[0];
                const home = competition?.competitors?.find((competitor) => competitor.homeAway === "home");
                const away = competition?.competitors?.find((competitor) => competitor.homeAway === "away");
                if (!home?.id || !away?.id) continue;
                const homeTeam = teamsById.get(home.id);
                const awayTeam = teamsById.get(away.id);
                if (!homeTeam || !awayTeam) continue;
                const fixture: ITeamFixture = { eventId: event.id, date: event.date ?? null, homeTeam, awayTeam };
                const completed =
                    competition?.status?.type?.completed ??
                    (event.date ? new Date(event.date).getTime() < Date.now() : false);
                if (completed) {
                    fixture.homeTeamGoals = typeof home.score === "object" ? home.score.value : Number(home.score ?? 0);
                    fixture.awayTeamGoals = typeof away.score === "object" ? away.score.value : Number(away.score ?? 0);
                    previousMatches.push(fixture);
                } else if (event.date && new Date(event.date).getTime() > Date.now()) {
                    upcomingFixtures.push(fixture);
                }
            }

            const eventsUrl = `http://sports.core.api.espn.com/v2/sports/soccer/leagues/${encodeURIComponent(leagueSlug)}/seasons/${season}/teams/${encodeURIComponent(team.id)}/events?lang=en&region=us&limit=100`;
            const eventRefsResponse = await fetch(eventsUrl, { signal: AbortSignal.timeout(10000) });
            if (!eventRefsResponse.ok) throw new Error("ESPN league events failed");
            const eventRefs: IEspnTeamEventsResponse = await eventRefsResponse.json();
            const existingFixtureIds = new Set(upcomingFixtures.map(({ eventId }) => eventId));
            const refs = eventRefs.items ?? [];
            for (let index = 0; index < refs.length; index += 8) {
                const events = await Promise.all(
                    refs.slice(index, index + 8).map(async ({ $ref }) => {
                        const response = await fetch($ref, { signal: AbortSignal.timeout(10000) });
                        if (!response.ok) throw new Error("ESPN league event fetch failed");
                        return (await response.json()) as IEspnCoreEventResponse;
                    })
                );
                for (const event of events) {
                    if (event.id === liveGame?.eventId || existingFixtureIds.has(event.id)) continue;
                    if (!event.date || new Date(event.date).getTime() <= Date.now()) continue;
                    const competitors = event.competitions?.[0]?.competitors ?? [];
                    const home = competitors.find((competitor) => competitor.homeAway === "home");
                    const away = competitors.find((competitor) => competitor.homeAway === "away");
                    const homeTeam = home?.id ? teamsById.get(home.id) : undefined;
                    const awayTeam = away?.id ? teamsById.get(away.id) : undefined;
                    if (homeTeam && awayTeam) {
                        upcomingFixtures.push({ eventId: event.id, date: event.date, homeTeam, awayTeam });
                        existingFixtureIds.add(event.id);
                    }
                }
            }
        }

        res.json({
            id: team.id,
            name: team.displayName ?? team.name ?? null,
            shortName: team.shortDisplayName ?? null,
            abbreviation: team.abbreviation ?? null,
            nickname: team.nickname ?? null,
            location: team.location ?? null,
            logos: team.logos ?? [],
            colors: { primary: color(team.color), secondary: color(team.alternateColor) },
            isActive: team.isActive ?? null,
            form: team.form ?? null,
            venue: team.venue
                ? {
                      id: team.venue.id ?? null,
                      name: team.venue.fullName ?? null,
                      city: team.venue.address?.city ?? null,
                      country: team.venue.address?.country ?? null
                  }
                : null,
            leagueRef: SUPPORTED_LEAGUES.find(({ slug }) => slug === leagueSlug)?.ref ?? team.defaultLeague?.$ref ?? null,
            recordRef: team.record?.$ref?.replace(`/leagues/${defaultLeagueSlug}/`, `/leagues/${leagueSlug}/`) ?? null,
            eventsRef: team.events?.$ref?.replace(`/leagues/${defaultLeagueSlug}/`, `/leagues/${leagueSlug}/`) ?? null,
            standings,
            liveGame,
            previousMatches: previousMatches.sort((a, b) => (b.date ?? "").localeCompare(a.date ?? "")),
            upcomingFixtures: upcomingFixtures.sort((a, b) => (a.date ?? "").localeCompare(b.date ?? "")),
            links:
                team.links
                    ?.filter(
                        (link) =>
                            link.href.startsWith("https://") &&
                            link.rel?.some((rel) => ["clubhouse", "schedule", "stats"].includes(rel))
                    )
                    .map(({ href, text }) => ({ href, text: text ?? null })) ?? []
        });
    } catch {
        res.status(502).json({ error: "Unable to retrieve team details from ESPN" });
    }
});

/**
 * GET /api/game/:eventId
 * Fetches a match by numeric ESPN event ID without requiring a league parameter.
 * Returns teams, scores, competition, status/clock, venue, statistics and a goals/cards
 * timeline. Missing optional values are null; scheduled games have null scores.
 * Returns 400 for a nonnumeric ID, 404 for a missing game and 502 for ESPN failures.
 */
app.get("/api/game/:eventId", async (req, res) => {
    if (!/^[0-9]+$/.test(req.params.eventId)) {
        res.status(400).json({ error: "Event ID must be numeric" });
        return;
    }
    try {
        res.json(await getGame(req.params.eventId));
    } catch (error) {
        if (error instanceof GameNotFoundError) {
            res.status(404).json({ error: "Game not found" });
        } else {
            res.status(502).json({ error: "Unable to retrieve game details from ESPN" });
        }
    }
});
