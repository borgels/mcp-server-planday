import { z } from 'zod/v4';
import { daysBetween } from './values.js';
import { SHIFT_STATUSES, readAllPages, shiftSchema, type PageRead } from './resources.js';
import type { QueryValue, UpstreamClient } from './client.js';

/**
 * The shift overview (planday_shift_overview): every shift between two dates in one fixed form, with the names of
 * the employee, department, employee group and position, the times with the portal's UTC offset, and totals over the
 * whole period (not only the shifts listed). For the everyday questions "who is at work today / this weekend?" and
 * "which shifts are not taken?".
 *
 * Nothing is kept between calls: the names are read for each call and only used to fill in the answer.
 */

/** Shifts read per page, and the most pages read (2,000 shifts). */
const SHIFT_PAGE = 50;
const MAX_SHIFT_PAGES = 40;
/** Pages of 50 read for the names: employees (1,000), and departments, employee groups and positions (500 each). */
const MAX_EMPLOYEE_PAGES = 20;
const MAX_NAME_PAGES = 10;
/** Shifts listed by default; the totals always cover every shift read. */
export const OVERVIEW_DEFAULT_LIMIT = 50;
export const OVERVIEW_MAX_LIMIT = 200;

// ---------------------------------------------------------------------------
// The fixed form of the answer (outputSchema).

const recordId = z.number().int().positive();
const named = z.strictObject({
  id: recordId,
  /** The name in Planday, or null when it could not be read (or the employee is no longer active). */
  name: z.string().nullable(),
});
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const isoInstant = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(Z|[+-]\d{2}:\d{2})$/);
const hhmm = z.string().regex(/^\d{2}:\d{2}$/);
const hours = z.number().min(0);

const overviewShift = z.strictObject({
  id: recordId,
  /** The date the shift belongs to in Planday, YYYY-MM-DD. */
  date: isoDate.nullable(),
  /** Start and end as ISO 8601 with the portal's UTC offset; null when Planday gave no time or no known time zone. */
  start: isoInstant.nullable(),
  end: isoInstant.nullable(),
  /** Start and end as the local clock time in the portal, HH:MM. */
  startTime: hhmm.nullable(),
  endTime: hhmm.nullable(),
  /** Decimal hours from start to end, breaks not subtracted; null without both times. */
  hours: hours.nullable(),
  /** The employee on the shift; null for an open shift (nobody assigned). */
  employee: named.nullable(),
  department: named.nullable(),
  employeeGroup: named.nullable(),
  position: named.nullable(),
  /** Planday's own status code. */
  status: z.enum(SHIFT_STATUSES).nullable(),
});

const overviewDay = z.strictObject({
  date: isoDate,
  shifts: z.number().int().min(0),
  openShifts: z.number().int().min(0),
  hours,
});

export const shiftOverviewOutputShape = {
  /** The dates asked for, both included. */
  period: z.strictObject({ from: isoDate, to: isoDate }),
  /** The portal's time zone (IANA name) as Planday gives it on the shifts; null when none or not a known zone. */
  timeZone: z.string().nullable(),
  /** False when not every shift or name could be read: a page failed, or the most pages were read. */
  complete: z.boolean(),
  /** Over every shift read in the period, not only those listed. */
  totals: z.strictObject({
    shifts: z.number().int().min(0),
    /** Shifts with nobody assigned. */
    openShifts: z.number().int().min(0),
    /** Shifts that are still drafts (not published). */
    draftShifts: z.number().int().min(0),
    /** Different employees with at least one shift. */
    employees: z.number().int().min(0),
    hours,
    openHours: hours,
  }),
  /** Every date in the period, in order, also those without shifts. A shift Planday dates outside the period is in the totals only. */
  days: z.array(overviewDay).max(62),
  /** The shifts, earliest first, at most `limit`; totals.shifts minus their number is how many more there are. */
  shifts: z.array(overviewShift).max(OVERVIEW_MAX_LIMIT),
};

export type ShiftOverview = z.infer<z.ZodObject<typeof shiftOverviewOutputShape>>;
type OverviewShift = z.infer<typeof overviewShift>;
type Shift = z.infer<typeof shiftSchema>;

// ---------------------------------------------------------------------------
// Time

const LOCAL = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?/;
const WITH_OFFSET = /(Z|[+-]\d{2}:?\d{2})$/;

