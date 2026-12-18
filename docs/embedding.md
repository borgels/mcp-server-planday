# Embedding

## Embedding (`./gateway`)

A host application can run the tools in-process instead of over MCP:

```ts
import { createPlandayGateway, plandayToolCatalog } from 'mcp-server-planday/gateway';

const gateway = createPlandayGateway({
  clientId: tenant.plandayAppId,
  refreshToken: tenant.plandayToken,
  onRefreshToken: token => saveTenantToken(tenant, token),
  policy: { enableWrites: false, audit: record => writeAudit(record), pseudonymKey: tenant.auditKey },
});
const result = await gateway.callTool('list_shifts', { from: '2026-11-01', to: '2026-11-30' }, { caller: 'user@example.test' });
```

- **Explicit credentials.** `clientId` and `refreshToken` are required; a missing value throws when the gateway is created. A gateway never reads `PLANDAY_CLIENT_ID`, `PLANDAY_REFRESH_TOKEN`, `PLANDAY_BASE_URL` or `PLANDAY_TOKEN_URL` from the environment, so one tenant cannot silently fall back to the process's credentials. The stdio and HTTP transports still read them from the environment.
- **Several tenants in one process.** Create one gateway per set of credentials. Each instance keeps its own access token in memory and redacts error text, tool results and audit records with its own refresh token, access tokens and pseudonym key only; no secret is kept in a process-wide registry, and a dropped instance releases its key.
- **Instance policy from the host.** Pass `policy` to `createPlandayGateway`: `enableWrites` (default false), `disabledTools` (must name known tools), `pseudonymKey` (at least 32 random printable characters or 32 random bytes, admitted like the refresh token: a key that shares a piece of six characters with any text of this server is refused, so no error, fallback or tool description can carry part of it; the caller and request id in audit records become `hmac:` and 16 hex characters with it, else `sha256:`) and `audit`, a function that receives each audit record instead of `PLANDAY_AUDIT_LOG` (without it the instance writes no audit; a write tool does not run if the sink throws on its start record). An instance with `policy` reads none of `PLANDAY_ENABLE_WRITES`, `PLANDAY_DISABLED_TOOLS`, `PLANDAY_AUDIT_LOG` or `PLANDAY_ALLOW_CUSTOM_BASE_URL`, so tenants in one process can have different settings. Without `policy` the instance uses the environment, like the MCP server. Each call runs in a scope of its own, so a call made from inside another instance's call never inherits its policy, sink or redactor, and every audit record is redacted as a whole with the instance's own key before the sink sees it. The limits (`PLANDAY_TIMEOUT_MS`, ...) are still read from the environment and apply to every gateway in the process. Per-user and per-tenant authorization is the host's job.
- **Result format.** A successful `callTool` result has `structuredContent` and one text block: a short summary, a blank line, and the same data as compact JSON, as the MCP specification recommends (many clients read only the text). The JSON is built from the redacted result, so it holds exactly `structuredContent`. An error result has only its text, and, when Planday answered with an HTTP error (a refused token or redirect, or an approval that failed after an absence was submitted, included), `failure: { httpStatus, requestId? }`: the status, and Planday's request id from a response header (`REQUEST_ID_HEADERS` in `src/errors.ts`) only when it is a hex id of 8 to 64 characters (one run of hex digits, or groups of four or more joined by single hyphens, as in a UUID) and does not hold the shape of a personal number. A host can count failures from it without reading their text. Never the response body, Planday's error code or message.
- **Change resolution.** `resolvePlandayChange(tool, input, { pseudonymKey })` (or `gateway.resolveChange`) validates the input exactly as the call would, the tool's own checks included, and returns what a write call will change before it is sent, for a host that logs the change first: shift, department, employee, group, position and shift type ids, the date and the times, and for employees the number of departments and groups, the primary department and the hire date; never the comment, a name, an e-mail or a phone number.
- **Call context in the audit.** The `caller` and the `requestId` a host passes are never logged in clear: any text can hold a name, a phone number or an address, so both become pseudonyms (HMAC-SHA-256 with `policy.pseudonymKey`, else SHA-256), which still tie the lines of one call together for a host that knows the key. Without a request id the audit makes its own.
- **Tool catalog.** `plandayToolCatalog` is a frozen list of every tool: `name` (without the `planday_` prefix), `title`, `description`, `riskLevel` (`read`, `write` or `destructive`), `enabledByDefault`, `inputSchema` (JSON Schema), `outputSchema` (JSON Schema of the answer's fixed form, on tools that have one: `shift_overview`, `shift_summary`, `turnover_by_group` and `tenure_by_group`), `self` (true for a self-service tool that acts only for the person in `actAs`), `broad` (true when a tool can read more than its name says, so a host gives it only to roles that may read everything) and `upstream`, the API requests the tool may make (`access`, `method` and path template). It is generated from the same tool table as the MCP server, so it cannot drift from the registered tools. `plandayGatewayTools` holds the same definitions without `upstream` and `broad`; `gateway.tools` lists those enabled on the instance.

### Acting as the person

A host that has verified a person (signed in, e-mail confirmed) passes `actAs: { email, name? }` in the call context. Only the self-service tools use it (`self: true` in the catalog):

- The person's employee is the one active employee whose work e-mail is `actAs.email`, compared exactly and case-insensitively, after reading every page of `GET /hr/v1.0/employees` with the e-mail as `searchQuery`. No match, several matches or a deactivated one: the result is an error with `actAsRefused: 'no_user'` and a fixed text, and nothing else is sent.
- A self-service tool without `actAs` is refused with `actAsRefused: 'invalid'`; a malformed `actAs` refuses any call the same way. A self-service tool is never run as anyone else, and its input never names an employee.
- The shifts and absence requests are asked for the person's employee, and an answer with a row of anyone else is refused whole. `request_my_absence` submits the draft for the person and never approves it. The request carries no employee, its accounts do: every account in the draft, and an account given, must be one of the person's own (every page of `GET /absence/v1.0/accounts` for their employee), or nothing is sent.
- The e-mail is only sent to Planday to find the employee. It is never in the audit (which has the host's `caller`, as a pseudonym), a change's log fields or a text of ours.
- Company-wide tools ignore `actAs` and run as before with the app's own access.
