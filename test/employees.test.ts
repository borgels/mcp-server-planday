// Create and update employees in their work details (borgels/mcp-server-planday#21). Answers are shaped as Planday's
// published HR OpenAPI document shows them (https://openapi.planday.com/hr/swagger/v1.0/swagger.json); no Planday
// portal was used.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPlandayGateway, plandayToolCatalog, resolvePlandayChange, type GatewayJsonObject } from '../src/gateway.js';
import { EMPLOYEE_WRITE_FIELDS } from '../src/planday/resources.js';
import { CLIENT_ID, withToken } from './helpers.js';

const TOKEN = 'eeee-mmmm-pppp-llll-1';
const originalEnv = { ...process.env };

beforeEach(() => {
  for (const name of Object.keys(process.env)) if (name.startsWith('PLANDAY_')) delete process.env[name];
});
afterEach(() => {
  process.env = { ...originalEnv };
});

type Handler = (url: URL, init: RequestInit) => unknown;
type Call = { method: string; path: string; query: URLSearchParams; body: unknown };

/** A Planday stand-in: routes by "METHOD /path"; a route may be a list of answers, given in turn. Unknown: 404. */
function planday(routes: Record<string, Handler | unknown>, policy: Record<string, unknown> = { enableWrites: true }) {
  const calls: Call[] = [];
  const turns = new Map<string, number>();
  const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? 'GET';
    calls.push({ method, path: url.pathname, query: url.searchParams, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    const key = `${method} ${url.pathname}`;
    let route = routes[key];
    if (Array.isArray(route) && route.length > 0 && route.every(entry => typeof entry === 'object' && entry !== null && 'turn' in entry)) {
      const turn = turns.get(key) ?? 0;
      turns.set(key, turn + 1);
      route = (route[Math.min(turn, route.length - 1)] as { turn: unknown }).turn;
    }
    if (route === undefined) return Response.json({ title: 'Not Found', status: 404 }, { status: 404 });
    const body = typeof route === 'function' ? (route as Handler)(url, init ?? {}) : route;
    if (body instanceof Response) return body;
    if (body === null) return new Response(null, { status: 204 });
    return Response.json(body);
  });
  const gw = createPlandayGateway({ clientId: CLIENT_ID, refreshToken: TOKEN, maxAttempts: 1, fetchImpl: withToken(fetchImpl), policy: policy as never });
  const writes = () => calls.filter(c => c.method !== 'GET');
  return { gw, calls, writes };
}

const call = (gw: ReturnType<typeof planday>['gw'], tool: string, input: GatewayJsonObject = {}) => gw.callTool(tool, input);
const text = (result: { content: Array<{ text: string }> }) => result.content.map(c => c.text).join(' ');

/** Everything Planday may hold about an employee, special fields and rights included, as GET by id can answer it. */
const STORED = {
  id: 77,
  firstName: 'Ada',
  lastName: 'Jensen',
  userName: 'ada@example.com',
  email: 'ada@example.com',
  cellPhone: '12345678',
  cellPhoneCountryCode: 'DK',
  jobTitle: 'Tjener',
  departments: [1],
  employeeGroups: [5],
  hiredFrom: '2026-12-01',
  primaryDepartmentId: 1,
  gender: 'Female',
  ssn: '010190-1234',
  birthDate: '1990-01-01',
  bankAccount: { registrationNumber: '1234', accountNumber: '0001234567' },
  salaryIdentifier: 'S-77',
  street1: 'Eksempelvej 1',
  securityGroups: [3],
  isDeactivated: false,
};

const FULL_CREATE = {
  firstName: 'Ada',
  lastName: 'Jensen',
  departments: [1],
  email: 'ada@example.com',
  cellPhone: '12345678',
  cellPhoneCountryCode: 'DK',
  jobTitle: 'Tjener',
  employeeGroups: [5],
  hiredFrom: '2026-12-01',
  primaryDepartmentId: 1,
  gender: 'Female',
};

/** Field names that must never be in a body this server sends to Planday. */
const FORBIDDEN = /ssn|birthDate|bankAccount|salary|wage|workHours|contractRules|employeeType|street|zip|city|security|isSupervisor|supervisor|isPublic|password|skill|admin|right/i;

