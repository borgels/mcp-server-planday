import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { createHmac, createHash } from 'node:crypto';
import { z } from 'zod/v4';
import {
  READ_TOOL_ANNOTATIONS,
  UNTRUSTED_CONTENT_NOTE,
  UNTRUSTED_RESULT_NOTE,
  WRITE_TOOL_ANNOTATIONS,
} from '../planday/annotations.js';
import { ActAsRefusedError, type ActAs } from '../act-as.js';
import { assertAuditLogWritable, auditTarget, newRequestId, writeAuditEvent } from '../planday/audit.js';
import { readOnlyClient, type UpstreamClient } from '../planday/client.js';
import { formatUnknownError, redactDeep, type SecretRedactor } from '../errors.js';
import { withheldResult } from '../fallbacks.js';
import { leaksSecret } from '../key-admission.js';
import {
  ABSENCE_REQUEST_STATUSES,
  ABSENCE_TYPES,
  approveAbsenceRequest,
  approvePunchClock,
  createEmployee,
  deleteDraftShift,
  updateEmployee,
  listAbsenceAccounts,
  listAbsenceRequests,
  listMyAbsenceRequests,
  listMyShifts,
  registerAbsence,
  requestMyAbsence,
  resolveSelfEmployee,
  type SelfEmployee,
  setPunchOut,
  updateDraftShift,
  approveShiftRequest,
  assignShift,
  checkConnection,
  createShift,
  getEmployee,
  getShift,
  listDepartments,
  listEmployeeGroups,
  listEmployees,
  listPositions,
  listPunchClockRecords,
  listShiftRequests,
  listShifts,
  listShiftTypes,
  SHIFT_STATUSES,
} from '../planday/resources.js';
import {
  checkInputPolicy,
  checkToolPolicy,
  currentInstancePolicy,
  isToolDisabled,
  redactInScope,
  runInCallScope,
  validatePolicyConfig,
} from '../planday/policy.js';
import {
  OVERVIEW_DEFAULT_LIMIT,
  OVERVIEW_MAX_LIMIT,
  shiftOverview,
  shiftOverviewOutputShape,
  shiftSummary,
  shiftSummaryOutputShape,
  SUMMARY_DEFAULT_LIMIT,
  SUMMARY_MAX_LIMIT,
} from '../planday/overview.js';
import {
  MIN_GROUP,
  PERIOD_CHOICES,
  tenureByGroup,
  tenureOutputShape,
  tenureRefusal,
  turnoverByGroup,
  turnoverMonths,
  turnoverOutputShape,
} from '../planday/hr-figures.js';
import { daysBetween, isIsoDate, isLocalDateTime, isRecordId, isTime, TIME_PATTERN } from '../planday/values.js';

type ToolAnnotations = typeof READ_TOOL_ANNOTATIONS | typeof WRITE_TOOL_ANNOTATIONS;

/**
 * One upstream request a tool may make: `read` or `write`, the HTTP method
 * and the path template relative to the API base (`{name}` marks a
 * caller-supplied segment). Published in the gateway tool catalog so a host
 * can see what each tool touches; keep it in step with the handler.
 */
export interface UpstreamOperation {
  access: 'read' | 'write';
  method: 'GET' | 'POST' | 'PUT' | 'DELETE';
  path: string;
}

/** A client that carries the redactor of its instance (PlandayClient does). */
export interface RedactingClient extends UpstreamClient {
  readonly redactor: SecretRedactor;
}

/** What a write tool does. */
export type PlandayChangeAction =
  | 'create'
  | 'assign'
  | 'approve_request'
  | 'update'
  | 'delete'
  | 'approve'
  | 'punch_out'
  | 'register'
  | 'request';

/** The kind of record a write tool touches. */
export type PlandayChangeRecord = 'shift' | 'punch_clock' | 'absence' | 'employee';

/**
 * The type a logged value must have; anything else is left out of the values.
 *   recordId  a Planday id (a positive integer), in clear
 *   date      a date YYYY-MM-DD, in clear
 *   time      a time HH:MM, in clear
 *   dateTime  a local date and time YYYY-MM-DDTHH:MM, in clear
 *   count     the number of entries in a list, never the entries
 *   flag      true or false, in clear
 *   kind      one value from a fixed list the tool's schema allows, in clear
 *   pseudonym a value a person chose; never logged in clear: "sha256:" and
 *             16 hex characters, or "hmac:" with a key from the host.
 * Names, e-mail addresses, comments and other free text are never log fields.
 */
export type PlandayLogFieldType = 'recordId' | 'date' | 'time' | 'dateTime' | 'count' | 'flag' | 'kind' | 'pseudonym';

export interface PlandayLogField {
  readonly name: string;
  readonly type: PlandayLogFieldType;
}

/**
 * Write tools only: what the change does, for a host that logs a change
 * before it is sent. `logFields` are the input fields that identify it, each
 * with the one type its value must have.
 */
export interface PlandayChangeSpec {
  readonly action: PlandayChangeAction;
  readonly record: PlandayChangeRecord;
  /** Always false: no tool moves money or sets a wage. */
  readonly movesMoney: false;
  readonly logFields: readonly PlandayLogField[];
}

/**
 * One definition per tool, shared by the MCP server and the gateway entry
 * point: same input schema, same handler, same policy and audit path.
 */
export interface ToolDefinition<S extends z.ZodRawShape = z.ZodRawShape> {
  /** MCP tool name (`planday_*`). The gateway exposes it without the prefix. */
  name: string;
  title: string;
  description: string;
  inputShape: S;
  /** Strict object built from inputShape: unknown arguments are rejected. */
  inputSchema: z.ZodObject;
  /**
   * The fixed form of the tool's answer (MCP outputSchema), when it has one: the handler maps Planday's answer into
   * exactly this shape. Declared on the MCP server's tool and in the gateway catalog; an answer that does not fit is
   * never refused, it goes on as text only (mcpToolResult). Left out for a tool that passes Planday's data on as it is.
   */
  outputShape?: z.ZodRawShape;
  /** Strict object built from outputShape. */
  outputSchema?: z.ZodObject;
  annotations: ToolAnnotations;
  /** Whether the result carries upstream content (vs. server metadata). */
  returnsUpstreamContent: boolean;
  /** Short human-readable summary used by the gateway result text. */
  summary: string;
  /** Every upstream request the handler may make. */
  upstream: readonly UpstreamOperation[];
  /** True when the tool can read more than its name says. None of these tools does. */
  broad?: boolean;
  /** Write tools: what the change does. */
  change?: PlandayChangeSpec;
  /** True when a person should confirm each call outside the chat. No tool here moves money, so none is. */
  requiresConfirmation?: boolean;
  /**
   * True for a self-service tool: it acts only on the person's own employee, found by the host's `actAs` (src/act-as.ts),
   * and its input never names an employee. Only offered on the gateway, where a host verifies the person.
   */
  self?: boolean;
  /** Cross-field checks the schema shape cannot express. Returns a refusal or undefined. */
  check?: (input: Record<string, unknown>) => string | undefined;
  /**
   * Read-only tools (readOnlyHint) receive a client view that refuses
   * non-GET requests, so a mis-annotated tool cannot write.
   */
  handler: (client: UpstreamClient, input: z.infer<z.ZodObject<S>>, me: SelfEmployee | undefined) => Promise<unknown>;
}

