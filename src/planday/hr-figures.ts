import { z } from 'zod/v4';
import { UnexpectedAnswerError, readAllPages } from './resources.js';
import { nestedFailuresAsStatus } from '../errors.js';
import { encodePathParam } from '../path-params.js';
import type { UpstreamClient } from './client.js';

/**
 * HR figures for groups of at least five people (turnover_by_group, tenure_by_group). The server reads the employees
 * it needs, computes the figure per primary department and passes on only the groups: never a name, an employee id, a
 * date for one person or the reason for a deactivation. The employees are parsed with a schema that holds only the
 * dates and departments; every other field (names, contact details, the deactivation reason and termination type) is
 * dropped by the parse and never leaves this module. Nothing is kept between calls.
 *
 * Groups under MIN_GROUP people are merged into one line ("other departments"); if that line is under MIN_GROUP too,
 * it is merged into the smallest group shown. A company under MIN_GROUP gets no figures. There is no group or person
 * filter, so nobody can make a "group" of their own choosing.
 *
 * Sick leave is not computed: Planday's documented API has no notion of the employee's own sickness (absence types are
 * Vacation, Absence, Flextime and Accrued; sickness is an account type named by the portal), and it does not document
 * what becomes of the planned shifts when absence is approved.
 */

/** The smallest number of people a line of figures may cover. */
export const MIN_GROUP = 5;
/** Pages of 50 read for the active and for the deactivated employees (10,000 each), and for the departments. */
const MAX_EMPLOYEE_PAGES = 200;
const MAX_DEPARTMENT_PAGES = 20;
/** Deactivated employees in several departments whose primary department is read one by one, and how many at a time. */
const MAX_DETAIL_READS = 200;
const DETAIL_CONCURRENCY = 4;

// ---------------------------------------------------------------------------
// What is read from Planday: dates and departments only.

const recordId = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const dateValue = z.string().regex(/^\d{4}-\d{2}-\d{2}/).max(40);

/** An employee as the figures need it. Names, contact details, the deactivation reason and termination type are not here. */
const hrEmployee = z.object({
  id: recordId,
  hiredDate: dateValue.nullable().optional(),
  hiredFrom: dateValue.nullable().optional(),
  deactivationDate: dateValue.nullable().optional(),
  dateTimeCreated: dateValue.nullable().optional(),
  primaryDepartmentId: recordId.nullable().optional(),
  departments: z.array(recordId).max(10_000).nullable().optional(),
});
type HrEmployee = z.infer<typeof hrEmployee>;

const departmentRow = z.object({ id: recordId, name: z.string().max(500).nullable().optional() });

interface Person {
  /** The hire date of the current employment, YYYY-MM-DD, when Planday has one. */
  hired?: string;
  /** The first day counted as employed: the hire date, else the day the profile was created. */
  start?: string;
  /** The last day employed (Planday's deactivation date), when there is one. */
  end?: string;
  departmentId: number | null;
}

const day = (value: string | null | undefined): string | undefined => (typeof value === 'string' ? value.slice(0, 10) : undefined);

function groupOf(row: HrEmployee): number | null | 'ask' {
  if (typeof row.primaryDepartmentId === 'number') return row.primaryDepartmentId;
  const departments = row.departments ?? [];
  if (departments.length === 1) return departments[0] as number;
  return departments.length > 1 ? 'ask' : null;
}

function personOf(row: HrEmployee, departmentId: number | null): Person {
  const hired = day(row.hiredDate ?? row.hiredFrom);
  return { hired, start: hired ?? day(row.dateTimeCreated), end: day(row.deactivationDate), departmentId };
}

interface Staff {
  people: Person[];
  departments: Map<number, string | null>;
  complete: boolean;
}

/**
 * The people employed on or after `since`: every active employee, and the deactivated ones whose last day is on or
 * after `since` (none when `since` is undefined). A deactivated employee in several departments without a primary one
 * in the list is read on its own for the primary department.
 */
