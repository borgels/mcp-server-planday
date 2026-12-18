// The shift plan without people (shift_summary): how the schedule is set up, never who works when. Answers are shaped
// as Planday's published OpenAPI documents show them; the people, departments and shifts are made up, and no Planday
// portal was used.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Ajv } from 'ajv';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { plandayToolCatalog, type GatewayJsonObject } from '../src/gateway.js';
import { createServer } from '../src/server.js';
import { findTool } from '../src/tools/planday.js';
import { testClient, testGateway, texts } from './helpers.js';

const KEY = 'ssss-uuuu-mmmm-pppp-1';
const originalEnv = { ...process.env };

beforeEach(() => {
  for (const name of Object.keys(process.env)) if (name.startsWith('PLANDAY_')) delete process.env[name];
});
afterEach(() => {
  process.env = { ...originalEnv };
});

const TZ = 'Europe/Copenhagen';

/** Values that belong to a person or to one shift. None of them may ever be in an answer. */
const EMPLOYEE_ID = 424242;
const OTHER_EMPLOYEE_ID = 434343;
const COMMENT = 'Ringer hjem kl. 18 hver dag';
const FIRST_NAME = 'Mirabel';
const LAST_NAME = 'Kragholt';
const SHIFT_IDS = [880011, 880012, 880013, 880014];

/**
 * Shifts as Planday sends them, with every field a person could be found from: the employee id, the comment, the
 * punch clock id, skills, breaks, timestamps, and fields Planday does not document (an employee name, an e-mail).
 */
const SHIFTS = [
  {
    id: SHIFT_IDS[0],
    departmentId: 1,
    employeeGroupId: 5,
    positionId: 9,
    shiftTypeId: 3,
    employeeId: EMPLOYEE_ID,
    date: '2026-11-21',
    startDateTime: '2026-11-21T08:00:00.000',
    endDateTime: '2026-11-21T16:30:00.000',
    timeZone: TZ,
    status: 'Assigned',
    comment: COMMENT,
    punchClockShiftId: 990001,
    skillIds: [77],
    manualBreaks: [{ id: 66, startDateTime: '2026-11-21T12:00', endDateTime: '2026-11-21T12:30', isPaidBreak: false }],
    dateTimeCreated: '2026-11-01T09:00',
    dateTimeModified: '2026-11-02T09:00',
    employeeName: `${FIRST_NAME} ${LAST_NAME}`,
    employee: { id: EMPLOYEE_ID, firstName: FIRST_NAME, lastName: LAST_NAME, email: 'mirabel@example.test' },
  },
  {
    id: SHIFT_IDS[1],
    departmentId: 1,
    employeeGroupId: 5,
    shiftTypeId: 3,
    employeeId: null,
    date: '2026-11-21',
    startDateTime: '2026-11-21T16:00',
    endDateTime: '2026-11-22T00:00',
    timeZone: TZ,
    status: 'Open',
    comment: COMMENT,
  },
  {
    id: SHIFT_IDS[2],
    departmentId: 2,
    employeeGroupId: 6,
    employeeId: OTHER_EMPLOYEE_ID,
    date: '2026-11-20',
    startDateTime: '2026-11-20T17:00',
    endDateTime: '2026-11-20T23:00',
    timeZone: TZ,
    isDraft: true,
    status: 'Draft',
    comment: `${FIRST_NAME} har bedt om fri`,
  },
  {
    id: SHIFT_IDS[3],
    departmentId: null,
    employeeId: null,
    date: '2026-11-21',
    startTime: '10:00',
    endTime: '12:00',
    timeZone: TZ,
    status: 'Open',
  },
];

type Routes = Record<string, (url: URL) => unknown>;

function planday(routes: Routes) {
  const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const route = routes[`${init?.method ?? 'GET'} ${url.pathname}`];
    if (!route) return Response.json({ title: 'Not Found', status: 404 }, { status: 404 });
    const body = route(url);
    return body instanceof Response ? body : Response.json(body);
  });
  return { fetchImpl, options: { accessToken: KEY, fetchImpl, maxAttempts: 1 } };
}