function defineTool<S extends z.ZodRawShape>(definition: Omit<ToolDefinition<S>, 'inputSchema' | 'outputSchema'>): ToolDefinition {
  const description = definition.returnsUpstreamContent
    ? `${definition.description} ${UNTRUSTED_CONTENT_NOTE}`
    : definition.description;
  return {
    ...definition,
    description,
    inputSchema: z.strictObject(definition.inputShape),
    ...(definition.outputShape ? { outputSchema: z.strictObject(definition.outputShape) } : {}),
  } as unknown as ToolDefinition;
}

const change = (
  action: PlandayChangeAction,
  record: PlandayChangeRecord,
  logFields: Record<string, PlandayLogFieldType>,
): PlandayChangeSpec => ({
  action,
  record,
  movesMoney: false,
  logFields: Object.entries(logFields).map(([name, type]) => ({ name, type })),
});

// ---------------------------------------------------------------------------
// Schemas

const recordId = (what: string) => z.number().int().positive().max(Number.MAX_SAFE_INTEGER).describe(what);
const dateSchema = z.string().trim().refine(isIsoDate, 'must be a date written YYYY-MM-DD');
const timeSchema = z.string().trim().regex(TIME_PATTERN, 'must be a time written HH:MM');
const dateTimeSchema = z.string().trim().refine(isLocalDateTime, 'must be a local date and time written YYYY-MM-DDTHH:MM');
/** At most this many days of absence in one registration, both dates included. */
const MAX_ABSENCE_DAYS = 366;
const monthSchema = z
  .string()
  .trim()
  .regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'must be a month written YYYY-MM');
const pageShape = (max: number) => ({
  offset: z.number().int().min(0).max(1_000_000).optional().describe('Skip this many records (default 0).'),
  limit: z.number().int().min(1).max(max).optional().describe(`Records per page (default 50, at most ${max}).`),
});
/** At most this many days per shift or punch clock query, both dates included. */
const MAX_PERIOD_DAYS = 62;

function absencePeriod(input: Record<string, unknown>): string | undefined {
  const days = daysBetween(String(input.from), String(input.to));
  if (days < 0) return 'to is before from.';
  if (days + 1 > MAX_ABSENCE_DAYS) return `Register at most ${MAX_ABSENCE_DAYS} days at a time.`;
  if ((input.accountId === undefined) === (input.absenceType === undefined)) return 'Give either accountId or absenceType, not both.';
  return undefined;
}

function period(input: Record<string, unknown>): string | undefined {
  const from = String(input.from);
  const to = String(input.to);
  const days = daysBetween(from, to);
  if (days < 0) return 'to is before from.';
  // Both dates count: 2026-11-01 to 2026-11-01 is one day.
  return days + 1 > MAX_PERIOD_DAYS ? `Ask for at most ${MAX_PERIOD_DAYS} days at a time.` : undefined;
}

// The work fields of an employee that create_employee and update_employee take. Nothing else can be given: the
// schemas are strict, and the handlers build the body from a fixed list (EMPLOYEE_WRITE_FIELDS).
const personName = (what: string) => z.string().trim().min(1).max(100).describe(what);
const workEmail = z
  .string()
  .trim()
  .max(254)
  .regex(/^[^\s@]+@[^\s@]+\.[^\s@]+$/, 'must be an e-mail address')
  .describe('Work e-mail; Planday uses it as the username.');
const cellPhone = z
  .string()
  .trim()
  .regex(/^\d[\d ]{3,19}$/, 'digits and spaces, without the country prefix')
  .describe('Mobile number, without the country prefix.');
const countryCode = z
  .string()
  .trim()
  .regex(/^[A-Z]{2}$/, 'two capital letters, e.g. DK')
  .describe("The mobile number's country as two capital letters (ISO 3166 alpha-2, e.g. DK).");
const jobTitle = z.string().trim().min(1).max(200).describe('Job title.');
const departmentList = z.array(recordId('A department id.')).min(1).max(50);
const groupList = z.array(recordId('An employee group id.')).max(50);

function employeeFields(input: Record<string, unknown>): string | undefined {
  if (input.cellPhoneCountryCode !== undefined && input.cellPhone === undefined) return 'Give cellPhone with cellPhoneCountryCode.';
  if (isRecordId(input.primaryDepartmentId) && Array.isArray(input.departments) && !input.departments.includes(input.primaryDepartmentId)) {
    return 'primaryDepartmentId must be one of departments.';
  }
  return undefined;
}

const EMPLOYEE_NEVER =
  'Never sent: CPR number, bank account, birth date, salary or wage fields, home address, security groups, user rights or admin access, and passwords.';

const WRITE_NOTE = 'Off unless writes are enabled (PLANDAY_ENABLE_WRITES, or the gateway host policy enableWrites).';

