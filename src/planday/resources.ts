import { z } from 'zod/v4';
import { failureMetadata, nestedFailuresAsStatus, PlandayAnswerError } from '../errors.js';
import { ActAsRefusedError } from '../act-as.js';
import { encodePathParam } from '../path-params.js';
import type { QueryValue, UpstreamClient } from './client.js';

/**
 * Calls to the Planday Open API, after its published OpenAPI documents
 * (https://openapi.planday.com/{hr,scheduling,punchclock}/swagger/v1.0/swagger.json)
 * and https://developer.planday.com. From those:
 *
 * - A record is answered as `{ "data": {...} }`, a list as
 *   `{ "data": [...], "paging": { "offset", "limit", "total" } }`.
 * - Ids are 64-bit integers; lists take `offset` and `limit` (at most 50
 *   for employees, departments, employee groups, shift types and positions).
 *
 * Every answer is parsed with a schema per resource, sub-objects included:
 * a present field must have its documented type, a record must have the id
 * that was asked for, and one entry of a list that does not fit refuses the
 * whole answer. Fields a schema does not name are dropped by the parse.
 *
 * Personal data. Employees are read without the fields Planday calls
 * "special" (SSN, i.e. CPR, bank account, birth date): the `special` query
 * parameter is never sent, and the schemas leave those fields out even if
 * they come. Salary identifier, home address, gender, username and the
 * reason for a deactivation are left out as well. No tool reads wages, pay
 * rates, salary codes or the time-and-cost figures; shift types are read
 * without their pay fields, shifts without their default wage. Creating and
 * updating an employee sends only the work fields in EMPLOYEE_WRITE_FIELDS:
 * never a special field, a salary field, a security group, a user right or a
 * password.
 */

type Json = Record<string, unknown>;

/** An answer that is not shaped as documented: our own text, nothing of the answer. */
export class UnexpectedAnswerError extends Error {
  constructor() {
    super('Planday answered without the expected data. Nothing in the answer was used.');
    this.name = 'UnexpectedAnswerError';
  }
}

// ---------------------------------------------------------------------------
// Schemas, after the OpenAPI documents.

const id = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}/).max(40);
const dateTime = z.string().regex(/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/).max(40);
const time = z.string().regex(/^\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/);
const text = (max: number) => z.string().max(max);
const ids = z.array(id).max(10_000);

const paging = z.object({ offset: z.number().int().min(0), limit: z.number().int().min(0), total: z.number().int().min(0) });

const department = z.object({ id, name: text(500).nullable().optional(), number: text(100).nullable().optional() });
const employeeGroup = z.object({ id, name: text(500).nullable().optional() });

/** The work fields of an employee. CPR (ssn), bank account, birth date (special fields), salary identifier, address and gender (ordinary fields) are not here, so the parse drops them. */
const employee = z.object({
  id,
  firstName: text(200).nullable().optional(),
  lastName: text(200).nullable().optional(),
  jobTitle: text(500).nullable().optional(),
  email: text(320).nullable().optional(),
  cellPhone: text(100).nullable().optional(),
  primaryDepartmentId: id.nullable().optional(),
  departments: ids.nullable().optional(),
  employeeGroups: ids.nullable().optional(),
  employeeTypeId: id.nullable().optional(),
  skillIds: ids.nullable().optional(),
  supervisorEmployeeId: id.nullable().optional(),
  hiredDate: date.nullable().optional(),
  hiredFrom: date.nullable().optional(),
  deactivationDate: date.nullable().optional(),
  isDeactivated: z.boolean().optional(),
});

const SHIFT_STATUSES = [
  'Open',
  'Assigned',
  'Approved',
  'ForSale',
  'Draft',
  'OnDuty',
  'PendingSwapAcceptance',
  'PendingApproval',
  'PunchclockStarted',
  'PunchclockFinished',
  'PunchclockApproved',
] as const;

const manualBreak = z.object({
  id,
  startDateTime: dateTime.optional(),
  endDateTime: dateTime.optional(),
  startTime: time.optional(),
  endTime: time.optional(),
  isPaidBreak: z.boolean().optional(),
});

/** A shift. The default wage (defaultWage) is not here. */
export const shiftSchema = z.object({
  id,
  departmentId: id.nullable().optional(),
  employeeId: id.nullable().optional(),
  employeeGroupId: id.nullable().optional(),
  positionId: id.nullable().optional(),
  shiftTypeId: id.nullable().optional(),
  date: date.nullable().optional(),
  comment: text(5000).nullable().optional(),
  timeZone: text(100).nullable().optional(),
  punchClockShiftId: id.nullable().optional(),
  startDateTime: dateTime.nullable().optional(),
  endDateTime: dateTime.nullable().optional(),
  startTime: time.nullable().optional(),
  endTime: time.nullable().optional(),
  status: z.enum(SHIFT_STATUSES).optional(),
  isDraft: z.boolean().optional(),
  dateTimeCreated: dateTime.nullable().optional(),
  dateTimeModified: dateTime.nullable().optional(),
  skillIds: ids.nullable().optional(),
  manualBreaks: z.array(manualBreak).max(100).nullable().optional(),
});

const shift = shiftSchema;

/** A shift type, without its pay fields (salaryCode, payPercentage, payMonetary, paymentType). */
const shiftType = z.object({
  id,
  name: text(500).nullable().optional(),
  color: text(20).nullable().optional(),
  isActive: z.boolean().optional(),
  allowsBreaks: z.boolean().optional(),
  allowBooking: z.boolean().optional(),
});

/** A position, without its revenue fields. */
const position = z.object({
  id,
  name: text(500).nullable().optional(),
  isActive: z.boolean().optional(),
  departmentId: id.nullable().optional(),
  sectionId: id.nullable().optional(),
  employeeGroupId: id.nullable().optional(),
  startDate: date.nullable().optional(),
  endDate: date.nullable().optional(),
});

const requester = z.object({ employeeId: id, shiftRequestId: id.optional(), dateCreated: dateTime.nullable().optional() });
const shiftWithRequests = z.object({
  shiftId: id,
  departmentId: id.nullable().optional(),
  date: date.nullable().optional(),
  startDateTime: dateTime.nullable().optional(),
  endDateTime: dateTime.nullable().optional(),
  employeeGroupId: id.nullable().optional(),
  positionId: id.nullable().optional(),
  shiftTypeId: id.nullable().optional(),
  status: z.enum(SHIFT_STATUSES).optional(),
  requesters: z.array(requester).max(1_000),
});

