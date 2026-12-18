import type { AuthInfo } from "@modelcontextprotocol/server";
import { createMcpHandler, withMcpAuth } from "mcp-handler";
import { z } from "zod";
import { audit, newRunId } from "@/lib/audit";
import { LEAD_MODEL, SPECIALIST_MODEL } from "@/lib/council/models";
import { runCouncil, type CouncilInput } from "@/lib/council/orchestrate";
import { SPECIALISTS } from "@/lib/council/prompts";
import { acquireRunSlot } from "@/lib/security/rate-limit";
import { publicErrorMessage, tokenMatches } from "@/lib/security/request";

/**
 * PR Council as a remote MCP server (Streamable HTTP, stateless).
 *
 * Claude Code:  claude mcp add --transport http pr-council https://<host>/api/mcp
 * With a token: claude mcp add --transport http pr-council https://<host>/api/mcp --header "Authorization: Bearer <MCP_AUTH_TOKEN>"
 *
 * Set MCP_AUTH_TOKEN to require a bearer token; leave it unset for a public demo
 * (rate limits still apply).
 */
export const maxDuration = 300;

type ToolExtra = { authInfo?: AuthInfo; requestInfo?: { headers?: Record<string, string | string[] | undefined> } };

function clientKey(extra: ToolExtra | undefined): string {
  if (extra?.authInfo?.clientId) return `mcp:${extra.authInfo.clientId}`;
  const headers = extra?.requestInfo?.headers ?? {};
  const ip = headers["x-real-ip"] ?? headers["x-forwarded-for"];
  const first = Array.isArray(ip) ? ip[0] : ip;
  return `mcp:${(first ?? "unknown").split(",")[0].trim()}`;
}

async function review(input: CouncilInput, quick: boolean, extra: ToolExtra | undefined) {
  const client = clientKey(extra);
  const slot = acquireRunSlot(client);
  if (!slot.ok) {
    audit("mcp.rate_limited", { client, reason: slot.reason });
    return { isError: true, content: [{ type: "text" as const, text: slot.reason }] };
  }
  const runId = newRunId();
  const started = Date.now();
  audit("mcp.review.started", { runId, client, kind: input.kind, quick });
  try {
    const result = await runCouncil(input, { quick, budgetMs: 280_000 });
    audit("mcp.review.completed", {
      runId,
      client,
      source: result.target.source,
      verdict: result.review.verdict,
      findings: result.review.findings.length,
      degraded: result.degraded,
      durationMs: result.durationMs,
      costUsd: Number(result.costUsd.toFixed(4)),
    });
    return { content: [{ type: "text" as const, text: result.markdown }] };
  } catch (err) {
    const message = publicErrorMessage(err, `mcp review ${runId}`);
    audit("mcp.review.failed", { runId, client, durationMs: Date.now() - started, message });
    return { isError: true, content: [{ type: "text" as const, text: `Review failed: ${message}` }] };
  } finally {
    slot.release();
  }
}

const handler = createMcpHandler(
  (server) => {
    server.registerTool(
      "review_pull_request",
      {
        title: "Review a GitHub pull request",
        description:
          "Run a multi-agent code review on a public GitHub pull request. Five specialists (security, correctness, performance, tests, maintainability) review the diff in parallel, then a lead reviewer verifies their findings against the repository and writes a review with a verdict. Returns markdown. Takes 1-4 minutes; pass quick=true for a faster, shallower pass.",
        inputSchema: z.object({
          url: z.string().max(500).describe("Pull request URL, e.g. https://github.com/owner/repo/pull/123"),
          quick: z.boolean().optional().describe("Faster, lower-effort review (default false)."),
        }),
      },
      async ({ url, quick }, extra) => review({ kind: "pr", url }, quick ?? false, extra as ToolExtra),
    );

    server.registerTool(
      "review_diff",
      {
        title: "Review a unified diff",
        description:
          "Run the same multi-agent review on a raw unified diff (the output of `git diff`) when there is no pull request yet. The specialists cannot read files outside the diff in this mode, so include enough context lines. Returns markdown.",
        inputSchema: z.object({
          diff: z.string().max(400_000).describe("Unified diff text (up to 400 KB)."),
          title: z.string().max(300).optional().describe("What the change is meant to do."),
          description: z.string().max(10_000).optional().describe("Any context the reviewers should know."),
          quick: z.boolean().optional(),
        }),
      },
      async ({ diff, title, description, quick }, extra) =>
        review({ kind: "diff", diff, title, description }, quick ?? false, extra as ToolExtra),
    );

    server.registerTool(
      "list_specialists",
      {
        title: "List the council's specialists",
        description: "Describe the five specialist reviewers, their mandates, and the models in use.",
        inputSchema: z.object({}),
      },
      async () => ({
        content: [
          {
            type: "text" as const,
            text: [
              `Lead reviewer: ${LEAD_MODEL}. Specialists: ${SPECIALIST_MODEL}.`,
              ...SPECIALISTS.map((s) => `- ${s.name} (${s.id}): ${s.mandate}`),
            ].join("\n"),
          },
        ],
      }),
    );
  },
  { serverInfo: { name: "pr-council", version: "1.0.0" }, verboseLogs: false },
);

const requiredToken = process.env.MCP_AUTH_TOKEN;

const verifyToken = async (_req: Request, bearerToken?: string): Promise<AuthInfo | undefined> => {
  if (!tokenMatches(bearerToken, requiredToken)) return undefined;
  return { token: bearerToken as string, scopes: ["review"], clientId: "token-holder" };
};

const exported = requiredToken
  ? withMcpAuth(handler, verifyToken, { required: true, requiredScopes: ["review"] })
  : handler;

export { exported as GET, exported as POST, exported as DELETE };