describe('create_employee', () => {
  it('sends only the work fields, with the e-mail as username, and reads the employee back', async () => {
    const { gw, writes, calls } = planday({
      'POST /hr/v1.0/employees': { data: { id: 77, securityGroups: [3] } },
      'GET /hr/v1.0/employees/77': { data: STORED },
    });
    const result = await call(gw, 'create_employee', FULL_CREATE);
    expect(result.isError, text(result)).toBeUndefined();
    expect(writes().map(c => `${c.method} ${c.path}`)).toEqual(['POST /hr/v1.0/employees']);
    expect(writes()[0]?.body).toEqual({ ...FULL_CREATE, userName: 'ada@example.com' });
    expect(Object.keys(writes()[0]?.body as object).join(' ')).not.toMatch(FORBIDDEN);
    // No invitation, no password reset, no security group: only the create and the read-back.
    expect(calls.map(c => `${c.method} ${c.path}`)).toEqual(['POST /hr/v1.0/employees', 'GET /hr/v1.0/employees/77']);
    // The special fields are not asked for on the read-back.
    expect(calls[1]?.query.has('special')).toBe(false);
    const answer = result.structuredContent as Record<string, unknown>;
    expect(answer).toMatchObject({ created: true, employeeId: 77, sent: FULL_CREATE });
    expect(answer.held).toEqual({
      firstName: 'Ada',
      lastName: 'Jensen',
      email: 'ada@example.com',
      cellPhone: '12345678',
      cellPhoneCountryCode: 'DK',
      jobTitle: 'Tjener',
      departments: [1],
      employeeGroups: [5],
      hiredFrom: '2026-12-01',
      primaryDepartmentId: 1,
      gender: 'Female',
    });
    expect(answer.notAsSent).toBeUndefined();
    // Nothing Planday holds beyond the work fields reaches the answer.
    expect(JSON.stringify(answer)).not.toMatch(/010190|1990-01-01|0001234567|S-77|Eksempelvej|securityGroups/);
  });

  it('makes a draft employee without username when no e-mail is given, and leaves gender out of the answer', async () => {
    const { gw, writes } = planday({
      'POST /hr/v1.0/employees': { data: { id: 78 } },
      'GET /hr/v1.0/employees/78': { data: { id: 78, firstName: 'Bo', lastName: 'Holm', departments: [2], gender: 'Male' } },
    });
    const result = await call(gw, 'create_employee', { firstName: 'Bo', lastName: 'Holm', departments: [2] });
    expect(result.isError, text(result)).toBeUndefined();
    expect(writes()[0]?.body).toEqual({ firstName: 'Bo', lastName: 'Holm', departments: [2] });
    const held = (result.structuredContent as { held: Record<string, unknown> }).held;
    expect(held).not.toHaveProperty('gender');
    expect(held).toMatchObject({ firstName: 'Bo', lastName: 'Holm', departments: [2], email: null });
  });

  it('names a field Planday does not hold as sent', async () => {
    const { gw } = planday({
      'POST /hr/v1.0/employees': { data: { id: 77 } },
      'GET /hr/v1.0/employees/77': { data: { ...STORED, jobTitle: null, employeeGroups: [] } },
    });
    const result = await call(gw, 'create_employee', FULL_CREATE);
    expect(result.isError, text(result)).toBeUndefined();
    expect((result.structuredContent as { notAsSent: string[] }).notAsSent).toEqual(['jobTitle', 'employeeGroups']);
  });

  it('says so, without failing, when the read-back fails after Planday accepted the employee', async () => {
    const { gw, writes } = planday({ 'POST /hr/v1.0/employees': { data: { id: 77 } } });
    const result = await call(gw, 'create_employee', { firstName: 'Ada', lastName: 'Jensen', departments: [1] });
    expect(result.isError, text(result)).toBeUndefined();
    expect(writes()).toHaveLength(1);
    expect(result.structuredContent).toMatchObject({ created: true, employeeId: 77, held: null, readBack: 'failed' });
  });

  it('fails with a text that warns against repeating when the answer has no id', async () => {
    const { gw } = planday({ 'POST /hr/v1.0/employees': { data: {} } });
    const result = await call(gw, 'create_employee', { firstName: 'Ada', lastName: 'Jensen', departments: [1] });
    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(/may have been created/);
  });

  it('refuses special fields, salary, rights, passwords and any other field before anything is sent', async () => {
    const { gw, calls } = planday({});
    const base = { firstName: 'Ada', lastName: 'Jensen', departments: [1] };
    for (const extra of [
      { ssn: '010190-1234' },
      { birthDate: '1990-01-01' },
      { bankAccount: { registrationNumber: '1', accountNumber: '2' } },
      { salaryIdentifier: 'S-1' },
      { workHours: 160 },
      { contractRulesRuleId: 1 },
      { employeeTypeId: 1 },
      { securityGroups: [1] },
      { isSupervisor: true },
      { supervisorId: 1 },
      { isPublic: true },
      { skillIds: [1] },
      { street1: 'Eksempelvej 1' },
      { password: 'x' },
      { userName: 'boss@example.com' },
      { custom_123: 'x' },
    ]) {
      const result = await call(gw, 'create_employee', { ...base, ...extra } as unknown as GatewayJsonObject);
      expect(result.isError, JSON.stringify(extra)).toBe(true);
    }
    expect(calls).toEqual([]);
  });

  it('refuses invalid values and contradictions before anything is sent', async () => {
    const { gw, calls } = planday({});
    const base = { firstName: 'Ada', lastName: 'Jensen', departments: [1] };
    for (const input of [
      { firstName: 'Ada', lastName: 'Jensen' },
      { ...base, departments: [] },
      { ...base, firstName: ' ' },
      { ...base, email: 'not-an-email' },
      { ...base, cellPhone: '+45 1234' },
      { ...base, cellPhoneCountryCode: 'DK' },
      { ...base, cellPhone: '12345678', cellPhoneCountryCode: 'dk' },
      { ...base, primaryDepartmentId: 2 },
      { ...base, hiredFrom: '2026-02-30' },
      { ...base, gender: 'Other' },
    ]) {
      const result = await call(gw, 'create_employee', input as unknown as GatewayJsonObject);
      expect(result.isError, JSON.stringify(input)).toBe(true);
    }
    expect(calls).toEqual([]);
  });

  it('is off unless writes are enabled', async () => {
    const { gw, calls } = planday({}, {});
    const result = await call(gw, 'create_employee', { firstName: 'Ada', lastName: 'Jensen', departments: [1] });
    expect(result.isError).toBe(true);
    expect(calls).toEqual([]);
  });
});