const punchClockRecord = z.object({
  id,
  shiftId: id.nullable().optional(),
  departmentId: id,
  employeeId: id.nullable().optional(),
  startDateTime: dateTime.nullable().optional(),
  endDateTime: dateTime.nullable().optional(),
  shiftStartDateTime: dateTime.nullable().optional(),
  shiftEndDateTime: dateTime.nullable().optional(),
  description: text(5000).nullable().optional(),
  isApproved: z.boolean().nullable().optional(),
});

/** `{ data: {...} }` with the schema; with `expectedId`, the record asked for. */
function record<S extends z.ZodType>(schema: S, body: unknown, expectedId?: number): z.infer<S> {
  const result = z.object({ data: schema }).safeParse(body);
  if (!result.success) throw new UnexpectedAnswerError();
  const data = (result.data as { data: z.infer<S> }).data;
  if (expectedId !== undefined && (data as { id?: unknown }).id !== expectedId) throw new UnexpectedAnswerError();
  return data;
}

/** `{ data: [...], paging? }` with every entry fitting the schema. */
function list<S extends z.ZodType>(schema: S, body: unknown): { rows: Array<z.infer<S>>; paging?: z.infer<typeof paging> } {
  const result = z.object({ data: z.array(schema).max(10_000), paging: paging.nullable().optional() }).safeParse(body);
  if (!result.success) throw new UnexpectedAnswerError();
  return { rows: result.data.data as Array<z.infer<S>>, ...(result.data.paging ? { paging: result.data.paging } : {}) };
}

async function get(client: UpstreamClient, path: string, query?: Record<string, QueryValue>): Promise<unknown> {
  return nestedFailuresAsStatus(await client.get(path, query));
}

/** Rows read through every page of a list, and whether every page was read. */
export interface PageRead<T> {
  rows: T[];
  complete: boolean;
}

/**
 * Every page of a list (`offset` and `limit`), up to `maxPages`. The first page must be read; a later page that fails
 * or does not fit stops the read with `complete` false, as does reaching the most pages while Planday has more.
 */
export async function readAllPages<S extends z.ZodType>(
  client: UpstreamClient,
  path: string,
  query: Record<string, QueryValue>,
  schema: S,
  pageSize: number,
  maxPages: number,
  /** Called with each page just read: true stops early, complete, once the rows read so far are all that is needed. */
  enough?: (page: ReadonlyArray<z.infer<S>>) => boolean,
): Promise<PageRead<z.infer<S>>> {
  const rows: Array<z.infer<S>> = [];
  let offset = 0;
  for (let page = 0; page < maxPages; page += 1) {
    let read: ReturnType<typeof list<S>>;
    try {
      read = list(schema, await get(client, path, { ...query, offset, limit: pageSize }));
    } catch (error) {
      if (page === 0) throw error;
      return { rows, complete: false };
    }
    rows.push(...read.rows);
    offset += read.rows.length;
    if (enough?.(read.rows)) return { rows, complete: true };
    // Without paging, a short page is the last one.
    if (read.rows.length === 0 || (read.paging ? offset >= read.paging.total : read.rows.length < pageSize)) {
      return { rows, complete: true };
    }
  }
  return { rows, complete: false };
}

function idPath(prefix: string, recordId: number, name: string): string {
  return `${prefix}/${encodePathParam(String(recordId), name)}`;
}

function pageQuery(input: { offset?: number; limit?: number }, defaultLimit: number): Record<string, QueryValue> {
  return { offset: input.offset ?? 0, limit: input.limit ?? defaultLimit };
}

// ---------------------------------------------------------------------------
// Connection, departments, employee groups

/** One cheap read: the first department. Returns only that the app's token works and the number of departments. */
export async function checkConnection(client: UpstreamClient): Promise<Json> {
  const { paging: page } = list(department, await get(client, '/hr/v1.0/departments', { offset: 0, limit: 1 }));
  return { connected: true, ...(page ? { departments: page.total } : {}) };
}

export async function listDepartments(client: UpstreamClient, input: { offset?: number; limit?: number }): Promise<Json> {
  const { rows, paging: page } = list(department, await get(client, '/hr/v1.0/departments', pageQuery(input, 50)));
  return { departments: rows, paging: page ?? null };
}

export async function listEmployeeGroups(client: UpstreamClient, input: { offset?: number; limit?: number }): Promise<Json> {
  const { rows, paging: page } = list(employeeGroup, await get(client, '/hr/v1.0/employeegroups', pageQuery(input, 50)));
  return { employeeGroups: rows, paging: page ?? null };
}

// ---------------------------------------------------------------------------
// Employees

/**
 * Active employees, a page at a time (at most 50, as documented). The
 * `special` parameter is never sent, so CPR, bank account and birth date
 * are not asked for; `searchQuery` is sent only as a name or e-mail text
 * (the tool refuses digits, since Planday also matches it against the SSN
 * and the salary identifier).
 */
export async function listEmployees(
  client: UpstreamClient,
  input: { search?: string; offset?: number; limit?: number },
): Promise<Json> {
  const query: Record<string, QueryValue> = { ...pageQuery(input, 50), searchQuery: input.search };
  const { rows, paging: page } = list(employee, await get(client, '/hr/v1.0/employees', query));
  return { employees: rows, paging: page ?? null };
}

export async function getEmployee(client: UpstreamClient, input: { employeeId: number }): Promise<Json> {
  return record(employee, await get(client, idPath('/hr/v1.0/employees', input.employeeId, 'employeeId')), input.employeeId);
}

// ---------------------------------------------------------------------------
// Scheduling

export { SHIFT_STATUSES };

/** Shifts between two dates (inclusive), with the documented filters; 50 per page by default. */
export async function listShifts(
  client: UpstreamClient,
  input: {
    from: string;
    to: string;
    departmentId?: number;
    employeeId?: number;
    employeeGroupId?: number;
    status?: string;
    offset?: number;
    limit?: number;
  },
): Promise<Json> {
  const query: Record<string, QueryValue> = {
    from: input.from,
    to: input.to,
    departmentId: input.departmentId,
    employeeId: input.employeeId,
    employeeGroupId: input.employeeGroupId,
    shiftStatus: input.status,
    ...pageQuery(input, 50),
  };
  const { rows, paging: page } = list(shift, await get(client, '/scheduling/v1.0/shifts', query));
  return { shifts: rows, paging: page ?? null };
}