export const PLANDAY_TOOLS: ToolDefinition[] = [
  defineTool({
    name: 'planday_check_connection',
    title: 'Check Planday connection',
    description: "Check that the app's token works, by reading one department. Returns only whether it works and the number of departments.",
    inputShape: {},
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: false,
    summary: 'Checked the connection.',
    upstream: [{ access: 'read', method: 'GET', path: '/hr/v1.0/departments' }],
    handler: async client => checkConnection(client),
  }),
  defineTool({
    name: 'planday_list_departments',
    title: 'List departments (Planday)',
    description: 'Departments of the portal: id, name and number.',
    inputShape: pageShape(50),
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Listed departments.',
    upstream: [{ access: 'read', method: 'GET', path: '/hr/v1.0/departments' }],
    handler: async (client, input) => listDepartments(client, input),
  }),
  defineTool({
    name: 'planday_list_employee_groups',
    title: 'List employee groups (Planday)',
    description: 'Employee groups (e.g. kitchen, bar): id and name.',
    inputShape: pageShape(50),
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Listed employee groups.',
    upstream: [{ access: 'read', method: 'GET', path: '/hr/v1.0/employeegroups' }],
    handler: async (client, input) => listEmployeeGroups(client, input),
  }),
  defineTool({
    name: 'planday_list_employees',
    title: 'List employees (Planday)',
    description:
      'Active employees, a page at a time: name, job title, work e-mail and mobile, departments, employee groups, skills and hire date. CPR number, bank account, birth date, salary identifier, home address and wages are never passed on.',
    inputShape: {
      search: z
        .string()
        .trim()
        .min(2)
        .max(100)
        .regex(/^[^\d]+$/, 'search by name or e-mail, without digits')
        .optional()
        .describe('A name or an e-mail address to search for. No digits: Planday also searches CPR numbers and salary identifiers.'),
      ...pageShape(50),
    },
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Listed employees.',
    upstream: [{ access: 'read', method: 'GET', path: '/hr/v1.0/employees' }],
    handler: async (client, input) => listEmployees(client, input),
  }),
  defineTool({
    name: 'planday_get_employee',
    title: 'Get employee (Planday)',
    description:
      'One employee: name, job title, work e-mail and mobile, departments, groups, skills, supervisor, hire and end date. CPR number, bank account, birth date, salary identifier, home address, gender and wages are never passed on.',
    inputShape: { employeeId: recordId('The employee id.') },
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Fetched employee.',
    upstream: [{ access: 'read', method: 'GET', path: '/hr/v1.0/employees/{employeeId}' }],
    handler: async (client, input) => getEmployee(client, input),
  }),
  defineTool({
    name: 'planday_list_shifts',
    title: 'List shifts (Planday)',
    description:
      'Shifts between two dates (inclusive, at most 62 days): date, start and end, department, employee, employee group, position, shift type, status, breaks and the comment. No wages.',
    inputShape: {
      from: dateSchema.describe('First date, YYYY-MM-DD.'),
      to: dateSchema.describe('Last date, YYYY-MM-DD.'),
      departmentId: recordId('Only this department.').optional(),
      employeeId: recordId('Only this employee.').optional(),
      employeeGroupId: recordId('Only this employee group.').optional(),
      status: z.enum(SHIFT_STATUSES.slice(0, 8) as [string, ...string[]]).optional().describe('Only shifts with this status.'),
      ...pageShape(200),
    },
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Listed shifts.',
    upstream: [{ access: 'read', method: 'GET', path: '/scheduling/v1.0/shifts' }],
    check: period,
    handler: async (client, input) => listShifts(client, input),
  }),
  defineTool({
    name: 'planday_shift_overview',
    title: 'Shift overview (Planday)',
    description:
      'Who works when, between two dates (inclusive, at most 62 days): every shift with the names of the employee (null for an open shift nobody has taken), department, employee group and position, start and end with the portal\'s UTC offset, hours and status, earliest first; with totals over the whole period (shifts, open shifts, drafts, employees, hours) and per day. For "who is at work today?" and "which shifts are not taken?". No wages, comments or contact details.',
    inputShape: {
      from: dateSchema.describe('First date, YYYY-MM-DD.'),
      to: dateSchema.describe('Last date, YYYY-MM-DD.'),
      departmentId: recordId('Only this department.').optional(),
      employeeId: recordId('Only this employee.').optional(),
      employeeGroupId: recordId('Only this employee group.').optional(),
      status: z.enum(SHIFT_STATUSES.slice(0, 8) as [string, ...string[]]).optional().describe('Only shifts with this status (Open: not taken).'),
      limit: z
        .number()
        .int()
        .min(1)
        .max(OVERVIEW_MAX_LIMIT)
        .optional()
        .describe(`Shifts listed, earliest first (default ${OVERVIEW_DEFAULT_LIMIT}, at most ${OVERVIEW_MAX_LIMIT}); the totals cover every shift.`),
    },
    outputShape: shiftOverviewOutputShape,
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Shift overview.',
    upstream: [
      { access: 'read', method: 'GET', path: '/scheduling/v1.0/shifts' },
      { access: 'read', method: 'GET', path: '/hr/v1.0/employees' },
      { access: 'read', method: 'GET', path: '/hr/v1.0/departments' },
      { access: 'read', method: 'GET', path: '/hr/v1.0/employeegroups' },
      { access: 'read', method: 'GET', path: '/scheduling/v1.0/positions' },
    ],
    check: period,
    handler: async (client, input) => shiftOverview(client, input),
  }),
  defineTool({
    name: 'planday_shift_summary',
    title: 'Shift plan without people (Planday)',
    description:
      'How the schedule is set up between two dates (inclusive, at most 62 days), without anyone in it: every shift with date, start and end with the portal\'s UTC offset, hours, department, employee group, position, shift type, status and whether someone has it (filled), earliest first; with totals over the whole period (shifts, open shifts, drafts, hours, open hours), per day and per department on each day. Never who works: no employee, employee id or name, no comment, no shift id and no employee filter. For "how many shifts are there on Saturday, and how many are open?". No wages.',
    inputShape: {
      from: dateSchema.describe('First date, YYYY-MM-DD.'),
      to: dateSchema.describe('Last date, YYYY-MM-DD.'),
      departmentId: recordId('Only this department.').optional(),
      employeeGroupId: recordId('Only this employee group.').optional(),
      status: z.enum(SHIFT_STATUSES.slice(0, 8) as [string, ...string[]]).optional().describe('Only shifts with this status (Open: not taken).'),
      limit: z
        .number()
        .int()
        .min(1)
        .max(SUMMARY_MAX_LIMIT)
        .optional()
        .describe(`Shifts listed, earliest first (default ${SUMMARY_DEFAULT_LIMIT}, at most ${SUMMARY_MAX_LIMIT}); the totals cover every shift.`),
    },
    outputShape: shiftSummaryOutputShape,
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Shift plan without people.',
    upstream: [
      { access: 'read', method: 'GET', path: '/scheduling/v1.0/shifts' },
      { access: 'read', method: 'GET', path: '/hr/v1.0/departments' },
      { access: 'read', method: 'GET', path: '/hr/v1.0/employeegroups' },
      { access: 'read', method: 'GET', path: '/scheduling/v1.0/positions' },
      { access: 'read', method: 'GET', path: '/scheduling/v1.0/shifttypes' },
    ],
    check: period,
    handler: async (client, input) => shiftSummary(client, input),
  }),
  defineTool({
    name: 'planday_turnover_by_group',
    title: 'Staff turnover by department (Planday)',
    description:
      `Staff turnover in percent per department, for one calendar month, quarter or year that has ended (default: the last whole calendar year). ${PERIOD_CHOICES} Definition: people whose employment ended in the period (the deactivation date in Planday, which may be later than the last working day if staff are deactivated in a batch; whatever the reason, and the reason is not read) divided by the average number employed ((employed on the first day + employed on the last day) / 2), times 100. A move between departments is not a leaver. Each person counts once, in their primary department (or the line of kind noDepartment). Also the number of leavers and how many of them left within their first year. Only groups of at least ${MIN_GROUP} people employed at some time in the period: smaller ones are merged into one line of kind other, or, if that is under ${MIN_GROUP} too, into the smallest group shown; under ${MIN_GROUP} in the whole company gives no figures. The whole company's figures are given too. No names, ids or dates of any person. The percent is for the period asked for, not per year. Any other span gives no figures, nor does an answer where not every employee could be read. Lines that are not one department have a kind and no name.`,
    inputShape: {
      fromMonth: monthSchema.optional().describe('First month, YYYY-MM: one month, the first month of a quarter, or January (default: the last whole calendar year).'),
      toMonth: monthSchema.optional().describe('Last month, YYYY-MM, that has ended: the same month, the last month of the quarter, or December.'),
    },
    outputShape: turnoverOutputShape,
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Staff turnover by department.',
    upstream: [
      { access: 'read', method: 'GET', path: '/hr/v1.0/employees' },
      { access: 'read', method: 'GET', path: '/hr/v1.0/employees/deactivated' },
      { access: 'read', method: 'GET', path: '/hr/v1.0/employees/{employeeId}' },
      { access: 'read', method: 'GET', path: '/hr/v1.0/departments' },
    ],
    check: input => {
      const months = turnoverMonths(input);
      return typeof months === 'string' ? months : undefined;
    },
    handler: async (client, input) => turnoverByGroup(client, input),
  }),
  defineTool({
    name: 'planday_tenure_by_group',
    title: 'Length of service by department (Planday)',
    description:
      `Average length of service in years per department (in whole years, so two answers cannot be subtracted to give one person's length of service), on a cut-off day: the last day of a month that has ended (default the last whole month), never another day. Definition: the average time from the hire date of the current employment to the cut-off day, for the people employed on that day. People without a hire date in Planday are left out and counted; if fewer than five have one, the answer says so and gives no figures. Each person counts once, in their primary department (or the line of kind noDepartment). Only groups of at least ${MIN_GROUP} people: smaller ones are merged into one line of kind other, or, if that is under ${MIN_GROUP} too, into the smallest group shown; under ${MIN_GROUP} in the whole company gives no figures. The whole company's figure is given too. No names, ids or dates of any person.`,
    inputShape: {
      asOfMonth: monthSchema.optional().describe('Count on the last day of this month, YYYY-MM, a month that has ended (default: the last whole month).'),
    },
    outputShape: tenureOutputShape,
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Length of service by department.',
    upstream: [
      { access: 'read', method: 'GET', path: '/hr/v1.0/employees' },
      { access: 'read', method: 'GET', path: '/hr/v1.0/employees/deactivated' },
      { access: 'read', method: 'GET', path: '/hr/v1.0/employees/{employeeId}' },
      { access: 'read', method: 'GET', path: '/hr/v1.0/departments' },
    ],
    check: tenureRefusal,
    handler: async (client, input) => tenureByGroup(client, input),
  }),
  defineTool({
    name: 'planday_get_shift',
    title: 'Get shift (Planday)',
    description: 'One shift with its breaks. No wages.',
    inputShape: { shiftId: recordId('The shift id.') },
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Fetched shift.',
    upstream: [{ access: 'read', method: 'GET', path: '/scheduling/v1.0/shifts/{shiftId}' }],
    handler: async (client, input) => getShift(client, input),
  }),
  defineTool({
    name: 'planday_list_shift_types',
    title: 'List shift types (Planday)',
    description: 'Shift types: name, colour, whether active and whether breaks and booking are allowed. Salary codes and pay supplements are left out.',
    inputShape: { activeOnly: z.boolean().optional().describe('Only active (true) or inactive (false) types.'), ...pageShape(50) },
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Listed shift types.',
    upstream: [{ access: 'read', method: 'GET', path: '/scheduling/v1.0/shifttypes' }],
    handler: async (client, input) => listShiftTypes(client, input),
  }),
  defineTool({
    name: 'planday_list_positions',
    title: 'List positions (Planday)',
    description: 'Schedule positions: name, department, section, employee group and period. Revenue settings are left out.',
    inputShape: { activeOnly: z.boolean().optional().describe('Only active (true) or inactive (false) positions.'), ...pageShape(50) },
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Listed positions.',
    upstream: [{ access: 'read', method: 'GET', path: '/scheduling/v1.0/positions' }],
    handler: async (client, input) => listPositions(client, input),
  }),
  defineTool({
    name: 'planday_list_shift_requests',
    title: 'List shift requests (Planday)',
    description:
      'Shifts that employees have asked to take, from 7 days ago on, for the departments given: the shift and who asked, oldest first. The app needs permission to approve shift requests in every department given.',
    inputShape: {
      departmentIds: z.array(recordId('A department id.')).min(1).max(50).describe('The departments, 1 to 50.'),
      ...pageShape(50),
    },
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Listed shift requests.',
    upstream: [{ access: 'read', method: 'GET', path: '/scheduling/v1.0/shifts/requests' }],
    handler: async (client, input) => listShiftRequests(client, input),
  }),
  defineTool({
    name: 'planday_list_punch_clock_records',
    title: 'List punch clock records (Planday)',
    description:
      'Punch clock records between two dates (at most 62 days): employee, shift, department, punched in and out, the planned shift times, the description and whether approved.',
    inputShape: {
      from: dateSchema.describe('First date, YYYY-MM-DD.'),
      to: dateSchema.describe('Last date, YYYY-MM-DD.'),
      employeeId: recordId('Only this employee.').optional(),
      shiftId: recordId('Only this shift.').optional(),
      ...pageShape(200),
    },
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Listed punch clock records.',
    upstream: [{ access: 'read', method: 'GET', path: '/punchclock/v1.0/punchclockshifts' }],
    check: period,
    handler: async (client, input) => listPunchClockRecords(client, input),
  }),

  // -------------------------------------------------------------------------
  defineTool({
    name: 'planday_list_absence_accounts',
    title: 'List absence accounts (Planday)',
    description:
      "One employee's absence accounts (holiday, sickness, time off in lieu and so on): id, name, type, whether active and the period it is valid. Salary codes are left out.",
    inputShape: {
      employeeId: recordId('The employee.'),
      activeOnly: z.boolean().optional().describe('Only active (true) or inactive (false) accounts.'),
      ...pageShape(50),
    },
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Listed absence accounts.',
    upstream: [{ access: 'read', method: 'GET', path: '/absence/v1.0/accounts' }],
    handler: async (client, input) => listAbsenceAccounts(client, input),
  }),
  defineTool({
    name: 'planday_list_absence_requests',
    title: 'List absence requests (Planday)',
    description:
      "Absence requests: employee, period and status (Submitted, Declined, Approved, Cancelled). The employee's note and the accounts asked for are left out, since they say why the employee is away.",
    inputShape: {
      employeeId: recordId('Only this employee.').optional(),
      statuses: z.array(z.enum(ABSENCE_REQUEST_STATUSES)).min(1).max(4).optional().describe('Only requests with these statuses.'),
      from: dateSchema.describe('Only requests ending on this date or later, YYYY-MM-DD.').optional(),
      to: dateSchema.describe('Only requests starting on this date or earlier, YYYY-MM-DD.').optional(),
      ...pageShape(50),
    },
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Listed absence requests.',
    upstream: [{ access: 'read', method: 'GET', path: '/absence/v1.0/absencerequests' }],
    check: input =>
      typeof input.from === 'string' && typeof input.to === 'string' && daysBetween(input.from, input.to) < 0 ? 'to is before from.' : undefined,
    handler: async (client, input) => listAbsenceRequests(client, input),
  }),

  // -------------------------------------------------------------------------
  // The person's own (self-service, gateway only): bound to the employee the host's actAs names, never an id from input.

  defineTool({
    name: 'planday_list_my_shifts',
    title: 'List my shifts (Planday)',
    description:
      'Your own shifts between two dates (inclusive, at most 62 days): date, start and end, department, employee group, position, shift type, status, breaks and the comment. No wages. Only the employee found by your work e-mail.',
    inputShape: {
      from: dateSchema.describe('First date, YYYY-MM-DD.'),
      to: dateSchema.describe('Last date, YYYY-MM-DD.'),
      status: z.enum(SHIFT_STATUSES.slice(0, 8) as [string, ...string[]]).optional().describe('Only shifts with this status.'),
      ...pageShape(200),
    },
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Listed your shifts.',
    upstream: [
      { access: 'read', method: 'GET', path: '/hr/v1.0/employees' },
      { access: 'read', method: 'GET', path: '/scheduling/v1.0/shifts' },
    ],
    self: true,
    check: period,
    handler: async (client, input, me) => listMyShifts(client, me as SelfEmployee, input),
  }),
  defineTool({
    name: 'planday_list_my_absence_requests',
    title: 'List my absence requests (Planday)',
    description:
      'Your own absence requests: period and status (Submitted, Declined, Approved, Cancelled), without the note and the accounts. Only the employee found by your work e-mail.',
    inputShape: {
      statuses: z.array(z.enum(ABSENCE_REQUEST_STATUSES)).min(1).max(4).optional().describe('Only requests with these statuses.'),
      from: dateSchema.describe('Only requests ending on this date or later, YYYY-MM-DD.').optional(),
      to: dateSchema.describe('Only requests starting on this date or earlier, YYYY-MM-DD.').optional(),
      ...pageShape(50),
    },
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Listed your absence requests.',
    upstream: [
      { access: 'read', method: 'GET', path: '/hr/v1.0/employees' },
      { access: 'read', method: 'GET', path: '/absence/v1.0/absencerequests' },
    ],
    self: true,
    check: input =>
      typeof input.from === 'string' && typeof input.to === 'string' && daysBetween(input.from, input.to) < 0 ? 'to is before from.' : undefined,
    handler: async (client, input, me) => listMyAbsenceRequests(client, me as SelfEmployee, input),
  }),

  // -------------------------------------------------------------------------
  // Writes. No tool publishes the schedule, changes or deletes a published shift, swaps, punches in, changes an
  // absence account, sets or reads a wage, gives anyone user rights, or notifies anyone. An employee is created or
  // updated only in their work fields. The only deletion is of a draft shift.

  defineTool({
    name: 'planday_create_shift',
    title: 'Create draft shift (Planday)',
    description: `Create a shift as a draft: employees do not see it until someone publishes the schedule in Planday. Planday refuses a shift that conflicts with others, and the department's break rules apply. No wage is set. ${WRITE_NOTE}`,
    inputShape: {
      departmentId: recordId('The department.'),
      employeeGroupId: recordId('The employee group the shift belongs to.'),
      date: dateSchema.describe('The date of the shift, YYYY-MM-DD.'),
      startTime: timeSchema.describe('Start, HH:MM.'),
      endTime: timeSchema.describe('End, HH:MM (an end before the start means the next day).'),
      employeeId: recordId('The employee to assign (left out: an open shift).').optional(),
      positionId: recordId('The position.').optional(),
      shiftTypeId: recordId('The shift type.').optional(),
      comment: z.string().trim().min(1).max(1000).optional().describe('A comment managers and employees can see.'),
    },
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Created draft shift.',
    upstream: [{ access: 'write', method: 'POST', path: '/scheduling/v1.0/shifts' }],
    change: change('create', 'shift', {
      departmentId: 'recordId',
      employeeGroupId: 'recordId',
      employeeId: 'recordId',
      positionId: 'recordId',
      shiftTypeId: 'recordId',
      date: 'date',
      startTime: 'time',
      endTime: 'time',
    }),
    check: input => (isTime(input.startTime) && input.startTime === input.endTime ? 'The shift has no length: start and end are the same.' : undefined),
    handler: async (client, input) => createShift(client, input),
  }),
  defineTool({
    name: 'planday_assign_shift',
    title: 'Assign shift (Planday)',
    description: `Give a shift to an employee, or make it open (employeeId null). Nothing else on the shift changes. Reads the shift back to confirm. ${WRITE_NOTE}`,
    inputShape: {
      shiftId: recordId('The shift.'),
      employeeId: z.union([recordId('The employee.'), z.null()]).describe('The employee, or null for an open shift.'),
    },
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Assigned shift.',
    upstream: [
      { access: 'write', method: 'POST', path: '/scheduling/v1.0/shifts/{shiftId}/employee' },
      { access: 'read', method: 'GET', path: '/scheduling/v1.0/shifts/{shiftId}' },
    ],
    change: change('assign', 'shift', { shiftId: 'recordId', employeeId: 'recordId' }),
    handler: async (client, input) => assignShift(client, input),
  }),
  defineTool({
    name: 'planday_approve_shift_request',
    title: 'Approve shift request (Planday)',
    description: `Approve an employee's request for a shift (from list_shift_requests): Planday gives them the shift and keeps its other details, and refuses when the employee has no pending request or it would break a conflict or labour rule. No SMS or message is sent. ${WRITE_NOTE}`,
    inputShape: {
      shiftId: recordId('The shift.'),
      employeeId: recordId('The employee who asked for it.'),
    },
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Approved shift request.',
    upstream: [
      { access: 'write', method: 'POST', path: '/scheduling/v1.0/shifts/{shiftId}/requests/{employeeId}/approve' },
      { access: 'read', method: 'GET', path: '/scheduling/v1.0/shifts/{shiftId}' },
    ],
    change: change('approve_request', 'shift', { shiftId: 'recordId', employeeId: 'recordId' }),
    handler: async (client, input) => approveShiftRequest(client, input),
  }),
  defineTool({
    name: 'planday_update_draft_shift',
    title: 'Change draft shift (Planday)',
    description: `Change a shift that is still a draft (not yet published): date, times, employee, employee group, position, shift type or comment. A field left out keeps its value; null empties employee, position, shift type or comment. The shift is read first and refused if it is published. It stays a draft, Planday refuses a change that conflicts with other shifts, and the department's break rules apply. No wage is set. ${WRITE_NOTE}`,
    inputShape: {
      shiftId: recordId('The draft shift.'),
      date: dateSchema.describe('New date, YYYY-MM-DD.').optional(),
      startTime: timeSchema.describe('New start, HH:MM.').optional(),
      endTime: timeSchema.describe('New end, HH:MM (an end before the start means the next day).').optional(),
      employeeId: z.union([recordId('The employee.'), z.null()]).optional().describe('The employee, or null for an open shift.'),
      employeeGroupId: recordId('The employee group.').optional(),
      positionId: z.union([recordId('The position.'), z.null()]).optional().describe('The position, or null for none.'),
      shiftTypeId: z.union([recordId('The shift type.'), z.null()]).optional().describe('The shift type, or null for none.'),
      comment: z
        .union([z.string().trim().min(1).max(1000), z.null()])
        .optional()
        .describe('A comment managers and employees can see, or null to remove it.'),
    },
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Changed draft shift.',
    upstream: [
      { access: 'read', method: 'GET', path: '/scheduling/v1.0/shifts/{shiftId}' },
      { access: 'write', method: 'PUT', path: '/scheduling/v1.0/shifts/{shiftId}' },
    ],
    change: change('update', 'shift', {
      shiftId: 'recordId',
      date: 'date',
      startTime: 'time',
      endTime: 'time',
      employeeId: 'recordId',
      employeeGroupId: 'recordId',
      positionId: 'recordId',
      shiftTypeId: 'recordId',
    }),
    check: input =>
      Object.keys(input).filter(key => key !== 'shiftId' && input[key] !== undefined).length === 0
        ? 'Nothing to change: give at least one field besides shiftId.'
        : isTime(input.startTime) && input.startTime === input.endTime
          ? 'The shift has no length: start and end are the same.'
          : undefined,
    handler: async (client, input) => updateDraftShift(client, input),
  }),
  defineTool({
    name: 'planday_delete_draft_shift',
    title: 'Delete draft shift (Planday)',
    description: `Delete a shift that is still a draft (not yet published): no employee has seen it and nobody has worked it. The shift is read first and refused if it is published. A published or worked shift is never deleted. ${WRITE_NOTE}`,
    inputShape: { shiftId: recordId('The draft shift.') },
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: false,
    summary: 'Deleted draft shift.',
    upstream: [
      { access: 'read', method: 'GET', path: '/scheduling/v1.0/shifts/{shiftId}' },
      { access: 'write', method: 'DELETE', path: '/scheduling/v1.0/shifts/{shiftId}' },
    ],
    change: change('delete', 'shift', { shiftId: 'recordId' }),
    handler: async (client, input) => deleteDraftShift(client, input),
  }),
  defineTool({
    name: 'planday_approve_punch_clock',
    title: 'Approve punch clock record (Planday)',
    description: `Approve the punch clock record of a worked shift on the employee's timesheet, so it is ready for payroll in Planday. By default the punched times are approved; start and end correct them, for example a forgotten or wrong punch-in or punch-out. The shift's record is read first: it must be punched in and out and not yet approved, and the end must be after the start. It is read again afterwards and must show it approved. No note or comment is sent, no wage is set and nothing is paid. ${WRITE_NOTE}`,
    inputShape: {
      shiftId: recordId('The worked shift (from list_shifts or list_punch_clock_records).'),
      start: dateTimeSchema.describe('The start to approve, local date and time YYYY-MM-DDTHH:MM (default: the punch-in).').optional(),
      end: dateTimeSchema.describe('The end to approve, local date and time YYYY-MM-DDTHH:MM (default: the punch-out).').optional(),
    },
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: false,
    summary: 'Approved punch clock record.',
    upstream: [
      { access: 'read', method: 'GET', path: '/scheduling/v1.0/shifts/{shiftId}' },
      { access: 'read', method: 'GET', path: '/punchclock/v1.0/punchclockshifts/byShift/{shiftId}' },
      { access: 'write', method: 'POST', path: '/timesheet/v1.0/timesheets/approve/simple' },
    ],
    change: change('approve', 'punch_clock', { shiftId: 'recordId', start: 'dateTime', end: 'dateTime' }),
    check: input =>
      typeof input.start === 'string' && typeof input.end === 'string' && input.end <= input.start ? 'The end must be after the start.' : undefined,
    handler: async (client, input) => approvePunchClock(client, input),
  }),
  defineTool({
    name: 'planday_set_punch_out',
    title: 'Set punch-out time (Planday)',
    description: `Set or correct when an employee punched out of a shift, for example when they forgot to punch out. The shift's punch clock record is read first; an approved record is not changed, and the punch-out must be after the punch-in. The time is the portal's local time. To correct the punch-in, approve the record with approve_punch_clock and the right start. ${WRITE_NOTE}`,
    inputShape: {
      shiftId: recordId('The shift the punch clock record belongs to.'),
      end: dateTimeSchema.describe('The punch-out, local date and time YYYY-MM-DDTHH:MM.'),
    },
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: false,
    summary: 'Set punch-out time.',
    upstream: [
      { access: 'read', method: 'GET', path: '/punchclock/v1.0/punchclockshifts/byShift/{shiftId}' },
      { access: 'write', method: 'PUT', path: '/punchclock/v1.0/punchclockshifts' },
    ],
    change: change('punch_out', 'punch_clock', { shiftId: 'recordId', end: 'dateTime' }),
    handler: async (client, input) => setPunchOut(client, input),
  }),
  defineTool({
    name: 'planday_register_absence',
    title: 'Register absence (Planday)',
    description: `Register an employee's absence from one date to another (both included), on an absence account (accountId, from list_absence_accounts) or by type (absenceType): Planday makes the request as it would for the employee, and it is approved at once. Nobody is notified, the employee's shifts in the period are left as they are, and no open shift is made. No note is sent. ${WRITE_NOTE}`,
    inputShape: {
      employeeId: recordId('The employee.'),
      from: dateSchema.describe('First day of absence, YYYY-MM-DD.'),
      to: dateSchema.describe('Last day of absence, YYYY-MM-DD.'),
      accountId: recordId('The absence account (from list_absence_accounts).').optional(),
      absenceType: z.enum(ABSENCE_TYPES).optional().describe('The type of absence, when no account is given.'),
    },
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: false,
    summary: 'Registered absence.',
    upstream: [
      { access: 'read', method: 'GET', path: '/absence/v1.0/absencerequests/draft' },
      { access: 'write', method: 'POST', path: '/absence/v1.0/absencerequests' },
      { access: 'write', method: 'PUT', path: '/absence/v1.0/absencerequests/{requestId}/approve' },
    ],
    change: change('register', 'absence', {
      employeeId: 'recordId',
      from: 'date',
      to: 'date',
      accountId: 'recordId',
      absenceType: 'kind',
    }),
    check: absencePeriod,
    handler: async (client, input) => registerAbsence(client, input),
  }),
  defineTool({
    name: 'planday_approve_absence_request',
    title: 'Approve absence request (Planday)',
    description: `Approve an employee's absence request (from list_absence_requests). Nobody is notified, the employee's shifts in the period are left as they are, and no open shift is made. Planday refuses a request that does not exist. ${WRITE_NOTE}`,
    inputShape: { requestId: recordId('The absence request.') },
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: false,
    summary: 'Approved absence request.',
    upstream: [{ access: 'write', method: 'PUT', path: '/absence/v1.0/absencerequests/{requestId}/approve' }],
    change: change('approve', 'absence', { requestId: 'recordId' }),
    handler: async (client, input) => approveAbsenceRequest(client, input),
  }),
  defineTool({
    name: 'planday_request_my_absence',
    title: 'Request my absence (Planday)',
    description: `Ask for your own absence from one date to another (both included), on one of your absence accounts (accountId) or by type (absenceType), as you would in Planday: the request is submitted for the employee found by your work e-mail and waits for a manager, unless Planday's own rules approve it. It is never approved here. No note is sent. ${WRITE_NOTE}`,
    inputShape: {
      from: dateSchema.describe('First day of absence, YYYY-MM-DD.'),
      to: dateSchema.describe('Last day of absence, YYYY-MM-DD.'),
      accountId: recordId('One of your absence accounts.').optional(),
      absenceType: z.enum(ABSENCE_TYPES).optional().describe('The type of absence, when no account is given.'),
    },
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: false,
    summary: 'Requested your absence.',
    upstream: [
      { access: 'read', method: 'GET', path: '/hr/v1.0/employees' },
      { access: 'read', method: 'GET', path: '/absence/v1.0/accounts' },
      { access: 'read', method: 'GET', path: '/absence/v1.0/absencerequests/draft' },
      { access: 'write', method: 'POST', path: '/absence/v1.0/absencerequests' },
    ],
    change: change('request', 'absence', { from: 'date', to: 'date', accountId: 'recordId', absenceType: 'kind' }),
    self: true,
    check: absencePeriod,
    handler: async (client, input, me) => requestMyAbsence(client, me as SelfEmployee, input),
  }),
  defineTool({
    name: 'planday_create_employee',
    title: 'Create employee (Planday)',
    description: `Create an employee with their work details: first and last name, departments (required), and optionally work e-mail, mobile, job title, employee groups, hire date, primary department and gender (when the portal requires it). No invitation and no password are sent. With a work e-mail Planday makes it the employee's username, so the employee can likely set a password themselves with Planday's forgotten-password link; without an e-mail the employee is a draft with no login. Planday may require more fields, depending on the portal. ${EMPLOYEE_NEVER} The employee is read back, and the answer shows what was sent and what Planday holds. ${WRITE_NOTE}`,
    inputShape: {
      firstName: personName('First name.'),
      lastName: personName('Last name.'),
      departments: departmentList.describe('The departments the employee works in, 1 to 50 ids.'),
      email: workEmail.optional(),
      cellPhone: cellPhone.optional(),
      cellPhoneCountryCode: countryCode.optional(),
      jobTitle: jobTitle.optional(),
      employeeGroups: groupList.optional().describe('The employee groups (e.g. kitchen, bar), up to 50 ids.'),
      hiredFrom: dateSchema.describe('Hire date, YYYY-MM-DD.').optional(),
      primaryDepartmentId: recordId('The primary department, one of departments (only on portals with the field).').optional(),
      gender: z.enum(['Male', 'Female']).optional().describe('Only when the portal requires it.'),
    },
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Created employee.',
    upstream: [
      { access: 'write', method: 'POST', path: '/hr/v1.0/employees' },
      { access: 'read', method: 'GET', path: '/hr/v1.0/employees/{employeeId}' },
    ],
    change: change('create', 'employee', {
      departments: 'count',
      employeeGroups: 'count',
      primaryDepartmentId: 'recordId',
      hiredFrom: 'date',
    }),
    check: employeeFields,
    handler: async (client, input) => createEmployee(client, input),
  }),
  defineTool({
    name: 'planday_update_employee',
    title: 'Update employee (Planday)',
    description: `Change an employee's work details: first or last name, mobile, job title, departments, employee groups, hire date or primary department. A field left out is not sent and keeps its value; departments and employee groups are the full new lists. The work e-mail is not changed here (it is the employee's login in Planday). ${EMPLOYEE_NEVER} The employee is read first and again afterwards: the answer shows the old values of the fields sent (before), what Planday now holds, and any other work field that changed. ${WRITE_NOTE}`,
    inputShape: {
      employeeId: recordId('The employee.'),
      firstName: personName('New first name.').optional(),
      lastName: personName('New last name.').optional(),
      cellPhone: cellPhone.optional(),
      cellPhoneCountryCode: countryCode.optional(),
      jobTitle: jobTitle.optional(),
      departments: departmentList.optional().describe('The full new list of departments, 1 to 50 ids.'),
      employeeGroups: groupList.optional().describe('The full new list of employee groups, up to 50 ids (empty: none).'),
      hiredFrom: dateSchema.describe('New hire date, YYYY-MM-DD.').optional(),
      primaryDepartmentId: recordId('The primary department (only on portals with the field).').optional(),
    },
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Updated employee.',
    upstream: [
      { access: 'read', method: 'GET', path: '/hr/v1.0/employees/{employeeId}' },
      { access: 'write', method: 'PUT', path: '/hr/v1.0/employees/{employeeId}' },
    ],
    change: change('update', 'employee', {
      employeeId: 'recordId',
      departments: 'count',
      employeeGroups: 'count',
      primaryDepartmentId: 'recordId',
      hiredFrom: 'date',
    }),
    check: input =>
      Object.keys(input).filter(key => key !== 'employeeId' && input[key] !== undefined).length === 0
        ? 'Nothing to change: give at least one field besides employeeId.'
        : employeeFields(input),
    handler: async (client, input) => updateEmployee(client, input),
  }),
];