async function readStaff(client: UpstreamClient, since: string | undefined): Promise<Staff> {
  const [active, deactivated, departmentRows] = await Promise.all([
    readAllPages(client, '/hr/v1.0/employees', {}, hrEmployee, 50, MAX_EMPLOYEE_PAGES),
    since === undefined
      ? Promise.resolve({ rows: [] as HrEmployee[], complete: true })
      : readAllPages(client, '/hr/v1.0/employees/deactivated', {}, hrEmployee, 50, MAX_EMPLOYEE_PAGES),
    readAllPages(client, '/hr/v1.0/departments', {}, departmentRow, 50, MAX_DEPARTMENT_PAGES),
  ]);
  let complete = active.complete && deactivated.complete && departmentRows.complete;

  const seen = new Set<number>();
  const people: Person[] = [];
  const ask: HrEmployee[] = [];
  for (const row of active.rows) {
    if (seen.has(row.id)) continue;
    seen.add(row.id);
    const group = groupOf(row);
    if (group === 'ask') ask.push(row);
    else people.push(personOf(row, group));
  }
  for (const row of deactivated.rows) {
    if (seen.has(row.id)) continue;
    seen.add(row.id);
    const end = day(row.deactivationDate);
    // Deactivated without a last day: when they left cannot be told, so they are not counted and the figure is incomplete.
    if (end === undefined) {
      complete = false;
      continue;
    }
    if (since !== undefined && end < since) continue;
    const group = groupOf(row);
    if (group === 'ask') ask.push(row);
    else people.push(personOf(row, group));
  }

  if (ask.length > MAX_DETAIL_READS) complete = false;
  const queue = ask.slice(0, MAX_DETAIL_READS);
  for (const row of ask.slice(MAX_DETAIL_READS)) people.push(personOf(row, null));
  const readOne = async (row: HrEmployee): Promise<void> => {
    let primary: number | null = null;
    try {
      const body = nestedFailuresAsStatus(await client.get(`/hr/v1.0/employees/${encodePathParam(String(row.id), 'employeeId')}`));
      const parsed = z.object({ data: hrEmployee }).safeParse(body);
      if (!parsed.success || parsed.data.data.id !== row.id) throw new UnexpectedAnswerError();
      primary = parsed.data.data.primaryDepartmentId ?? null;
    } catch {
      complete = false;
    }
    people.push(personOf(row, primary));
  };
  for (let index = 0; index < queue.length; index += DETAIL_CONCURRENCY) {
    await Promise.all(queue.slice(index, index + DETAIL_CONCURRENCY).map(readOne));
  }

  const departments = new Map<number, string | null>();
  for (const row of departmentRows.rows) departments.set(row.id, row.name?.trim() || null);
  return { people, departments, complete };
}

const employedOn = (person: Person, date: string): boolean =>
  (person.start === undefined || person.start <= date) && (person.end === undefined || person.end >= date);

// ---------------------------------------------------------------------------
// Dates and months

const MONTH = /^(\d{4})-(0[1-9]|1[0-2])$/;

export function isMonth(value: unknown): value is string {
  return typeof value === 'string' && MONTH.test(value);
}

/** Today in Denmark, YYYY-MM-DD (the same day as the other servers' HR figures). */
export const today = (): string => new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Copenhagen' }).format(new Date());

function monthIndex(month: string): number {
  return Number(month.slice(0, 4)) * 12 + Number(month.slice(5, 7)) - 1;
}

function monthOf(index: number): string {
  return `${Math.floor(index / 12)}-${String((index % 12) + 1).padStart(2, '0')}`;
}

const firstDay = (month: string): string => `${month}-01`;

function lastDay(month: string): string {
  const index = monthIndex(month) + 1;
  return new Date(Date.UTC(Math.floor(index / 12), index % 12, 0)).toISOString().slice(0, 10);
}

/** The last calendar month that has ended. */
export const lastWholeMonth = (): string => monthOf(monthIndex(today().slice(0, 7)) - 1);

