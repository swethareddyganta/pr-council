/**
 * Unified-diff utilities.
 *
 * Specialists cite findings by file and line. Raw patches only carry hunk headers,
 * so every line is annotated with its line number in the *new* file (or the old
 * file for deletions). That is the number a human sees in the PR's "Files changed"
 * view, and it is what the lead reviewer passes to `read_file` to verify a claim.
 */

export type DiffFile = {
  path: string;
  previousPath?: string;
  status: string;
  additions: number;
  deletions: number;
  /** Annotated patch (line-numbered); undefined for binary/too-large files. */
  annotated?: string;
  skippedReason?: string;
};

export type DiffBundle = {
  files: DiffFile[];
  /** Files that were excluded from review, with the reason. */
  skipped: { path: string; reason: string }[];
  totalChars: number;
  truncated: boolean;
};

const GENERATED_PATTERNS: { test: RegExp; reason: string }[] = [
  { test: /(^|\/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?|Cargo\.lock|poetry\.lock|Gemfile\.lock|composer\.lock|go\.sum)$/, reason: "lockfile" },
  { test: /\.(min\.js|min\.css|map)$/, reason: "minified or source map" },
  { test: /(^|\/)(dist|build|out|vendor|node_modules|__snapshots__)\//, reason: "build output or vendored code" },
  { test: /\.(png|jpe?g|gif|webp|ico|svg|pdf|woff2?|ttf|eot|zip|gz|mp4|mp3)$/i, reason: "binary asset" },
  { test: /\.snap$/, reason: "snapshot file" },
];

export const PER_FILE_CHAR_LIMIT = 24_000;
export const TOTAL_CHAR_LIMIT = 160_000;

export function classifySkip(path: string): string | null {
  for (const { test, reason } of GENERATED_PATTERNS) {
    if (test.test(path)) return reason;
  }
  return null;
}

/**
 * Annotates a single file's patch with line numbers.
 * Added/context lines carry the new-file number; deleted lines carry the old number
 * flagged with "old".
 */
export function annotatePatch(patch: string): string {
  const out: string[] = [];
  let oldLine = 0;
  let newLine = 0;
  for (const raw of patch.split("\n")) {
    const header = raw.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/);
    if (header) {
      oldLine = Number(header[1]);
      newLine = Number(header[2]);
      out.push(`@@ ${raw.replace(/^@@ .*? @@/, "").trim()}`.trim() === "@@" ? "@@" : `@@${header[3]}`);
      continue;
    }
    if (raw.startsWith("\\ No newline")) continue;
    const marker = raw[0];
    const text = raw.slice(1);
    if (marker === "+") {
      out.push(`${String(newLine).padStart(5)} + ${text}`);
      newLine++;
    } else if (marker === "-") {
      out.push(`(old ${String(oldLine).padStart(4)}) - ${text}`);
      oldLine++;
    } else {
      out.push(`${String(newLine).padStart(5)}   ${text}`);
      newLine++;
      oldLine++;
    }
  }
  return out.join("\n");
}

export type RawFileInput = {
  path: string;
  previousPath?: string;
  status: string;
  additions: number;
  deletions: number;
  patch?: string;
};