/**
 * Validate a write call's input exactly as executeTool does before it sends
 * anything: the strict schema, then the tool's own cross-field check. Used
 * by the change resolution, so a call it accepts is one that would run.
 */
export function validateCall(tool: ToolDefinition, input: unknown): { ok: true; data: Record<string, unknown> } | { ok: false } {
  const parsed = tool.inputSchema.safeParse(input ?? {});
  if (!parsed.success) return { ok: false };
  const data = parsed.data as Record<string, unknown>;
  return tool.check?.(data) ? { ok: false } : { ok: true, data };
}

export function findTool(name: string): ToolDefinition | undefined {
  return PLANDAY_TOOLS.find(tool => tool.name === name);
}

/** The pseudonym of a value: HMAC-SHA-256 with the host's key, else SHA-256; 16 hex characters with a prefix. */
export function pseudonym(value: string, key?: string | Uint8Array): string {
  if (key !== undefined && key.length > 0) {
    return `hmac:${createHmac('sha256', key).update(value).digest('hex').slice(0, 16)}`;
  }
  return `sha256:${createHash('sha256').update(value).digest('hex').slice(0, 16)}`;
}

const KIND_VALUES = /^[A-Za-z][A-Za-z_-]{0,19}$/;

/**
 * The value of one log field when it has exactly the field's type; otherwise
 * undefined. A number the company chose comes back only as a pseudonym.
 */
