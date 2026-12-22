import Fastify from 'fastify';
import cors from '@fastify/cors';
import { PassThrough } from 'node:stream';
import { existsSync } from 'node:fs';
import { z } from 'zod';
import { loadEnv } from './env.js';
import { loadConfig, saveConfig, ConfigSchema, ShiftRangeSchema, type Config, type Person } from './config.js';
import { JiraClient } from './clients/jira.js';
import { GithubClient } from './clients/github.js';
import { collectCommits } from './core/collect.js';
import { localDay } from './core/dates.js';
import { addHoliday, removeHoliday } from './core/holidays.js';
import { FactorialClient } from './clients/factorial.js';
import { buildPlan, workdaySecondsFor } from './core/distribute.js';
import { resolveDaysOff, timeOffViolation, type DayOff } from './core/timeoff.js';
import { applyPlan } from './core/impute.js';
import { planAttendance, localInstant, parseRanges, checkTimes, type PlannedShift } from './core/attendance.js';
import { listLinks, upsertLink, deleteLink, getLastLoggedDate, linkKey, recordShift, listRecordedShifts } from './store.js';
import { WEB_DIST_DIR } from './paths.js';
import type { Plan } from './types.js';

const env = loadEnv();
const jira = new JiraClient(env);
const github = new GithubClient(env);
const factorial = env.factorialApiKey ? new FactorialClient(env.factorialApiKey) : null;

const app = Fastify({ logger: true });
await app.register(cors, { origin: true });

// ---------------------------------------------------------------------------
// Static assets — served in production when web/dist exists.
// In dev the Vite dev-server handles the frontend; the proxy forwards /api calls
// to this process, so registering static files is safe but unnecessary.
// ---------------------------------------------------------------------------
if (existsSync(WEB_DIST_DIR)) {
  // @fastify/static is listed as a production dependency so it is always
  // available inside the Docker image.
  const { default: staticPlugin } = await import('@fastify/static');
  await app.register(staticPlugin, {
    root: WEB_DIST_DIR,
    // Do NOT prefix with /api so that the SPA root is served at /.
    prefix: '/',
    // Fall back to index.html for client-side routing (SPA mode).
    wildcard: false,
  });

  // Catch-all: for any non-/api path that is not a physical file, serve the
  // SPA shell so client-side routing works after a hard refresh.
  app.setNotFoundHandler((_req, reply) => {
    reply.sendFile('index.html');
  });
}

const DateStr = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Formato esperado YYYY-MM-DD');

interface TimeOffLookup {
  /** Undefined when Factorial is disabled or could not be consulted. */
  daysOff?: Map<string, DayOff>;
  /** Why time off is missing, when it is enabled but unavailable. */
  notices: string[];
}

/**
 * Looks up one person's time off in Factorial for [from, to]. With
 * `factorial.enabled` off it does nothing, so the app behaves as it did before.
 */
async function loadDaysOff(config: Config, person: Person, from: string, to: string): Promise<TimeOffLookup> {
  if (!config.factorial.enabled) return { notices: [] };
  if (!factorial) {
    return { notices: ['Factorial is enabled in the config but FACTORIAL_API_KEY is not set. Time off was not applied.'] };
  }
  try {
    const employee = await factorial.findEmployee(person.emails);
    if (!employee) {
      return { notices: [`Factorial: no employee matches the emails of '${person.id}'. Time off was not applied.`] };
    }
    const [leaves, companyHolidays] = await Promise.all([
      factorial.listLeaves(employee.id, from, to),
      employee.locationId !== null
        ? factorial.listCompanyHolidays(employee.locationId, from, to)
        : Promise.resolve([]),
    ]);
    return {
      daysOff: resolveDaysOff(leaves, companyHolidays, from, to, (date) => workdaySecondsFor(config, date)),
      notices: [],
    };
  } catch (err) {
    return { notices: [`${(err as Error).message}. Time off was not applied.`] };
  }
}

app.get('/api/health', async () => ({ ok: true }));

app.get('/api/me', async () => {
  const me = await jira.getMyself();
  return { jira: me, githubOrg: github.org };
});

