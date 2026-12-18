// The shift overview (shift_overview): one fixed form (outputSchema) with names, times with offset and totals over the
// whole period. Answers are shaped as Planday's published OpenAPI documents show them; the people, departments and
// shifts are made up, and no Planday portal was used.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Ajv } from 'ajv';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { plandayGatewayTools, plandayToolCatalog } from '../src/gateway.js';
import { createServer } from '../src/server.js';
import { shiftTime } from '../src/planday/overview.js';
import { findTool, mcpToolResult, OUTPUT_NOT_IN_FORM_NOTE } from '../src/tools/planday.js';
import { testClient, testGateway, texts } from './helpers.js';

const KEY = 'oooo-vvvv-rrrr-wwww-1';
const originalEnv = { ...process.env };

beforeEach(() => {
  for (const name of Object.keys(process.env)) if (name.startsWith('PLANDAY_')) delete process.env[name];
});
afterEach(() => {
  process.env = { ...originalEnv };
});

const TZ = 'Europe/Copenhagen';
const shift = (id: number, fields: Record<string, unknown>) => ({ id, departmentId: 1, employeeGroupId: 5, timeZone: TZ, status: 'Assigned', ...fields });

/** Three pages of shifts (50 per page in the tool) is too many to write out: two pages of 2 and 1 with a total of 3. */
const SHIFTS = [
  shift(101, { employeeId: 7, date: '2026-11-21', startDateTime: '2026-11-21T08:00:00.000', endDateTime: '2026-11-21T16:30:00.000', positionId: 9 }),
  shift(102, { employeeId: null, date: '2026-11-21', startDateTime: '2026-11-21T16:00', endDateTime: '2026-11-22T00:00', status: 'Open' }),
  shift(103, { employeeId: 8, date: '2026-11-20', startDateTime: '2026-11-20T17:00', endDateTime: '2026-11-20T23:00', isDraft: true, status: 'Draft' }),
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

/** The shifts, paged as Planday pages them: offset and limit, with the total. Pages of 2 here are forced by `pageOf`. */
function pagedShifts(rows: unknown[], pageSize = 2, failAt?: number): (url: URL) => unknown {
  return url => {
    const offset = Number(url.searchParams.get('offset') ?? 0);
    if (failAt !== undefined && offset >= failAt) return Response.json({ title: 'Server error' }, { status: 500 });
    return { data: rows.slice(offset, offset + pageSize), paging: { offset, limit: pageSize, total: rows.length } };
  };
}

const NAMES: Routes = {
  'GET /hr/v1.0/employees': () => ({
    data: [
      { id: 7, firstName: 'Mia', lastName: 'Holm', email: 'mia@example.test', ssn: '000000-0000' },
      { id: 8, firstName: 'Jonas', lastName: 'Berg' },
    ],
    paging: { offset: 0, limit: 50, total: 2 },
  }),
  'GET /hr/v1.0/departments': () => ({ data: [{ id: 1, name: 'Café Nord', number: '10' }], paging: { offset: 0, limit: 50, total: 1 } }),
  'GET /hr/v1.0/employeegroups': () => ({ data: [{ id: 5, name: 'Køkken' }], paging: { offset: 0, limit: 50, total: 1 } }),
  'GET /scheduling/v1.0/positions': () => ({ data: [{ id: 9, name: 'Åbner' }], paging: { offset: 0, limit: 50, total: 1 } }),
};

const OVERVIEW = findTool('planday_shift_overview')!;
const ajv = new Ajv({ strict: true });
const fitsCatalogSchema = ajv.compile(plandayToolCatalog.find(entry => entry.name === 'shift_overview')!.outputSchema as object);

describe('shift_overview', () => {
  it('answers in the fixed form, with names, offsets and totals over every page', async () => {
    const { options, fetchImpl } = planday({ ...NAMES, 'GET /scheduling/v1.0/shifts': pagedShifts(SHIFTS) });
    const gw = testGateway(options);
    const result = await gw.callTool('shift_overview', { from: '2026-11-20', to: '2026-11-22', departmentId: 1 });
    expect(result.isError, texts(result).join(' ')).toBeUndefined();
    const data = result.structuredContent as Record<string, unknown>;
    expect(fitsCatalogSchema(data), JSON.stringify(fitsCatalogSchema.errors)).toBe(true);
    expect(OVERVIEW.outputSchema!.safeParse(data).success).toBe(true);
    expect(data).toEqual({
      period: { from: '2026-11-20', to: '2026-11-22' },
      timeZone: 'Europe/Copenhagen',
      complete: true,
      totals: { shifts: 3, openShifts: 1, draftShifts: 1, employees: 2, hours: 22.5, openHours: 8 },
      days: [
        { date: '2026-11-20', shifts: 1, openShifts: 0, hours: 6 },
        { date: '2026-11-21', shifts: 2, openShifts: 1, hours: 16.5 },
        { date: '2026-11-22', shifts: 0, openShifts: 0, hours: 0 },
      ],
      shifts: [
        {
          id: 103,
          date: '2026-11-20',
          start: '2026-11-20T17:00:00+01:00',
          end: '2026-11-20T23:00:00+01:00',
          startTime: '17:00',
          endTime: '23:00',
          hours: 6,
          employee: { id: 8, name: 'Jonas Berg' },
          department: { id: 1, name: 'Café Nord' },
          employeeGroup: { id: 5, name: 'Køkken' },
          position: null,
          status: 'Draft',
        },
        {
          id: 101,
          date: '2026-11-21',
          start: '2026-11-21T08:00:00+01:00',
          end: '2026-11-21T16:30:00+01:00',
          startTime: '08:00',
          endTime: '16:30',
          hours: 8.5,
          employee: { id: 7, name: 'Mia Holm' },
          department: { id: 1, name: 'Café Nord' },
          employeeGroup: { id: 5, name: 'Køkken' },
          position: { id: 9, name: 'Åbner' },
          status: 'Assigned',
        },
        {
          id: 102,
          date: '2026-11-21',
          start: '2026-11-21T16:00:00+01:00',
          end: '2026-11-22T00:00:00+01:00',
          startTime: '16:00',
          endTime: '00:00',
          hours: 8,
          employee: null,
          department: { id: 1, name: 'Café Nord' },
          employeeGroup: { id: 5, name: 'Køkken' },
          position: null,
          status: 'Open',
        },
      ],
    });
    // Nothing but the work names: no e-mail, no CPR number.
    expect(JSON.stringify(result)).not.toContain('example.test');
    expect(JSON.stringify(result)).not.toContain('000000');
    // The filters reach Planday; the shifts are read page by page.
    const shiftCalls = (fetchImpl.mock.calls as unknown as Array<[string]>)
      .map(([url]) => new URL(url))
      .filter(url => url.pathname === '/scheduling/v1.0/shifts');
    expect(shiftCalls.map(url => url.searchParams.get('offset'))).toEqual(['0', '2']);
    expect(shiftCalls.every(url => url.searchParams.get('departmentId') === '1' && url.searchParams.get('from') === '2026-11-20')).toBe(true);
  });

  it('lists at most limit shifts and keeps the totals over all of them', async () => {
    const { options } = planday({ ...NAMES, 'GET /scheduling/v1.0/shifts': pagedShifts(SHIFTS) });
    const result = await testGateway(options).callTool('shift_overview', { from: '2026-11-20', to: '2026-11-22', limit: 1 });
    const data = result.structuredContent as { shifts: Array<{ id: number }>; totals: { shifts: number } };
    expect(data.shifts.map(row => row.id)).toEqual([103]);
    expect(data.totals.shifts).toBe(3);
  });

  it('is not complete when a later page of shifts fails, and still answers with what was read', async () => {
    const { options } = planday({ ...NAMES, 'GET /scheduling/v1.0/shifts': pagedShifts(SHIFTS, 2, 2) });
    const result = await testGateway(options).callTool('shift_overview', { from: '2026-11-20', to: '2026-11-22' });
    expect(result.isError).toBeUndefined();
    const data = result.structuredContent as { complete: boolean; totals: { shifts: number } };
    expect(data.complete).toBe(false);
    expect(data.totals.shifts).toBe(2);
    expect(fitsCatalogSchema(data)).toBe(true);
  });

  it('fails when the first page of shifts cannot be read', async () => {
    const { options } = planday({ ...NAMES, 'GET /scheduling/v1.0/shifts': pagedShifts(SHIFTS, 2, 0) });
    const result = await testGateway(options).callTool('shift_overview', { from: '2026-11-20', to: '2026-11-22' });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toBeUndefined();
  });

  it('gives a name as null and the answer as not complete when the names cannot be read', async () => {
    const { options } = planday({
      ...NAMES,
      'GET /hr/v1.0/employees': () => Response.json({ title: 'Forbidden' }, { status: 403 }),
      'GET /scheduling/v1.0/shifts': pagedShifts(SHIFTS, 50),
    });
    const result = await testGateway(options).callTool('shift_overview', { from: '2026-11-20', to: '2026-11-22' });
    const data = result.structuredContent as { complete: boolean; shifts: Array<{ employee: unknown; department: unknown }> };
    expect(data.complete).toBe(false);
    expect(data.shifts[0]!.employee).toEqual({ id: 8, name: null });
    expect(data.shifts[0]!.department).toEqual({ id: 1, name: 'Café Nord' });
    expect(fitsCatalogSchema(data)).toBe(true);
  });

  it('stops reading names once every name the shifts refer to is found', async () => {
    const people = Array.from({ length: 5_000 }, (_, i) => ({ id: i + 1, firstName: 'Person', lastName: String(i + 1) }));
    const { options, fetchImpl } = planday({
      ...NAMES,
      'GET /hr/v1.0/employees': url => {
        const offset = Number(url.searchParams.get('offset') ?? 0);
        return { data: people.slice(offset, offset + 50), paging: { offset, limit: 50, total: people.length } };
      },
      'GET /scheduling/v1.0/shifts': pagedShifts(SHIFTS, 50),
    });
    const result = await testGateway(options).callTool('shift_overview', { from: '2026-11-20', to: '2026-11-22' });
    const data = result.structuredContent as { complete: boolean; shifts: Array<{ employee: { name: string } | null }> };
    expect(data.complete).toBe(true);
    expect(data.shifts.map(row => row.employee?.name ?? null)).toEqual(['Person 8', 'Person 7', null]);
    expect(fetchImpl.mock.calls.filter(([url]) => String(url).includes('/hr/v1.0/employees')).length).toBe(1);
  });

  it('is not complete when the same shift comes on two pages', async () => {
    const { options } = planday({ ...NAMES, 'GET /scheduling/v1.0/shifts': pagedShifts([SHIFTS[0], SHIFTS[1], SHIFTS[1]], 2) });
    const result = await testGateway(options).callTool('shift_overview', { from: '2026-11-20', to: '2026-11-22' });
    const data = result.structuredContent as { complete: boolean; totals: { shifts: number } };
    expect(data.totals.shifts).toBe(2);
    expect(data.complete).toBe(false);
  });

  it('is not complete when Planday has more shifts than the most pages', async () => {
    const many = Array.from({ length: 2_001 }, (_, i) => shift(1_000 + i, { employeeId: null, date: '2026-11-20', startTime: '08:00', endTime: '09:00' }));
    const { options, fetchImpl } = planday({ ...NAMES, 'GET /scheduling/v1.0/shifts': pagedShifts(many, 50) });
    const result = await testGateway(options).callTool('shift_overview', { from: '2026-11-20', to: '2026-11-20', limit: 200 });
    const data = result.structuredContent as { complete: boolean; totals: { shifts: number; openHours: number }; shifts: unknown[] };
    expect(data.complete).toBe(false);
    expect(data.totals.shifts).toBe(2_000);
    expect(data.totals.openHours).toBe(2_000);
    expect(data.shifts).toHaveLength(200);
    expect(fetchImpl.mock.calls.filter(([url]) => String(url).includes('/shifts?')).length).toBe(40);
  });

  it('builds the times from the date and clock times when Planday gives no date-time, and keeps the local time without a known zone', async () => {
    const { options } = planday({
      ...NAMES,
      'GET /scheduling/v1.0/shifts': () => ({
        data: [
          shift(201, { employeeId: 7, date: '2026-11-20', startTime: '22:00', endTime: '06:00' }),
          shift(202, { employeeId: 7, date: '2026-11-21', startDateTime: '2026-11-21T10:00', endDateTime: '2026-11-21T12:15', timeZone: 'Not/AZone' }),
        ],
        paging: { offset: 0, limit: 50, total: 2 },
      }),
    });
    const result = await testGateway(options).callTool('shift_overview', { from: '2026-11-20', to: '2026-11-21' });
    const data = result.structuredContent as { totals: { hours: number; employees: number }; shifts: Array<Record<string, unknown>> };
    expect(data.shifts[0]).toMatchObject({ id: 201, start: '2026-11-20T22:00:00+01:00', end: '2026-11-21T06:00:00+01:00', hours: 8 });
    expect(data.shifts[1]).toMatchObject({ id: 202, start: null, end: null, startTime: '10:00', endTime: '12:15', hours: 2.25 });
    expect(data.totals).toMatchObject({ hours: 10.25, employees: 1 });
    expect(fitsCatalogSchema(data)).toBe(true);
  });

  it('answers an empty period with zeros and reads no names', async () => {
    const { options, fetchImpl } = planday({ ...NAMES, 'GET /scheduling/v1.0/shifts': () => ({ data: [], paging: { offset: 0, limit: 50, total: 0 } }) });
    const result = await testGateway(options).callTool('shift_overview', { from: '2026-11-21', to: '2026-11-22' });
    expect(result.structuredContent).toEqual({
      period: { from: '2026-11-21', to: '2026-11-22' },
      timeZone: null,
      complete: true,
      totals: { shifts: 0, openShifts: 0, draftShifts: 0, employees: 0, hours: 0, openHours: 0 },
      days: [
        { date: '2026-11-21', shifts: 0, openShifts: 0, hours: 0 },
        { date: '2026-11-22', shifts: 0, openShifts: 0, hours: 0 },
      ],
      shifts: [],
    });
    expect(fetchImpl.mock.calls.every(([url]) => String(url).includes('/scheduling/v1.0/shifts') || String(url).includes('/token'))).toBe(true);
  });

  it('refuses a period of more than 62 days before anything is sent', async () => {
    const { options, fetchImpl } = planday(NAMES);
    const result = await testGateway(options).callTool('shift_overview', { from: '2026-01-01', to: '2026-03-31' });
    expect(result.isError).toBe(true);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe('shift times', () => {
  it('uses the offset in force at the time, across daylight saving', () => {
    expect(shiftTime('2026-03-29T01:30', TZ)?.iso).toBe('2026-03-29T01:30:00+01:00');
    expect(shiftTime('2026-03-29T03:30', TZ)?.iso).toBe('2026-03-29T03:30:00+02:00');
    expect(shiftTime('2026-07-01T12:00:00.000', TZ)?.iso).toBe('2026-07-01T12:00:00+02:00');
    expect(shiftTime('2026-07-01T12:00:00Z', undefined)?.iso).toBe('2026-07-01T12:00:00+00:00');
    expect(shiftTime('2026-07-01T12:00', undefined)?.iso).toBeUndefined();
    expect(shiftTime('not a time', TZ)).toBeUndefined();
  });
});

describe('the fixed form on the MCP server and in the catalog', () => {
  it('declares outputSchema for the shift overview, the shift summary and the HR figures only, on the MCP server and in the catalog', async () => {
    const withForm = plandayToolCatalog.filter(entry => entry.outputSchema !== undefined).map(entry => entry.name);
    expect([...withForm].sort()).toEqual(['shift_overview', 'shift_summary', 'tenure_by_group', 'turnover_by_group']);
    expect(plandayGatewayTools.find(tool => tool.name === 'shift_overview')!.outputSchema).toEqual(
      plandayToolCatalog.find(entry => entry.name === 'shift_overview')!.outputSchema,
    );

    const { fetchImpl } = planday({ ...NAMES, 'GET /scheduling/v1.0/shifts': pagedShifts(SHIFTS, 50) });
    const server = createServer({ client: testClient({ accessToken: KEY, fetchImpl }) });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const mcpClient = new Client({ name: 'test', version: '0.0.0' });
    await Promise.all([server.connect(serverTransport), mcpClient.connect(clientTransport)]);
    const { tools } = await mcpClient.listTools();
    expect(tools.filter(tool => tool.outputSchema).map(tool => tool.name).sort()).toEqual(['planday_shift_overview', 'planday_shift_summary', 'planday_tenure_by_group', 'planday_turnover_by_group']);

    // The SDK's client checks structuredContent against the declared outputSchema.
    const result = await mcpClient.callTool({ name: 'planday_shift_overview', arguments: { from: '2026-11-20', to: '2026-11-22' } });
    expect(result.isError).toBeFalsy();
    expect((result.structuredContent as { totals: { shifts: number } }).totals.shifts).toBe(3);
    expect(JSON.parse(texts(result)[0]!)).toEqual(result.structuredContent);
  });

  it('passes an answer that does not fit the form on as text only on the gateway', async () => {
    // The overview always builds its form; a check that fails stands for a future mistake in it.
    const { options } = planday({ ...NAMES, 'GET /scheduling/v1.0/shifts': pagedShifts(SHIFTS, 50) });
    const gw = testGateway(options);
    const spy = vi.spyOn(OVERVIEW.outputSchema!, 'safeParse').mockReturnValue({ success: false } as never);
    try {
      const result = await gw.callTool('shift_overview', { from: '2026-11-20', to: '2026-11-22' });
      expect(result.structuredContent).toBeUndefined();
      expect(result.isError).toBe(true);
      expect(texts(result)[0]).toBe(OUTPUT_NOT_IN_FORM_NOTE);
      expect(texts(result)[1]).toContain('"totals":{"shifts":3');
    } finally {
      spy.mockRestore();
    }
    // In form: structuredContent and no error.
    const ok = await gw.callTool('shift_overview', { from: '2026-11-20', to: '2026-11-22' });
    expect(ok.isError).toBeUndefined();
    expect(ok.structuredContent).toBeDefined();
  });

  it('passes an answer that does not fit the form on as text only', () => {
    const notInForm = { period: { from: '2026-11-20', to: '2026-11-22' }, totals: { shifts: 'many' } };
    const result = mcpToolResult(OVERVIEW, notInForm);
    expect(result).not.toHaveProperty('structuredContent');
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toBe(OUTPUT_NOT_IN_FORM_NOTE);
    expect(JSON.parse(result.content[1]!.text)).toEqual(notInForm);
    // A tool without a form is unchanged: text only, no structuredContent.
    expect(mcpToolResult(findTool('planday_list_shifts')!, { shifts: [] })).not.toHaveProperty('structuredContent');
  });
});