/** The day one year after `date` (29 February goes to 1 March). */
function anniversary(date: string): string {
  const [y, m, d] = date.split('-').map(Number) as [number, number, number];
  return new Date(Date.UTC(y + 1, m - 1, d)).toISOString().slice(0, 10);
}

const daysFrom = (from: string, to: string): number => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
const oneDecimal = (value: number): number => Math.round(value * 10) / 10;

/** The periods a figure is given for: fixed ones only, so no two answers can be subtracted to show a smaller span. */
export type PeriodKind = 'month' | 'quarter' | 'year';

export const PERIOD_CHOICES =
  'Choose one whole calendar month (fromMonth and toMonth the same, or only one of them), one calendar quarter ' +
  '(fromMonth 2025-01, -04, -07 or -10 and toMonth two months later) or one calendar year (2025-01 to 2025-12), that has ended.';

/** The kind of a span of months, or undefined when it is not one whole month, quarter or year. */
export function periodKind(fromMonth: string, toMonth: string): PeriodKind | undefined {
  const from = monthIndex(fromMonth);
  const to = monthIndex(toMonth);
  if (from === to) return 'month';
  if (from % 3 === 0 && to === from + 2) return 'quarter';
  if (from % 12 === 0 && to === from + 11) return 'year';
  return undefined;
}

/** The last calendar year that has ended, as its first and last month. */
function lastWholeYear(): { fromMonth: string; toMonth: string } {
  const ended = monthIndex(lastWholeMonth());
  const year = Math.floor((ended + 1) / 12) - 1;
  return { fromMonth: `${year}-01`, toMonth: `${year}-12` };
}

/**
 * The months a turnover question covers: one calendar month, quarter or year that has ended (default the last whole
 * calendar year; only one of fromMonth and toMonth is that month); or a refusal with the choices.
 */
export function turnoverMonths(
  input: { fromMonth?: unknown; toMonth?: unknown },
): { fromMonth: string; toMonth: string; kind: PeriodKind } | string {
  const ended = lastWholeMonth();
  const given = { from: isMonth(input.fromMonth) ? input.fromMonth : undefined, to: isMonth(input.toMonth) ? input.toMonth : undefined };
  const { fromMonth, toMonth } =
    given.from === undefined && given.to === undefined
      ? lastWholeYear()
      : { fromMonth: (given.from ?? given.to) as string, toMonth: (given.to ?? given.from) as string };
  const kind = periodKind(fromMonth, toMonth);
  if (kind === undefined) return `Figures are given for fixed periods only. ${PERIOD_CHOICES}`;
  if (monthIndex(toMonth) > monthIndex(ended)) {
    return `Figures are only given for periods that have ended; the last whole month is ${ended}. ${PERIOD_CHOICES}`;
  }
  return { fromMonth, toMonth, kind };
}

/** The cut-off day of a tenure question: the last day of a month that has ended (default the last whole month). */
export function tenureCutOff(input: { asOfMonth?: unknown }): string {
  return lastDay(isMonth(input.asOfMonth) ? input.asOfMonth : lastWholeMonth());
}

export function tenureRefusal(input: { asOfMonth?: unknown }): string | undefined {
  if (!isMonth(input.asOfMonth)) return undefined;
  const ended = lastWholeMonth();
  return monthIndex(input.asOfMonth) > monthIndex(ended)
    ? `asOfMonth must be a month that has ended (the last one is ${ended}); leave it out for the end of the last whole month.`
    : undefined;
}

// ---------------------------------------------------------------------------
// Groups of at least five

type Kind = 'department' | 'noDepartment' | 'other';

interface Group<T> {
  departmentId: number | null;
  name: string | null;
  kind: Kind;
  /** The smaller groups merged into this line. */
  mergedGroups: number;
  /** The people the line covers (the count the limit of five is checked on). */
  people: number;
  tally: T;
}