app.get('/api/config', async () => loadConfig(env.configPath));

app.put('/api/config', async (req, reply) => {
  const parsed = ConfigSchema.safeParse(req.body);
  if (!parsed.success) {
    reply.code(400);
    return { error: 'Invalid config', issues: parsed.error.issues };
  }
  return saveConfig(env.configPath, parsed.data);
});

// Marks one day as a holiday (or takes it back) from the Worklog page, saved in
// config.yaml next to the ranges set on the Config page.
const HolidayBody = z.object({ date: DateStr });

app.post('/api/holidays', async (req, reply) => {
  const parsed = HolidayBody.safeParse(req.body);
  if (!parsed.success) {
    reply.code(400);
    return { error: 'Invalid parameters', issues: parsed.error.issues };
  }
  const config = await loadConfig(env.configPath);
  return saveConfig(env.configPath, { ...config, holidays: addHoliday(config.holidays, parsed.data.date) });
});

app.delete('/api/holidays', async (req, reply) => {
  const parsed = HolidayBody.safeParse(req.body);
  if (!parsed.success) {
    reply.code(400);
    return { error: 'Invalid parameters', issues: parsed.error.issues };
  }
  const config = await loadConfig(env.configPath);
  return saveConfig(env.configPath, { ...config, holidays: removeHoliday(config.holidays, parsed.data.date) });
});

const PreviewBody = z.object({
  person: z.string().min(1),
  from: DateStr,
  to: DateStr,
  tempLinks: z.array(z.object({ repo: z.string(), branch: z.string(), ticket: z.string() })).optional(),
});

app.post('/api/preview', async (req, reply) => {
  const parsed = PreviewBody.safeParse(req.body);
  if (!parsed.success) {
    reply.code(400);
    return { error: 'Invalid parameters', issues: parsed.error.issues };
  }
  const { person: personId, from, to, tempLinks } = parsed.data;
  const config = await loadConfig(env.configPath);
  const person = config.people.find((p) => p.id === personId);
  if (!person) {
    reply.code(400);
    return { error: `Person '${personId}' not found in config.people` };
  }
  if (!person.githubLogin && person.emails.length === 0) {
    reply.code(400);
    return { error: `Person '${personId}' has no githubLogin or emails to attribute commits` };
  }

  const stream = new PassThrough();
  reply
    .header('Content-Type', 'text/event-stream')
    .header('Cache-Control', 'no-cache')
    .header('Connection', 'keep-alive')
    .send(stream);

  const send = (event: object) => stream.write(`data: ${JSON.stringify(event)}\n\n`);

  try {
    send({ type: 'progress', message: 'Checking existing Jira worklogs…' });
    const me = await jira.getMyself();
    const existingIssues = await jira.searchWorklogIssues(me.accountId, from, to);
    const existingByDay = new Map<string, number>();
    const loggedByDay: Record<string, Array<{ issueKey: string; summary: string; worklogId: string; seconds: number; comment: string }>> = {};
    await Promise.all(
      existingIssues.map(async ({ key, summary }) => {
        const worklogs = await jira.getWorklogsForAuthor(key, me.accountId, from, to);
        for (const wl of worklogs) {
          const date = wl.started.slice(0, 10);
          existingByDay.set(date, (existingByDay.get(date) ?? 0) + wl.timeSpentSeconds);
          (loggedByDay[date] ??= []).push({ issueKey: key, summary, worklogId: wl.id, seconds: wl.timeSpentSeconds, comment: wl.comment });
        }
      }),
    );

    const existingIssuesByDay = new Map<string, Set<string>>();
    for (const [date, entries] of Object.entries(loggedByDay)) {
      existingIssuesByDay.set(date, new Set(entries.map((e) => e.issueKey)));
    }

    // Time off is optional context: if Factorial is unreachable the plan is
    // still built, and the user is told that days off were not applied.
    if (config.factorial.enabled) send({ type: 'progress', message: 'Checking time off in Factorial…' });
    const { daysOff, notices } = await loadDaysOff(config, person, from, to);

    const extraLinks = tempLinks?.length
      ? new Map(tempLinks.map(({ repo, branch, ticket }) => [linkKey(repo, branch), ticket]))
      : undefined;
    const collected = await collectCommits(github, config, person, from, to, (msg) =>
      send({ type: 'progress', message: msg }),
      extraLinks,
    );
    const plan = buildPlan(config, person.id, from, to, collected.commits, existingByDay, existingIssuesByDay, daysOff);
    const commitsByDay: Record<string, Array<{ repo: string; branch: string; ticket: string; message: string; churn: number; unlinked?: boolean }>> = {};
    for (const c of collected.commits) {
      const date = localDay(c.date);
      (commitsByDay[date] ??= []).push({ repo: c.repo, branch: c.branch, ticket: c.ticket ?? '', message: c.message, churn: c.churn });
    }
    for (const c of collected.unlinkedCommits) {
      const date = localDay(c.date);
      (commitsByDay[date] ??= []).push({ repo: c.repo, branch: c.branch, ticket: '', message: c.message, churn: 0, unlinked: true });
    }
    const allLinks = await listLinks();
    const suggestTicket = (repo: string, branch: string): string | undefined =>
      allLinks.find((l) => l.branch === branch && l.repo !== repo)?.ticket;

    send({
      type: 'done',
      plan,
      unlinkedBranches: collected.unlinkedBranches.map((ub) => ({
        ...ub,
        suggestion: suggestTicket(ub.repo, ub.branch),
      })),
      commitsByDay,
      loggedByDay,
      notices,
      stats: {
        reposScanned: collected.reposScanned,
        branchesScanned: collected.branchesScanned,
        commits: collected.commits.length,
      },
    });
  } catch (err) {
    send({ type: 'error', message: (err as Error).message });
  } finally {
    stream.end();
  }
});

