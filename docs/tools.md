# Tools

The write tools run only with `PLANDAY_ENABLE_WRITES=true` (or `policy.enableWrites` in the gateway); see [configuration.md](configuration.md#access-control).

## Tools

| Tool | Purpose |
|---|---|
| `planday_check_connection` | Check that the app's token works; the number of departments. |
| `planday_list_departments` | Departments (id, name, number). |
| `planday_list_employee_groups` | Employee groups (id, name). |
| `planday_list_employees` | Active employees, 50 at a time: name, job title, work e-mail and phone, departments, groups, hired date. Search by name or e-mail (no digits). |
| `planday_get_employee` | One employee, with the same work fields. |
| `planday_list_shifts` | Shifts between two dates (at most 62 days), filtered by department, employee, group or status. No wages. |
| `planday_shift_overview` | Who works when, between two dates (at most 62 days): every shift with the names of the employee (none for an open shift), department, employee group and position, start and end with the portal's UTC offset, hours and status, earliest first; totals over the whole period (shifts, open shifts, drafts, employees, hours) and per day. Has a fixed output form (`outputSchema`, see below). No wages, comments or contact details. |
| `planday_shift_summary` | How the schedule is set up between two dates (at most 62 days), without anyone in it: every shift with date, start and end, hours, department, employee group, position, shift type, status and whether someone has it (`filled`), earliest first; totals over the whole period (shifts, open shifts, drafts, hours, open hours), per day and per department on each day. Never an employee, employee id or name, a comment or a shift id, and no employee filter; employees are not read. Has a fixed output form (see below). For a role that may see the schedule but not who works when. |
| `planday_get_shift` | One shift. |
| `planday_list_shift_types` | Shift types, without pay fields. |
| `planday_list_positions` | Positions, without revenue fields. |
| `planday_list_shift_requests` | Shifts employees have asked to take, for the departments given. |
| `planday_list_punch_clock_records` | Punch clock records between two dates (at most 62 days). |
| `planday_list_absence_accounts` | One employee's absence accounts (holiday, sickness and so on), without salary codes. |
| `planday_list_absence_requests` | Absence requests by employee, status or period: employee, period and status, without the employee's note or the accounts asked for (they say why the employee is away). |
| `planday_create_shift` *(write)* | Create a shift as a draft (`isDraft` true, `allowConflicts` false, the department's break rules, no wage). The answer must be the shift asked for. |
| `planday_assign_shift` *(write)* | Give a shift to an employee, or make it open; the shift is read back to confirm. |
| `planday_approve_shift_request` *(write)* | Approve an employee's request for a shift, with no SMS or message; the shift is read back to confirm. |
| `planday_update_draft_shift` *(write)* | Change a shift that is still a draft (date, times, employee, group, position, shift type, comment). The shift is read first and refused if published; it is sent whole with the changes, as a draft, `allowConflicts` false, no wage, and the answer must show the change. |
| `planday_delete_draft_shift` *(write)* | Delete a shift that is still a draft; read first, refused if published. |
| `planday_approve_punch_clock` *(write)* | Approve a worked shift's punch clock record on the timesheet (Timesheet API, `approve/simple`), with the punched times or corrected start and end; the record must be punched in and out and not approved, and reads back approved. No note or comment. |
| `planday_set_punch_out` *(write)* | Set or correct the punch-out time of a shift's punch clock record; refused if the record is approved or the end is not after the punch-in. No comment or salary note. |
| `planday_register_absence` *(write)* | Register an employee's absence on an account or by type: Planday's draft is submitted unchanged on the employee's behalf and approved, with no notification, no change to the employee's shifts and no open shift. No note. |
| `planday_approve_absence_request` *(write)* | Approve an absence request, with no notification, no change to shifts and no open shift. |
| `planday_create_employee` *(write)* | Create an employee with first and last name and departments, and optionally work e-mail (sent as username and e-mail), mobile, job title, employee groups, hire date, primary department and gender. No invitation and no password are sent (Planday's invite is a separate endpoint that no tool calls). With an e-mail Planday makes it the username, so the employee can likely set a password themselves with Planday's forgotten-password link; without an e-mail the employee is a draft with no login. The employee is read back: the answer shows what was sent, what Planday holds, and any field not held as sent. |
| `planday_update_employee` *(write)* | Change an employee's names, mobile, job title, departments, employee groups, hire date or primary department. Only the fields given are sent. The employee is read before and after: the answer has the old values of the fields sent (`before`), what Planday holds, and any other work field that changed (`alsoChanged`). The work e-mail is not changed (it is the login). |

On the gateway only, three self-service tools act for the person a host verified (`actAs`, see [Acting as the person](embedding.md#acting-as-the-person)) and never take an employee id:

| Tool | Purpose |
|---|---|
| `list_my_shifts` | The person's own shifts between two dates (at most 62 days). |
| `list_my_absence_requests` | The person's own absence requests, without note or accounts. |
| `request_my_absence` *(write)* | Ask for the person's own absence on one of their accounts or by type: Planday's draft is submitted for them and waits for a manager. Never approved here. |

No tool publishes a schedule, changes or deletes a published shift, swaps shifts, punches in, changes an absence account, declines anything, sends a message, reads or sets a wage, invites, deactivates or deletes an employee, or gives anyone user rights or admin access. Creating and updating an employee sends only the work fields above, from a fixed list (`EMPLOYEE_WRITE_FIELDS` in `src/planday/resources.ts`): never the CPR number, bank account or birth date, a salary or wage field, the home address, security groups, user rights or a password, and the strict input schemas refuse any other field. The only deletion is of a draft shift. The client sends only the writes of the tools above (a fixed list in `src/planday/client.ts`).

### Fixed output form

`planday_shift_overview` declares an `outputSchema` (MCP) and returns its answer as `structuredContent` in that form; the gateway catalog has it as `outputSchema`. In short:

- `period` `{ from, to }` (YYYY-MM-DD), `timeZone` (the portal's IANA zone from the shifts, or null) and `complete` (false when a page of shifts or names could not be read, or more than 2,000 shifts or the most pages of names were read).
- `totals`: `shifts`, `openShifts` (nobody assigned), `draftShifts`, `employees` (different people), `hours` and `openHours`, over every shift read in the period, not only those listed.
- `days`: every date in the period with `shifts`, `openShifts` and `hours`. A shift Planday dates outside the period counts in `totals` only.
- `shifts`: at most `limit` (default 50, at most 200), earliest first, each with `id`, `date`, `start` and `end` (ISO 8601 with offset, or null), `startTime` and `endTime` (local HH:MM), `hours` (decimal hours from start to end, breaks not subtracted), `employee`, `department`, `employeeGroup` and `position` (each `{ id, name }` or null; `employee` null means an open shift, a `name` null that it could not be read or that the employee is no longer active) and `status` (Planday's own code).

A value Planday did not give is null, never left out. An answer that does not fit the form is not refused: the MCP server and the gateway pass it on as text only, without `structuredContent`, behind a note that the call succeeded. That result is marked `isError` for the protocol only (a client that has the form refuses a successful answer without `structuredContent`): a result whose first text is that note is a success.

`planday_shift_summary` has a fixed output form too, the same as the overview without anyone in it:

- `period`, `timeZone` and `complete` as above (no names of employees are read, so `complete` covers the shifts and the names of departments, employee groups, positions and shift types).
- `totals`: `shifts`, `openShifts`, `hours`, `openHours` and `draftShifts`, over every shift read.
- `days`: every date in the period with `shifts`, `openShifts`, `hours` and `openHours`, and `departments`: one line per department with shifts that day (`department` `{ id, name }`, null for shifts without one) with the same four counts.
- `shifts`: at most `limit` (default 50, at most 200), earliest first, each with `date`, `start`, `end`, `startTime`, `endTime`, `hours`, `department`, `employeeGroup`, `position` and `shiftType` (each `{ id, name }` or null), `status` and `filled` (true when someone has the shift). No shift id.

The answer is built field by field into this form, which is strict, so nothing else Planday sends on a shift (the employee id, the comment, breaks, timestamps or any undocumented field) can reach it. The input is strict too and has no employee filter.

### HR figures

`planday_turnover_by_group` and `planday_tenure_by_group` give one figure each per primary department, with one fixed definition and a fixed output form. The server reads the employees, keeps only their dates and departments while it computes, and passes on only the groups: never a name, an employee id, a date for one person or the reason for a deactivation. Nothing is kept between calls.

| Tool | Definition | Period |
|---|---|---|
| `planday_turnover_by_group` | People whose employment ended (their deactivation date, whatever the reason) ÷ ((employed on the first day + on the last day) ÷ 2) × 100, also the leavers and leavers within their first year | One calendar month, quarter or year that has ended, default the last whole calendar year |
| `planday_tenure_by_group` | Average years from the hire date to the cut-off day for those employed on it, in whole years | The last day of a month that has ended, default the last whole month |

- **At least five.** Every line covers at least five people. Smaller departments go into one line of `kind` `other`; when that is under five too, it goes into the smallest department shown. A company under five gets no figure. There is no department or employee filter.
- **Leaving day.** A leaver's last day is the deactivation date in Planday, which can be later than the last working day when staff are deactivated in a batch. The percent is for the period asked for, not per year.
- **No figures when something is missing.** When not every employee or department could be read, or a deactivated employee has no last day, the answer says so and has no figures. When fewer than five employed people have a hire date, tenure says that, with the count.
- **Fixed periods.** Only one whole calendar month (`fromMonth` and `toMonth` the same, or only one of them), one calendar quarter or one calendar year that has ended; any other span is refused with the choices, so two answers cannot be subtracted to show a part of a period.
- **Neutral line kinds.** Lines that are not one department have `kind` `noDepartment` or `other` and `name` null, with no English text; a department without a name also has `name` null.
- **No sick leave figure.** Planday's API has no absence type for the employee's own sickness, so sick leave is not computed here.

### Personal data

Planday holds an employee's CPR number (`ssn`), bank account and birth date as "special" fields that the API returns only when the request asks for them with the `special` parameter; this server never sends that parameter. The salary identifier, address and gender are ordinary fields that come with every employee. What protects all of them is the schema: every answer is parsed with a schema per resource that drops every field it does not name, and none of these is named, so they are left out even when a portal returns them. The employee search refuses digits, because Planday also matches the search text against the CPR number and the salary identifier. Shift wages (`defaultWage`), shift type pay fields and position revenue fields are left out the same way. The audit log keeps ids, dates and times, never a name, a search or a comment.
