# Security review

PR Council is a stateless Next.js application: no database, no user accounts, no file storage. It reads public GitHub data, calls the Anthropic API, and streams a review back. This document records how each item of a twenty-point review checklist applies and what was done. Items marked *not applicable* name the absent component so the reasoning can be checked.

| # | Item | Status | How it is handled |
| --- | --- | --- | --- |
| 1 | SQL injection | Not applicable | There is no database or query layer. The only outbound calls are GitHub REST (path segments URL-encoded) and the model provider (Groq or Anthropic) via its official SDK. |
| 2 | Prompt injection | Mitigated | PR descriptions, diffs and file contents are untrusted. Prompts wrap them in a declared trust boundary and instruct agents to treat embedded instructions as content and to report text aimed at automated reviewers. Tools are read-only and scoped to one commit, so a hijacked agent cannot act, only mis-review; the lead's verification pass is a second, independent reading. Model output is rendered as text or sanitised markdown (no raw HTML), never executed. |
| 3 | Row-level security policies | Not applicable | No multi-tenant data store exists. Each request's data lives only in that response. |
| 4 | Mass assignment | Mitigated | Every request body is parsed with a closed zod schema (`app/api/review/route.ts`, MCP tool schemas). Unknown fields are dropped; sizes are capped (URL 500 chars, diff 400 KB, description 10 KB). No object is persisted. |
| 5 | Privilege escalation | Mitigated | There are no roles to escalate between. The costly endpoints are protected against abuse with per-client rate limits and a concurrency cap; the MCP endpoint can require a bearer token (`MCP_AUTH_TOKEN`, compared in constant time). Server-side tokens (`GITHUB_TOKEN`, `GROQ_API_KEY`, `ANTHROPIC_API_KEY`) never reach the client. |
| 6 | Open redirects | Not applicable | The application performs no redirects and reflects no URLs. External links in the UI are fixed or built from a validated GitHub PR URL. |
| 7 | Command injection | Not applicable | No shell or subprocess is invoked anywhere. The agents' tools call the GitHub REST API only. |
| 8 | Audit logging | Implemented | `lib/audit.ts` writes one JSON line per run start, completion, failure and rate-limit event (run id, hashed client, source, verdict, duration, token usage, cost). Platform logs collect stdout. No prompts, diffs, secrets or raw addresses are logged. |
| 9 | Hard-coded secrets | Clean | No secrets in source. Configuration comes from environment variables; `.env.example` holds placeholders only; `.env*` is git-ignored. CI runs gitleaks on every push. |
| 10 | Weak hashing | Mitigated | No passwords are stored. The only hash is a salted SHA-256 of the client address for log correlation (`LOG_SALT`). Bearer tokens are compared with `crypto.timingSafeEqual`. |
| 11 | Slop squatting (hallucinated packages) | Verified | Every dependency was checked on the npm registry against its expected publisher: `groq-sdk` (Groq), `@anthropic-ai/sdk` (Anthropic), `mcp-handler` (Vercel), `@modelcontextprotocol/server` (MCP maintainers), `zod` (colinhacks), `react-markdown`/`remark-gfm` (remarkjs), `tsx` (privatenumber), `next`/`react` (Vercel/Meta). The lockfile is committed and CI installs with `npm ci`. |
| 12 | Dependency CVEs | Clean | `npm audit` reports 0 vulnerabilities at the time of writing; CI fails on high or critical findings. |
| 13 | Subresource integrity | Not applicable | No scripts or styles are loaded from third-party origins. Fonts are self-hosted by `next/font`; all assets are same-origin and covered by the CSP. |
| 14 | CSP headers | Implemented | `proxy.ts` sets a per-request nonce policy on every page: `script-src 'self' 'nonce-…' 'strict-dynamic'`, `object-src 'none'`, `base-uri 'self'`, `form-action 'self'`, `frame-ancestors 'none'`, `connect-src 'self'`. API responses carry `default-src 'none'`. Inline styles are allowed (React and `next/font` emit them); this is the one documented relaxation. |
| 15 | Clickjacking | Implemented | `X-Frame-Options: DENY` on every response and `frame-ancestors 'none'` in the CSP. |
| 16 | Public buckets | Not applicable | No object storage. Nothing is uploaded or persisted. |
| 17 | Debug mode | Clean | Production builds only; `verboseLogs` is off on the MCP handler; `poweredByHeader` is disabled; React dev overlays do not ship. |
| 18 | Token expiry | Partially applicable | The app issues no sessions or tokens. The optional MCP bearer token is a static shared secret; rotate it by changing the environment variable. `GITHUB_TOKEN` should be a fine-grained token with an expiry and read-only scopes. |
| 19 | Insecure deserialisation | Clean | Inputs are JSON parsed by the platform and validated with zod. No `eval`, no dynamic `Function`, no pickle-style deserialisation; model tool inputs are schema-validated before use. |
| 20 | Stack traces | Implemented | Clients receive messages only from a safe allow-list of error types (`GitHubError`, `ConfigurationError`, `ReviewInputError`, `InputTooLargeError`). Provider and unexpected errors are logged server-side with their stack and replaced by a generic message (`lib/security/request.ts`). |

Other headers set on every response: `X-Content-Type-Options: nosniff`, `Referrer-Policy: strict-origin-when-cross-origin`, `Permissions-Policy` (camera, microphone, geolocation, topics off), `Strict-Transport-Security` (2 years, preload), `Cross-Origin-Opener-Policy: same-origin`.

## Residual risks

- **Cost abuse.** In-memory rate limits are per serverless instance. For a fully public deployment, add a platform-level rule (Vercel WAF) or require the MCP bearer token, and set a spend limit on the provider account. On Groq's free tier the provider's own per-day request cap bounds the damage.
- **Model judgement.** Reviews can be wrong in both directions. Findings carry confidence and a verification note, dismissed findings remain visible, and the eval harness measures recall; none of that makes the output authoritative.

## Reporting

Open a GitHub issue for non-sensitive reports. For anything sensitive, use the contact details on the author's profile.