// The plan may be edited client-side before submission, so accept it verbatim.
const ImputeBody = z.object({
  person: z.string().min(1),
  plan: z.object({
    person: z.string(),
    from: z.string(),
    to: z.string(),
    days: z.array(
      z.object({
        date: z.string(),
        weekday: z.string(),
        workdaySeconds: z.number(),
        existingSeconds: z.number().default(0),
        entries: z.array(
          z.object({
            date: z.string(),
            issue: z.string(),
            seconds: z.number().int().nonnegative(),
            source: z.enum(['commits', 'recurring', 'fallback']),
            label: z.string().optional(),
            detail: z.string().optional(),
            comment: z.string().optional(),
          }),
        ),
        warnings: z.array(z.string()),
        timeOff: z.array(z.string()).optional(),
      }),
    ),
  }),
});

app.post('/api/impute', async (req, reply) => {
  const parsed = ImputeBody.safeParse(req.body);
  if (!parsed.success) {
    reply.code(400);
    return { error: 'Invalid parameters', issues: parsed.error.issues };
  }
  const plan = parsed.data.plan as Plan;
  const config = await loadConfig(env.configPath);
  if (!config.factorial.enabled) return applyPlan(jira, parsed.data.person, plan);

  // Factorial is the source of truth for days off: re-check it here, because the
  // plan arrives from the browser and may have been edited by hand.
  const person = config.people.find((p) => p.id === parsed.data.person);
  if (!person) {
    reply.code(400);
    return { error: `Person '${parsed.data.person}' not found in config.people` };
  }
  const dates = plan.days.filter((d) => d.entries.some((e) => e.seconds > 0)).map((d) => d.date).sort();
  if (dates.length === 0) return applyPlan(jira, parsed.data.person, plan);
  const { daysOff, notices } = await loadDaysOff(config, person, dates[0]!, dates[dates.length - 1]!);
  if (!daysOff) {
    reply.code(502);
    return { error: `Nothing was logged: time off could not be checked. ${notices.join(' ')}` };
  }

  const blocked: Array<{ date: string; issue: string; reason: string }> = [];
  const allowedDays = plan.days.map((day) => {
    const planned = day.entries.reduce((sum, e) => sum + e.seconds, 0);
    const reason = timeOffViolation(planned, daysOff.get(day.date), workdaySecondsFor(config, day.date));
    if (!reason) return day;
    for (const e of day.entries) {
      if (e.issue && e.seconds > 0) blocked.push({ date: e.date, issue: e.issue, reason });
    }
    return { ...day, entries: [] };
  });
  const result = await applyPlan(jira, parsed.data.person, { ...plan, days: allowedDays });
  return { ...result, skipped: [...blocked, ...result.skipped] };
});