export async function getShift(client: UpstreamClient, input: { shiftId: number }): Promise<Json> {
  return record(shift, await get(client, idPath('/scheduling/v1.0/shifts', input.shiftId, 'shiftId')), input.shiftId);
}

export async function listShiftTypes(client: UpstreamClient, input: { activeOnly?: boolean; offset?: number; limit?: number }): Promise<Json> {
  const query = { ...pageQuery(input, 50), isActive: input.activeOnly === undefined ? undefined : input.activeOnly };
  const { rows, paging: page } = list(shiftType, await get(client, '/scheduling/v1.0/shifttypes', query));
  return { shiftTypes: rows, paging: page ?? null };
}

export async function listPositions(client: UpstreamClient, input: { activeOnly?: boolean; offset?: number; limit?: number }): Promise<Json> {
  const query = { ...pageQuery(input, 50), isActive: input.activeOnly === undefined ? undefined : input.activeOnly };
  const { rows, paging: page } = list(position, await get(client, '/scheduling/v1.0/positions', query));
  return { positions: rows, paging: page ?? null };
}

/** Shifts with pending requests from employees, from 7 days ago on (as documented), for the departments given. */
export async function listShiftRequests(
  client: UpstreamClient,
  input: { departmentIds: number[]; offset?: number; limit?: number },
): Promise<Json> {
  const query = { departmentId: input.departmentIds, ...pageQuery(input, 50) };
  const { rows, paging: page } = list(shiftWithRequests, await get(client, '/scheduling/v1.0/shifts/requests', query));
  return { shifts: rows, paging: page ?? null };
}

// ---------------------------------------------------------------------------
// Punch clock

/** Punch clock records between two instants (the documented required period), optionally for one employee or shift. */
export async function listPunchClockRecords(
  client: UpstreamClient,
  input: { from: string; to: string; employeeId?: number; shiftId?: number; offset?: number; limit?: number },
): Promise<Json> {
  const query: Record<string, QueryValue> = {
    from: `${input.from}T00:00:00Z`,
    to: `${input.to}T23:59:59Z`,
    employeeId: input.employeeId,
    shiftId: input.shiftId,
    ...pageQuery(input, 50),
  };
  const { rows, paging: page } = list(punchClockRecord, await get(client, '/punchclock/v1.0/punchclockshifts', query));
  return { records: rows, paging: page ?? null };
}

// ---------------------------------------------------------------------------
// Writes

/**
 * Create a shift as a draft (isDraft true: not published to employees until
 * someone publishes it in Planday), without conflicts (allowConflicts
 * false: Planday refuses a shift that conflicts) and with the department's
 * break rules (useBreaks true). No default wage is sent.
 */
export async function createShift(
  client: UpstreamClient,
  input: {
    departmentId: number;
    employeeGroupId: number;
    date: string;
    startTime: string;
    endTime: string;
    employeeId?: number;
    positionId?: number;
    shiftTypeId?: number;
    comment?: string;
  },
): Promise<Json> {
  const body = {
    allowConflicts: false,
    useBreaks: true,
    isDraft: true,
    date: input.date,
    startTime: input.startTime,
    endTime: input.endTime,
    departmentId: input.departmentId,
    employeeGroupId: input.employeeGroupId,
    ...(input.employeeId === undefined ? {} : { employeeId: input.employeeId }),
    ...(input.positionId === undefined ? {} : { positionId: input.positionId }),
    ...(input.shiftTypeId === undefined ? {} : { shiftTypeId: input.shiftTypeId }),
    ...(input.comment === undefined ? {} : { comment: input.comment }),
  };
  const created = record(shift, nestedFailuresAsStatus(await client.post('/scheduling/v1.0/shifts', body)));
  // The answer must be the shift asked for, as a draft. CreateShiftOutputModel requires every one of these fields
  // (https://openapi.planday.com/scheduling/swagger/v1.0/swagger.json); one that is missing or differs is a failure.
  const sameTime = (answered: string | null | undefined, asked: string) => typeof answered === 'string' && answered.slice(0, 5) === asked;
  if (
    created.isDraft !== true ||
    created.date?.slice(0, 10) !== input.date ||
    !sameTime(created.startTime, input.startTime) ||
    !sameTime(created.endTime, input.endTime) ||
    created.departmentId !== input.departmentId ||
    created.employeeGroupId !== input.employeeGroupId ||
    (created.employeeId ?? null) !== (input.employeeId ?? null) ||
    (input.positionId !== undefined && created.positionId !== input.positionId) ||
    (input.shiftTypeId !== undefined && created.shiftTypeId !== input.shiftTypeId)
  ) {
    throw new UnexpectedAnswerError();
  }
  return created;
}

/**
 * Assign a shift to an employee, or make it open (employeeId null). Planday
 * documents no answer body, so the shift is read back and must show the
 * assignment.
 */
export async function assignShift(client: UpstreamClient, input: { shiftId: number; employeeId: number | null }): Promise<Json> {
  const path = idPath('/scheduling/v1.0/shifts', input.shiftId, 'shiftId');
  nestedFailuresAsStatus(await client.post(`${path}/employee`, { employeeId: input.employeeId }));
  const after = record(shift, await get(client, path), input.shiftId);
  if ((after.employeeId ?? null) !== input.employeeId) throw new UnexpectedAnswerError();
  return after;
}

/**
 * Approve an employee's request for a shift: Planday assigns the shift to
 * them and keeps its other details (documented 204, 404 when there is no
 * pending request, 409 when it would break a conflict or labour rule).
 * Nobody is notified: notifyBySms and notifyByMessage are sent as false. The
 * shift is read back and must show the employee.
 */