export function logFieldValue(
  type: PlandayLogFieldType,
  value: unknown,
  pseudonymKey?: string | Uint8Array,
): string | number | boolean | undefined {
  switch (type) {
    case 'recordId':
      return isRecordId(value) ? value : undefined;
    case 'date':
      return isIsoDate(value) ? value : undefined;
    case 'time':
      return isTime(value) ? value : undefined;
    case 'dateTime':
      return isLocalDateTime(value) ? value : undefined;
    case 'count':
      return Array.isArray(value) ? value.length : undefined;
    case 'flag':
      return typeof value === 'boolean' ? value : undefined;
    case 'kind':
      return typeof value === 'string' && KIND_VALUES.test(value) ? value : undefined;
    case 'pseudonym':
      return typeof value === 'string' && value.length > 0 && value.length <= 100 ? pseudonym(value, pseudonymKey) : undefined;
    default:
      return undefined;
  }
}

/** Validate the tool policy environment. Cheap; runs for every server instance. */
export function validateToolConfig(): void {
  validatePolicyConfig(PLANDAY_TOOLS.map(tool => tool.name));
}

/**
 * Startup checks for entry points (transports, gateway): tool policy plus a
 * writable audit log. The audit check is not repeated per HTTP request, so
 * read tools keep working if the log becomes unwritable later; write tools
 * then fail closed when their start record cannot be written.
 */