const TimeOffQuery = z.object({ person: z.string().min(1), from: DateStr, to: DateStr });

/** Time off per day, so the month view can show it before a plan is generated. */
app.get('/api/time-off', async (req, reply) => {
  const parsed = TimeOffQuery.safeParse(req.query);
  if (!parsed.success) {
    reply.code(400);
    return { error: 'Invalid parameters', issues: parsed.error.issues };
  }
  const { person: personId, from, to } = parsed.data;
  const config = await loadConfig(env.configPath);
  const person = config.people.find((p) => p.id === personId);
  if (!person) {
    reply.code(400);
    return { error: `Person '${personId}' not found in config.people` };
  }
  const { daysOff, notices } = await loadDaysOff(config, person, from, to);
  return { enabled: config.factorial.enabled, days: Object.fromEntries(daysOff ?? []), notices };
});

const AttendanceBody = z.object({
  person: z.string().min(1),
  from: DateStr,
  to: DateStr,
  /** apply only: the dates the user saw as `create` in the preview. Others are left alone. */
  dates: z.array(DateStr).optional(),
  /** Per-day shifts that replace the template, e.g. {"2026-11-17": ["08:07-14:02", "14:58-17:33"]}. */
  times: z.record(DateStr, z.array(ShiftRangeSchema).min(1)).optional(),
});

/**
 * Builds the attendance plan from Factorial's current data: existing shifts and
 * time off. Throws when Factorial is off or unreachable, because without it
 * there is no way to know which days are already clocked.
 */
async function loadAttendancePlan(
  config: Config,
  person: Person,
  from: string,
  to: string,
  times: Map<string, PlannedShift[]> = new Map(),
) {
  if (!config.factorial.enabled) throw new Error('Factorial is disabled in config.yaml (factorial.enabled)');
  if (!factorial) throw new Error('FACTORIAL_API_KEY is not set');
  const employee = await factorial.findEmployee(person.emails);
  if (!employee) throw new Error(`Factorial: no employee matches the emails of '${person.id}'`);
  const [shifts, timeOff] = await Promise.all([
    factorial.listShifts(employee.id, from, to),
    loadDaysOff(config, person, from, to),
  ]);
  if (!timeOff.daysOff) throw new Error(timeOff.notices.join(' ') || 'Factorial time off is unavailable');
  const days = planAttendance(config, from, to, shifts, timeOff.daysOff, (date) => workdaySecondsFor(config, date), times);
  return { employeeId: employee.id, days };
}

async function attendanceRequest(body: unknown, reply: { code: (n: number) => unknown }) {
  const parsed = AttendanceBody.safeParse(body);
  if (!parsed.success) {
    reply.code(400);
    return { error: 'Invalid parameters', issues: parsed.error.issues } as const;
  }
  const config = await loadConfig(env.configPath);
  const person = config.people.find((p) => p.id === parsed.data.person);
  if (!person) {
    reply.code(400);
    return { error: `Person '${parsed.data.person}' not found in config.people` } as const;
  }
  const times = new Map(Object.entries(parsed.data.times ?? {}).map(([date, ranges]) => [date, parseRanges(ranges)]));
  const problems = checkTimes(config.factorial.schedule, times);
  if (problems.length > 0) {
    reply.code(400);
    return { error: `Invalid times: ${problems.join('; ')}` } as const;
  }
  return { ...parsed.data, config, person, times };
}

