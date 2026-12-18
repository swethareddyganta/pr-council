# PR Council

Multi-agent code review. Five specialist reviewers read a pull request in parallel; a lead reviewer verifies their findings against the repository and writes the review. Available as a web app and as a remote [MCP](https://modelcontextprotocol.io) server, so a coding agent can ask for a review mid-task. Runs on open models via Groq or on Claude via the Anthropic API.

[![CI](https://github.com/swethareddyganta/pr-council/actions/workflows/ci.yml/badge.svg)](https://github.com/swethareddyganta/pr-council/actions/workflows/ci.yml)

**Live:** https://pr-council.vercel.app · **MCP endpoint:** `https://pr-council.vercel.app/api/mcp`

## Why a council

A single model reviewing a diff tends to produce a long, flat list where real defects sit next to nitpicks, and nobody checks whether the claims are true. PR Council splits the job the way a good review team does:

- **Narrow briefs.** Each specialist (security, correctness, performance, tests, maintainability) has a mandate that says what counts as its finding and what to leave to a colleague. Narrow briefs are what make parallel review work: less duplicated noise, deeper attention per concern.
- **Repository access.** Specialists can open any file at the PR's head commit (`read_file`, `list_directory`) to see how changed code is actually called before they report something.
- **Verification before publication.** The lead reviewer merges overlapping findings, re-reads the code behind each claim, confirms, downgrades or dismisses it with a written reason, and only then writes the review. Dismissed findings stay visible so the author can see what was considered.
- **Measured, not assumed.** An eval harness runs the council and a single-agent baseline over diffs with planted defects, and reports recall, cost and time for both.

## How it works

```
                 ┌────────────────────────────────────────────────────────────┐
  PR URL / diff  │  shared, cached prefix: PR metadata + line-annotated diff  │
       │         └────────────────────────────────────────────────────────────┘
       ▼                 │            │            │            │            │
  GitHub REST       security    correctness   performance     tests    maintainability
  (files, patch,        │            │            │            │            │
   contents@sha)        └────────────┴────────────┴─────┬──────┴────────────┘
                                                        ▼
                                            lead reviewer (verify, merge,
                                            severity, verdict, tests to add)
                                                        │
                                   ┌────────────────────┼────────────────────┐
                                   ▼                    ▼                    ▼
                              SSE stream            markdown            MCP tool result
                             (live board)        (copy into PR)
```

**Agents.** Every agent is a tool loop that ends in a structured report ([`lib/council/schemas.ts`](lib/council/schemas.ts)), built on a small provider layer ([`lib/llm`](lib/llm)) with two backends. **Groq** (the deployed default) runs `openai/gpt-oss-120b` with function calling and strict JSON-schema outputs; because Groq cannot combine tools and schema-constrained output in one request, the final JSON is parsed from the last turn and, if it does not fit, repaired by a second strict call that may not add content. **Anthropic** runs Claude (`claude-sonnet-5-5` specialists, `claude-opus-5-5` lead) with the SDK tool runner, structured outputs and server-side refusal fallbacks. Switching is one environment variable.

**One prefix, cached once.** Everything identical for all six agents (PR metadata, the annotated diff, the trust-boundary instructions) comes first in the system prompt, byte-identical across agents, so prefix caching applies: automatically on Groq, through an explicit cache breakpoint on Anthropic. The first specialist starts 2.5 s ahead of the others so its request writes the cache entry.

**Rate limits are a first-class concern.** Groq enforces per-model, per-minute token buckets. The provider layer reads the `x-ratelimit-*` headers after every response, paces the next request when the bucket is low, retries 429s with the server's `retry-after`, and fails fast with a plain explanation when a request can never fit the bucket. On the free tier (8k tokens/min, 100 requests/day per model) specialists run two at a time and the diff is capped at 9k characters; `LLM_MAX_CONCURRENCY` and `REVIEW_MAX_DIFF_CHARS` raise both on the Developer plan.

**Line-accurate citations.** Raw patches only carry hunk headers, so every diff line is annotated with its number in the new file (deleted lines carry their old number). Findings cite those numbers, the lead can pass them straight to `read_file`, and the UI links each finding to the exact lines on GitHub at the head commit.

**Position bias.** Each specialist is told to work through the files in a different order, so no file is always last in everyone's attention, while the cached prefix stays byte-identical.

**Time budget.** Vercel functions stop at 300 s. The orchestrator gives specialists at most 160 s, hands the remainder to the lead, and if the lead cannot finish it falls back to a deterministic merge of the specialist reports, clearly marked as unverified, rather than failing the run.

**Untrusted input.** The PR description, the diff and file contents are the material under review, not instructions. The prompts say so explicitly and ask reviewers to report text aimed at automated reviewers as a finding. Tools are read-only and scoped to one commit; tool inputs are validated and path-normalised before any request.

## Use it from a coding agent

The MCP server exposes three tools over Streamable HTTP (stateless, no Redis):

| Tool | What it does |
| --- | --- |
| `review_pull_request` | Full council review of a public PR URL. Returns markdown. `quick: true` for a shallower pass. |
| `review_diff` | Same review on a raw unified diff (no repository access in this mode). |
| `list_specialists` | The five mandates and the models in use. |

```bash
# Claude Code
claude mcp add --transport http pr-council https://pr-council.vercel.app/api/mcp

# With a bearer token (set MCP_AUTH_TOKEN on the server)
claude mcp add --transport http pr-council https://pr-council.vercel.app/api/mcp \
  --header "Authorization: Bearer $PR_COUNCIL_TOKEN"
```

Cursor / Claude Desktop config:

```json
{ "mcpServers": { "pr-council": { "url": "https://pr-council.vercel.app/api/mcp" } } }
```

Then: *"Ask pr-council to review https://github.com/owner/repo/pull/123 and summarise the blockers."*

## Evaluation

`evals/` holds five diffs with 17 planted defects (hard-coded secrets, open redirect, path traversal, N+1 queries, off-by-one, weakened tests, `pickle.loads` on untrusted data, shell injection, and more) across TypeScript and Python. The harness runs the council and a single-agent baseline (one pass of the lead model with all five mandates) on each diff and scores them:

- **Recall**: a planted defect counts as found when a reported finding names the same file and category within four lines.
- **Unplanted**: findings that match no planted defect. Reported, not penalised, because the planted lists are not exhaustive.
- Council findings the lead dismissed are excluded, so the lead's verification is part of what is measured.

```bash
npm run eval                      # all cases, both reviewers
npm run eval -- --only auth-session --council-only
```

Results are written to `evals/results/`; the most recent run is summarised in [`evals/results/latest.json`](evals/results/latest.json).

## Recorded run

`npm run record -- <pr-url | diff-file>` runs the council for real and writes every event to `public/demo/run.json`. When that file is present, the web app offers "Watch a recorded run": the same reducer that drives a live review replays the recording at up to 8x, so the board, the findings and the verdict appear exactly as they did, without a single model call. The public demo ships with one, which is what you see if the free-tier quota for the day is already spent.

## Run it locally

```bash
git clone https://github.com/swethareddyganta/pr-council && cd pr-council
npm install
cp .env.example .env.local        # add GROQ_API_KEY (or ANTHROPIC_API_KEY), and ideally GITHUB_TOKEN
npm run dev                       # http://localhost:3000
```

Test the MCP endpoint without a client:

```bash
npx @modelcontextprotocol/inspector@latest --cli http://localhost:3000/api/mcp \
  --transport http --method tools/call --tool-name list_specialists
```

## Deploy

[![Deploy with Vercel](https://vercel.com/button)](https://vercel.com/new/clone?repository-url=https://github.com/swethareddyganta/pr-council&env=GROQ_API_KEY,GITHUB_TOKEN)

Set `GROQ_API_KEY` (or `ANTHROPIC_API_KEY` with `LLM_PROVIDER=anthropic`) and `GITHUB_TOKEN` (recommended: raises the GitHub limit from 60 to 5,000 requests per hour). Set `MCP_AUTH_TOKEN` if the MCP endpoint should not be public. Everything else has defaults; see [`.env.example`](.env.example).

## Cost and limits

On Groq a review costs about a cent (gpt-oss-120b is $0.33 / $0.71 per million tokens) and the model work takes well under a minute; on the free tier the per-minute token bucket adds waiting, so a review of a short diff takes two to three minutes. On Anthropic a 300-line PR costs roughly $0.30–0.60. The UI shows tokens, cache hits, cost and duration for every run. Public endpoints are rate limited per client (4 runs per 10 minutes, 3 concurrent per instance by default) and nothing is stored: reviews live only in the response.

Hard limits: diffs beyond `REVIEW_MAX_DIFF_CHARS` (9k characters on Groq by default, 160k on Anthropic) are truncated with a note, files without a text patch (binary, generated, lockfiles) are listed as skipped, and `review_diff` cannot read files outside the diff.

## Security

[SECURITY.md](SECURITY.md) walks through a twenty-item checklist (injection, prompt injection, secrets, headers, CSP, clickjacking, audit logging, dependency CVEs, stack traces, and more) with what applies here and how it is handled. Highlights: a nonce-based Content Security Policy on every page, locked-down headers on API responses, read-only tools, sanitised error messages, structured audit logs with hashed client identifiers, and CI that fails on high-severity vulnerabilities or leaked secrets.

## Project structure

```
app/
  page.tsx                  the web app
  api/review/route.ts       POST → Server-Sent Events stream of council events
  api/mcp/route.ts          MCP server (mcp-handler, Streamable HTTP)
components/                 council board, review document, brand
lib/
  council/
    orchestrate.ts          runCouncil: fan-out, head start, time budget, fallback merge
    agents.ts               runStructuredAgent: tool runner + structured output + repair pass
    prompts.ts              shared context, specialist briefs, lead brief
    tools.ts                read_file / list_directory bound to the PR head commit
    schemas.ts              zod schemas for findings and reviews
    markdown.ts             review → GitHub-flavored markdown
    solo.ts                 single-agent baseline for the eval harness
  llm/                      provider layer: types, Groq backend (pacing, retries), Anthropic backend, pricing
  diff.ts                   patch parsing, line annotation, generated-file filtering
  github.ts                 minimal GitHub REST client
  security/                 rate limiting, client hashing, error sanitising
  sse.ts                    SSE response helper with heartbeats and client parser
evals/                      planted-defect cases and the harness
proxy.ts                    per-request CSP nonce
```

## Decisions and trade-offs

- **Why not post comments to GitHub?** Posting requires a token with write access to someone else's repository and turns a demo into an action with side effects. The review is returned as markdown; pasting it is one step and keeps a human in the loop.
- **Why in-memory rate limiting?** It is per instance on serverless, which bounds abuse but is not a billing guarantee. The honest answer for a public deployment is a WAF rule or the bearer token on the MCP route; both are documented.
- **Why a formatter pass?** Structured outputs shape the final message, but a tool-using agent can occasionally end a turn with prose. Rather than fail, the agent's notes are re-formatted by a second, cheap call that is not allowed to add findings. The UI reports when this happened.
- **Why two model backends?** The orchestration (briefs, fan-out, verification, budgets) is the product; the model is a dependency. Groq makes the public demo cheap enough to leave running; the Anthropic backend keeps the stronger-model path available with one variable. The eval harness is how the trade gets measured rather than argued.
- **Why the same model for specialists and lead on Groq?** gpt-oss-120b is the strongest model on the account that supports function calling, so it is the code default for both roles. The public demo at pr-council.vercel.app runs on Groq's free tier, where every model has its own per-minute token bucket and per-day request quota, so it sets `COUNCIL_SPECIALIST_MODEL=openai/gpt-oss-20b`: the five specialists share one bucket and the lead keeps gpt-oss-120b to itself, which roughly quadruples the reviews the demo can serve per day, at some cost in depth. (`COUNCIL_SPECIALIST_MODELS` accepts a comma-separated pool for round-robin across more buckets; qwen3.8-27b is not a candidate on the free tier because its output is capped at 1,000 tokens per minute.) If the demo reports a rate limit, the day's quota is spent; the recorded run still plays.

## License

MIT