function pagedShifts(rows: unknown[], pageSize = 2, failAt?: number): (url: URL) => unknown {
  return url => {
    const offset = Number(url.searchParams.get('offset') ?? 0);
    if (failAt !== undefined && offset >= failAt) return Response.json({ title: 'Server error' }, { status: 500 });
    return { data: rows.slice(offset, offset + pageSize), paging: { offset, limit: pageSize, total: rows.length } };
  };
}

const NAMES: Routes = {
  // Never asked for by this tool; here so a request to it would get names to leak.
  'GET /hr/v1.0/employees': () => ({
    data: [{ id: EMPLOYEE_ID, firstName: FIRST_NAME, lastName: LAST_NAME }],
    paging: { offset: 0, limit: 50, total: 1 },
  }),
  'GET /hr/v1.0/departments': () => ({
    data: [
      { id: 1, name: 'Café Nord', number: '10' },
      { id: 2, name: 'Bageriet', number: '20' },
    ],
    paging: { offset: 0, limit: 50, total: 2 },
  }),
  'GET /hr/v1.0/employeegroups': () => ({
    data: [
      { id: 5, name: 'Køkken' },
      { id: 6, name: 'Bager' },
    ],
    paging: { offset: 0, limit: 50, total: 2 },
  }),
  'GET /scheduling/v1.0/positions': () => ({ data: [{ id: 9, name: 'Åbner' }], paging: { offset: 0, limit: 50, total: 1 } }),
  'GET /scheduling/v1.0/shifttypes': () => ({
    data: [{ id: 3, name: 'Dagvagt', salaryCode: 'L-123', payPercentage: 50 }],
    paging: { offset: 0, limit: 50, total: 1 },
  }),
};

/**
 * Every key the answer may have, at any depth. An allowlist, not a blocklist: a field that is not here fails the test,
 * whatever it is called.
 */
const ALLOWED_KEYS = new Set([
  // top level
  'period',
  'timeZone',
  'complete',
  'totals',
  'days',
  'shifts',
  // period
  'from',
  'to',
  // counts (totals, days, departments per day)
  'openShifts',
  'draftShifts',
  'hours',
  'openHours',
  'date',
  'departments',
  'department',
  // a shift
  'start',
  'end',
  'startTime',
  'endTime',
  'employeeGroup',
  'position',
  'shiftType',
  'status',
  'filled',
  // a named record: department, employee group, position, shift type
  'id',
  'name',
]);

/** Keys that may hold an `id`: only the named records, never a shift or a person. */
const NAMED_RECORDS = new Set(['department', 'employeeGroup', 'position', 'shiftType']);

function keysOf(value: unknown, parent: string, found: Array<{ key: string; parent: string }>): void {
  if (Array.isArray(value)) {
    for (const item of value) keysOf(item, parent, found);
  } else if (value !== null && typeof value === 'object') {
    for (const [key, inner] of Object.entries(value)) {
      found.push({ key, parent });
      keysOf(inner, key, found);
    }
  }
}

/** Fails on any key outside the allowlist, or an id or name anywhere but in a named record. */
function expectOnlyAllowedFields(data: unknown): void {
  const found: Array<{ key: string; parent: string }> = [];
  keysOf(data, '', found);
  expect(found.length).toBeGreaterThan(0);
  for (const { key, parent } of found) {
    expect(ALLOWED_KEYS.has(key), `field ${key} under ${parent || 'the answer'} is not on the allowlist`).toBe(true);
    if (key === 'id' || key === 'name') expect(NAMED_RECORDS.has(parent), `${key} under ${parent}`).toBe(true);
  }
}

/** Nothing of a person, a comment or a shift id anywhere in the text of the result. */
function expectNothingPersonal(result: unknown): void {
  const text = JSON.stringify(result);
  for (const value of [String(EMPLOYEE_ID), String(OTHER_EMPLOYEE_ID), COMMENT, FIRST_NAME, LAST_NAME, 'example.test', '990001', 'L-123', ...SHIFT_IDS.map(String)]) {
    expect(text, value).not.toContain(value);
  }
}