/** Which working days are missing their clock-in in Factorial, and what would be created. */
app.post('/api/attendance/preview', async (req, reply) => {
  const request = await attendanceRequest(req.body, reply);
  if ('error' in request) return request;
  try {
    const { days } = await loadAttendancePlan(request.config, request.person, request.from, request.to, request.times);
    return { from: request.from, to: request.to, days };
  } catch (err) {
    reply.code(502);
    return { error: (err as Error).message };
  }
});

/**
 * Creates the template shifts for the `create` days of a freshly built plan,
 * limited to `dates` when given. The plan is rebuilt here, not taken from the
 * client, so a day clocked in by hand since the preview is never doubled.
 */
app.post('/api/attendance/apply', async (req, reply) => {
  const request = await attendanceRequest(req.body, reply);
  if ('error' in request) return request;
  let plan;
  try {
    plan = await loadAttendancePlan(request.config, request.person, request.from, request.to, request.times);
  } catch (err) {
    reply.code(502);
    return { error: `${(err as Error).message}. Nothing was sent to Factorial.` };
  }
  const wanted = request.dates ? new Set(request.dates) : null;
  const created: Array<{ date: string; clockIn: string; clockOut: string; id: string }> = [];
  const skipped: Array<{ date: string; reason: string }> = [];
  const failed: Array<{ date: string; clockIn: string; error: string }> = [];
  for (const day of plan.days) {
    if (wanted && !wanted.has(day.date)) continue;
    if (day.status !== 'create') {
      if (wanted) skipped.push({ date: day.date, reason: day.reason ?? day.status });
      continue;
    }
    for (const shift of day.shifts) {
      try {
        const res = await factorial!.createShift({
          employeeId: plan.employeeId,
          date: day.date,
          clockIn: localInstant(day.date, shift.clockIn),
          clockOut: localInstant(day.date, shift.clockOut),
        });
        await recordShift({ person: request.person.id, date: day.date, ...shift, shiftId: res.id, createdAt: new Date().toISOString() });
        created.push({ date: day.date, ...shift, id: res.id });
      } catch (err) {
        failed.push({ date: day.date, clockIn: shift.clockIn, error: (err as Error).message });
        break; // do not leave a day with its afternoon but not its morning
      }
    }
  }
  return { created, skipped, failed };
});

/** Shifts this app created in Factorial (it leaves no trace there), newest last. */
app.get('/api/attendance/created', async (req) => {
  const person = (req.query as { person?: string }).person;
  return listRecordedShifts(person);
});

app.get('/api/links', async () => listLinks());

app.get('/api/last-logged-date', async (req, reply) => {
  const { person = '', before } = req.query as Record<string, string>;
  if (!person) { reply.code(400); return { error: 'person required' }; }

  // Check local ledger first (fast)
  const localDate = await getLastLoggedDate(person, before || undefined);
  if (localDate) return { date: localDate };

  // Fall back to Jira: scan the last 90 days ending before `before` (or today)
  try {
    const me = await jira.getMyself();
    const to = before
      ? new Date(new Date(before).getTime() - 86_400_000).toISOString().slice(0, 10)
      : new Date().toISOString().slice(0, 10);
    const from = new Date(new Date(to).getTime() - 90 * 86_400_000).toISOString().slice(0, 10);
    const issues = await jira.searchWorklogIssues(me.accountId, from, to);
    let lastDate: string | null = null;
    await Promise.all(
      issues.map(async ({ key }) => {
        const worklogs = await jira.getWorklogsForAuthor(key, me.accountId, from, to);
        for (const wl of worklogs) {
          const d = wl.started.slice(0, 10);
          if (!lastDate || d > lastDate) lastDate = d;
        }
      }),
    );
    return { date: lastDate };
  } catch {
    return { date: null };
  }
});

const LinkBody = z.object({ repo: z.string().min(1), branch: z.string().min(1), ticket: z.string().min(1) });

const WorklogCommentBody = z.object({
  issueKey: z.string().min(1),
  worklogId: z.string().min(1),
  comment: z.string(),
});

app.put('/api/worklog-comment', async (req, reply) => {
  const parsed = WorklogCommentBody.safeParse(req.body);
  if (!parsed.success) {
    reply.code(400);
    return { error: 'Invalid parameters', issues: parsed.error.issues };
  }
  const { issueKey, worklogId, comment } = parsed.data;
  await jira.updateWorklogComment(issueKey, worklogId, comment);
  return { ok: true };
});

