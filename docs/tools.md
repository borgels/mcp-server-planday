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

### Personal data

Planday holds an employee's CPR number (`ssn`), bank account and birth date as "special" fields that the API returns only when the request asks for them with the `special` parameter; this server never sends that parameter. The salary identifier, address and gender are ordinary fields that come with every employee. What protects all of them is the schema: every answer is parsed with a schema per resource that drops every field it does not name, and none of these is named, so they are left out even when a portal returns them. The employee search refuses digits, because Planday also matches the search text against the CPR number and the salary identifier. Shift wages (`defaultWage`), shift type pay fields and position revenue fields are left out the same way. The audit log keeps ids, dates and times, never a name, a search or a comment.