describe('update_employee', () => {
  it('reads first, sends only the fields given and answers with before and what Planday holds', async () => {
    const after = { ...STORED, jobTitle: 'Bartender', employeeGroups: [6, 5] };
    const { gw, writes, calls } = planday({
      'GET /hr/v1.0/employees/77': [{ turn: { data: STORED } }, { turn: { data: after } }],
      'PUT /hr/v1.0/employees/77': null,
    });
    const result = await call(gw, 'update_employee', { employeeId: 77, jobTitle: 'Bartender', employeeGroups: [5, 6] });
    expect(result.isError, text(result)).toBeUndefined();
    expect(calls.map(c => `${c.method} ${c.path}`)).toEqual(['GET /hr/v1.0/employees/77', 'PUT /hr/v1.0/employees/77', 'GET /hr/v1.0/employees/77']);
    expect(writes()[0]?.body).toEqual({ jobTitle: 'Bartender', employeeGroups: [5, 6] });
    expect(result.structuredContent).toEqual({
      updated: true,
      employeeId: 77,
      sent: { jobTitle: 'Bartender', employeeGroups: [5, 6] },
      before: { jobTitle: 'Tjener', employeeGroups: [5] },
      held: { jobTitle: 'Bartender', employeeGroups: [5, 6] },
    });
    expect(calls.some(c => c.query.has('special'))).toBe(false);
  });

  it('names any other work field that changed, and a field not held as sent', async () => {
    const after = { ...STORED, firstName: 'Ada', departments: [], cellPhone: '87654321' };
    const { gw } = planday({
      'GET /hr/v1.0/employees/77': [{ turn: { data: STORED } }, { turn: { data: after } }],
      'PUT /hr/v1.0/employees/77': null,
    });
    const result = await call(gw, 'update_employee', { employeeId: 77, firstName: 'Adda' });
    expect(result.isError, text(result)).toBeUndefined();
    expect(result.structuredContent).toMatchObject({ notAsSent: ['firstName'], alsoChanged: ['cellPhone', 'departments'] });
  });

  it('never sends an e-mail, gender, special field, salary, right or password', async () => {
    const { gw, calls } = planday({});
    for (const extra of [
      { email: 'new@example.com' },
      { userName: 'new@example.com' },
      { gender: 'Male' },
      { ssn: '010190-1234' },
      { birthDate: '1990-01-01' },
      { bankAccount: { accountNumber: '1' } },
      { salaryIdentifier: 'S-1' },
      { workHours: 10 },
      { securityGroups: [1] },
      { isSupervisor: true },
      { password: 'x' },
      { street1: 'x' },
    ]) {
      const result = await call(gw, 'update_employee', { employeeId: 77, jobTitle: 'Bartender', ...extra } as unknown as GatewayJsonObject);
      expect(result.isError, JSON.stringify(extra)).toBe(true);
    }
    expect(calls).toEqual([]);
  });

  it('refuses a call with nothing to change, before anything is read', async () => {
    const { gw, calls } = planday({});
    expect((await call(gw, 'update_employee', { employeeId: 77 })).isError).toBe(true);
    expect((await call(gw, 'update_employee', { employeeId: 77, cellPhoneCountryCode: 'DK' })).isError).toBe(true);
    expect((await call(gw, 'update_employee', { employeeId: 77, departments: [1], primaryDepartmentId: 2 })).isError).toBe(true);
    expect(calls).toEqual([]);
  });

  it('sends nothing when the employee cannot be read first', async () => {
    const { gw, writes } = planday({ 'GET /hr/v1.0/employees/77': { data: { id: 78 } } });
    const result = await call(gw, 'update_employee', { employeeId: 77, jobTitle: 'Bartender' });
    expect(result.isError).toBe(true);
    expect(writes()).toEqual([]);
  });

  it('says so, without failing, when the read-back fails after Planday accepted the change', async () => {
    const { gw } = planday({
      'GET /hr/v1.0/employees/77': [{ turn: { data: STORED } }, { turn: Response.json({ status: 500 }, { status: 500 }) }],
      'PUT /hr/v1.0/employees/77': null,
    });
    const result = await call(gw, 'update_employee', { employeeId: 77, jobTitle: 'Bartender' });
    expect(result.isError, text(result)).toBeUndefined();
    expect(result.structuredContent).toMatchObject({ updated: true, before: { jobTitle: 'Tjener' }, held: null, readBack: 'failed' });
  });
});

