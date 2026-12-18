/**
 * Minimal GitHub REST client for reading public (or token-accessible) pull requests.
 * Uses the global fetch; no SDK dependency.
 */

export type PullRequestRef = { owner: string; repo: string; number: number };

export type PullRequestFile = {
  filename: string;
  status: "added" | "removed" | "modified" | "renamed" | "copied" | "changed" | "unchanged";
  additions: number;
  deletions: number;
  changes: number;
  patch?: string;
  previous_filename?: string;
};

export type PullRequest = {
  ref: PullRequestRef;
  title: string;
  body: string;
  author: string;
  htmlUrl: string;
  state: string;
  draft: boolean;
  baseRef: string;
  headRef: string;
  baseSha: string;
  headSha: string;
  additions: number;
  deletions: number;
  changedFiles: number;
  files: PullRequestFile[];
};

export class GitHubError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "GitHubError";
  }
}

const PR_URL =
  /github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pull\/(\d+)/i;
const PR_SHORT = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)(?:#|\/pull\/)(\d+)$/;

/** Accepts `https://github.com/o/r/pull/12`, `o/r#12`, or `o/r/pull/12`. */
export function parsePullRequestRef(input: string): PullRequestRef | null {
  const trimmed = input.trim();
  const match = trimmed.match(PR_URL) ?? trimmed.match(PR_SHORT);
  if (!match) return null;
  const [, owner, repo, num] = match;
  return { owner, repo: repo.replace(/\.git$/, ""), number: Number(num) };
}

export function pullRequestUrl(ref: PullRequestRef): string {
  return `https://github.com/${ref.owner}/${ref.repo}/pull/${ref.number}`;
}

export class GitHubClient {
  private readonly headers: Record<string, string>;
  private readonly contentCache = new Map<string, string[]>();

  constructor(token: string | undefined = process.env.GITHUB_TOKEN) {
    this.headers = {
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "pr-council",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    };
  }

  private async get<T>(path: string, signal?: AbortSignal): Promise<T> {
    const res = await fetch(`https://api.github.com${path}`, {
      headers: this.headers,
      signal,
    });
    if (!res.ok) {
      const remaining = res.headers.get("x-ratelimit-remaining");
      if (res.status === 403 && remaining === "0") {
        throw new GitHubError(
          "GitHub API rate limit reached. Set GITHUB_TOKEN to raise the limit from 60 to 5,000 requests per hour.",
          429,
        );
      }
      if (res.status === 404) {
        throw new GitHubError(
          "Pull request not found. Check the URL, and note that private repositories need a GITHUB_TOKEN with read access.",
          404,
        );
      }
      throw new GitHubError(`GitHub API error ${res.status} for ${path}`, res.status);
    }
    return (await res.json()) as T;
  }

  async getPullRequest(ref: PullRequestRef, signal?: AbortSignal): Promise<PullRequest> {
    const base = `/repos/${ref.owner}/${ref.repo}/pulls/${ref.number}`;
    type RawPr = {
      title: string;
      body: string | null;
      user: { login: string } | null;
      html_url: string;
      state: string;
      draft: boolean;
      base: { ref: string; sha: string };
      head: { ref: string; sha: string };
      additions: number;
      deletions: number;
      changed_files: number;
    };
    const pr = await this.get<RawPr>(base, signal);

    const files: PullRequestFile[] = [];
    for (let page = 1; page <= 3; page++) {
      const batch = await this.get<PullRequestFile[]>(
        `${base}/files?per_page=100&page=${page}`,
        signal,
      );
      files.push(...batch);
      if (batch.length < 100) break;
    }

    return {
      ref,
      title: pr.title,
      body: pr.body ?? "",
      author: pr.user?.login ?? "unknown",
      htmlUrl: pr.html_url,
      state: pr.state,
      draft: pr.draft,
      baseRef: pr.base.ref,
      headRef: pr.head.ref,
      baseSha: pr.base.sha,
      headSha: pr.head.sha,
      additions: pr.additions,
      deletions: pr.deletions,
      changedFiles: pr.changed_files,
      files,
    };
  }

  /** Returns the file's lines at the given commit, cached per run. */
  async getFileLines(
    ref: PullRequestRef,
    path: string,
    sha: string,
    signal?: AbortSignal,
  ): Promise<string[]> {
    const key = `${sha}:${path}`;
    const cached = this.contentCache.get(key);
    if (cached) return cached;

    type RawContent = { type: string; encoding?: string; content?: string; size: number };
    const data = await this.get<RawContent>(
      `/repos/${ref.owner}/${ref.repo}/contents/${encodePath(path)}?ref=${sha}`,
      signal,
    );
    if (data.type !== "file") {
      throw new GitHubError(`${path} is a ${data.type}, not a file`, 400);
    }
    if (data.encoding !== "base64" || data.content === undefined) {
      throw new GitHubError(`${path} is too large to read through the contents API`, 413);
    }
    const text = Buffer.from(data.content, "base64").toString("utf8");
    const lines = text.split(/\r?\n/);
    this.contentCache.set(key, lines);
    return lines;
  }

  async listDirectory(
    ref: PullRequestRef,
    path: string,
    sha: string,
    signal?: AbortSignal,
  ): Promise<{ name: string; type: string; size: number }[]> {
    type Entry = { name: string; type: string; size: number };
    const data = await this.get<Entry | Entry[]>(
      `/repos/${ref.owner}/${ref.repo}/contents/${encodePath(path)}?ref=${sha}`,
      signal,
    );
    if (!Array.isArray(data)) {
      throw new GitHubError(`${path} is a file, not a directory`, 400);
    }
    return data.map(({ name, type, size }) => ({ name, type, size }));
  }
}

function encodePath(path: string): string {
  return path
    .split("/")
    .filter(Boolean)
    .map(encodeURIComponent)
    .join("/");
}