/** The time zone if the runtime knows it (an IANA name such as Europe/Copenhagen), else undefined. */
export function knownTimeZone(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.trim() === '' || value.length > 100) return undefined;
  try {
    return new Intl.DateTimeFormat('en-US', { timeZone: value.trim() }).resolvedOptions().timeZone;
  } catch {
    return undefined;
  }
}

/** Minutes the zone is ahead of UTC at the instant. */
function offsetMinutes(instant: number, timeZone: string): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(new Date(instant));
  const get = (type: string) => Number(parts.find(part => part.type === type)?.value);
  const asUtc = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'), get('second'));
  return Math.round((asUtc - instant) / 60_000);
}

function pad(value: number): string {
  return String(value).padStart(2, '0');
}

interface ShiftTime {
  /** The local clock time in the portal, as given. */
  local: { date: string; time: string; wall: number };
  /** The instant, when the zone (or an offset in the value) is known. */
  instant?: number;
  /** ISO 8601 with offset, when the instant is known. */
  iso?: string;
}

/**
 * A Planday date and time. Planday gives the portal's local time without offset (and the shift's IANA time zone); a
 * value that has an offset is read as it is. A local time in a DST gap or overlap gets one of the two offsets around it.
 */
export function shiftTime(value: unknown, timeZone: string | undefined): ShiftTime | undefined {
  if (typeof value !== 'string') return undefined;
  const match = LOCAL.exec(value);
  if (!match) return undefined;
  const [, y, mo, d, h, mi, s] = match;
  const wall = Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s ?? '0'));
  if (Number.isNaN(wall)) return undefined;
  const local = { date: `${y}-${mo}-${d}`, time: `${h}:${mi}`, wall };
  let offset: number | undefined;
  const given = WITH_OFFSET.exec(value.trim());
  if (given) {
    const text = given[1] as string;
    if (text === 'Z') offset = 0;
    else {
      const digits = text.replace(':', '');
      const sign = digits.startsWith('-') ? -1 : 1;
      offset = sign * (Number(digits.slice(1, 3)) * 60 + Number(digits.slice(3, 5)));
    }
  } else if (timeZone) {
    const guess = offsetMinutes(wall, timeZone);
    offset = offsetMinutes(wall - guess * 60_000, timeZone);
  }
  if (offset === undefined) return { local };
  const instant = wall - offset * 60_000;
  const sign = offset < 0 ? '-' : '+';
  const abs = Math.abs(offset);
  const iso = `${local.date}T${local.time}:${pad(Number(s ?? '0'))}${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
  return { local, instant, iso };
}

/** Whole minutes from start to end: by the instants when both are known, else by the local clock; never negative. */
function shiftMinutes(start: ShiftTime | undefined, end: ShiftTime | undefined): number | undefined {
  if (!start || !end) return undefined;
  const ms = start.instant !== undefined && end.instant !== undefined ? end.instant - start.instant : end.local.wall - start.local.wall;
  if (!(ms > 0)) return undefined;
  return Math.round(ms / 60_000);
}

const asHours = (minutes: number): number => Math.round((minutes / 60) * 100) / 100;

function datesFrom(from: string, to: string): string[] {
  const days = Math.max(0, daysBetween(from, to));
  const first = Date.parse(`${from}T00:00:00Z`);
  return Array.from({ length: days + 1 }, (_, index) => new Date(first + index * 86_400_000).toISOString().slice(0, 10));
}

// ---------------------------------------------------------------------------
// Names

const namedRow = z.object({
  id: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  name: z.string().max(500).nullable().optional(),
});
const employeeName = z.object({
  id: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  firstName: z.string().max(200).nullable().optional(),
  lastName: z.string().max(200).nullable().optional(),
});

interface Names {
  byId: Map<number, string>;
  complete: boolean;
}

/**
 * The names of the ids wanted, read page by page until every one is found or the list ends (at most `maxPages`).
 * Complete when the list was read to the end or every id wanted was found; an id not in a list read to the end (an
 * employee no longer active, say) keeps a null name. A failed read gives the names read so far.
 */
async function readNames<S extends z.ZodType>(
  client: UpstreamClient,
  path: string,
  schema: S,
  nameOf: (row: z.infer<S>) => string | undefined,
  maxPages: number,
  wanted: ReadonlySet<number>,
): Promise<Names> {
  const byId = new Map<number, string>();
  const found = (rows: ReadonlyArray<z.infer<S>>) => {
    for (const row of rows) {
      const id = (row as { id: number }).id;
      const name = nameOf(row)?.trim();
      if (name && wanted.has(id)) byId.set(id, name);
    }
    return [...wanted].every(id => byId.has(id));
  };
  let read: PageRead<z.infer<S>>;
  try {
    read = await readAllPages(client, path, {}, schema, 50, maxPages, found);
  } catch {
    return { byId, complete: false };
  }
  return { byId, complete: read.complete || [...wanted].every(id => byId.has(id)) };
}

const plainName = (row: z.infer<typeof namedRow>) => row.name ?? undefined;
const fullName = (row: z.infer<typeof employeeName>) =>
  [row.firstName, row.lastName].filter(part => typeof part === 'string' && part.trim() !== '').join(' ') || undefined;

function namedOf(id: number | null | undefined, names: Names): { id: number; name: string | null } | null {
  if (typeof id !== 'number') return null;
  return { id, name: names.byId.get(id) ?? null };
}

// ---------------------------------------------------------------------------
// The overview

export interface ShiftOverviewInput {
  from: string;
  to: string;
  departmentId?: number;
  employeeId?: number;
  employeeGroupId?: number;
  status?: string;
  limit?: number;
}

const nextDay = (date: string): string => new Date(Date.parse(`${date}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);