describe('catalog and change resolution', () => {
  it('lists both as writes, off by default, without confirmation, with an employee change spec', () => {
    const create = plandayToolCatalog.find(entry => entry.name === 'create_employee')!;
    const update = plandayToolCatalog.find(entry => entry.name === 'update_employee')!;
    for (const entry of [create, update]) {
      expect([entry.riskLevel, entry.enabledByDefault, entry.requiresConfirmation, entry.self, entry.broad]).toEqual(['write', false, false, false, false]);
      expect(entry.change?.record).toBe('employee');
      expect(entry.change?.movesMoney).toBe(false);
      expect(entry.inputSchema.additionalProperties).toBe(false);
      const properties = Object.keys(entry.inputSchema.properties as object);
      expect(properties.join(' ')).not.toMatch(FORBIDDEN);
      for (const name of properties) expect([...EMPLOYEE_WRITE_FIELDS, 'employeeId']).toContain(name);
    }
    expect(create.change?.action).toBe('create');
    expect(update.change?.action).toBe('update');
    expect(create.inputSchema.required).toEqual(['firstName', 'lastName', 'departments']);
    expect(Object.keys(update.inputSchema.properties as object)).not.toContain('email');
    expect(create.upstream.map(op => `${op.method} ${op.path}`)).toEqual(['POST /hr/v1.0/employees', 'GET /hr/v1.0/employees/{employeeId}']);
    expect(update.upstream.map(op => `${op.method} ${op.path}`)).toEqual(['GET /hr/v1.0/employees/{employeeId}', 'PUT /hr/v1.0/employees/{employeeId}']);
  });

  it('resolves the change with ids, counts and the date, never a name, e-mail or phone', () => {
    const created = resolvePlandayChange('create_employee', FULL_CREATE);
    expect(created).toEqual({
      ok: true,
      change: {
        tool: 'create_employee',
        action: 'create',
        record: 'employee',
        movesMoney: false,
        requiresConfirmation: false,
        values: { departments: 1, employeeGroups: 1, primaryDepartmentId: 1, hiredFrom: '2026-12-01' },
      },
    });
    expect(JSON.stringify(created)).not.toMatch(/Ada|Jensen|example|12345678|Tjener|Female/);
    const updated = resolvePlandayChange('update_employee', { employeeId: 77, lastName: 'Holm', departments: [1, 2] });
    expect(updated).toMatchObject({ ok: true, change: { action: 'update', record: 'employee', values: { employeeId: 77, departments: 2 } } });
    expect(JSON.stringify(updated)).not.toContain('Holm');
    expect(resolvePlandayChange('update_employee', { employeeId: 77 }).ok).toBe(false);
    expect(resolvePlandayChange('create_employee', { ...FULL_CREATE, ssn: '1' }).ok).toBe(false);
  });
});
