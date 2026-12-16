import { describe, expect, it, vi } from "vitest";
import { commentMarker } from "./comment.js";
import {
  createRestCommentApi,
  findMarkedComment,
  GitHubApiError,
  upsertComment,
  type CommentApi,
  type IssueComment,
} from "./github.js";

const marker = commentMarker();
const bot = { type: "Bot", login: "github-actions[bot]" };

function fakeApi(pages: IssueComment[][], overrides: Partial<CommentApi> = {}) {
  const api = {
    listComments: vi.fn(async (page: number) => pages[page - 1] ?? []),
    createComment: vi.fn(async () => {}),
    updateComment: vi.fn(async () => {}),
    ...overrides,
  };
  return api;
}

describe("findMarkedComment", () => {
  it("matches only bot comments that start with the marker", async () => {
    const api = fakeApi([
      [
        { id: 1, body: `${marker}\nspoof`, user: { type: "User", login: "mallory" } },
        { id: 2, body: `hello ${marker}`, user: bot },
        { id: 3, body: `${marker}\nreal`, user: bot },
      ],
    ]);
    expect((await findMarkedComment(api, marker))?.id).toBe(3);
  });

  it("walks pages until it finds the comment", async () => {
    const filler = Array.from({ length: 100 }, (_, i) => ({ id: i + 10, body: "x", user: bot }));
    const api = fakeApi([filler, [{ id: 500, body: marker, user: bot }]]);
    expect((await findMarkedComment(api, marker))?.id).toBe(500);
    expect(api.listComments).toHaveBeenCalledTimes(2);
  });

  it("ignores marked comments from other bot accounts", async () => {
    const other = { type: "Bot", login: "some-other-app[bot]" };
    const api = fakeApi([[{ id: 1, body: marker, user: other }]]);
    expect(await findMarkedComment(api, marker)).toBeUndefined();
    expect((await findMarkedComment(api, marker, "some-other-app[bot]"))?.id).toBe(1);
  });

  it("does not match a different key's comment", async () => {
    const api = fakeApi([[{ id: 1, body: commentMarker("other"), user: bot }]]);
    expect(await findMarkedComment(api, marker)).toBeUndefined();
  });
});

describe("upsertComment", () => {
  it("creates when no marked comment exists", async () => {
    const api = fakeApi([[{ id: 1, body: "unrelated", user: bot }]]);
    expect(await upsertComment(api, marker, "body")).toEqual({ action: "created" });
    expect(api.createComment).toHaveBeenCalledWith("body");
    expect(api.updateComment).not.toHaveBeenCalled();
  });

  it("updates in place instead of adding a second comment", async () => {
    const api = fakeApi([[{ id: 7, body: `${marker}\nold`, user: bot }]]);
    expect(await upsertComment(api, marker, "new")).toEqual({ action: "updated", commentId: 7 });
    expect(api.updateComment).toHaveBeenCalledWith(7, "new");
    expect(api.createComment).not.toHaveBeenCalled();
  });

  it.each([401, 403, 404])("skips with a notice reason on HTTP %i", async (status) => {
    const api = fakeApi([[]], {
      createComment: async () => {
        throw new GitHubApiError(status, "denied");
      },
    });
    const result = await upsertComment(api, marker, "b");
    expect(result.action).toBe("skipped");
    expect((result as { reason: string }).reason).toContain(`HTTP ${status}`);
  });

  it("skips (does not throw) on other API failures", async () => {
    const api = fakeApi([[]], {
      listComments: async () => {
        throw new Error("boom");
      },
    });
    const result = await upsertComment(api, marker, "b");
    expect(result).toEqual({ action: "skipped", reason: "the GitHub API call failed: boom" });
  });
});

describe("createRestCommentApi", () => {
  function fakeFetch(status: number, json: unknown = []) {
    return vi.fn(
      async () => new Response(status === 204 ? null : JSON.stringify(json), { status }),
    ) as unknown as typeof fetch & ReturnType<typeof vi.fn>;
  }

  it("hits the expected endpoints with the token", async () => {
    const fetchImpl = fakeFetch(200);
    const api = createRestCommentApi({
      apiUrl: "https://api.example.test/",
      repository: "o/r",
      issueNumber: 12,
      token: "TOKEN_VALUE",
      fetchImpl,
    });
    await api.listComments(2);
    await api.createComment("hi");
    await api.updateComment(9, "yo");
    const calls = (fetchImpl as unknown as ReturnType<typeof vi.fn>).mock.calls as [
      string,
      RequestInit,
    ][];
    expect(calls.map(([url, init]) => `${init.method} ${url}`)).toEqual([
      "GET https://api.example.test/repos/o/r/issues/12/comments?per_page=100&page=2",
      "POST https://api.example.test/repos/o/r/issues/12/comments",
      "PATCH https://api.example.test/repos/o/r/issues/comments/9",
    ]);
    expect((calls[1]![1].headers as Record<string, string>).Authorization).toBe(
      "Bearer TOKEN_VALUE",
    );
    expect(calls[1]![1].body).toBe(JSON.stringify({ body: "hi" }));
  });

  it("raises GitHubApiError carrying the status, without echoing the token", async () => {
    const api = createRestCommentApi({
      apiUrl: "https://api.example.test",
      repository: "o/r",
      issueNumber: 1,
      token: "TOKEN_VALUE",
      fetchImpl: fakeFetch(403, { message: "Resource not accessible by integration" }),
    });
    const error = await api.createComment("x").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(GitHubApiError);
    expect((error as GitHubApiError).status).toBe(403);
    expect((error as GitHubApiError).message).not.toContain("TOKEN_VALUE");
  });
});
