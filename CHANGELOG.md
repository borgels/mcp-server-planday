# Changelog

## Unreleased

- New read tool `shift_summary` (`planday_shift_summary` on the MCP server): how the schedule is set up between two
  dates (at most 62 days), without anyone in it, for a role that may see the schedule but not who works when. Every
  shift with date, start and end (ISO 8601 with the portal's UTC offset, and local clock times), hours, department,
  employee group, position, shift type, Planday's status code and `filled` (whether someone has it), earliest first;
  totals over the whole period (shifts, open shifts, drafts, hours, open hours), per day and per department on each
  day. Filters: department, employee group and status; `limit` (default 50, at most 200) for the shifts listed.
- Never passed on: the employee, the employee id or name, the comment, the shift id, breaks, timestamps or any other
  field Planday sends. The answer is built field by field into a strict fixed output form (`outputSchema` and
  `structuredContent`), the input is strict and has no employee filter, and employees are not read at all.

## 0.8.1

- HR figures for fixed periods only: `turnover_by_group` takes one whole calendar month (`fromMonth` and `toMonth` the
  same, or only one of them), one calendar quarter (`2026-07` to `2026-09`) or one calendar year (`2026-01` to
  `2026-12`) that has ended, and refuses any other span with a short message listing the choices. So no answer is finer than
  one whole month, and two answers can no longer be subtracted to give a part of a period. `period` now has `kind` (month, quarter or year). The default
  is the last whole calendar year (was the last twelve months).
- `tenure_by_group` counts on the last day of a month that has ended only; the default is the end of the last whole
  month (was today). The average is in whole years (was one decimal), so the answers at two month-ends cannot be
  subtracted to give the length of service of one person who came or left.
- Lines that are not one department have `name` null and only their neutral `kind` (`noDepartment`, `other`), and a
  department without a name has `name` null, in place of the English names "No department", "Other departments" and
  "Unnamed department".

## 0.8.0

- Two new read tools for HR figures per primary department, each with one fixed definition and a fixed output form
  (`outputSchema` and `structuredContent`):
  - `turnover_by_group` (`planday_turnover_by_group`): people whose employment ended in the period (the deactivation
    date, whatever the reason; the reason is not read) divided by ((employed on the first day + employed on the last
    day) / 2), times 100, one decimal, for whole calendar months that have ended (default the last twelve, at most
    36); also the leavers and how many left within their first year.
  - `tenure_by_group` (`planday_tenure_by_group`): the average years from the hire date to today or the last day of a
    month that has ended, one decimal, for those employed on that day; people without a hire date are left out and
    counted.
- Every line covers at least five people: smaller departments are merged into "Other departments", and that line
  under five into the smallest department shown; a company under five gets no figure. No department or employee
  filter, and never a name, an employee id, a date for one person or a deactivation reason. The definitions and line
  names are the same as in the other servers' HR figures.
- No figures when not everything could be read or a deactivated employee has no last day; tenure says when fewer
  than five employed people have a hire date. "Today" is the date in Denmark.
- No sick leave figure: Planday's API has no absence type for the employee's own sickness.

## 0.7.0

- New read tool `shift_overview` (`planday_shift_overview` on the MCP server): who works when between two dates
  (at most 62 days), for "who is at work today?" and "which shifts are not taken?". Every shift with the names of
  the employee (null for an open shift), department, employee group and position, start and end as ISO 8601 with the
  portal's UTC offset (from the shift's time zone), local clock times, hours and Planday's status code, earliest
  first; totals over the whole period (shifts, open shifts, drafts, employees, hours, open hours) and per day. Takes
  the same filters as `list_shifts` and `limit` (default 50, at most 200) for the shifts listed; the totals always
  cover every shift read. Reads every page of shifts (up to 2,000) and the names it needs; nothing is kept between
  calls. `complete` is false when a page could not be read or the most pages were read.
- The tool has a fixed output form: an `outputSchema` on the MCP server and in the gateway catalog
  (`GatewayToolDefinition.outputSchema`), and its answer as `structuredContent` in that form. An answer that does not
  fit goes on as text only, without structuredContent and behind a note that the call succeeded, on the MCP server
  and on the gateway (which checks the final, redacted data). No other tool changes.

## 0.6.0