const SUMMARY = findTool('planday_shift_summary')!;
const ajv = new Ajv({ strict: true });
const fitsCatalogSchema = ajv.compile(plandayToolCatalog.find(entry => entry.name === 'shift_summary')!.outputSchema as object);

describe('shift_summary', () => {
  it('answers in the fixed form: the plan by day and department, without anyone in it', async () => {
    const { options, fetchImpl } = planday({ ...NAMES, 'GET /scheduling/v1.0/shifts': pagedShifts(SHIFTS) });
    const result = await testGateway(options).callTool('shift_summary', { from: '2026-11-20', to: '2026-11-22' });
    expect(result.isError, texts(result).join(' ')).toBeUndefined();
    const data = result.structuredContent as Record<string, unknown>;
    expect(fitsCatalogSchema(data), JSON.stringify(fitsCatalogSchema.errors)).toBe(true);
    expect(SUMMARY.outputSchema!.safeParse(data).success).toBe(true);
    const cafe = { id: 1, name: 'Café Nord' };
    expect(data).toEqual({
      period: { from: '2026-11-20', to: '2026-11-22' },
      timeZone: 'Europe/Copenhagen',
      complete: true,
      totals: { shifts: 4, openShifts: 2, hours: 24.5, openHours: 10, draftShifts: 1 },
      days: [
        {
          date: '2026-11-20',
          shifts: 1,
          openShifts: 0,
          hours: 6,
          openHours: 0,
          departments: [{ department: { id: 2, name: 'Bageriet' }, shifts: 1, openShifts: 0, hours: 6, openHours: 0 }],
        },
        {
          date: '2026-11-21',
          shifts: 3,
          openShifts: 2,
          hours: 18.5,
          openHours: 10,
          departments: [
            { department: cafe, shifts: 2, openShifts: 1, hours: 16.5, openHours: 8 },
            { department: null, shifts: 1, openShifts: 1, hours: 2, openHours: 2 },
          ],
        },
        { date: '2026-11-22', shifts: 0, openShifts: 0, hours: 0, openHours: 0, departments: [] },
      ],
      shifts: [
        {
          date: '2026-11-20',
          start: '2026-11-20T17:00:00+01:00',
          end: '2026-11-20T23:00:00+01:00',
          startTime: '17:00',
          endTime: '23:00',
          hours: 6,
          department: { id: 2, name: 'Bageriet' },
          employeeGroup: { id: 6, name: 'Bager' },
          position: null,
          shiftType: null,
          status: 'Draft',
          filled: true,
        },
        {
          date: '2026-11-21',
          start: '2026-11-21T08:00:00+01:00',
          end: '2026-11-21T16:30:00+01:00',
          startTime: '08:00',
          endTime: '16:30',
          hours: 8.5,
          department: cafe,
          employeeGroup: { id: 5, name: 'Køkken' },
          position: { id: 9, name: 'Åbner' },
          shiftType: { id: 3, name: 'Dagvagt' },
          status: 'Assigned',
          filled: true,
        },
        {
          date: '2026-11-21',
          start: '2026-11-21T10:00:00+01:00',
          end: '2026-11-21T12:00:00+01:00',
          startTime: '10:00',
          endTime: '12:00',
          hours: 2,
          department: null,
          employeeGroup: null,
          position: null,
          shiftType: null,
          status: 'Open',
          filled: false,
        },
        {
          date: '2026-11-21',
          start: '2026-11-21T16:00:00+01:00',
          end: '2026-11-22T00:00:00+01:00',
          startTime: '16:00',
          endTime: '00:00',
          hours: 8,
          department: cafe,
          employeeGroup: { id: 5, name: 'Køkken' },
          position: null,
          shiftType: { id: 3, name: 'Dagvagt' },
          status: 'Open',
          filled: false,
        },
      ],
    });

    // The allowlist holds for the structured answer and for its text.
    expectOnlyAllowedFields(data);
    const json = texts(result).find(text => text.includes('{'))!;
    expectOnlyAllowedFields(JSON.parse(json.slice(json.indexOf('{'))));
    expectNothingPersonal(result);

    // Employees are never read, and no employee filter is sent.
    const urls = (fetchImpl.mock.calls as unknown as Array<[string]>).map(([url]) => new URL(url));
    expect(urls.some(url => url.pathname.startsWith('/hr/v1.0/employees'))).toBe(false);
    const shiftCalls = urls.filter(url => url.pathname === '/scheduling/v1.0/shifts');
    expect(shiftCalls.map(url => url.searchParams.get('offset'))).toEqual(['0', '2']);
    expect(shiftCalls.every(url => !url.searchParams.has('employeeId'))).toBe(true);
  });

  it('refuses an employee filter or any other unknown field before anything is sent', async () => {
    const { options, fetchImpl } = planday({ ...NAMES, 'GET /scheduling/v1.0/shifts': pagedShifts(SHIFTS, 50) });
    const gw = testGateway(options);
    const extras: GatewayJsonObject[] = [{ employeeId: EMPLOYEE_ID }, { employeeIds: [EMPLOYEE_ID] }, { search: FIRST_NAME }];
    for (const extra of extras) {
      const result = await gw.callTool('shift_summary', { from: '2026-11-20', to: '2026-11-22', ...extra });
      expect(result.isError, JSON.stringify(extra)).toBe(true);
      expect(result.structuredContent).toBeUndefined();
    }
    expect(fetchImpl).not.toHaveBeenCalled();
    const inputSchema = plandayToolCatalog.find(entry => entry.name === 'shift_summary')!.inputSchema as { properties: Record<string, unknown> };
    expect(Object.keys(inputSchema.properties).sort()).toEqual(['departmentId', 'employeeGroupId', 'from', 'limit', 'status', 'to']);
  });

  it('keeps the people out also when the shift is sent with unexpected fields in every place', async () => {
    const odd = {
      ...SHIFTS[0],
      id: SHIFT_IDS[0],
      // Shapes Planday does not document, with person data in each.
      department: { id: 1, name: 'Café Nord', manager: `${FIRST_NAME} ${LAST_NAME}` },
      position: { id: 9, name: 'Åbner', employeeId: EMPLOYEE_ID },
      employees: [{ id: EMPLOYEE_ID, firstName: FIRST_NAME }],
      note: COMMENT,
      notes: [COMMENT],
      assignedTo: EMPLOYEE_ID,
    };
    const { options } = planday({
      ...NAMES,
      'GET /hr/v1.0/departments': () => ({
        data: [{ id: 1, name: 'Café Nord', manager: { id: EMPLOYEE_ID, firstName: FIRST_NAME } }],
        paging: { offset: 0, limit: 50, total: 1 },
      }),
      'GET /scheduling/v1.0/positions': () => ({ data: [{ id: 9, name: 'Åbner', employeeId: EMPLOYEE_ID }], paging: { offset: 0, limit: 50, total: 1 } }),
      'GET /scheduling/v1.0/shifts': () => ({ data: [odd], paging: { offset: 0, limit: 50, total: 1 } }),
    });
    const result = await testGateway(options).callTool('shift_summary', { from: '2026-11-21', to: '2026-11-21' });
    expect(result.isError, texts(result).join(' ')).toBeUndefined();
    expectOnlyAllowedFields(result.structuredContent);
    expectNothingPersonal(result);
    expect((result.structuredContent as { shifts: unknown[] }).shifts).toEqual([
      expect.objectContaining({ department: { id: 1, name: 'Café Nord' }, position: { id: 9, name: 'Åbner' }, filled: true }),
    ]);
  });

  it('lists at most limit shifts and keeps the totals over all of them', async () => {
    const { options } = planday({ ...NAMES, 'GET /scheduling/v1.0/shifts': pagedShifts(SHIFTS) });
    const result = await testGateway(options).callTool('shift_summary', { from: '2026-11-20', to: '2026-11-22', limit: 1 });
    const data = result.structuredContent as { shifts: Array<{ date: string }>; totals: { shifts: number } };
    expect(data.shifts.map(row => row.date)).toEqual(['2026-11-20']);
    expect(data.totals.shifts).toBe(4);
  });

  it('passes the department, group and status filters on to Planday', async () => {
    const { options, fetchImpl } = planday({ ...NAMES, 'GET /scheduling/v1.0/shifts': pagedShifts([], 50) });
    await testGateway(options).callTool('shift_summary', { from: '2026-11-20', to: '2026-11-22', departmentId: 1, employeeGroupId: 5, status: 'Open' });
    const url = new URL((fetchImpl.mock.calls[0] as unknown as [string])[0]);
    expect(url.pathname).toBe('/scheduling/v1.0/shifts');
    expect(Object.fromEntries(url.searchParams)).toMatchObject({ from: '2026-11-20', to: '2026-11-22', departmentId: '1', employeeGroupId: '5', shiftStatus: 'Open' });
    expect(url.searchParams.has('employeeId')).toBe(false);
  });

  it('is not complete when a later page of shifts or the names cannot be read', async () => {
    const pageFails = planday({ ...NAMES, 'GET /scheduling/v1.0/shifts': pagedShifts(SHIFTS, 2, 2) });
    const partly = await testGateway(pageFails.options).callTool('shift_summary', { from: '2026-11-20', to: '2026-11-22' });
    expect(partly.isError).toBeUndefined();
    expect(partly.structuredContent).toMatchObject({ complete: false, totals: { shifts: 2 } });
    expect(fitsCatalogSchema(partly.structuredContent)).toBe(true);

    const namesFail = planday({
      ...NAMES,
      'GET /scheduling/v1.0/shifttypes': () => Response.json({ title: 'Forbidden' }, { status: 403 }),
      'GET /scheduling/v1.0/shifts': pagedShifts(SHIFTS, 50),
    });
    const noTypes = await testGateway(namesFail.options).callTool('shift_summary', { from: '2026-11-20', to: '2026-11-22' });
    const data = noTypes.structuredContent as { complete: boolean; shifts: Array<{ shiftType: unknown }> };
    expect(data.complete).toBe(false);
    expect(data.shifts[1]!.shiftType).toEqual({ id: 3, name: null });
    expectOnlyAllowedFields(data);
  });

  it('fails when the first page of shifts cannot be read, and refuses more than 62 days', async () => {
    const fails = planday({ ...NAMES, 'GET /scheduling/v1.0/shifts': pagedShifts(SHIFTS, 2, 0) });
    const failed = await testGateway(fails.options).callTool('shift_summary', { from: '2026-11-20', to: '2026-11-22' });
    expect(failed.isError).toBe(true);
    expect(failed.structuredContent).toBeUndefined();

    const tooLong = planday(NAMES);
    const refused = await testGateway(tooLong.options).callTool('shift_summary', { from: '2026-01-01', to: '2026-03-31' });
    expect(refused.isError).toBe(true);
    expect(tooLong.fetchImpl).not.toHaveBeenCalled();
  });

  it('answers in the same form on the MCP server, with no employee field in the input', async () => {
    const { fetchImpl } = planday({ ...NAMES, 'GET /scheduling/v1.0/shifts': pagedShifts(SHIFTS, 50) });
    const server = createServer({ client: testClient({ accessToken: KEY, fetchImpl }) });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const mcpClient = new Client({ name: 'test', version: '0.0.0' });
    await Promise.all([server.connect(serverTransport), mcpClient.connect(clientTransport)]);
    const { tools } = await mcpClient.listTools();
    const tool = tools.find(entry => entry.name === 'planday_shift_summary')!;
    expect(tool.outputSchema).toBeDefined();
    expect(Object.keys(tool.inputSchema.properties ?? {}).some(key => /employee(?!Group)/i.test(key))).toBe(false);

    // The SDK's client checks structuredContent against the declared outputSchema.
    const result = await mcpClient.callTool({ name: 'planday_shift_summary', arguments: { from: '2026-11-20', to: '2026-11-22' } });
    expect(result.isError).toBeFalsy();
    expectOnlyAllowedFields(result.structuredContent);
    expectNothingPersonal(result);
    expect(JSON.parse(texts(result)[0]!)).toEqual(result.structuredContent);
  });
});