/**
 * The lines to show: every group of at least MIN_GROUP people; the smaller ones as one line "other", or, when that is
 * under MIN_GROUP as well, merged into the smallest group shown. Empty when the whole company is under MIN_GROUP.
 */
export function mergeSmallGroups<T>(groups: ReadonlyArray<Group<T>>, add: (a: T, b: T) => T): Array<Group<T>> {
  const total = groups.reduce((sum, group) => sum + group.people, 0);
  if (total < MIN_GROUP) return [];
  const byName = (a: Group<T>, b: Group<T>) =>
    a.kind === b.kind ? (a.name ?? '').localeCompare(b.name ?? '') || (a.departmentId ?? 0) - (b.departmentId ?? 0) : a.kind === 'department' ? -1 : 1;
  const shown = groups.filter(group => group.people >= MIN_GROUP).map(group => ({ ...group })).sort(byName);
  const small = groups.filter(group => group.people < MIN_GROUP && group.people > 0);
  if (small.length === 0) return shown;
  const other = small.slice(1).reduce<Group<T>>(
    (sum, group) => ({ ...sum, people: sum.people + group.people, tally: add(sum.tally, group.tally) }),
    { departmentId: null, name: null, kind: 'other', mergedGroups: small.length, people: small[0]!.people, tally: small[0]!.tally },
  );
  if (other.people >= MIN_GROUP) return [...shown, other];
  // Under five as well: into the smallest group shown, so no small group can be worked out from the total.
  const smallest = shown.reduce((min, group) => (group.people < min.people ? group : min));
  smallest.people += other.people;
  smallest.tally = add(smallest.tally, other.tally);
  smallest.mergedGroups += other.mergedGroups;
  return shown;
}

function groupsOf<T>(
  people: ReadonlyArray<Person>,
  departments: ReadonlyMap<number, string | null>,
  empty: () => T,
  count: (person: Person, tally: T) => boolean,
): { groups: Array<Group<T>>; total: Group<T> } {
  const byKey = new Map<number | null, Group<T>>();
  const total: Group<T> = { departmentId: null, name: null, kind: 'other', mergedGroups: 0, people: 0, tally: empty() };
  for (const person of people) {
    let group = byKey.get(person.departmentId);
    if (!group) {
      group = {
        departmentId: person.departmentId,
        name: person.departmentId === null ? null : (departments.get(person.departmentId) ?? null),
        kind: person.departmentId === null ? 'noDepartment' : 'department',
        mergedGroups: 0,
        people: 0,
        tally: empty(),
      };
      byKey.set(person.departmentId, group);
    }
    if (count(person, group.tally)) {
      group.people += 1;
      count(person, total.tally);
      total.people += 1;
    }
  }
  return { groups: [...byKey.values()], total };
}

// ---------------------------------------------------------------------------
// The fixed forms (outputSchema)

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const isoMonth = z.string().regex(/^\d{4}-\d{2}$/);
const count = z.number().int().min(0);

const lineFields = {
  /** The department's name in Planday; null for the lines noDepartment and other, and for a department without a name. */
  name: z.string().nullable(),
  departmentId: recordId.nullable(),
  /** department: one primary department; noDepartment: people without one; other: the departments under five together; company: the whole company (total). */
  kind: z.enum(['department', 'noDepartment', 'other', 'company']),
  /** Groups under five merged into this line (for kind other: how many it is made of). */
  mergedGroups: count,
};

const totalFields = {
  /** False when not every employee or department could be read: the figures may be off. */
  complete: z.boolean(),
  /** True when fewer than five people are counted: no figures, only the explanation. */
  tooSmall: z.boolean(),
  /** Why there are no figures, or what to know about them; null when there is nothing to add. */
  explanation: z.string().nullable(),
  grouping: z.literal('primaryDepartment'),
};

