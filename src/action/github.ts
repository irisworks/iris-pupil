/**
 * Create-or-update logic for the Action's single PR comment, written against a
 * tiny injectable interface so tests never touch the network.
 */

export interface IssueComment {
  id: number;
  body?: string | null;
  user?: { type?: string; login?: string } | null;
}

export interface CommentApi {
  /** One page (1-based, up to 100 items) of the pull request's issue comments. */
  listComments(page: number): Promise<IssueComment[]>;
  createComment(body: string): Promise<void>;
  updateComment(id: number, body: string): Promise<void>;
}

export class GitHubApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "GitHubApiError";
  }
}

export type UpsertResult =
  | { action: "created" }
  | { action: "updated"; commentId: number }
  | { action: "skipped"; reason: string };

/** Login of the account the default `github.token` comments as. */
export const DEFAULT_COMMENT_AUTHOR = "github-actions[bot]";

const PAGE_SIZE = 100;
const MAX_PAGES = 20;

/**
 * Finds the comment this Action owns: first line is the marker, and it was
 * written by a bot account. The author check stops a person pasting the marker
 * into their own comment from redirecting updates onto it.
 */
export async function findMarkedComment(
  api: CommentApi,
  marker: string,
  author = DEFAULT_COMMENT_AUTHOR,
): Promise<IssueComment | undefined> {
  for (let page = 1; page <= MAX_PAGES; page++) {
    const comments = await api.listComments(page);
    const hit = comments.find(
      (comment) =>
        comment.user?.type === "Bot" &&
        comment.user.login === author &&
        (comment.body ?? "").startsWith(marker),
    );
    if (hit) return hit;
    if (comments.length < PAGE_SIZE) return undefined;
  }
  return undefined;
}

/** Statuses meaning "this token cannot write here" (fork PRs, read-only tokens). */
const READ_ONLY_STATUSES = new Set([401, 403, 404]);

/**
 * Updates the marked comment if there is one, otherwise creates it. A token
 * that cannot write (fork PR, missing `pull-requests: write`) or any other
 * API failure yields `skipped` instead of throwing: the comment is a courtesy
 * and must never decide whether the check passes.
 */
export async function upsertComment(
  api: CommentApi,
  marker: string,
  body: string,
  author = DEFAULT_COMMENT_AUTHOR,
): Promise<UpsertResult> {
  try {
    const existing = await findMarkedComment(api, marker, author);
    if (existing) {
      await api.updateComment(existing.id, body);
      return { action: "updated", commentId: existing.id };
    }
    await api.createComment(body);
    return { action: "created" };
  } catch (error) {
    if (error instanceof GitHubApiError && READ_ONLY_STATUSES.has(error.status)) {
      return {
        action: "skipped",
        reason: `the token cannot write pull request comments (HTTP ${error.status}); this is expected for fork PRs or when the job lacks \`pull-requests: write\``,
      };
    }
    const message = error instanceof Error ? error.message : String(error);
    return { action: "skipped", reason: `the GitHub API call failed: ${message}` };
  }
}

export interface RestClientOptions {
  apiUrl: string;
  repository: string; // "owner/name"
  issueNumber: number;
  token: string;
  fetchImpl?: typeof fetch;
}

/** Minimal GitHub REST client over `fetch` for the three calls the Action needs. */
export function createRestCommentApi(options: RestClientOptions): CommentApi {
  const doFetch = options.fetchImpl ?? fetch;
  const base = `${options.apiUrl.replace(/\/+$/, "")}/repos/${options.repository}`;

  async function call(method: string, path: string, body?: unknown): Promise<unknown> {
    const response = await doFetch(`${base}${path}`, {
      method,
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${options.token}`,
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "pupil-action",
        ...(body !== undefined && { "Content-Type": "application/json" }),
      },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
    if (!response.ok) {
      throw new GitHubApiError(response.status, `${method} ${path} -> HTTP ${response.status}`);
    }
    return response.status === 204 ? undefined : response.json();
  }

  return {
    async listComments(page) {
      const data = await call(
        "GET",
        `/issues/${options.issueNumber}/comments?per_page=${PAGE_SIZE}&page=${page}`,
      );
      return Array.isArray(data) ? (data as IssueComment[]) : [];
    },
    async createComment(body) {
      await call("POST", `/issues/${options.issueNumber}/comments`, { body });
    },
    async updateComment(id, body) {
      await call("PATCH", `/issues/comments/${id}`, { body });
    },
  };
}
