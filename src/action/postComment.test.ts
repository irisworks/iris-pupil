import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SECRET_TEXT, sampleRunJson } from "./fixtures.js";
import type { CommentApi } from "./github.js";
import { postComment, pullRequestFromEvent } from "./postComment.js";

describe("pullRequestFromEvent", () => {
  const event = (headRepo: unknown) => ({
    pull_request: {
      number: 5,
      head: { repo: headRepo === null ? null : { full_name: headRepo } },
      base: { repo: { full_name: "o/r" } },
    },
  });

  it("reads same-repo PRs", () => {
    expect(pullRequestFromEvent(event("o/r"))).toEqual({ number: 5, isFork: false });
  });

  it("flags fork PRs, including deleted forks", () => {
    expect(pullRequestFromEvent(event("someone/r"))).toEqual({ number: 5, isFork: true });
    expect(pullRequestFromEvent(event(null))).toEqual({ number: 5, isFork: true });
  });

  it("returns undefined for non-PR events", () => {
    expect(pullRequestFromEvent({ ref: "refs/heads/main" })).toBeUndefined();
    expect(pullRequestFromEvent(undefined)).toBeUndefined();
    expect(pullRequestFromEvent({ pull_request: { number: "5" } })).toBeUndefined();
  });
});

describe("postComment", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "pupil-action-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  function setup() {
    const api: CommentApi = {
      listComments: vi.fn(async () => []),
      createComment: vi.fn(async () => {}),
      updateComment: vi.fn(async () => {}),
    };
    const notices: string[] = [];
    return { api, notices, notice: (m: string) => notices.push(m) };
  }

  it("creates a comment built from the run JSON, without leaking content", async () => {
    const resultPath = join(dir, "result.json");
    await writeFile(resultPath, JSON.stringify(sampleRunJson()));
    const { api, notice, notices } = setup();
    await postComment({
      resultPath,
      exitCode: 1,
      pullRequest: { number: 3, isFork: false },
      api: () => api,
      notice,
    });
    const body = vi.mocked(api.createComment).mock.calls[0]![0];
    expect(body).toContain("<!-- pupil-action:comment -->");
    expect(body).toContain("run-123");
    expect(body).not.toContain(SECRET_TEXT);
    expect(notices).toEqual(["PR comment created."]);
  });

  it("posts a no-result comment when the run JSON is missing or invalid", async () => {
    const { api, notice } = setup();
    await postComment({
      resultPath: join(dir, "absent.json"),
      exitCode: 2,
      pullRequest: { number: 3, isFork: false },
      api: () => api,
      notice,
    });
    expect(vi.mocked(api.createComment).mock.calls[0]![0]).toContain("no result");
  });

  it("skips with a notice on fork PRs without calling the API", async () => {
    const { api, notice, notices } = setup();
    const build = vi.fn(() => api);
    await postComment({
      resultPath: join(dir, "x.json"),
      exitCode: 0,
      pullRequest: { number: 3, isFork: true },
      api: build,
      notice,
    });
    expect(build).not.toHaveBeenCalled();
    expect(notices[0]).toContain("fork");
  });

  it("skips with a notice outside pull requests", async () => {
    const { api, notice, notices } = setup();
    await postComment({
      resultPath: join(dir, "x.json"),
      exitCode: 0,
      pullRequest: undefined,
      api: () => api,
      notice,
    });
    expect(api.createComment).not.toHaveBeenCalled();
    expect(notices[0]).toContain("Not a pull request");
  });

  it("uses the comment key in the marker", async () => {
    const { api, notice } = setup();
    await postComment({
      resultPath: join(dir, "x.json"),
      exitCode: 0,
      commentKey: "api",
      pullRequest: { number: 3, isFork: false },
      api: () => api,
      notice,
    });
    expect(vi.mocked(api.createComment).mock.calls[0]![0]).toContain(
      "<!-- pupil-action:comment:api -->",
    );
  });

  it("reports a read-only token as a notice, not a failure", async () => {
    const { api, notice, notices } = setup();
    const { GitHubApiError } = await import("./github.js");
    vi.mocked(api.createComment).mockRejectedValue(new GitHubApiError(403, "no"));
    await expect(
      postComment({
        resultPath: join(dir, "x.json"),
        exitCode: 0,
        pullRequest: { number: 3, isFork: false },
        api: () => api,
        notice,
      }),
    ).resolves.toBeUndefined();
    expect(notices[0]).toContain("Skipped the PR comment");
    expect(notices[0]).toContain("pull-requests: write");
  });
});