export function validateStartupConfig(): void {
  validateToolConfig();
  assertAuditLogWritable();
}

/** Tools enabled on this instance (PLANDAY_DISABLED_TOOLS removes them entirely). */
export function enabledTools(): ToolDefinition[] {
  return PLANDAY_TOOLS.filter(tool => !isToolDisabled(tool.name));
}

export function registerTools(server: McpServer, client: RedactingClient): void {
  validateToolConfig();
  // Self-service tools need a host that verifies the person (the gateway's actAs); the MCP server has none.
  for (const tool of enabledTools().filter(entry => entry.self !== true)) {
    server.registerTool(
      tool.name,
      {
        title: tool.title,
        description: tool.description,
        inputSchema: tool.inputSchema,
        ...(tool.outputSchema ? { outputSchema: tool.outputSchema } : {}),
        annotations: tool.annotations,
      },
      async (input: Record<string, unknown>) => {
        let result: { content: Array<{ type: 'text'; text: string }>; isError?: true; structuredContent?: Record<string, unknown> };
        try {
          // In a scope with this server's redactor, like a gateway call: audit records and context are redacted.
          const data = await runInCallScope({ redactor: client.redactor }, () => executeTool(tool, client, input));
          // Planday data can echo a token, in values or in object keys: redacted as data before it is serialised (a
          // serialised token is escaped and no longer matches), as on the gateway.
          result = mcpToolResult(tool, redactDeep(redactDeep(data, client.redactor), client.redactor));
        } catch (error) {
          // Central redaction with this instance's secrets: no error text reaches the client unredacted.
          result = { isError: true, content: [{ type: 'text' as const, text: formatUnknownError(error, client.redactor) }] };
        }
        // The same last check as the gateway: a result that still holds a piece of the token is withheld whole.
        return leaksSecret(result, client.redactor) ? withheldResult() : result;
      },
    );
  }
}