const UpdateWorklogBody = z.object({
  issueKey: z.string().min(1),
  worklogId: z.string().min(1),
  seconds: z.number().int().positive(),
  comment: z.string(),
});

app.put('/api/worklog', async (req, reply) => {
  const parsed = UpdateWorklogBody.safeParse(req.body);
  if (!parsed.success) {
    reply.code(400);
    return { error: 'Invalid parameters', issues: parsed.error.issues };
  }
  const { issueKey, worklogId, seconds, comment } = parsed.data;
  await jira.updateWorklog(issueKey, worklogId, seconds, comment);
  return { ok: true };
});

const DeleteWorklogBody = z.object({ issueKey: z.string().min(1), worklogId: z.string().min(1) });

app.delete('/api/worklog', async (req, reply) => {
  const parsed = DeleteWorklogBody.safeParse(req.body);
  if (!parsed.success) {
    reply.code(400);
    return { error: 'Invalid parameters', issues: parsed.error.issues };
  }
  await jira.deleteWorklog(parsed.data.issueKey, parsed.data.worklogId);
  return { ok: true };
});

app.post('/api/links', async (req, reply) => {
  const parsed = LinkBody.safeParse(req.body);
  if (!parsed.success) {
    reply.code(400);
    return { error: 'Invalid parameters', issues: parsed.error.issues };
  }
  const { repo, branch, ticket } = parsed.data;
  return upsertLink(repo, branch, ticket.toUpperCase());
});

const DeleteLinkBody = z.object({ repo: z.string().min(1), branch: z.string().min(1) });

app.delete('/api/links', async (req, reply) => {
  const parsed = DeleteLinkBody.safeParse(req.body);
  if (!parsed.success) {
    reply.code(400);
    return { error: 'Invalid parameters', issues: parsed.error.issues };
  }
  await deleteLink(parsed.data.repo, parsed.data.branch);
  return { ok: true };
});

const LoggedQuery = z.object({ from: DateStr, to: DateStr });

app.get('/api/logged', async (req, reply) => {
  const parsed = LoggedQuery.safeParse(req.query);
  if (!parsed.success) {
    reply.code(400);
    return { error: 'Invalid parameters', issues: parsed.error.issues };
  }
  const { from, to } = parsed.data;
  const me = await jira.getMyself();
  const issues = await jira.searchWorklogIssues(me.accountId, from, to);

  const dayMap = new Map<string, Array<{ issue: string; summary: string; seconds: number; comment: string; worklogId: string }>>();
  await Promise.all(
    issues.map(async ({ key, summary }) => {
      const worklogs = await jira.getWorklogsForAuthor(key, me.accountId, from, to);
      for (const wl of worklogs) {
        const date = wl.started.slice(0, 10);
        if (date < from || date > to) continue;
        const entries = dayMap.get(date) ?? [];
        entries.push({ issue: key, summary, seconds: wl.timeSpentSeconds, comment: wl.comment, worklogId: wl.id });
        dayMap.set(date, entries);
      }
    }),
  );

  const days = [...dayMap.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([date, entries]) => ({
      date,
      entries: entries.sort((a, b) => a.issue.localeCompare(b.issue)),
      totalSeconds: entries.reduce((s, e) => s + e.seconds, 0),
    }));

  return { days, totalSeconds: days.reduce((s, d) => s + d.totalSeconds, 0) };
});

// ---------------------------------------------------------------------------
// Bind — use HOST=0.0.0.0 inside Docker so the port is reachable from outside
// the container. Defaults to 127.0.0.1 for local development (safe default).
// ---------------------------------------------------------------------------
const host = process.env['HOST'] ?? '127.0.0.1';

app
  .listen({ port: env.port, host })
  .then(() => app.log.info(`Server ready at http://${host}:${env.port}`))
  .catch((err) => {
    app.log.error(err);
    process.exit(1);
  });