export async function approveShiftRequest(client: UpstreamClient, input: { shiftId: number; employeeId: number }): Promise<Json> {
  const path = idPath('/scheduling/v1.0/shifts', input.shiftId, 'shiftId');
  nestedFailuresAsStatus(
    await client.post(`${path}/requests/${encodePathParam(String(input.employeeId), 'employeeId')}/approve`, {
      notifyBySms: false,
      notifyByMessage: false,
    }),
  );
  const after = record(shift, await get(client, path), input.shiftId);
  if (after.employeeId !== input.employeeId) throw new UnexpectedAnswerError();
  return after;
}

/** A refusal of our own about the state of a record, said before anything was sent. */
export class RefusedChangeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RefusedChangeError';
  }
}

const NOT_A_DRAFT =
  'Refused: the shift is not a draft. Only a shift that is not yet published can be changed or deleted here; a published shift is changed in Planday.';

/** A shift is changed or deleted here only while it is a draft: employees have not seen it, and nobody has worked it. */
async function draftShift(client: UpstreamClient, shiftId: number): Promise<z.infer<typeof shift>> {
  const current = record(shift, await get(client, idPath('/scheduling/v1.0/shifts', shiftId, 'shiftId')), shiftId);
  if (current.status !== 'Draft' && current.isDraft !== true) throw new RefusedChangeError(NOT_A_DRAFT);
  return current;
}

const hhmm = (value: string | null | undefined): string | null => (typeof value === 'string' ? value.slice(0, 5) : null);

/**
 * Change a draft shift. The shift is read first and must still be a draft.
 * Planday's UpdateShiftInputModel takes the whole shift (allowConflicts,
 * useBreaks, date and employeeGroupId are required), so the body is the
 * shift as it is with the fields asked for changed: allowConflicts false (a
 * change that conflicts is refused), useBreaks true (the department's break
 * rules), isDraft true (it stays a draft), manualBreaks left out (kept, as
 * documented). No wage is sent. The answer (UpdateShiftOutputModel) must
 * show the shift as asked for, still a draft.
 */
export async function updateDraftShift(
  client: UpstreamClient,
  input: {
    shiftId: number;
    date?: string;
    startTime?: string;
    endTime?: string;
    employeeId?: number | null;
    employeeGroupId?: number;
    positionId?: number | null;
    shiftTypeId?: number | null;
    comment?: string | null;
  },
): Promise<Json> {
  const current = await draftShift(client, input.shiftId);
  const pick = <T>(asked: T | undefined, now: T | null | undefined): T | null => (asked !== undefined ? asked : (now ?? null));
  const date = input.date ?? current.date?.slice(0, 10);
  const employeeGroupId = input.employeeGroupId ?? current.employeeGroupId;
  if (!date || !employeeGroupId) throw new UnexpectedAnswerError();
  const want = {
    date,
    startTime: input.startTime ?? hhmm(current.startTime),
    endTime: input.endTime ?? hhmm(current.endTime),
    employeeId: pick(input.employeeId, current.employeeId),
    employeeGroupId,
    positionId: pick(input.positionId, current.positionId),
    shiftTypeId: pick(input.shiftTypeId, current.shiftTypeId),
    comment: pick(input.comment, current.comment),
  };
  if (want.startTime !== null && want.startTime === want.endTime) {
    throw new RefusedChangeError('Refused: the shift would have no length; start and end are the same.');
  }
  const body = {
    allowConflicts: false,
    useBreaks: true,
    isDraft: true,
    ...want,
    skillIds: current.skillIds ?? null,
    ...(current.timeZone ? { timeZone: current.timeZone } : {}),
  };
  const path = idPath('/scheduling/v1.0/shifts', input.shiftId, 'shiftId');
  const updated = record(shift, nestedFailuresAsStatus(await client.put(path, body)), input.shiftId);
  if (
    updated.isDraft !== true ||
    updated.date?.slice(0, 10) !== want.date ||
    hhmm(updated.startTime) !== want.startTime ||
    hhmm(updated.endTime) !== want.endTime ||
    (updated.employeeId ?? null) !== want.employeeId ||
    updated.employeeGroupId !== want.employeeGroupId ||
    (updated.positionId ?? null) !== want.positionId ||
    (updated.shiftTypeId ?? null) !== want.shiftTypeId ||
    (updated.comment ?? null) !== want.comment
  ) {
    throw new UnexpectedAnswerError();
  }
  return updated;
}

/**
 * Delete a draft shift: read first, and it must still be a draft, so a
 * shift employees have seen or worked is never deleted here. Planday answers
 * 204 without a body.
 */
export async function deleteDraftShift(client: UpstreamClient, input: { shiftId: number }): Promise<Json> {
  await draftShift(client, input.shiftId);
  nestedFailuresAsStatus(await client.delete(idPath('/scheduling/v1.0/shifts', input.shiftId, 'shiftId')));
  return { deleted: true, shiftId: input.shiftId };
}

/** A shift's punch clock record, read by the shift (documented "with no date-range filtering"). */
async function punchClockRecordOf(client: UpstreamClient, shiftId: number): Promise<z.infer<typeof punchClockRecord>> {
  const current = record(
    punchClockRecord,
    await get(client, `/punchclock/v1.0/punchclockshifts/byShift/${encodePathParam(String(shiftId), 'shiftId')}`),
  );
  if (current.shiftId !== shiftId) throw new UnexpectedAnswerError();
  return current;
}

/**
 * Approve a worked shift's punch clock record on the employee's timesheet,
 * with Planday's Timesheet API ("Approve Timesheet (Simple)", POST
 * /timesheet/v1.0/timesheets/approve/simple, 204): the shift is approved for
 * payroll with the start and end given, by default the punched times. The
 * scheduling endpoint POST /shifts/{id}/approve is not used: Planday's
 * release notes say it "does not take punchclock data into account".
 *
 * The shift and its punch clock record are read first: the record must be
 * punched in and out and not approved, and the end must be after the start.
 * A shift with a punch clock record is a combined shift on the timesheet, so
 * the record's id is sent as punchClockShiftId, as documented. No note and no
 * comment is sent. Afterwards the record is read again and must show
 * isApproved true.
 */