/** Optional call context supplied by an embedding host. */
export interface CallContext {
  /** Caller identity, recorded in audit events. */
  caller?: string;
  /** Request id to reuse in audit events, for correlation with the host's own log. */
  requestId?: string;
  /**
   * The person a self-service tool acts for (src/act-as.ts), already checked by the gateway. Only used to find their
   * employee; never written to the audit.
   */
  actAs?: Readonly<ActAs>;
}

function contextString(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  // Redacted before it is cut short: a cut key would no longer match the redactor.
  const trimmed = redactInScope(value).trim();
  return trimmed ? trimmed.slice(0, max) : undefined;
}

/**
 * The audit's view of a call context. Nothing the host sends is kept in
 * clear: a request id may be any text (a name, a phone number, an address),
 * so the audit keeps its pseudonym, which still ties the lines of one call
 * together for the host that knows the key; without a request id the audit
 * makes one. The caller becomes a pseudonym the same way. Both are keyed
 * with the host's policy.pseudonymKey when given.
 */
export function normaliseCallContext(context: unknown): { requestId: string; caller?: string } {
  const value = (context && typeof context === 'object' ? context : {}) as Record<string, unknown>;
  const key = currentInstancePolicy()?.pseudonymKey;
  const given = typeof value.requestId === 'string' && value.requestId.length > 0 ? value.requestId.slice(0, 1000) : undefined;
  const requestId = given === undefined ? newRequestId() : pseudonym(given, key);
  const caller = contextString(value.caller, 320);
  return {
    requestId,
    ...(caller === undefined ? {} : { caller: pseudonym(caller, key) }),
  };
}