/**
 * Start and end of a shift: from startDateTime and endDateTime, or else from the date with startTime and endTime (an
 * end at or before the start is on the next day).
 */
function shiftTimes(row: Shift, date: string | undefined, zone: string | undefined): { start?: ShiftTime; end?: ShiftTime } {
  if (typeof row.startDateTime === 'string' || typeof row.endDateTime === 'string') {
    return { start: shiftTime(row.startDateTime, zone), end: shiftTime(row.endDateTime, zone) };
  }
  if (!date) return {};
  const startClock = typeof row.startTime === 'string' ? row.startTime.slice(0, 5) : undefined;
  const endClock = typeof row.endTime === 'string' ? row.endTime.slice(0, 5) : undefined;
  const start = startClock ? shiftTime(`${date}T${startClock}`, zone) : undefined;
  const endDate = startClock && endClock && endClock <= startClock ? nextDay(date) : date;
  const end = endClock ? shiftTime(`${endDate}T${endClock}`, zone) : undefined;
  return { start, end };
}

function isDraft(row: Shift): boolean {
  return row.isDraft === true || row.status === 'Draft';
}

export async function shiftOverview(client: UpstreamClient, input: ShiftOverviewInput): Promise<ShiftOverview> {
  const query: Record<string, QueryValue> = {
    from: input.from,
    to: input.to,
    departmentId: input.departmentId,
    employeeId: input.employeeId,
    employeeGroupId: input.employeeGroupId,
    shiftStatus: input.status,
  };
  // The first page must be read; a later one that fails leaves the answer incomplete.
  const read = await readAllPages(client, '/scheduling/v1.0/shifts', query, shiftSchema, SHIFT_PAGE, MAX_SHIFT_PAGES);
  const seen = new Set<number>();
  const rows = read.rows.filter(row => (seen.has(row.id) ? false : (seen.add(row.id), true)));
  // A shift that came twice means the pages moved while they were read: some shifts may be missing.
  const shiftsComplete = read.complete && rows.length === read.rows.length;

  // Names are read only for what the shifts refer to, and only until all of them are found.
  const none: Names = { byId: new Map(), complete: true };
  const ids = (field: 'employeeId' | 'departmentId' | 'employeeGroupId' | 'positionId') =>
    new Set(rows.map(row => row[field]).filter((id): id is number => typeof id === 'number'));
  const names = <S extends z.ZodType>(path: string, schema: S, nameOf: (row: z.infer<S>) => string | undefined, maxPages: number, wanted: Set<number>) =>
    wanted.size === 0 ? Promise.resolve(none) : readNames(client, path, schema, nameOf, maxPages, wanted);
  const [employees, departments, groups, positions] = await Promise.all([
    names('/hr/v1.0/employees', employeeName, fullName, MAX_EMPLOYEE_PAGES, ids('employeeId')),
    names('/hr/v1.0/departments', namedRow, plainName, MAX_NAME_PAGES, ids('departmentId')),
    names('/hr/v1.0/employeegroups', namedRow, plainName, MAX_NAME_PAGES, ids('employeeGroupId')),
    names('/scheduling/v1.0/positions', namedRow, plainName, MAX_NAME_PAGES, ids('positionId')),
  ]);

  const zones = rows.map(row => knownTimeZone(row.timeZone)).filter((zone): zone is string => zone !== undefined);
  const timeZone = zones[0] ?? null;

  const days = new Map(datesFrom(input.from, input.to).map(date => [date, { date, shifts: 0, openShifts: 0, minutes: 0 }]));
  const totals = { shifts: 0, openShifts: 0, draftShifts: 0, minutes: 0, openMinutes: 0 };
  const people = new Set<number>();
  const listed: Array<{ sort: string; shift: OverviewShift }> = [];

  for (const row of rows) {
    const zone = knownTimeZone(row.timeZone);
    const given = typeof row.date === 'string' && /^\d{4}-\d{2}-\d{2}/.test(row.date) ? row.date.slice(0, 10) : undefined;
    const { start, end } = shiftTimes(row, given, zone);
    const minutes = shiftMinutes(start, end);
    const open = typeof row.employeeId !== 'number';
    const date = given ?? start?.local.date ?? null;

    totals.shifts += 1;
    totals.minutes += minutes ?? 0;
    if (open) {
      totals.openShifts += 1;
      totals.openMinutes += minutes ?? 0;
    } else people.add(row.employeeId as number);
    if (isDraft(row)) totals.draftShifts += 1;
    const day = date ? days.get(date) : undefined;
    if (day) {
      day.shifts += 1;
      day.minutes += minutes ?? 0;
      if (open) day.openShifts += 1;
    }

    const startTime = start?.local.time ?? (typeof row.startTime === 'string' ? row.startTime.slice(0, 5) : null);
    const endTime = end?.local.time ?? (typeof row.endTime === 'string' ? row.endTime.slice(0, 5) : null);
    listed.push({
      sort: `${start?.instant !== undefined ? new Date(start.instant).toISOString() : `${date ?? '9999-12-31'}T${startTime ?? '99:99'}`}|${String(row.id).padStart(20, '0')}`,
      shift: {
        id: row.id,
        date,
        start: start?.iso ?? null,
        end: end?.iso ?? null,
        startTime,
        endTime,
        hours: minutes === undefined ? null : asHours(minutes),
        employee: open ? null : namedOf(row.employeeId, employees),
        department: namedOf(row.departmentId, departments),
        employeeGroup: namedOf(row.employeeGroupId, groups),
        position: namedOf(row.positionId, positions),
        status: row.status ?? null,
      },
    });
  }

  listed.sort((a, b) => (a.sort < b.sort ? -1 : a.sort > b.sort ? 1 : 0));
  const limit = input.limit ?? OVERVIEW_DEFAULT_LIMIT;
  return {
    period: { from: input.from, to: input.to },
    timeZone,
    complete: shiftsComplete && employees.complete && departments.complete && groups.complete && positions.complete,
    totals: {
      shifts: totals.shifts,
      openShifts: totals.openShifts,
      draftShifts: totals.draftShifts,
      employees: people.size,
      hours: asHours(totals.minutes),
      openHours: asHours(totals.openMinutes),
    },
    days: [...days.values()].map(day => ({ date: day.date, shifts: day.shifts, openShifts: day.openShifts, hours: asHours(day.minutes) })),
    shifts: listed.slice(0, limit).map(entry => entry.shift),
  };
}

