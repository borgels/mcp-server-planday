// HR figures for groups of at least five (turnover_by_group, tenure_by_group). Answers are shaped as Planday's published
// OpenAPI documents show them (GET /hr/v1.0/employees, /hr/v1.0/employees/deactivated, /hr/v1.0/employees/{id},
// /hr/v1.0/departments); the people and departments are made up, and no Planday portal was used.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Ajv } from 'ajv';
import { plandayToolCatalog } from '../src/gateway.js';
import { mergeSmallGroups } from '../src/planday/hr-figures.js';
import { testGateway, texts } from './helpers.js';

const KEY = 'hhhh-rrrr-ffff-gggg-1';
const originalEnv = { ...process.env };

beforeEach(() => {
  for (const name of Object.keys(process.env)) if (name.startsWith('PLANDAY_')) delete process.env[name];
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-15T10:00:00Z'));
});
afterEach(() => {
  vi.useRealTimers();
  process.env = { ...originalEnv };
});

const ajv = new Ajv({ strict: true });
const fitsTurnover = ajv.compile(plandayToolCatalog.find(entry => entry.name === 'turnover_by_group')!.outputSchema as object);
const fitsTenure = ajv.compile(plandayToolCatalog.find(entry => entry.name === 'tenure_by_group')!.outputSchema as object);

/** Ids from 7001 up; every person has a made-up name, e-mail and the fields the figures must never pass on. */
let nextId = 7001;
function person(fields: Record<string, unknown>) {
  const id = nextId++;
  return {
    id,
    firstName: `Navn${id}`,
    lastName: 'Opdigtet',
    email: `p${id}@example.test`,
    ssn: '000000-0000',
    salaryIdentifier: `LOEN${id}`,
    dateTimeCreated: '2020-01-01',
    ...fields,
  };
}

type Routes = Record<string, (url: URL) => unknown>;

function planday(routes: Routes) {
  const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const exact = routes[`${init?.method ?? 'GET'} ${url.pathname}`];
    const route = exact ?? (/^\/hr\/v1\.0\/employees\/\d+$/.test(url.pathname) ? routes['GET /hr/v1.0/employees/{id}'] : undefined);
    if (!route) return Response.json({ title: 'Not Found', status: 404 }, { status: 404 });
    const body = route(url);
    return body instanceof Response ? body : Response.json(body);
  });
  return { fetchImpl, gw: testGateway({ accessToken: KEY, fetchImpl, maxAttempts: 1 }) };
}

function paged(rows: unknown[], pageSize = 50): (url: URL) => unknown {
  return url => {
    const offset = Number(url.searchParams.get('offset') ?? 0);
    return { data: rows.slice(offset, offset + pageSize), paging: { offset, limit: pageSize, total: rows.length } };
  };
}

const DEPARTMENTS = [
  { id: 1, name: 'Køkken Nord' },
  { id: 2, name: 'Bar Syd' },
  { id: 3, name: 'Lager' },
  { id: 4, name: 'Kontor' },
];

function staff(active: unknown[], deactivated: unknown[], extra: Routes = {}) {
  return planday({
    'GET /hr/v1.0/employees': paged(active, 2),
    'GET /hr/v1.0/employees/deactivated': paged(deactivated),
    'GET /hr/v1.0/departments': paged(DEPARTMENTS),
    ...extra,
  });
}

/** Personal values that must never be in an answer. */
function expectNoPersonalData(result: unknown, people: Array<Record<string, unknown>>) {
  const text = JSON.stringify(result);
  for (const row of people) {
    expect(text).not.toContain(String(row.firstName));
    expect(text).not.toContain(`"${row.id}"`);
    expect(text).not.toMatch(new RegExp(`\\b${row.id}\\b`));
    for (const field of ['hiredDate', 'deactivationDate', 'deactivationReason', 'terminationTypeName']) {
      if (typeof row[field] === 'string') expect(text, `${field} ${row[field]}`).not.toContain(String(row[field]));
    }
  }
  expect(text).not.toContain('example.test');
  expect(text).not.toContain('000000');
  expect(text).not.toContain('LOEN');
}