/**
 * Run one validated tool call through the instance policy and the audit
 * log. Used by both the MCP server and the gateway entry point.
 */
export async function executeTool(
  tool: ToolDefinition,
  client: RedactingClient,
  input: Record<string, unknown>,
  context?: CallContext,
): Promise<unknown> {
  const { requestId, caller } = normaliseCallContext(context);
  const target = auditTarget(input);
  const { redactor } = client;

  const policy = checkToolPolicy(tool.name, tool.annotations.readOnlyHint);
  const inputPolicy = policy.allowed ? checkInputPolicy(tool.name, input) : policy;
  const refusal = inputPolicy.allowed ? tool.check?.(input) : undefined;
  if (!inputPolicy.allowed || refusal) {
    const reason = inputPolicy.allowed ? (refusal as string) : inputPolicy.reason;
    await writeAuditEvent({ requestId, tool: tool.name, caller, action: 'policy_denied', target, reason }, { redactor });
    throw new Error(reason);
  }

  // Write tools fail closed: no write runs without its start record.
  await writeAuditEvent(
    { requestId, tool: tool.name, caller, action: 'start', target, reason: policy.reason },
    { required: !tool.annotations.readOnlyHint, redactor },
  );
  const startedAt = performance.now();

  try {
    // A self-service tool first finds the person's own employee (a read); without a person nothing is sent.
    let me: SelfEmployee | undefined;
    if (tool.self === true) {
      const email = context?.actAs?.email;
      if (typeof email !== 'string' || email === '') throw new ActAsRefusedError('invalid');
      me = await resolveSelfEmployee(readOnlyClient(client, tool.name), email);
    }
    const handlerClient = tool.annotations.readOnlyHint ? readOnlyClient(client, tool.name) : client;
    const result = await tool.handler(handlerClient, input as never, me);
    await writeAuditEvent({
      requestId,
      tool: tool.name,
      caller,
      action: 'finish',
      target,
      status: 'ok',
      durationMs: Math.round(performance.now() - startedAt),
    }, { redactor });
    return result;
  } catch (error) {
    await writeAuditEvent({
      requestId,
      tool: tool.name,
      caller,
      action: 'error',
      target,
      status: 'error',
      durationMs: Math.round(performance.now() - startedAt),
      error,
    }, { redactor });
    throw error;
  }
}

/** Why a call was rejected before it ran: a fixed code, never text from the caller. */
export type RejectionCode = 'unknown_tool' | 'invalid_input';

/**
 * Audit a call rejected before execution (unknown tool or invalid input).
 * The record holds only what we wrote: a known tool name (an unknown one is
 * recorded as `unknown` with a pseudonym of what was given), the argument
 * names that the tool's schema knows, the number of other arguments, and a
 * fixed code. A caller can put a name or a text anywhere, so nothing it
 * chose is logged in clear.
 */
export async function auditRejectedCall(
  toolName: string,
  input: unknown,
  code: RejectionCode,
  context?: unknown,
): Promise<void> {
  const { requestId, caller } = normaliseCallContext(context);
  const tool = typeof toolName === 'string' ? findTool(toolName) : undefined;
  const known = new Set(tool ? Object.keys(tool.inputShape) : []);
  const keys = input && typeof input === 'object' && !Array.isArray(input) ? Object.keys(input) : [];
  const fields = keys.filter(key => known.has(key)).sort();
  await writeAuditEvent({
    requestId,
    tool: tool ? tool.name : 'unknown',
    caller,
    action: 'rejected',
    target: {
      ...(tool ? {} : { toolPseudonym: pseudonym(String(toolName).slice(0, 200)) }),
      fields,
      otherFields: keys.length - fields.length,
    },
    reason: code,
  });
}

/** Compact JSON (no pretty-printing): indentation only costs tokens. */
export function compactJson(data: unknown): string {
  return JSON.stringify(data ?? null);
}

/** In front of an answer that did not fit the tool's fixed form: the call went through, the data is below as text. */
export const OUTPUT_NOT_IN_FORM_NOTE =
  "The call succeeded, but the answer did not match the tool's declared output form, so it is given as text only below. Do not repeat the call.";

/**
 * The MCP result of a successful call. A tool with a fixed form returns its data as structuredContent too, after
 * checking it against the form; the JSON text stays first for clients that read only text. An answer that does not fit
 * is never refused: it goes on as text only, behind a note that the call succeeded, marked as an error for the protocol
 * only, because a client that has the form refuses a successful answer without structuredContent (and so does the
 * SDK's own server).
 */
export function mcpToolResult(tool: ToolDefinition, data: unknown) {
  const content: Array<{ type: 'text'; text: string }> = [{ type: 'text', text: compactJson(data) }];
  if (tool.returnsUpstreamContent) {
    content.push({ type: 'text', text: UNTRUSTED_RESULT_NOTE });
  }
  if (!tool.outputSchema) return { content };
  if (!tool.outputSchema.safeParse(data).success) {
    return { isError: true as const, content: [{ type: 'text' as const, text: OUTPUT_NOT_IN_FORM_NOTE }, ...content] };
  }
  return { content, structuredContent: data as Record<string, unknown> };
}
