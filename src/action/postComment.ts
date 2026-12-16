#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { commentMarker, renderComment, renderNoResultComment } from "./comment.js";
import { createRestCommentApi, upsertComment, type CommentApi } from "./github.js";
import { toPublicSummary } from "./summary.js";

export interface PullRequestContext {
  number: number;
  /** True when the head branch lives in a different repository than the base. */
  isFork: boolean;
}

/** Reads the PR from a `pull_request*` event payload; undefined for any other event. */
export function pullRequestFromEvent(event: unknown): PullRequestContext | undefined {
  if (typeof event !== "object" || event === null) return undefined;
  const pr = (event as { pull_request?: unknown }).pull_request;
  if (typeof pr !== "object" || pr === null) return undefined;
  const { number, head, base } = pr as {
    number?: unknown;
    head?: { repo?: { full_name?: unknown } | null };
    base?: { repo?: { full_name?: unknown } | null };
  };
  if (typeof number !== "number" || !Number.isInteger(number)) return undefined;
  const headRepo = head?.repo?.full_name;
  const baseRepo = base?.repo?.full_name;
  // A deleted fork has a null head repo: treat it as a fork (read-only token).
  const isFork = typeof headRepo !== "string" || headRepo !== baseRepo;
  return { number, isFork };
}

export interface PostCommentInputs {
  resultPath: string;
  exitCode: number;
  commentKey?: string;
  /** Login of the bot account that owns the comment; defaults to github-actions[bot]. */
  commentAuthor?: string;
  runUrl?: string;
  pupilVersion?: string;
  pullRequest: PullRequestContext | undefined;
  /** Builds the API client; injected so tests stay off the network. */
  api: () => CommentApi;
  notice: (message: string) => void;
}

/** Orchestrates render + upsert. Never throws for comment-side problems. */
export async function postComment(inputs: PostCommentInputs): Promise<void> {
  const { pullRequest } = inputs;
  if (!pullRequest) {
    inputs.notice("Not a pull request event; skipping the PR comment.");
    return;
  }
  if (pullRequest.isFork) {
    inputs.notice(
      "Pull request comes from a fork, where the token is read-only; skipping the PR comment. The check result is unaffected.",
    );
    return;
  }

  const marker = commentMarker(inputs.commentKey);
  const options = {
    marker,
    exitCode: inputs.exitCode,
    ...(inputs.runUrl && { runUrl: inputs.runUrl }),
    ...(inputs.pupilVersion && { pupilVersion: inputs.pupilVersion }),
  };

  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(inputs.resultPath, "utf-8"));
  } catch {
    parsed = undefined;
  }
  const summary = toPublicSummary(parsed);
  const body = summary ? renderComment(summary, options) : renderNoResultComment(options);

  const result = await upsertComment(inputs.api(), marker, body, inputs.commentAuthor || undefined);
  if (result.action === "skipped") {
    inputs.notice(`Skipped the PR comment: ${result.reason}.`);
  } else {
    inputs.notice(`PR comment ${result.action}.`);
  }
}

async function main(): Promise<void> {
  const env = process.env;
  const notice = (message: string): void => console.log(`::notice title=Pupil::${message}`);
  const eventPath = env.GITHUB_EVENT_PATH;
  let event: unknown;
  try {
    event = eventPath ? JSON.parse(await readFile(eventPath, "utf-8")) : undefined;
  } catch {
    event = undefined;
  }
  const pullRequest = pullRequestFromEvent(event);
  const exitCode = Number.parseInt(env.PUPIL_EXIT_CODE ?? "", 10);
  const runUrl =
    env.GITHUB_SERVER_URL && env.GITHUB_REPOSITORY && env.GITHUB_RUN_ID
      ? `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}`
      : undefined;

  await postComment({
    resultPath: env.PUPIL_RESULT_PATH ?? "pupil-result.json",
    exitCode: Number.isNaN(exitCode) ? 1 : exitCode,
    commentKey: env.PUPIL_COMMENT_KEY,
    commentAuthor: env.PUPIL_COMMENT_AUTHOR,
    runUrl,
    pupilVersion: env.PUPIL_VERSION,
    pullRequest,
    notice,
    api: () =>
      createRestCommentApi({
        apiUrl: env.GITHUB_API_URL ?? "https://api.github.com",
        repository: env.GITHUB_REPOSITORY ?? "",
        issueNumber: pullRequest?.number ?? 0,
        token: env.GITHUB_TOKEN ?? "",
      }),
  });
}

// Run only when executed directly, not when imported by tests.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error: unknown) => {
    // The comment must never fail the check; the gate is pupil's own exit code.
    console.log(
      `::warning title=Pupil::PR comment step failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  });
}