export async function approvePunchClock(
  client: UpstreamClient,
  input: { shiftId: number; start?: string; end?: string },
): Promise<Json> {
  const scheduled = record(shift, await get(client, idPath('/scheduling/v1.0/shifts', input.shiftId, 'shiftId')), input.shiftId);
  const current = await punchClockRecordOf(client, input.shiftId);
  if (current.isApproved === true) throw new RefusedChangeError('Refused: the punch clock record of this shift is already approved.');
  const employeeId = current.employeeId ?? scheduled.employeeId;
  if (!current.startDateTime || !current.endDateTime) {
    throw new RefusedChangeError('Refused: the employee has not punched both in and out on this shift; set the punch-out first.');
  }
  if (!employeeId || (scheduled.employeeId && current.employeeId && scheduled.employeeId !== current.employeeId)) {
    throw new UnexpectedAnswerError();
  }
  const start = input.start ?? current.startDateTime.slice(0, 16);
  const end = input.end ?? current.endDateTime.slice(0, 16);
  if (minutes(end) <= minutes(start)) throw new RefusedChangeError('Refused: the end must be after the start.');
  nestedFailuresAsStatus(
    await client.post('/timesheet/v1.0/timesheets/approve/simple', {
      employeeId,
      shiftId: input.shiftId,
      punchClockShiftId: current.id,
      start,
      end,
    }),
  );
  const after = await punchClockRecordOf(client, input.shiftId);
  if (after.isApproved !== true) throw new UnexpectedAnswerError();
  return { approved: true, shiftId: input.shiftId, punchClockRecordId: current.id, employeeId, start, end };
}

const punchOutAnswer = z.object({
  startDateTime: dateTime.nullable().optional(),
  endDateTime: dateTime,
  departmentId: id,
});

/** "YYYY-MM-DDTHH:MM" as minutes, read as UTC: only ever compared with another value written the same way. */
function minutes(value: string): number {
  return Date.parse(`${value.slice(0, 16)}:00Z`) / 60_000;
}

/**
 * Set or correct the punch-out time of a shift's punch clock record with
 * Planday's PUT /punchclock/v1.0/punchclockshifts ("Set the punch out time
 * on a punch clock shift"): for an employee who forgot to punch out or
 * punched out at the wrong time. The record is read by its shift first
 * (GET .../punchclockshifts/byShift/{shiftId}) for its id, employee and
 * department; an approved record is not changed, and the end must be after
 * the punch-in. No comment and no salary note is sent. The answer must show
 * the end asked for.
 */
export async function setPunchOut(client: UpstreamClient, input: { shiftId: number; end: string }): Promise<Json> {
  const current = await punchClockRecordOf(client, input.shiftId);
  if (!current.employeeId || !current.startDateTime) throw new UnexpectedAnswerError();
  if (current.isApproved === true) {
    throw new RefusedChangeError('Refused: the punch clock record is approved; it is not changed here.');
  }
  if (minutes(input.end) <= minutes(current.startDateTime)) {
    throw new RefusedChangeError('Refused: the punch-out must be after the punch-in.');
  }
  const answer = nestedFailuresAsStatus(
    await client.put('/punchclock/v1.0/punchclockshifts', {
      punchClockShiftId: current.id,
      employeeId: current.employeeId,
      departmentId: current.departmentId,
      endDateTime: input.end,
    }),
  );
  const { rows } = list(punchOutAnswer, answer);
  const updated = rows[0];
  if (rows.length !== 1 || !updated || updated.endDateTime.slice(0, 16) !== input.end || updated.departmentId !== current.departmentId) {
    throw new UnexpectedAnswerError();
  }
  return {
    punchClockRecordId: current.id,
    shiftId: input.shiftId,
    employeeId: current.employeeId,
    startDateTime: updated.startDateTime ?? current.startDateTime,
    endDateTime: updated.endDateTime,
  };
}

// ---------------------------------------------------------------------------
// Absence (https://openapi.planday.com/absence/swagger/v1.0/swagger.json)

export const ABSENCE_TYPES = ['Vacation', 'Absence', 'Flextime', 'Accrued'] as const;
export const ABSENCE_REQUEST_STATUSES = ['Submitted', 'Declined', 'Approved', 'Cancelled'] as const;

const range = z.object({ start: text(40).nullable().optional(), end: text(40).nullable().optional() });

/** An absence account: what it counts (its name and type) and when it is valid, never its salary code. */
const absenceAccount = z.object({
  id,
  employeeId: id.nullable().optional(),
  typeId: id.nullable().optional(),
  status: z.enum(['Active', 'Inactive']).optional(),
  name: text(500).nullable().optional(),
  validityPeriod: range.nullable().optional(),
});

/**
 * An absence request without its note and without the accounts it is asked
 * on: the note is the employee's own text, and an account's name (for
 * example sickness) says why they are away. Both are health data at worst;
 * the request is shown with its employee, period and status.
 */
const absenceRequest = z.object({
  id,
  employeeId: id,
  absencePeriod: range.nullable().optional(),
  status: z.enum(ABSENCE_REQUEST_STATUSES).nullable().optional(),
});

/** The accounts an employee's absence is counted on (holiday, sickness and so on), a page at a time. */
export async function listAbsenceAccounts(
  client: UpstreamClient,
  input: { employeeId: number; activeOnly?: boolean; offset?: number; limit?: number },
): Promise<Json> {
  const query: Record<string, QueryValue> = {
    employeeId: input.employeeId,
    status: input.activeOnly === undefined ? undefined : input.activeOnly ? 'Active' : 'Inactive',
    Offset: input.offset ?? 0,
    Limit: input.limit ?? 50,
  };
  const { rows, paging: page } = list(absenceAccount, await get(client, '/absence/v1.0/accounts', query));
  if (rows.some(row => (row.employeeId ?? input.employeeId) !== input.employeeId)) throw new UnexpectedAnswerError();
  return { accounts: rows, paging: page ?? null };
}

/** Absence requests, optionally for one employee, with the given statuses or overlapping two dates. */
export async function listAbsenceRequests(
  client: UpstreamClient,
  input: { employeeId?: number; statuses?: string[]; from?: string; to?: string; offset?: number; limit?: number },
): Promise<Json> {
  const query: Record<string, QueryValue> = {
    employeeId: input.employeeId,
    status: input.statuses,
    startDate: input.from,
    endDate: input.to,
    Offset: input.offset ?? 0,
    Limit: input.limit ?? 40,
  };
  const { rows, paging: page } = list(absenceRequest, await get(client, '/absence/v1.0/absencerequests', query));
  return { requests: rows, paging: page ?? null };
}