- Two write tools for whoever keeps the staff list and the schedule:
  `create_employee` (`POST /hr/v1.0/employees`) and `update_employee`
  (`PUT /hr/v1.0/employees/{id}`). Off unless writes are enabled; record kind
  `employee` in the change spec, `requiresConfirmation` false, no money moved.
- Only the work fields are sent, from a fixed list (`EMPLOYEE_WRITE_FIELDS`):
  first and last name, work e-mail (create only; sent as username and e-mail),
  mobile and its country, job title, departments, employee groups, hire date,
  primary department and gender (create only, for portals that require it).
  Never sent: CPR number, bank account, birth date, salary identifier, work
  hours, contract rule, employee type, home address, supervisor settings,
  security groups, user rights or admin access, and passwords. The input
  schemas are strict, so no other field gets through.
- Create sends no invitation and no password: Planday's invite is a separate
  endpoint that no tool calls. With a work e-mail the employee gets a Planday
  username and can likely set a password themselves with Planday's
  forgotten-password link; without an e-mail the employee is a draft with no
  login.
- Both read the employee back and answer with what was sent and what Planday
  holds (`notAsSent` names a field not held as sent). Update reads first and
  answers with the old values of the fields sent (`before`) and any other work
  field that changed (`alsoChanged`). If the read-back fails after Planday
  accepted the write, the answer says so instead of failing, so the write is
  not repeated by mistake.
- The client's fixed list of writes gets exactly `POST /hr/v1.0/employees` and
  `PUT /hr/v1.0/employees/{id}`; invite, deactivate, change username and reset
  password stay refused.

## 0.5.0