// ---------------------------------------------------------------------------
// The shift plan without people (planday_shift_summary)

/**
 * How the schedule is set up, without anyone in it: every shift with its date, times, department, employee group,
 * position, shift type and status, and whether someone has it, but never who. Totals over the whole period, per day
 * and per department on each day. For a role that may see the schedule but not who works when.
 *
 * The answer is built field by field from a fixed list (the strict output form below is that list): the employee id,
 * the comment, the shift id and every other field Planday sends are read only to the extent needed and never passed
 * on. No employee names are read, and the input has no employee filter.
 */

/** Departments per day in the answer: every department name that can be read (500) and shifts without one. */
const SUMMARY_MAX_DEPARTMENTS = 501;
export const SUMMARY_DEFAULT_LIMIT = 50;
export const SUMMARY_MAX_LIMIT = 200;

const summaryShift = z.strictObject({
  /** The date the shift belongs to in Planday, YYYY-MM-DD. */
  date: isoDate.nullable(),
  /** Start and end as ISO 8601 with the portal's UTC offset; null when Planday gave no time or no known time zone. */
  start: isoInstant.nullable(),
  end: isoInstant.nullable(),
  /** Start and end as the local clock time in the portal, HH:MM. */
  startTime: hhmm.nullable(),
  endTime: hhmm.nullable(),
  /** Decimal hours from start to end, breaks not subtracted; null without both times. */
  hours: hours.nullable(),
  department: named.nullable(),
  employeeGroup: named.nullable(),
  position: named.nullable(),
  shiftType: named.nullable(),
  /** Planday's own status code. */
  status: z.enum(SHIFT_STATUSES).nullable(),
  /** True when someone has the shift, false for an open shift. Never who. */
  filled: z.boolean(),
});

