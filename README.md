# mcp-server-planday

A [Model Context Protocol](https://modelcontextprotocol.io) server for the [Planday Open API](https://openapi.planday.com). It lets Claude, or any other MCP-capable assistant, answer questions about a Planday portal's departments, employees, schedule and punch clock, and, when changes are turned on, help with everyday scheduling: draft shifts, assigning shifts, approving shift requests and punch clock records, a forgotten punch-out, absence, and employees' work details.

> This is an independent, unofficial project. It is not developed, endorsed or supported by Planday.

- **Read-only by default.** Writes are opt-in per instance, and the only deletion is of a draft shift.
- **Careful with personal data.** No CPR number, bank account, birth date, salary identifier, address or gender is ever asked for or passed on, and no wage or pay field.
- **Built to be run for others.** A host can embed the tools, let each employee see their own shifts and ask for absence, and the tokens are kept out of errors, logs and results.

## What you can ask

The answers below are shortened. The company, people and numbers are made up.

**"Who is working in the Harbour Café kitchen on Saturday?"**
> 4 people: Emma 07–15, Jonas 10–18, Sofie 15–23 and Ali 17–23. The 11–19 shift is still open.

Uses `planday_list_departments` and `planday_shift_overview` (names, times and totals for the period in one call).

**"How many have left in the past year, per department, and how long have people been here?"**
> Kitchen 18.2 % and Front of house 9.5 % over the last twelve months, 4 of the 7 leavers in their first year. Average length of service: 3.4 years.

Uses `planday_turnover_by_group` and `planday_tenure_by_group`. Only groups of at least five people, never a person.

**"Which shift requests are waiting, and approve Sofie's for Sunday evening."**
> 3 requests are waiting. Sofie now has Sunday 16–22; the shift was read back to confirm.

Uses `planday_list_shift_requests` and `planday_approve_shift_request`.

**"Jonas forgot to punch out yesterday. He left at 18.30."**
> The punch-out on yesterday's 10–18 shift is now 18:30.

Uses `planday_list_punch_clock_records` and `planday_set_punch_out`.

**"Register Emma as sick today and tomorrow."**
> Registered on her sickness account for 2 days and approved. Her shifts are unchanged.

Uses `planday_list_absence_accounts` and `planday_register_absence`.

**"Create next week's opening shifts as drafts, 07–15 every weekday."**
> 5 draft shifts created in Harbour Café. Nothing has been published.

Uses `planday_create_shift`.

## What it covers

| Area | What the assistant can do |
|---|---|
| Schedule | Read shifts, shift types and positions; create, change and delete draft shifts; assign a shift or make it open |
| Shift requests | Read and approve |
| Punch clock | Read records; approve a record; set a forgotten punch-out |
| Absence | Read accounts and requests; register and approve absence |
| Employees | Read work details; create an employee and update work details |
| Self-service (embedded only) | A person's own shifts and absence requests; ask for their own absence |

No tool publishes a schedule, changes a published shift, touches wages, invites or deletes an employee, or gives anyone user rights. Every tool, and how personal data is kept out, is in [docs/tools.md](docs/tools.md).

## Quick start

Requires Node.js 22 or later and a Planday app's client id and refresh token. An administrator creates the app in Planday under **Settings > Integrations > API Access** ([details](docs/configuration.md#getting-the-apps-credentials)). Build from source:

```bash
git clone https://github.com/borgels/mcp-server-planday.git
cd mcp-server-planday
npm ci
npm run build
# the stdio server is then: node dist/transports/stdio.js
```

Claude Code:

```bash
claude mcp add planday \
  --env PLANDAY_CLIENT_ID=<app id> --env PLANDAY_REFRESH_TOKEN=<token> \
  -- node /path/to/mcp-server-planday/dist/transports/stdio.js
```

Claude Desktop (`claude_desktop_config.json`), or any client that launches stdio servers:

```json
{
  "mcpServers": {
    "planday": {
      "command": "node",
      "args": ["/path/to/mcp-server-planday/dist/transports/stdio.js"],
      "env": {
        "PLANDAY_CLIENT_ID": "<app id>",
        "PLANDAY_REFRESH_TOKEN": "<token>"
      }
    }
  }
}
```

Add `PLANDAY_ENABLE_WRITES=true` to allow changes. A Docker image that serves HTTP, and every setting, are in [docs/configuration.md](docs/configuration.md).

## Security in short

- Every caller acts with the rights of one Planday app. Give it the least access that works, and put per-user access control in a gateway in front of the server.
- The refresh token goes only to Planday's sign-in host and the access token only to the API; redirects are never followed, and both are redacted from errors and the audit log.
- Text from Planday is treated as data, not as instructions.
- Names, shifts and absence are personal data, which reach the language model your client uses.

The security model and threat model are in [docs/security.md](docs/security.md). Report vulnerabilities as described in [SECURITY.md](SECURITY.md).

## Documentation

- [docs/tools.md](docs/tools.md): every tool and personal data.
- [docs/configuration.md](docs/configuration.md): the app's credentials, Docker and HTTP, and all settings.
- [docs/security.md](docs/security.md): threat model and security model.
- [docs/embedding.md](docs/embedding.md): running the tools inside your own application (`./gateway`), and acting as the person.
- [docs/development.md](docs/development.md): development, releasing and what is not tested against a live portal.
- [CHANGELOG.md](CHANGELOG.md) and [CONTRIBUTING.md](CONTRIBUTING.md).

## License

The code is source-available under the [Functional Source License, Version 1.1, ALv2 Future License](LICENSE) (FSL-1.1-ALv2).

In plain words:

- **Allowed:** reading the code, running it, changing it, using it inside your own organisation (also commercially), using it for non-commercial education and research, and contributing changes back.
- **Not allowed:** making it, or something built from it, available to others as a commercial product or service that competes with it, for example a hosted service with the same functionality.
- **Becomes Apache-2.0:** each version is also licensed under the Apache License 2.0 from two years after it is released.
- **Earlier versions:** versions released before 0.4.0 were licensed under Apache-2.0 and remain so.

The terms in [LICENSE](LICENSE) are what apply; this summary does not replace them. See also [NOTICE](NOTICE).