- Gateway: act as the person. The call context takes `actAs: { email, name? }`
  from a host that has verified the person (`src/act-as.ts`, the same shape as
  the template's). A malformed `actAs` refuses any call with `actAsRefused:
  'invalid'` and nothing is sent. The result type has `actAsRefused`
  (`invalid`, `no_user`, `not_permitted`), kept only on an error result.
- Three self-service tools, gateway only (not on the MCP server, which has no
  verified person), bound to the person's own employee: `list_my_shifts`,
  `list_my_absence_requests` and `request_my_absence`. The employee is the one
  active employee whose work e-mail is the person's (exact, case-insensitive,
  every page of `GET /hr/v1.0/employees` with the e-mail as `searchQuery`). No
  match, several or a deactivated one: `actAsRefused: 'no_user'` and nothing
  else is sent; without `actAs` a self-service tool is refused with
  `invalid`. Their input never names an employee, and every row of an answer
  must be the person's own. `request_my_absence` submits Planday's draft for
  the person and never approves it; an account given must be one of the
  person's own, and so must every account in Planday's draft (read from every page of
  `GET /absence/v1.0/accounts` for their employee), since the request itself
  carries no employee; otherwise nothing is sent. No new write path: it uses the existing
  `POST /absence/v1.0/absencerequests`.
- The catalog marks them with `self: true` (false for every other tool), and
  `request_my_absence` has a change spec (`request`, `absence`; from, to,
  account id, absence type). The e-mail is only sent to find the employee:
  never in the audit, a log field or a text of ours.
- Company-wide tools are unchanged and ignore `actAs`.

## 0.4.1

- Licensor and copyright holder corrected to Borgels Services ApS in `LICENSE`,
  `NOTICE` and `CONTRIBUTING.md`. The license is unchanged (FSL-1.1-ALv2).

## 0.4.0

- License changed from Apache-2.0 to the Functional Source License, Version 1.1,
  ALv2 Future License (FSL-1.1-ALv2). You may read, run, modify and use the code
  internally and contribute changes; offering it as a competing commercial
  product or service is not allowed. Each version becomes Apache-2.0 two years
  after its release. Versions released before 0.4.0 remain under Apache-2.0
  (see `NOTICE`).

## 0.3.0

- Gateway error results carry failure metadata: when Planday answered with
  an HTTP error (a refused token or redirect, or an approval that failed
  after an absence was submitted, included), the result has `failure: {
  httpStatus, requestId? }`, so a host can count failures by status without
  reading their text. `requestId` is the vendor's own id from a response
  header (`REQUEST_ID_HEADERS`; Planday documents none, so the common list),
  kept only when it is a hex id of 8 to 64 characters (one run of hex
  digits, or groups of four or more joined by single hyphens, as in a UUID)
  and does not hold the shape of a personal number. It is checked again
  after redaction, so an id that shared a piece with the refresh token or an
  access token is dropped. Never the body, the vendor's error code or
  message. The shared helpers are in `src/errors.ts` (`vendorRequestId`,
  `requestIdFrom`, `failureMetadata`, and `PlandayAnswerError`, the base of
  every error caused by an HTTP answer from Planday).

## 0.2.1

- `list_absence_requests` leaves out the accounts a request is asked on
  (`requestedAccounts`): an account's name, such as sickness, says why the
  employee is away (#11). A request is shown with its employee, period and
  status.

## 0.2.0

The everyday changes of a shift planner (#8), after Planday's OpenAPI
documents for scheduling, punch clock and absence. Every new write is off
until writes are enabled, reads its record first where the API allows it,
and is reported as done only when the answer or a read-back confirms it.

- `update_draft_shift`: change a draft shift. Read first and refused if it
  is published; sent whole with the changes (`isDraft` true,
  `allowConflicts` false, break rules on, manual breaks kept, no wage).
- `delete_draft_shift`: delete a draft shift; read first and refused if it
  is published. The only DELETE the client sends.
- `approve_punch_clock`: approve a worked shift's punch clock record on the
  timesheet (Timesheet API, `approve/simple`) with the punched times or
  corrected start and end; refused when the record is approved or not
  punched out; the record must read back approved. The scheduling
  endpoint `shifts/{id}/approve` is not used: Planday says it does not take
  punch clock data into account.
- `set_punch_out`: set or correct the punch-out time of a shift's punch
  clock record; refused when the record is approved or the end is not after
  the punch-in. No comment or salary note is sent.
- `register_absence` and `approve_absence_request`: register an employee's
  absence (Planday's draft submitted on their behalf and approved) and
  approve a request, notifying nobody, leaving the employee's shifts as they
  are and making no open shift. No note is sent.
- `list_absence_accounts` and `list_absence_requests`: the accounts to
  register on, without salary codes, and the requests, without the
  employee's note (it can say why they are away).

## 0.1.0

First version, built from the template (`borgels/mcp-server-template`) with
the lessons of the reviews of the Billy and WooCommerce servers.

- OAuth as the Planday Open API documents it for a customer-created app:
  the refresh token is exchanged at `https://id.planday.com/connect/token`
  (form-encoded `client_id`, `grant_type=refresh_token`, `refresh_token`)
  for an access token, sent as `Authorization: Bearer` with the client id in
  `X-ClientId`. The access token is kept in memory, renewed a minute before
  it expires and once after a 401, one renewal at a time per instance. A new
  refresh token in the answer (not documented to happen) is used from then
  on and handed to the host through `onRefreshToken`. The refresh token goes
  only to `id.planday.com`, the access token only to `openapi.planday.com`.
- Read tools: connection check, departments, employee groups, employees
  (work fields only), shifts (at most 62 days, no wages), shift types (no
  pay fields), positions (no revenue fields), shift requests and punch clock
  records.
- Personal data: the `special` parameter is never sent, so CPR number, bank
  account and birth date are not asked for; answers are parsed with a schema
  per resource that drops them, and the ordinary fields salary identifier,
  address and gender, whenever they come. The employee search refuses digits, since Planday also
  matches it against the CPR number and the salary identifier.
- Write tools, off by default: create a draft shift (`isDraft` true,
  `allowConflicts` false, break rules on, no wage), assign a shift or make it
  open, approve a shift request with no SMS or message. A write is reported
  as done only when the answer confirms it: the created shift must be the one
  asked for, as a draft; an assignment or approval is read back. The client
  sends only these three writes.
- Gateway (`./gateway`): explicit credentials, instance policy,
  `resolvePlandayChange`, tool catalog with the upstream requests. The audit
  keeps ids, dates and times, never a name, a search or a comment; the
  caller and the request id only as pseudonyms (`policy.pseudonymKey`, at
  least 32 characters or bytes, admitted like the refresh token and known to
  the error guard before anything is validated; registering it cannot
  throw). Periods are at most 62 days, both dates included. A host's
  `onRefreshToken` may return a promise; a rejection is caught.
- Not yet run against a live Planday portal: the tests use answers shaped as
  the published OpenAPI documents show them.