const cost = z.object({
  value: z.number().finite(),
  unit: z.object({ type: text(50).nullable().optional() }).nullable().optional(),
});

/** The draft Planday makes for an absence (GET /absence/v1.0/absencerequests/draft): the request body to submit. */
const absenceDraft = z.object({
  absenceRequest: z.object({
    absenceType: z.enum(ABSENCE_TYPES).nullable().optional(),
    absencePeriod: range,
    registrations: z
      .array(
        z.object({
          date: text(40),
          account: z
            .object({ id: id.nullable().optional(), costs: z.array(cost).max(50).nullable().optional() })
            .nullable()
            .optional(),
        }),
      )
      .min(1)
      .max(400),
  }),
});

const submitted = z.object({ id, status: z.enum(ABSENCE_REQUEST_STATUSES).nullable().optional() });

/**
 * The body of an approval: nobody is notified, the employee's shifts in the
 * period are left as they are (no shift is deleted or changed), and no open
 * shift is made to cover them.
 */
const APPROVAL = { notify: false, existingShifts: { action: 'NoAction' }, coverShifts: { action: 'DoNotCreate' } } as const;

/** Approve a submitted absence request (documented 204 without a body), with APPROVAL. */
export async function approveAbsenceRequest(client: UpstreamClient, input: { requestId: number }): Promise<Json> {
  nestedFailuresAsStatus(
    await client.put(`/absence/v1.0/absencerequests/${encodePathParam(String(input.requestId), 'requestId')}/approve`, APPROVAL),
  );
  return { approved: true, requestId: input.requestId };
}

/**
 * The request was submitted, but its approval failed: our own text with the request's id, so it can be found. When
 * the approval failed on an HTTP answer from Planday, its status and request id are kept as metadata.
 */
export class AbsenceNotApprovedError extends PlandayAnswerError {
  constructor(requestId: number, approvalError?: unknown) {
    const failure = failureMetadata(approvalError);
    super(
      `The absence was submitted as request ${requestId}, but Planday did not approve it. ` +
        'Approve it with approve_absence_request or in Planday.',
      failure ? { status: failure.httpStatus, requestId: failure.requestId } : {},
    );
    this.name = 'AbsenceNotApprovedError';
  }
}

/**
 * Get Planday's draft for an absence of one employee (GET .../absencerequests/draft, for the period and the account
 * or type) and submit it unchanged on their behalf (POST .../absencerequests). No note is sent. Returns the request
 * and the number of days; it does not approve anything.
 */
async function submitAbsence(
  client: UpstreamClient,
  input: { employeeId: number; from: string; to: string; accountId?: number; absenceType?: string },
  ownAccounts?: ReadonlySet<number>,
): Promise<{ requestId: number; status: string | null | undefined; days: number }> {
  const query: Record<string, QueryValue> = {
    employeeId: input.employeeId,
    startDate: input.from,
    endDate: input.to,
    accountId: input.accountId,
    absenceType: input.absenceType,
  };
  const parsed = z.object({ data: absenceDraft }).safeParse(await get(client, '/absence/v1.0/absencerequests/draft', query));
  if (!parsed.success) throw new UnexpectedAnswerError();
  const draft = parsed.data.data.absenceRequest;
  if (draft.absencePeriod.start?.slice(0, 10) !== input.from || draft.absencePeriod.end?.slice(0, 10) !== input.to) {
    throw new UnexpectedAnswerError();
  }
  if (input.accountId !== undefined && draft.registrations.some(entry => entry.account?.id !== input.accountId)) {
    throw new UnexpectedAnswerError();
  }
  // For the person's own request: the request carries no employee, the accounts do. Every account in the draft must
  // be one of theirs, or nothing is sent.
  if (ownAccounts && draft.registrations.some(entry => typeof entry.account?.id !== 'number' || !ownAccounts.has(entry.account.id))) {
    throw new RefusedChangeError(NOT_OWN_ACCOUNT);
  }
  const body = {
    ...(draft.absenceType ? { absenceType: draft.absenceType } : {}),
    absencePeriod: { start: draft.absencePeriod.start, end: draft.absencePeriod.end },
    registrations: draft.registrations,
  };
  const answer = submitted.safeParse(nestedFailuresAsStatus(await client.post('/absence/v1.0/absencerequests', body)));
  if (!answer.success) throw new UnexpectedAnswerError();
  return { requestId: answer.data.id, status: answer.data.status, days: draft.registrations.length };
}

/**
 * Register an employee's absence the way Planday documents it for a manager:
 * get a draft for the employee, the period and the account or type (GET
 * .../absencerequests/draft), submit the draft unchanged on their behalf
 * (POST .../absencerequests), and approve it (PUT .../approve, with
 * APPROVAL). No note is sent.
 */
export async function registerAbsence(
  client: UpstreamClient,
  input: { employeeId: number; from: string; to: string; accountId?: number; absenceType?: string },
): Promise<Json> {
  const { requestId, status, days } = await submitAbsence(client, input);
  if (status !== 'Approved') {
    try {
      await approveAbsenceRequest(client, { requestId });
    } catch (error) {
      throw new AbsenceNotApprovedError(requestId, error);
    }
  }
  return { registered: true, requestId, employeeId: input.employeeId, from: input.from, to: input.to, days };
}

// ---------------------------------------------------------------------------
// Employees: create and update (https://openapi.planday.com/hr/swagger/v1.0/swagger.json, EmployeeInputCreate and
// EmployeeInputUpdate)

/**
 * The only employee fields this server ever sends, on create and update: the work fields a shift planner keeps. Never
 * sent: the special fields (ssn, i.e. CPR, bankAccount, birthDate), salaryIdentifier, workHours, contractRulesRuleId,
 * employeeTypeId, the home address, isSupervisor, supervisorId, isPublic, skillIds, userName on update, and anything
 * about security groups, user rights or passwords (separate Planday APIs that no tool calls). The body is built from
 * this list, never from the input as a whole.
 */
export const EMPLOYEE_WRITE_FIELDS = [
  'firstName',
  'lastName',
  'email',
  'cellPhone',
  'cellPhoneCountryCode',
  'jobTitle',
  'departments',
  'employeeGroups',
  'hiredFrom',
  'primaryDepartmentId',
  'gender',
] as const;