const turnoverLine = z.strictObject({
  ...lineFields,
  /** People employed at some time in the period. */
  people: count,
  employedFirstDay: count,
  employedLastDay: count,
  /** (employedFirstDay + employedLastDay) / 2. */
  averageEmployed: z.number().min(0),
  /** People whose employment ended in the period (their last day in Planday is in it), whatever the reason. */
  leavers: count,
  /** Leavers who left before the first anniversary of their hire date. */
  leftWithinFirstYear: count,
  /** leavers / averageEmployed * 100, one decimal; null when averageEmployed is 0. */
  turnoverPercent: z.number().min(0).nullable(),
});

export const turnoverOutputShape = {
  /** One calendar month, quarter or year. */
  period: z.strictObject({ fromMonth: isoMonth, toMonth: isoMonth, from: isoDate, to: isoDate, kind: z.enum(['month', 'quarter', 'year']) }),
  ...totalFields,
  /** People in the period without a hire date in Planday: counted as employed from the day their profile was created. */
  withoutHireDate: count,
  /** The whole company; null when under five. */
  total: turnoverLine.nullable(),
  /** The lines, each at least five people: departments by name, then "no department", then "other departments". */
  groups: z.array(turnoverLine).max(10_000),
};

const tenureLine = z.strictObject({
  ...lineFields,
  /** People employed on the cut-off day with a hire date. */
  people: count,
  /** Average years from the hire date to the cut-off day, in whole years. */
  averageYears: z.number().min(0),
});

export const tenureOutputShape = {
  /** The cut-off day: today, or the last day of the month asked for. */
  asOf: isoDate,
  ...totalFields,
  /** People employed on the cut-off day without a hire date in Planday: not in the figures. */
  withoutHireDate: count,
  total: tenureLine.nullable(),
  groups: z.array(tenureLine).max(10_000),
};

export type TurnoverByGroup = z.infer<z.ZodObject<typeof turnoverOutputShape>>;
export type TenureByGroup = z.infer<z.ZodObject<typeof tenureOutputShape>>;

const TOO_SMALL = `Fewer than ${MIN_GROUP} people in the whole company: no figures are given, so that no one person can be seen in them.`;
const INCOMPLETE =
  'Not every employee or department could be read from Planday (or a deactivated employee has no last day), so no figures are given.';
const TOO_FEW_HIRE_DATES = `Fewer than ${MIN_GROUP} of the people employed have a hire date in Planday: no figures are given. Add the hire dates in Planday to get them.`;


function line<T, F>(group: Group<T>, fields: (tally: T, people: number) => F) {
  return {
    // A neutral kind and no English name for the lines that are not one department: the host says them in its language.
    name: group.kind === 'department' ? group.name : null,
    departmentId: group.kind === 'department' ? group.departmentId : null,
    kind: group.kind,
    mergedGroups: group.mergedGroups,
    people: group.people,
    ...fields(group.tally, group.people),
  };
}

// ---------------------------------------------------------------------------
// Turnover

interface TurnoverTally {
  first: number;
  last: number;
  leavers: number;
  firstYear: number;
}