const summaryCount = {
  shifts: z.number().int().min(0),
  /** Shifts with nobody assigned. */
  openShifts: z.number().int().min(0),
  hours,
  openHours: hours,
};

const summaryDepartmentDay = z.strictObject({
  /** null for shifts without a department. */
  department: named.nullable(),
  ...summaryCount,
});

const summaryDay = z.strictObject({
  date: isoDate,
  ...summaryCount,
  /** The departments with shifts on the day; a department without shifts that day is left out. */
  departments: z.array(summaryDepartmentDay).max(SUMMARY_MAX_DEPARTMENTS),
});

export const shiftSummaryOutputShape = {
  /** The dates asked for, both included. */
  period: z.strictObject({ from: isoDate, to: isoDate }),
  /** The portal's time zone (IANA name) as Planday gives it on the shifts; null when none or not a known zone. */
  timeZone: z.string().nullable(),
  /** False when not every shift or name could be read: a page failed, or the most pages were read. */
  complete: z.boolean(),
  /** Over every shift read in the period, not only those listed. */
  totals: z.strictObject({
    ...summaryCount,
    /** Shifts that are still drafts (not published). */
    draftShifts: z.number().int().min(0),
  }),
  /** Every date in the period, in order, also those without shifts. A shift Planday dates outside the period is in the totals only. */
  days: z.array(summaryDay).max(62),
  /** The shifts, earliest first, at most `limit`; totals.shifts minus their number is how many more there are. */
  shifts: z.array(summaryShift).max(SUMMARY_MAX_LIMIT),
};

export type ShiftSummary = z.infer<z.ZodObject<typeof shiftSummaryOutputShape>>;
type SummaryShift = z.infer<typeof summaryShift>;

export interface ShiftSummaryInput {
  from: string;
  to: string;
  departmentId?: number;
  employeeGroupId?: number;
  status?: string;
  limit?: number;
}

interface Count {
  shifts: number;
  openShifts: number;
  minutes: number;
  openMinutes: number;
}

const emptyCount = (): Count => ({ shifts: 0, openShifts: 0, minutes: 0, openMinutes: 0 });

function addTo(count: Count, minutes: number | undefined, open: boolean): void {
  count.shifts += 1;
  count.minutes += minutes ?? 0;
  if (open) {
    count.openShifts += 1;
    count.openMinutes += minutes ?? 0;
  }
}

const countOut = (count: Count) => ({
  shifts: count.shifts,
  openShifts: count.openShifts,
  hours: asHours(count.minutes),
  openHours: asHours(count.openMinutes),
});