type EmployeeWriteField = (typeof EMPLOYEE_WRITE_FIELDS)[number];
type EmployeeValue = string | number | number[] | null;
type EmployeeValues = Partial<Record<EmployeeWriteField, EmployeeValue>>;

/** The work fields of an employee as read back after a write; gender is only shown when it was sent. */
const employeeHeld = employee.extend({
  cellPhoneCountryCode: text(10).nullable().optional(),
  gender: z.enum(['Male', 'Female']).nullable().optional(),
});

const createdEmployee = z.object({ id });

/** The values of the write fields as Planday holds them, in the form they were sent. */
function heldValues(row: z.infer<typeof employeeHeld>, fields: readonly EmployeeWriteField[]): EmployeeValues {
  const held: EmployeeValues = {};
  for (const field of fields) {
    const value = field === 'hiredFrom' ? (row.hiredFrom ?? row.hiredDate)?.slice(0, 10) : row[field];
    held[field] = Array.isArray(value) ? [...value].sort((a, b) => a - b) : (value ?? null);
  }
  return held;
}

function sameValue(a: EmployeeValue | undefined, b: EmployeeValue | undefined): boolean {
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    const sorted = [...b].sort((x, y) => x - y);
    return [...a].sort((x, y) => x - y).every((entry, i) => entry === sorted[i]);
  }
  const norm = (value: EmployeeValue | undefined) => (typeof value === 'string' ? value.trim() : (value ?? null));
  return norm(a) === norm(b);
}

/** The fields of `sent` whose value Planday does not hold as sent. */
function notAsSent(sent: EmployeeValues, held: EmployeeValues): EmployeeWriteField[] {
  return (Object.keys(sent) as EmployeeWriteField[]).filter(field => !sameValue(sent[field], held[field]));
}

/** The write fields that may be shown back: gender only when it was sent. */
function shownFields(sent: EmployeeValues): EmployeeWriteField[] {
  return EMPLOYEE_WRITE_FIELDS.filter(field => field !== 'gender' || sent.gender !== undefined);
}

/** Only the allowed fields that were given, in a fixed order. */
function pickWriteFields(input: Record<string, unknown>, allowed: readonly EmployeeWriteField[]): EmployeeValues {
  const out: EmployeeValues = {};
  for (const field of allowed) {
    const value = input[field];
    if (value !== undefined) out[field] = value as EmployeeValue;
  }
  return out;
}

const CREATE_FIELDS: readonly EmployeeWriteField[] = EMPLOYEE_WRITE_FIELDS;
/** Update: no email (Planday ignores it on update and changes the login separately) and no gender. */
const UPDATE_FIELDS: readonly EmployeeWriteField[] = EMPLOYEE_WRITE_FIELDS.filter(field => field !== 'email' && field !== 'gender');

const READ_BACK_FAILED =
  'The change was sent and Planday accepted it, but reading the employee back failed; check the employee in Planday before trying again.';

/** Read one employee's work fields, or undefined when the read fails (the write has already happened). */
async function readBack(client: UpstreamClient, employeeId: number): Promise<z.infer<typeof employeeHeld> | undefined> {
  try {
    return record(employeeHeld, await get(client, idPath('/hr/v1.0/employees', employeeId, 'employeeId')), employeeId);
  } catch {
    return undefined;
  }
}

/** Planday accepted the create but did not say which employee it made: our own text, so it is not simply retried. */
export class EmployeeCreatedWithoutIdError extends Error {
  constructor() {
    super(
      'Planday accepted the new employee but answered without its id. The employee may have been created; look for them in Planday before trying again.',
    );
    this.name = 'EmployeeCreatedWithoutIdError';
  }
}

/**
 * Create an employee with POST /hr/v1.0/employees, sending only EMPLOYEE_WRITE_FIELDS. The work e-mail, when given, is
 * sent as both `userName` and `email` (Planday's username must be the e-mail); without it Planday makes a draft
 * employee without a login. Planday sends no invitation on create: the invitation is its own endpoint
 * (POST .../employees/{id}/invite), which no tool calls, and no password is sent. With an e-mail the employee has a
 * Planday username and can likely set a password through Planday's forgotten-password link. No
 * security group or user right is sent. The new employee is read back (GET .../employees/{id}) and the answer shows
 * what was sent, what Planday holds, and any field Planday does not hold as sent.
 */
export async function createEmployee(client: UpstreamClient, input: Record<string, unknown>): Promise<Json> {
  const sent = pickWriteFields(input, CREATE_FIELDS);
  const body: Json = { ...sent, ...(typeof sent.email === 'string' ? { userName: sent.email } : {}) };
  const answer = createdEmployee.safeParse(
    (nestedFailuresAsStatus(await client.post('/hr/v1.0/employees', body)) as { data?: unknown } | null)?.data,
  );
  if (!answer.success) throw new EmployeeCreatedWithoutIdError();
  const employeeId = answer.data.id;
  const row = await readBack(client, employeeId);
  if (!row) return { created: true, employeeId, sent, held: null, readBack: 'failed', note: READ_BACK_FAILED };
  const held = heldValues(row, shownFields(sent));
  const differs = notAsSent(sent, held);
  return { created: true, employeeId, sent, held, ...(differs.length > 0 ? { notAsSent: differs } : {}) };
}

/**
 * Update an employee with PUT /hr/v1.0/employees/{id}, sending only the allowed fields that were given (EmployeeInput-
 * Update has no required field; a field left out is not sent). The employee is read first, for the old values of the
 * fields to change (`before`), and read again afterwards (`held`). Any other work field that differs afterwards is
 * named in `alsoChanged`, so a change Planday made beyond the fields sent is not hidden. No special field, salary
 * field, security group, user right, username or password is sent.
 */