export async function turnoverByGroup(client: UpstreamClient, input: { fromMonth?: string; toMonth?: string }): Promise<TurnoverByGroup> {
  const months = turnoverMonths(input);
  if (typeof months === 'string') throw new Error(months);
  const from = firstDay(months.fromMonth);
  const to = lastDay(months.toMonth);
  const staff = await readStaff(client, from);

  let withoutHireDate = 0;
  const { groups, total } = groupsOf<TurnoverTally>(
    staff.people,
    staff.departments,
    () => ({ first: 0, last: 0, leavers: 0, firstYear: 0 }),
    (person, tally) => {
      // Employed at some time in the period.
      if (!((person.start === undefined || person.start <= to) && (person.end === undefined || person.end >= from))) return false;
      if (employedOn(person, from)) tally.first += 1;
      if (employedOn(person, to)) tally.last += 1;
      if (person.end !== undefined && person.end >= from && person.end <= to) {
        tally.leavers += 1;
        if (person.hired !== undefined && person.end < anniversary(person.hired)) tally.firstYear += 1;
      }
      return true;
    },
  );
  for (const person of staff.people) {
    if (person.hired === undefined && (person.start === undefined || person.start <= to) && (person.end === undefined || person.end >= from)) {
      withoutHireDate += 1;
    }
  }

  const add = (a: TurnoverTally, b: TurnoverTally): TurnoverTally => ({
    first: a.first + b.first,
    last: a.last + b.last,
    leavers: a.leavers + b.leavers,
    firstYear: a.firstYear + b.firstYear,
  });
  const fields = (tally: TurnoverTally) => {
    const average = (tally.first + tally.last) / 2;
    return {
      employedFirstDay: tally.first,
      employedLastDay: tally.last,
      averageEmployed: average,
      leavers: tally.leavers,
      leftWithinFirstYear: tally.firstYear,
      turnoverPercent: average > 0 ? oneDecimal((tally.leavers / average) * 100) : null,
    };
  };
  const tooSmall = total.people < MIN_GROUP;
  // No figures when the company is too small, or when not everything could be read (as in the other servers).
  const none = tooSmall || !staff.complete;
  return {
    period: { fromMonth: months.fromMonth, toMonth: months.toMonth, from, to, kind: months.kind },
    complete: staff.complete,
    tooSmall,
    explanation: tooSmall ? TOO_SMALL : staff.complete ? null : INCOMPLETE,
    grouping: 'primaryDepartment',
    withoutHireDate: none ? 0 : withoutHireDate,
    total: none ? null : { ...line(total, fields), name: null, kind: 'company' as const },
    groups: none ? [] : mergeSmallGroups(groups, add).map(group => line(group, fields)),
  };
}

// ---------------------------------------------------------------------------
// Tenure

interface TenureTally {
  days: number;
}

export async function tenureByGroup(client: UpstreamClient, input: { asOfMonth?: string }): Promise<TenureByGroup> {
  const refusal = tenureRefusal(input);
  if (refusal) throw new Error(refusal);
  const asOf = tenureCutOff(input);
  // A month-end in the past: the active employees and those who have left since.
  const staff = await readStaff(client, asOf);

  let withoutHireDate = 0;
  const { groups, total } = groupsOf<TenureTally>(
    staff.people,
    staff.departments,
    () => ({ days: 0 }),
    (person, tally) => {
      if (!employedOn(person, asOf)) return false;
      if (person.hired === undefined || person.hired > asOf) return false;
      tally.days += daysFrom(person.hired, asOf);
      return true;
    },
  );
  for (const person of staff.people) if (person.hired === undefined && employedOn(person, asOf)) withoutHireDate += 1;

  const add = (a: TenureTally, b: TenureTally): TenureTally => ({ days: a.days + b.days });
  // Whole years, so the answers at two month-ends cannot be subtracted to give the length of service of one person who
  // came or left (with one decimal they could, to about half a year).
  const fields = (tally: TenureTally, people: number) => ({ averageYears: people > 0 ? Math.round(tally.days / people / 365.25) : 0 });
  const tooSmall = total.people < MIN_GROUP;
  // Enough people employed, but too few with a hire date: say so, with the count, rather than "too small".
  const employed = total.people + withoutHireDate;
  const fewHireDates = tooSmall && employed >= MIN_GROUP && withoutHireDate > 0;
  const none = tooSmall || !staff.complete;
  return {
    asOf,
    complete: staff.complete,
    tooSmall,
    explanation: fewHireDates ? TOO_FEW_HIRE_DATES : tooSmall ? TOO_SMALL : staff.complete ? null : INCOMPLETE,
    grouping: 'primaryDepartment',
    withoutHireDate: fewHireDates || !none ? withoutHireDate : 0,
    total: none ? null : { ...line(total, fields), name: null, kind: 'company' as const },
    groups: none ? [] : mergeSmallGroups(groups, add).map(group => line(group, fields)),
  };
}