/** Builds the review bundle: filters generated files, annotates, and enforces size caps. */
export function buildDiffBundle(inputs: RawFileInput[], limits: { totalCharLimit?: number; perFileCharLimit?: number } = {}): DiffBundle {
  const totalLimit = limits.totalCharLimit ?? TOTAL_CHAR_LIMIT;
  const perFileLimit = Math.min(limits.perFileCharLimit ?? PER_FILE_CHAR_LIMIT, totalLimit);
  const files: DiffFile[] = [];
  const skipped: { path: string; reason: string }[] = [];
  let totalChars = 0;
  let truncated = false;

  for (const f of inputs) {
    const reason = classifySkip(f.path);
    if (reason) {
      skipped.push({ path: f.path, reason });
      continue;
    }
    if (!f.patch) {
      skipped.push({ path: f.path, reason: "no text patch (binary or too large for GitHub to render)" });
      continue;
    }
    if (totalChars >= totalLimit) {
      truncated = true;
      skipped.push({ path: f.path, reason: "review size limit reached" });
      continue;
    }
    let annotated = annotatePatch(f.patch);
    const room = Math.min(perFileLimit, totalLimit - totalChars);
    if (annotated.length > room) {
      truncated = truncated || annotated.length > perFileLimit;
      annotated = annotated.slice(0, room) + `\n... [patch truncated: ${annotated.length - room} more characters; use read_file for the rest]`;
    }
    totalChars += annotated.length;
    files.push({
      path: f.path,
      previousPath: f.previousPath,
      status: f.status,
      additions: f.additions,
      deletions: f.deletions,
      annotated,
    });
  }

  return { files, skipped, totalChars, truncated };
}

/** Parses a raw multi-file unified diff (git format) into RawFileInput records. */
export function parseUnifiedDiff(diff: string): RawFileInput[] {
  const files: RawFileInput[] = [];
  const lines = diff.replace(/\r\n/g, "\n").split("\n");
  let current: (RawFileInput & { body: string[] }) | null = null;

  const flush = () => {
    if (!current) return;
    const patch = current.body.join("\n").trim();
    files.push({
      path: current.path,
      previousPath: current.previousPath,
      status: current.status,
      additions: current.additions,
      deletions: current.deletions,
      patch: patch.length > 0 ? patch : undefined,
    });
    current = null;
  };

  for (const line of lines) {
    const gitHeader = line.match(/^diff --git a\/(.+?) b\/(.+)$/);
    if (gitHeader) {
      flush();
      current = {
        path: gitHeader[2],
        previousPath: gitHeader[1] !== gitHeader[2] ? gitHeader[1] : undefined,
        status: gitHeader[1] !== gitHeader[2] ? "renamed" : "modified",
        additions: 0,
        deletions: 0,
        body: [],
      };
      continue;
    }
    if (!current) {
      // Diffs without "diff --git" headers: start a file at "+++ b/path".
      const plus = line.match(/^\+\+\+ (?:b\/)?(.+)$/);
      if (plus && plus[1] !== "/dev/null") {
        current = { path: plus[1], status: "modified", additions: 0, deletions: 0, body: [] };
      }
      continue;
    }
    if (line.startsWith("new file mode")) current.status = "added";
    else if (line.startsWith("deleted file mode")) current.status = "removed";
    else if (line.startsWith("Binary files")) current.body = [];
    else if (/^(index |--- |\+\+\+ |similarity index|rename from|rename to|old mode|new mode)/.test(line)) continue;
    else if (line.startsWith("@@") || current.body.length > 0) {
      current.body.push(line);
      if (line.startsWith("+")) current.additions++;
      else if (line.startsWith("-")) current.deletions++;
    }
  }
  flush();
  return files;
}

/** Deterministic Fisher–Yates shuffle (mulberry32) so each specialist sees files in a different order. */
export function seededShuffle<T>(items: T[], seed: number): T[] {
  const arr = items.slice();
  let a = seed >>> 0;
  const rand = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

export function renderBundle(bundle: DiffBundle, order?: DiffFile[]): string {
  const files = order ?? bundle.files;
  const parts = files.map((f) => {
    const rename = f.previousPath ? ` (renamed from ${f.previousPath})` : "";
    return `=== ${f.path}${rename} [${f.status}, +${f.additions} -${f.deletions}] ===\n${f.annotated ?? "(no patch)"}`;
  });
  if (bundle.skipped.length > 0) {
    parts.push(
      `=== Not included in this review ===\n` +
        bundle.skipped.map((s) => `- ${s.path}: ${s.reason}`).join("\n"),
    );
  }
  return parts.join("\n\n");
}