describe('turnover_by_group', () => {
  // Køkken Nord: 6 active from 2019 + 2 who left in 2025 (one within the first year). Bar Syd: 5 active.
  // Lager: 2 active; Kontor: 1 active and 1 leaver with two departments (primary read on its own: Kontor).
  const kitchen = Array.from({ length: 6 }, () => person({ primaryDepartmentId: 1, departments: [1], hiredDate: '2019-03-01' }));
  const bar = Array.from({ length: 5 }, () => person({ primaryDepartmentId: 2, departments: [2, 1], hiredDate: '2024-06-15' }));
  const store = Array.from({ length: 2 }, () => person({ primaryDepartmentId: 3, departments: [3], hiredDate: '2024-02-01' }));
  const office = [person({ primaryDepartmentId: 4, departments: [4], hiredDate: '2018-08-01' })];
  const leftKitchen = [
    person({ departments: [1], hiredDate: '2025-01-10', deactivationDate: '2025-09-30', deactivationReason: 'Fik andet arbejde', terminationTypeName: 'Resigned' }),
    person({ departments: [1], hiredDate: '2020-04-01', deactivationDate: '2025-05-31', deactivationReason: 'Flyttede' }),
  ];
  const leftOffice = person({ departments: [3, 4], hiredDate: '2021-09-01', deactivationDate: '2025-02-28' });
  /** Left before the period: not counted. */
  const leftLongAgo = person({ departments: [2], hiredDate: '2015-01-01', deactivationDate: '2024-05-31' });
  const active = [...kitchen, ...bar, ...store, ...office];
  const deactivated = [...leftKitchen, leftOffice, leftLongAgo];
  const details: Routes = {
    'GET /hr/v1.0/employees/{id}': url => {
      const id = Number(url.pathname.split('/').pop());
      expect(id).toBe(leftOffice.id);
      return { data: { ...leftOffice, primaryDepartmentId: 4, isDeactivated: true } };
    },
  };

  it('gives the turnover per primary department for the last whole calendar year by default, small groups merged', async () => {
    const { gw, fetchImpl } = staff(active, deactivated, details);
    const result = await gw.callTool('turnover_by_group', {});
    expect(result.isError, texts(result).join(' ')).toBeUndefined();
    const data = result.structuredContent as Record<string, unknown>;
    expect(fitsTurnover(data), JSON.stringify(fitsTurnover.errors)).toBe(true);
    expect(data).toEqual({
      period: { fromMonth: '2025-01', toMonth: '2025-12', from: '2025-01-01', to: '2025-12-31', kind: 'year' },
      complete: true,
      tooSmall: false,
      explanation: null,
      grouping: 'primaryDepartment',
      withoutHireDate: 0,
      total: {
        name: null,
        departmentId: null,
        kind: 'company',
        mergedGroups: 0,
        people: 17,
        employedFirstDay: 16,
        employedLastDay: 14,
        averageEmployed: 15,
        leavers: 3,
        leftWithinFirstYear: 1,
        turnoverPercent: 20,
      },
      groups: [
        // Lager (2) and Kontor (2: one active, one leaver) are 4 together, under five: merged into Bar Syd, the
        // smallest group shown.
        {
          name: 'Bar Syd',
          departmentId: 2,
          kind: 'department',
          mergedGroups: 2,
          people: 9,
          employedFirstDay: 9,
          employedLastDay: 8,
          averageEmployed: 8.5,
          leavers: 1,
          leftWithinFirstYear: 0,
          turnoverPercent: 11.8,
        },
        {
          name: 'Køkken Nord',
          departmentId: 1,
          kind: 'department',
          mergedGroups: 0,
          people: 8,
          employedFirstDay: 7,
          employedLastDay: 6,
          averageEmployed: 6.5,
          leavers: 2,
          leftWithinFirstYear: 1,
          turnoverPercent: 30.8,
        },
      ],
    });
    expectNoPersonalData(result, [...active, ...deactivated]);
    // The deactivated employee with two departments was read on its own; the others were not.
    const paths = (fetchImpl.mock.calls as unknown as Array<[string]>).map(([url]) => new URL(url).pathname);
    expect(paths.filter(path => /\/employees\/\d+$/.test(path))).toEqual([`/hr/v1.0/employees/${leftOffice.id}`]);
  });

  it('takes a quarter or a month asked for', async () => {
    // The first quarter of 2025: the office leaver (February) only.
    const { gw } = staff(active, deactivated, details);
    const data = (await gw.callTool('turnover_by_group', { fromMonth: '2025-01', toMonth: '2025-03' })).structuredContent as {
      period: { kind: string };
      total: { leavers: number };
      groups: Array<{ people: number }>;
    };
    expect(data.period.kind).toBe('quarter');
    expect(data.total.leavers).toBe(1);
    for (const group of data.groups) expect(group.people).toBeGreaterThanOrEqual(5);
    // Only one of the months: that month (May 2025, one kitchen leaver).
    const may = (await gw.callTool('turnover_by_group', { toMonth: '2025-05' })).structuredContent as { period: { kind: string; from: string; to: string }; total: { leavers: number } };
    expect(may.period).toMatchObject({ kind: 'month', from: '2025-05-01', to: '2025-05-31' });
    expect(may.total.leavers).toBe(1);
  });

  it('shows "other departments" as its own line when it has five or more', async () => {
    const more = Array.from({ length: 3 }, () => person({ primaryDepartmentId: 3, departments: [3], hiredDate: '2025-02-01' }));
    const { gw } = staff([...active, ...more], deactivated, details);
    const data = (await gw.callTool('turnover_by_group', {})).structuredContent as {
      groups: Array<{ name: string | null; kind: string; people: number; mergedGroups: number }>;
    };
    // Lager now has 5 and is shown; Kontor (2) is alone under five and so merged into the smallest shown group.
    expect(data.groups.map(group => [group.name, group.kind, group.people, group.mergedGroups])).toEqual([
      ['Bar Syd', 'department', 7, 1],
      ['Køkken Nord', 'department', 8, 0],
      ['Lager', 'department', 5, 0],
    ]);
  });

  it('gives no figures when the whole company is under five', async () => {
    const few = Array.from({ length: 4 }, () => person({ primaryDepartmentId: 1, departments: [1], hiredDate: '2019-03-01' }));
    const { gw } = staff(few, []);
    const result = await gw.callTool('turnover_by_group', {});
    const data = result.structuredContent as Record<string, unknown>;
    expect(fitsTurnover(data)).toBe(true);
    expect(data).toMatchObject({ tooSmall: true, total: null, groups: [], withoutHireDate: 0 });
    expect(data.explanation).toMatch(/Fewer than 5/);
    expectNoPersonalData(result, few);
  });

  it('counts people without a hire date from the day their profile was created, and says how many', async () => {
    const noHire = Array.from({ length: 5 }, (_, index) =>
      person({ primaryDepartmentId: 2, departments: [2], hiredDate: null, dateTimeCreated: index === 0 ? '2025-07-01' : '2019-01-01' }),
    );
    const { gw } = staff(noHire, []);
    const data = (await gw.callTool('turnover_by_group', {})).structuredContent as {
      withoutHireDate: number;
      total: { employedFirstDay: number; employedLastDay: number };
    };
    expect(data.withoutHireDate).toBe(5);
    expect(data.total).toMatchObject({ employedFirstDay: 4, employedLastDay: 5 });
  });

  it('refuses a period that has not ended and every span that is not a month, a quarter or a year', async () => {
    const { gw, fetchImpl } = staff(active, deactivated);
    for (const [input, text] of [
      [{ toMonth: '2026-12' }, /have ended/],
      [{ fromMonth: '2026-10', toMonth: '2026-12' }, /have ended/],
      [{ fromMonth: '2026-06', toMonth: '2026-05' }, /fixed periods only/],
      [{ fromMonth: '2026-01', toMonth: '2026-02' }, /fixed periods only/],
      [{ fromMonth: '2026-02', toMonth: '2026-04' }, /fixed periods only/],
      [{ fromMonth: '2025-12', toMonth: '2026-11' }, /fixed periods only/],
      [{ fromMonth: '2023-01', toMonth: '2026-11' }, /calendar quarter/],
    ] as const) {
      const result = await gw.callTool('turnover_by_group', input);
      expect(result.isError).toBe(true);
      expect(texts(result).join(' ')).toMatch(text);
    }
    // A date instead of a month, and a group filter, are not accepted.
    expect((await gw.callTool('turnover_by_group', { fromMonth: '2026-01-15' })).isError).toBe(true);
    expect((await gw.callTool('turnover_by_group', { departmentId: 1 })).isError).toBe(true);
    expect((await gw.callTool('turnover_by_group', { employeeIds: [1, 2] })).isError).toBe(true);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('is incomplete when the primary department of a leaver could not be read', async () => {
    const { gw } = staff(active, deactivated, { 'GET /hr/v1.0/employees/{id}': () => Response.json({ title: 'Server error' }, { status: 500 }) });
    const data = (await gw.callTool('turnover_by_group', {})).structuredContent as Record<string, unknown>;
    expect(data.complete).toBe(false);
    expect(data.explanation).toMatch(/could be read/);
    // Incomplete gives no figures, as in the other servers.
    expect(data).toMatchObject({ total: null, groups: [] });
  });

  it('gives no figures when a deactivated employee has no last day', async () => {
    const { gw } = staff(active, [...deactivated, person({ departments: [1], hiredDate: '2022-01-01' })], details);
    const data = (await gw.callTool('turnover_by_group', {})).structuredContent as Record<string, unknown>;
    expect(data).toMatchObject({ complete: false, total: null, groups: [] });
  });
});

describe('tenure_by_group', () => {
  const kitchen = Array.from({ length: 5 }, (_, index) => person({ primaryDepartmentId: 1, departments: [1], hiredDate: `${2016 + index}-12-15` }));
  const bar = Array.from({ length: 3 }, () => person({ primaryDepartmentId: 2, departments: [2], hiredDate: '2025-12-15' }));
  const loose = [person({ departments: [], hiredDate: '2024-12-15' }), person({ departments: [3], hiredDate: '2023-12-15' })];
  const noHire = person({ primaryDepartmentId: 1, departments: [1], hiredDate: null });
  const future = person({ primaryDepartmentId: 1, departments: [1], hiredDate: '2027-01-01' });

  it('gives the average years from hire date to the end of the last whole month per primary department', async () => {
    const all = [...kitchen, ...bar, ...loose, noHire, future];
    const { gw, fetchImpl } = staff(all, []);
    const result = await gw.callTool('tenure_by_group', {});
    expect(result.isError, texts(result).join(' ')).toBeUndefined();
    const data = result.structuredContent as Record<string, unknown>;
    expect(fitsTenure(data), JSON.stringify(fitsTenure.errors)).toBe(true);
    expect(data).toEqual({
      asOf: '2026-11-30',
      complete: true,
      tooSmall: false,
      explanation: null,
      grouping: 'primaryDepartment',
      withoutHireDate: 1,
      // 10 people: kitchen 10, 9, 8, 7, 6 years; bar 1, 1, 1; loose 2, 3. Sum 48.
      total: { name: null, departmentId: null, kind: 'company', mergedGroups: 0, people: 10, averageYears: 5 },
      groups: [
        { name: 'Køkken Nord', departmentId: 1, kind: 'department', mergedGroups: 0, people: 5, averageYears: 8 },
        // Bar Syd (3), no department (1) and Lager (1) together: 1, 1, 1, 2, 3 years.
        { name: null, departmentId: null, kind: 'other', mergedGroups: 3, people: 5, averageYears: 2 },
      ],
    });
    expectNoPersonalData(result, all);
  });

  it('counts on the last day of a month, with those who have left since', async () => {
    const leftSince = person({ departments: [1], hiredDate: '2020-11-30', deactivationDate: '2026-11-15' });
    const leftBefore = person({ departments: [1], hiredDate: '2010-01-01', deactivationDate: '2026-09-30' });
    const { gw } = staff(kitchen, [leftSince, leftBefore]);
    const data = (await gw.callTool('tenure_by_group', { asOfMonth: '2026-10' })).structuredContent as {
      asOf: string;
      total: { people: number; averageYears: number };
    };
    expect(data.asOf).toBe('2026-10-31');
    // Kitchen on 2026-10-31: 9.9, 8.9, 7.9, 6.9 and 5.9 years, and the one who left in November 5.9: 7.5 on average, 8 in whole years.
    expect(data.total.people).toBe(6);
    expect(data.total.averageYears).toBe(8);
  });

  it('gives no figures for one group under five, and refuses a month that has not ended', async () => {
    const { gw } = staff(bar, []);
    const data = (await gw.callTool('tenure_by_group', {})).structuredContent as Record<string, unknown>;
    expect(data).toMatchObject({ tooSmall: true, total: null, groups: [] });
    const refused = await gw.callTool('tenure_by_group', { asOfMonth: '2026-12' });
    expect(refused.isError).toBe(true);
    expect(texts(refused).join(' ')).toMatch(/has ended/);
    expect((await gw.callTool('tenure_by_group', { departmentId: 1 })).isError).toBe(true);
  });
});

describe('fixed periods', () => {
  it('takes a whole year asked for, and knows the last whole year in January', async () => {
    const people = Array.from({ length: 6 }, () => person({ primaryDepartmentId: 1, departments: [1], hiredDate: '2019-03-01' }));
    const { gw } = staff(people, []);
    const year = (await gw.callTool('turnover_by_group', { fromMonth: '2024-01', toMonth: '2024-12' })).structuredContent as { period: Record<string, string> };
    expect(year.period).toMatchObject({ kind: 'year', from: '2024-01-01', to: '2024-12-31' });
    vi.setSystemTime(new Date('2027-01-10T10:00:00Z'));
    const january = (await gw.callTool('turnover_by_group', {})).structuredContent as { period: Record<string, string> };
    expect(january.period).toMatchObject({ kind: 'year', fromMonth: '2026-01', toMonth: '2026-12' });
  });
});

describe('tenure_by_group rounding', () => {
  it('gives whole years, in the lines and the total', async () => {
    const twenty = Array.from({ length: 20 }, (_, index) => person({ primaryDepartmentId: 1 + (index % 2), departments: [1 + (index % 2)], hiredDate: '2019-03-01' }));
    const { gw } = staff(twenty, []);
    const data = (await gw.callTool('tenure_by_group', {})).structuredContent as { total: { averageYears: number }; groups: Array<{ averageYears: number }> };
    // 2019-03-01 to 2026-11-30: 7.75 years.
    expect(data.total.averageYears).toBe(8);
    for (const group of data.groups) expect(group.averageYears).toBe(8);
  });
});

describe('tenure_by_group without hire dates', () => {
  it('says that too few have a hire date, with the count, instead of "too small"', async () => {
    const withDate = Array.from({ length: 3 }, () => person({ primaryDepartmentId: 1, departments: [1], hiredDate: '2020-01-01' }));
    const without = Array.from({ length: 4 }, () => person({ primaryDepartmentId: 1, departments: [1], hiredDate: null }));
    const { gw } = staff([...withDate, ...without], []);
    const data = (await gw.callTool('tenure_by_group', {})).structuredContent as Record<string, unknown>;
    expect(data).toMatchObject({ tooSmall: true, total: null, groups: [], withoutHireDate: 4 });
    expect(data.explanation).toMatch(/hire date/);
  });
});

describe('mergeSmallGroups', () => {
  const group = (name: string, people: number) => ({ departmentId: people, name, kind: 'department' as const, mergedGroups: 0, people, tally: people });
  const add = (a: number, b: number) => a + b;

  it('never shows a line under five', () => {
    for (const sizes of [[1, 2, 3], [5, 1], [6, 4], [5, 5, 4, 1], [9, 2, 2, 1], [5, 6, 7, 3, 3]]) {
      const lines = mergeSmallGroups(sizes.map((size, index) => group(`G${index}`, size)), add);
      const total = sizes.reduce((sum, size) => sum + size, 0);
      if (total < 5) expect(lines).toEqual([]);
      else {
        expect(lines.reduce((sum, line) => sum + line.people, 0)).toBe(total);
        for (const line of lines) expect(line.people, JSON.stringify(sizes)).toBeGreaterThanOrEqual(5);
      }
    }
  });
});
