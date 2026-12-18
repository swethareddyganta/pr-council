import { z } from "zod";
import type { GitHubClient, PullRequestRef } from "@/lib/github";
import type { AnyFunctionTool, FunctionTool } from "@/lib/llm";

export type ToolActivity = { tool: "read_file" | "list_directory"; detail: string };

const ReadFileInput = z.object({
  path: z.string().describe("Repository-relative path, e.g. src/auth/session.ts"),
  start_line: z.number().int().describe("First line to read (1-based)."),
  end_line: z.number().int().describe("Last line to read (inclusive)."),
});

const ListDirectoryInput = z.object({
  path: z.string().describe("Repository-relative directory path, or empty string for the root."),
});

/**
 * Read-only repository tools bound to the PR's head commit. Tool inputs are model
 * output, so paths are normalised and ranges are capped before anything is fetched.
 */
export function createRepoTools(options: {
  github: GitHubClient;
  ref: PullRequestRef;
  headSha: string;
  onActivity?: (activity: ToolActivity) => void;
  signal?: AbortSignal;
}): AnyFunctionTool[] {
  const { github, ref, headSha, onActivity, signal } = options;

  const readFile: FunctionTool<z.infer<typeof ReadFileInput>> = {
    name: "read_file",
    description:
      "Read a range of lines from a file at the pull request's head commit. Call this whenever a finding depends on code outside the diff: a function's definition, its callers, a type, a config value. Returns numbered lines. Maximum 300 lines per call.",
    inputSchema: ReadFileInput,
    run: async ({ path, start_line, end_line }) => {
      const clean = normalisePath(path);
      if (!clean) return "Error: invalid path";
      const start = Math.max(1, Math.floor(start_line));
      const end = Math.min(Math.max(start, Math.floor(end_line)), start + 299);
      onActivity?.({ tool: "read_file", detail: `${clean}:${start}-${end}` });
      try {
        const lines = await github.getFileLines(ref, clean, headSha, signal);
        if (start > lines.length) return `Error: ${clean} has only ${lines.length} lines`;
        const slice = lines.slice(start - 1, end);
        const width = String(end).length;
        return `${clean} (lines ${start}-${Math.min(end, lines.length)} of ${lines.length})\n` + slice.map((l, i) => `${String(start + i).padStart(width)}: ${l}`).join("\n");
      } catch (err) {
        return `Error: ${err instanceof Error ? err.message : String(err)}`;
      }
    },
  };

  const listDirectory: FunctionTool<z.infer<typeof ListDirectoryInput>> = {
    name: "list_directory",
    description:
      "List the files in a repository directory at the pull request's head commit. Use it to find where a symbol is likely defined before calling read_file. Pass an empty string for the repository root.",
    inputSchema: ListDirectoryInput,
    run: async ({ path }) => {
      const clean = path.trim() === "" ? "" : normalisePath(path);
      if (clean === null) return "Error: invalid path";
      onActivity?.({ tool: "list_directory", detail: clean || "/" });
      try {
        const entries = await github.listDirectory(ref, clean, headSha, signal);
        return entries
          .slice(0, 200)
          .map((e) => `${e.type === "dir" ? "dir " : "file"} ${e.name}${e.type === "file" ? ` (${e.size} bytes)` : ""}`)
          .join("\n");
      } catch (err) {
        return `Error: ${err instanceof Error ? err.message : String(err)}`;
      }
    },
  };

  return [readFile, listDirectory];
}

function normalisePath(path: string): string | null {
  const parts = path.replace(/\\/g, "/").split("/").filter((p) => p.length > 0 && p !== ".");
  if (parts.some((p) => p === "..")) return null;
  const joined = parts.join("/");
  return joined.length > 0 ? joined : null;
}