export async function updateEmployee(client: UpstreamClient, input: { employeeId: number } & Record<string, unknown>): Promise<Json> {
  const { employeeId } = input;
  const path = idPath('/hr/v1.0/employees', employeeId, 'employeeId');
  const current = record(employeeHeld, await get(client, path), employeeId);
  const sent = pickWriteFields(input, UPDATE_FIELDS);
  const fields = Object.keys(sent) as EmployeeWriteField[];
  if (fields.length === 0) throw new RefusedChangeError('Refused: nothing to change. Nothing was sent to Planday.');
  const before = heldValues(current, UPDATE_FIELDS);
  nestedFailuresAsStatus(await client.put(path, sent));
  const row = await readBack(client, employeeId);
  const beforeSent = Object.fromEntries(fields.map(field => [field, before[field] ?? null]));
  if (!row) return { updated: true, employeeId, sent, before: beforeSent, held: null, readBack: 'failed', note: READ_BACK_FAILED };
  const after = heldValues(row, UPDATE_FIELDS);
  const held = Object.fromEntries(fields.map(field => [field, after[field] ?? null]));
  const differs = notAsSent(sent, after);
  const alsoChanged = UPDATE_FIELDS.filter(field => !fields.includes(field) && !sameValue(before[field], after[field]));
  return {
    updated: true,
    employeeId,
    sent,
    before: beforeSent,
    held,
    ...(differs.length > 0 ? { notAsSent: differs } : {}),
    ...(alsoChanged.length > 0 ? { alsoChanged } : {}),
  };
}

// ---------------------------------------------------------------------------
// The person's own (self-service), bound to the employee found by the host's verified email (src/act-as.ts)

/** The person's own employee, as the self-service tools use it: only the id, never the email. */
export interface SelfEmployee {
  readonly employeeId: number;
}

/** Most pages read to find the person, or their absence accounts (50 each). */
const SELF_MAX_PAGES = 20;

const NOT_OWN_ACCOUNT = 'Refused: that absence account is not one of yours. Nothing was sent to Planday.';

/**
 * The ids of the person's own absence accounts, every page of GET /absence/v1.0/accounts for their employee. An account
 * of anyone else in the answer, or an incomplete read, refuses: nothing is sent on a guess.
 */
async function ownAccountIds(client: UpstreamClient, me: SelfEmployee): Promise<Set<number>> {
  const own = new Set<number>();
  let offset = 0;
  for (let page = 0; page < SELF_MAX_PAGES; page += 1) {
    const { rows, paging: pages } = list(
      absenceAccount,
      await get(client, '/absence/v1.0/accounts', { employeeId: me.employeeId, Offset: offset, Limit: 50 }),
    );
    for (const row of rows) {
      // A row without an employee is one of the employee asked for, as in listAbsenceAccounts; another one refuses.
      if ((row.employeeId ?? me.employeeId) !== me.employeeId) throw new UnexpectedAnswerError();
      own.add(row.id);
    }
    offset += rows.length;
    if (rows.length === 0 || !pages || offset >= pages.total) return own;
  }
  throw new UnexpectedAnswerError();
}

/**
 * The one active employee whose work email is the person's (case-insensitive, exact), read through every page of
 * GET /hr/v1.0/employees with the email as `searchQuery` (Planday lists only active employees there). The email is
 * only sent to find them and is not returned. No match, several, a deactivated one or an incomplete read:
 * ActAsRefusedError('no_user').
 */
export async function resolveSelfEmployee(client: UpstreamClient, email: string): Promise<SelfEmployee> {
  const wanted = email.trim().toLowerCase();
  if (!wanted) throw new ActAsRefusedError('invalid');
  const matches = new Set<number>();
  let offset = 0;
  let complete = false;
  for (let page = 0; page < SELF_MAX_PAGES; page += 1) {
    const { rows, paging: pages } = list(employee, await get(client, '/hr/v1.0/employees', { offset, limit: 50, searchQuery: wanted }));
    for (const row of rows) {
      if (typeof row.email === 'string' && row.email.trim().toLowerCase() === wanted && row.isDeactivated !== true) matches.add(row.id);
    }
    offset += rows.length;
    if (rows.length === 0 || !pages || offset >= pages.total) {
      complete = true;
      break;
    }
  }
  if (!complete || matches.size !== 1) throw new ActAsRefusedError('no_user');
  return Object.freeze({ employeeId: [...matches][0] as number });
}

/** The person's own shifts between two dates (inclusive): asked for their employee, and every row checked to be theirs. */
export async function listMyShifts(
  client: UpstreamClient,
  me: SelfEmployee,
  input: { from: string; to: string; status?: string; offset?: number; limit?: number },
): Promise<Json> {
  const query: Record<string, QueryValue> = {
    from: input.from,
    to: input.to,
    employeeId: me.employeeId,
    shiftStatus: input.status,
    ...pageQuery(input, 50),
  };
  const { rows, paging: page } = list(shift, await get(client, '/scheduling/v1.0/shifts', query));
  if (rows.some(row => row.employeeId !== me.employeeId)) throw new UnexpectedAnswerError();
  return { shifts: rows, paging: page ?? null };
}

/** The person's own absence requests, without note or account, every row checked to be theirs. */
export async function listMyAbsenceRequests(
  client: UpstreamClient,
  me: SelfEmployee,
  input: { statuses?: string[]; from?: string; to?: string; offset?: number; limit?: number },
): Promise<Json> {
  const query: Record<string, QueryValue> = {
    employeeId: me.employeeId,
    status: input.statuses,
    startDate: input.from,
    endDate: input.to,
    Offset: input.offset ?? 0,
    Limit: input.limit ?? 40,
  };
  const { rows, paging: page } = list(absenceRequest, await get(client, '/absence/v1.0/absencerequests', query));
  if (rows.some(row => row.employeeId !== me.employeeId)) throw new UnexpectedAnswerError();
  return { requests: rows, paging: page ?? null };
}

/**
 * Ask for the person's own absence, as they would in Planday: an account given must be one of their own (read from
 * GET /absence/v1.0/accounts for their employee), then Planday's draft for them is submitted unchanged. Never
 * approved here: the request waits for a manager in Planday, unless Planday's own rules approve it.
 */
export async function requestMyAbsence(
  client: UpstreamClient,
  me: SelfEmployee,
  input: { from: string; to: string; accountId?: number; absenceType?: string },
): Promise<Json> {
  const own = await ownAccountIds(client, me);
  if (input.accountId !== undefined && !own.has(input.accountId)) throw new RefusedChangeError(NOT_OWN_ACCOUNT);
  const { requestId, status, days } = await submitAbsence(client, { ...input, employeeId: me.employeeId }, own);
  return { requested: true, requestId, status: status ?? null, from: input.from, to: input.to, days };
}