export async function shiftSummary(client: UpstreamClient, input: ShiftSummaryInput): Promise<ShiftSummary> {
  // No employee filter: the input schema has none, and none is sent.
  const query: Record<string, QueryValue> = {
    from: input.from,
    to: input.to,
    departmentId: input.departmentId,
    employeeGroupId: input.employeeGroupId,
    shiftStatus: input.status,
  };
  const read = await readAllPages(client, '/scheduling/v1.0/shifts', query, shiftSchema, SHIFT_PAGE, MAX_SHIFT_PAGES);
  const seen = new Set<number>();
  const rows = read.rows.filter(row => (seen.has(row.id) ? false : (seen.add(row.id), true)));
  const shiftsComplete = read.complete && rows.length === read.rows.length;

  // Only the names of departments, employee groups, positions and shift types; never of employees.
  const none: Names = { byId: new Map(), complete: true };
  const ids = (field: 'departmentId' | 'employeeGroupId' | 'positionId' | 'shiftTypeId') =>
    new Set(rows.map(row => row[field]).filter((id): id is number => typeof id === 'number'));
  const names = (path: string, wanted: Set<number>) =>
    wanted.size === 0 ? Promise.resolve(none) : readNames(client, path, namedRow, plainName, MAX_NAME_PAGES, wanted);
  const [departments, groups, positions, shiftTypes] = await Promise.all([
    names('/hr/v1.0/departments', ids('departmentId')),
    names('/hr/v1.0/employeegroups', ids('employeeGroupId')),
    names('/scheduling/v1.0/positions', ids('positionId')),
    names('/scheduling/v1.0/shifttypes', ids('shiftTypeId')),
  ]);

  const zones = rows.map(row => knownTimeZone(row.timeZone)).filter((zone): zone is string => zone !== undefined);
  const timeZone = zones[0] ?? null;

  const days = new Map(
    datesFrom(input.from, input.to).map(date => [date, { count: emptyCount(), departments: new Map<number | null, Count>() }]),
  );
  const totals = emptyCount();
  let draftShifts = 0;
  const listed: Array<{ sort: string; shift: SummaryShift }> = [];

  for (const row of rows) {
    const zone = knownTimeZone(row.timeZone);
    const given = typeof row.date === 'string' && /^\d{4}-\d{2}-\d{2}/.test(row.date) ? row.date.slice(0, 10) : undefined;
    const { start, end } = shiftTimes(row, given, zone);
    const minutes = shiftMinutes(start, end);
    // Read only to tell an open shift from a taken one; the id itself goes nowhere.
    const open = typeof row.employeeId !== 'number';
    const date = given ?? start?.local.date ?? null;
    const departmentId = typeof row.departmentId === 'number' ? row.departmentId : null;

    addTo(totals, minutes, open);
    if (isDraft(row)) draftShifts += 1;
    const day = date ? days.get(date) : undefined;
    if (day) {
      addTo(day.count, minutes, open);
      const department = day.departments.get(departmentId) ?? emptyCount();
      day.departments.set(departmentId, department);
      addTo(department, minutes, open);
    }

    const startTime = start?.local.time ?? (typeof row.startTime === 'string' ? row.startTime.slice(0, 5) : null);
    const endTime = end?.local.time ?? (typeof row.endTime === 'string' ? row.endTime.slice(0, 5) : null);
    listed.push({
      sort: `${start?.instant !== undefined ? new Date(start.instant).toISOString() : `${date ?? '9999-12-31'}T${startTime ?? '99:99'}`}|${String(row.id).padStart(20, '0')}`,
      shift: {
        date,
        start: start?.iso ?? null,
        end: end?.iso ?? null,
        startTime,
        endTime,
        hours: minutes === undefined ? null : asHours(minutes),
        department: namedOf(departmentId, departments),
        employeeGroup: namedOf(row.employeeGroupId, groups),
        position: namedOf(row.positionId, positions),
        shiftType: namedOf(row.shiftTypeId, shiftTypes),
        status: row.status ?? null,
        filled: !open,
      },
    });
  }

  listed.sort((a, b) => (a.sort < b.sort ? -1 : a.sort > b.sort ? 1 : 0));
  const limit = input.limit ?? SUMMARY_DEFAULT_LIMIT;
  // Departments in id order, shifts without a department last.
  const byId = (a: number | null, b: number | null) => (a === b ? 0 : a === null ? 1 : b === null ? -1 : a - b);
  return {
    period: { from: input.from, to: input.to },
    timeZone,
    complete: shiftsComplete && departments.complete && groups.complete && positions.complete && shiftTypes.complete,
    totals: { ...countOut(totals), draftShifts },
    days: [...days.entries()].map(([date, day]) => ({
      date,
      ...countOut(day.count),
      departments: [...day.departments.entries()]
        .sort(([a], [b]) => byId(a, b))
        .map(([id, count]) => ({ department: namedOf(id, departments), ...countOut(count) })),
    })),
    shifts: listed.slice(0, limit).map(entry => entry.shift),
  };
}
