import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import schema from "../convex/schema";
import { internal } from "../convex/_generated/api";
import { hmacSha256Hex } from "../convex/lib/crypto";
import { selectWebhook } from "../convex/lib/webhookEvent";
import worker, { type Env } from "../webhook/worker";
import * as github from "../convex/lib/github";

vi.mock("../convex/lib/github", async (original) => {
  const actual = await original<typeof import("../convex/lib/github")>();
  return {
  ...actual,
  findRepoInstallation: vi.fn(async () => ({ id: 1 })),
  createInstallationToken: vi.fn(async () => ({ token: "fixture-installation-token" })),
  collaboratorPermission: vi.fn(async () => "write"),
  createCheckRun: vi.fn(async () => ({ id: 10 })),
  finalizeCheckRun: vi.fn(async () => undefined),
  dispatchWorkflow: vi.fn(async () => undefined),
  addReaction: vi.fn(async () => undefined),
  getPullRequest: vi.fn(async () => ({
    number: 42,
    title: "PR",
    body: "Full PR text",
    state: "open",
    draft: false,
    head: { ref: "branch", sha: "head" },
  })),
  getWorkflowRun: vi.fn(async () => null),
  gh: vi.fn(actual.gh),
}; });

const modules = import.meta.glob("../convex/**/*.ts");
const env: Env = {
  GITHUB_WEBHOOK_SECRET: "fixture-webhook-signing-key",
  CONVEX_WEBHOOK_URL: "https://example.convex.site/webhooks/github",
  ACTION_WORKFLOW: "pullfrog.yml",
};
const human = { login: "alice", type: "User" };
const bot = { login: "ci[bot]", type: "Bot" };
const routinesBot = { login: "mf-routines-bot[bot]", type: "Bot", id: 357510995 };
const monorepo = { name: "monorepo", owner: { login: "ecrofaidem" }, default_branch: "main" };
const repository = {
  name: "repo",
  owner: { login: "owner" },
  default_branch: "main",
  unused: "x".repeat(20_000),
};
function workflow(path = ".github/workflows/pullfrog.yml") {
  return {
    action: "completed",
    repository,
    sender: bot,
    workflow_run: {
      id: 123,
      path,
      name: "Pullfrog",
      display_title: "prfrog: review #42 · abcdef12",
      html_url: "https://github.com/owner/repo/actions/runs/123",
      conclusion: "success",
      run_attempt: 1,
      head_repository: repository,
    },
  };
}
function pullRequest(action = "opened") {
  return {
    action,
    repository,
    sender: human,
    before: "before",
    pull_request: {
      number: 42,
      title: "PR",
      body: "Full PR text",
      draft: false,
      user: human,
      head: { ref: "branch", sha: "head", repo: repository },
      base: { repo: repository },
    },
  };
}
function routinesPr(action = "opened") {
  const payload = pullRequest(action);
  return {
    ...payload,
    repository: monorepo,
    sender: routinesBot,
    pull_request: { ...payload.pull_request, user: routinesBot },
  };
}
function comment(body = "@custom-handle review this") {
  return {
    action: "created",
    repository,
    issue: { number: 42, title: "Issue title", body: "Issue context", pull_request: { url: "unused" } },
    comment: { id: 24, body, user: human },
  };
}
async function request(event: string, payload: unknown, delivery = "fixture-delivery") {
  const body = JSON.stringify(payload);
  return new Request("https://receiver.example/webhooks/github", {
    method: "POST",
    body,
    headers: {
      "content-type": "application/json",
      "x-github-event": event,
      "x-github-delivery": delivery,
      "x-hub-signature-256": `sha256=${await hmacSha256Hex(env.GITHUB_WEBHOOK_SECRET, body)}`,
    },
  });
}
/** a prior review row: what makes the next push a delta from `headSha`. */
async function seedReview(t: ReturnType<typeof convexTest>, headSha: string, pending = false, repo = { owner: "owner", name: "repo" }) {
  const id = await t.mutation(internal.runs.recordDispatch, {
    owner: repo.owner,
    repo: repo.name,
    dispatchId: "seed0001",
    kind: "review",
    trigger: "pull_request_opened",
    prNumber: 42,
    headSha,
    title: "prfrog: review #42 · seed0001",
  });
  if (!pending) await t.run(ctx => ctx.db.patch(id!, { status: "completed", completedAt: Date.now(), reviewNodeId: "prior" }));
}
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubEnv("GITHUB_WEBHOOK_SECRET", env.GITHUB_WEBHOOK_SECRET);
  vi.stubEnv("ACTION_WORKFLOW", env.ACTION_WORKFLOW);
  vi.stubEnv("DEFAULT_REVIEW_AUTHORS", "alice");
  vi.stubGlobal(
    "fetch",
    vi.fn(() => {
      throw new Error("Unexpected external request");
    }),
  );
  vi.resetAllMocks();
});
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("webhook ingestion", () => {
  it("retains merge identity through the webhook selector, including bot-authored merges", () => {
    const event = pullRequest("closed");
    const selected = selectWebhook("pull_request", { ...event, sender: bot,
      pull_request: { ...event.pull_request, user: bot, merged: true, merge_commit_sha: "a".repeat(40), base: { ref: "main", sha: "b".repeat(40) } },
    }, "pullfrog.yml");
    expect(selected?.payload).toMatchObject({ pull_request: { merged: true, merge_commit_sha: "a".repeat(40), base: { ref: "main" } } });
    expect(selectWebhook("pull_request", event, "pullfrog.yml")).toBeNull();
  });

  it("keeps the PR size the Usage page records at dispatch", () => {
    const event = pullRequest("opened");
    const selected = selectWebhook("pull_request", {
      ...event, pull_request: { ...event.pull_request, additions: 9, deletions: 1, changed_files: 2 },
    }, "pullfrog.yml");
    expect(selected?.payload).toMatchObject({ pull_request: { additions: 9, deletions: 1, changed_files: 2 } });
  });

  it.each([
    { enabled: false, merged: true, base: "main", branch: "feature", files: ["app.ts"], count: 0 },
    { enabled: true, merged: false, base: "main", branch: "feature", files: ["app.ts"], count: 0 },
    { enabled: true, merged: true, base: "release", branch: "feature", files: ["app.ts"], count: 0 },
    { enabled: true, merged: true, base: "main", branch: "docs/auto-update-pr-12", files: ["app.ts"], count: 0 },
    { enabled: true, merged: true, base: "main", branch: "feature", files: ["README.md", "docs/guide.md"], count: 0 },
    { enabled: true, merged: true, base: "main", branch: "feature", files: ["app.ts"], count: 1 },
    ...[".claude/settings.json", ".claude/hooks/push-review-guard.sh", ".claude/skills/doc-update/SKILL.md", "AGENTS.md"].map((file) => ({ enabled: true, merged: true, base: "main", branch: "feature", files: [file], count: 1 })),
  ])("gates automatic docs updates: %j", async ({ enabled, merged, base, branch, files, count }) => {
    const t = convexTest(schema, modules);
    const repo = await t.mutation(internal.repos.ensure, { owner: "owner", name: "repo" });
    await t.run((ctx) => ctx.db.patch(repo._id, { docsUpdateEnabled: enabled }));
    await t.mutation(internal.actionVersion.set, { repo: "ecrofaidem/pullfrog@main", version: "0.1.72" });
    vi.mocked(github.gh).mockResolvedValue(files.map((filename) => ({ filename })));
    const original = pullRequest("closed");
    const payload = { ...original, sender: bot, pull_request: { ...original.pull_request, merged,
      merge_commit_sha: "a".repeat(40), base: { ref: base }, head: { ref: branch, sha: "b".repeat(40) } } };
    await t.action(internal.dispatch.handleEvent, { event: "pull_request", delivery: "docs-one", payload });
    // A different delivery for the same merge must not create another run.
    await t.action(internal.dispatch.handleEvent, { event: "pull_request", delivery: "docs-two", payload });
    expect(github.dispatchWorkflow).toHaveBeenCalledTimes(count);
    expect(github.createCheckRun).not.toHaveBeenCalled();
    const runs = await t.run((ctx) => ctx.db.query("runs").collect());
    expect(runs).toHaveLength(count);
    if (count) {
      const envelope = JSON.parse(vi.mocked(github.dispatchWorkflow).mock.calls[0][0].inputs.prompt);
      expect(envelope.type).toBe("docs_update");
      expect(envelope.event).toMatchObject({ trigger: "pull_request_merged", merge_sha: "a".repeat(40), body: null, authorPermission: "none" });
      expect(runs[0].kind).toBe("docs_update");
    }
  });

  it("does not skip a code change hidden beyond the first files page", async () => {
    const t = convexTest(schema, modules);
    const repo = await t.mutation(internal.repos.ensure, { owner: "owner", name: "repo" });
    await t.run((ctx) => ctx.db.patch(repo._id, { docsUpdateEnabled: true }));
    await t.mutation(internal.actionVersion.set, { repo: "ecrofaidem/pullfrog@main", version: "0.1.72" });
    vi.mocked(github.gh).mockResolvedValueOnce(Array.from({ length: 100 }, (_, i) => ({ filename: `docs/${i}.md` })))
      .mockResolvedValueOnce([{ filename: "app.ts" }]);
    const original = pullRequest("closed");
    await t.action(internal.dispatch.handleEvent, { event: "pull_request", delivery: "paged", payload: {
      ...original, pull_request: { ...original.pull_request, merged: true, merge_commit_sha: "a".repeat(40), base: { ref: "main" } },
    } });
    expect(github.gh).toHaveBeenCalledTimes(2);
    expect(github.dispatchWorkflow).toHaveBeenCalledTimes(1);
  });
  it.each([
    ["workflow_run", workflow(".github/workflows/dashboard.yml")],
    ["pull_request", pullRequest("edited")],
    [
      "pull_request",
      { ...pullRequest(), pull_request: { ...pullRequest().pull_request, draft: true } },
    ],
    ["pull_request", { ...pullRequest("synchronize"), sender: bot }],
    ["pull_request", { ...pullRequest("synchronize"), sender: undefined }],
    [
      "pull_request",
      { ...pullRequest(), pull_request: { ...pullRequest().pull_request, user: bot } },
    ],
    ["issue_comment", { ...comment(), action: "edited" }],
    ["issue_comment", comment("Normal discussion")],
    ["issue_comment", comment("mail@custom-handle please fix this")],
    ["issue_comment", comment("@custom-handle   ")],
    ["issue_comment", { ...comment(), comment: { ...comment().comment, user: bot } }],
    ["pull_request_review_comment", comment()],
    ["push", {}],
  ])("ignores %s before any upstream call or database write", async (event, payload) => {
    const t = convexTest(schema, modules);
    const req = await request(event, payload);
    expect((await worker.fetch(req.clone(), env)).status).toBe(200);
    expect(fetch).not.toHaveBeenCalled();
    // The direct Convex endpoint has the same defense during rollout or rollback.
    expect(
      (
        await t.fetch("/webhooks/github", {
          method: "POST",
          headers: req.headers,
          body: await req.text(),
        })
      ).status,
    ).toBe(200);
    expect(await t.run((ctx) => ctx.db.query("webhookDeliveries").collect())).toEqual([]);
    expect(await t.run((ctx) => ctx.db.system.query("_scheduled_functions").collect())).toEqual([]);
  });

  it("keeps signed bytes at the Worker and schedules only a compact event, once", async () => {
    const t = convexTest(schema, modules);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url, init) => t.fetch("/webhooks/github", init)),
    );
    const req = await request("workflow_run", workflow());
    const raw = await req.clone().text();
    expect((await worker.fetch(req.clone(), env)).status).toBe(202);
    expect((await worker.fetch(req.clone(), env)).status).toBe(200);
    expect(fetch).toHaveBeenCalledWith(
      env.CONVEX_WEBHOOK_URL,
      expect.objectContaining({ body: raw, redirect: "manual" }),
    );
    const scheduled = await t.run((ctx) => ctx.db.system.query("_scheduled_functions").collect());
    expect(scheduled).toHaveLength(1);
    expect(JSON.stringify(scheduled[0].args).length).toBeLessThan(1000);
    expect(JSON.stringify(scheduled[0].args)).not.toContain("unused");
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    const runs = await t.run((ctx) => ctx.db.query("runs").collect());
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ githubRunId: 123, status: "completed", conclusion: "success" });
  });

  it("rolls back the delivery claim when scheduling fails", async () => {
    const t = convexTest({ schema, modules, transactionLimits: { functionsScheduled: 0 } });
    await expect(
      t.mutation(internal.webhooks.accept, {
        delivery: "rollback",
        ...selectWebhook("workflow_run", workflow(), "pullfrog.yml")!,
      }),
    ).rejects.toThrow();
    expect(await t.run((ctx) => ctx.db.query("webhookDeliveries").collect())).toEqual([]);
    expect(await t.run((ctx) => ctx.db.system.query("_scheduled_functions").collect())).toEqual([]);
  });

  it("rejects invalid signatures before filtering", async () => {
    const req = await request("workflow_run", workflow("unrelated.yml"));
    req.headers.set("x-hub-signature-256", "sha256=invalid");
    expect((await worker.fetch(req, env)).status).toBe(401);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("does not acknowledge an upstream failure or timeout", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(new Response("Unavailable", { status: 503 }));
    expect((await worker.fetch(await request("workflow_run", workflow()), env)).status).toBe(503);
    vi.mocked(fetch).mockRejectedValueOnce(new Error("timeout"));
    expect((await worker.fetch(await request("workflow_run", workflow()), env)).status).toBe(503);
  });

  it("rejects upstream redirects without forwarding the signed body elsewhere", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      new Response(null, { status: 307, headers: { location: "https://other.example" } }),
    );
    expect((await worker.fetch(await request("workflow_run", workflow()), env)).status).toBe(503);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledWith(
      env.CONVEX_WEBHOOK_URL,
      expect.objectContaining({ redirect: "manual" }),
    );
  });

  it("preserves long review text and custom handles without truncation", () => {
    const body = "@my.custom-handle review\n" + "ä\n".repeat(30_000);
    const selected = selectWebhook("issue_comment", comment(body), "pullfrog.yml");
    expect(selected?.event).toBe("issue_comment");
    if (selected?.event === "issue_comment") expect(selected.payload.comment.body).toBe(body);
    expect(
      selectWebhook("workflow_run", workflow(".github/workflows/other.yml"), "other.yml"),
    ).not.toBeNull();
    expect(
      selectWebhook(
        "pull_request",
        { ...pullRequest("ready_for_review"), sender: bot },
        "pullfrog.yml",
      ),
    ).not.toBeNull();
  });

  it.each(["opened", "synchronize", "ready_for_review"])(
    "dispatches a compact %s review with the original envelope",
    async (action) => {
      const t = convexTest(schema, modules);
      await t.mutation(internal.actionVersion.set, {
        repo: "ecrofaidem/pullfrog@main",
        version: "0.1.67",
      });
      if (action === "synchronize") await seedReview(t, "before");
      const req = await request("pull_request", pullRequest(action));
      expect(
        (
          await t.fetch("/webhooks/github", {
            method: "POST",
            headers: req.headers,
            body: await req.text(),
          })
        ).status,
      ).toBe(202);
      await t.finishAllScheduledFunctions(vi.runAllTimers);
      expect(github.dispatchWorkflow).toHaveBeenCalledTimes(1);
      const args = vi.mocked(github.dispatchWorkflow).mock.calls[0][0];
      const envelope = JSON.parse(args.inputs.prompt);
      expect(envelope.event).toMatchObject({
        title: "PR",
        body: "Full PR text",
        branch: "branch",
        issue_number: 42,
      });
      expect(envelope.serverManagedReviews).toBe(true);
      if (action === "synchronize") expect(envelope.event.before_sha).toBe("before");
    },
  );

  it.each([
    { statusChecks: true, skipCheckFails: false },
    { statusChecks: false, skipCheckFails: false },
    { statusChecks: true, skipCheckFails: true },
  ])(
    "handles a signed base-only merge (status checks: $statusChecks, skipped check fails: $skipCheckFails)",
    async ({ statusChecks, skipCheckFails }) => {
      const t = convexTest(schema, modules);
      const repo = await t.mutation(internal.repos.ensure, {
        owner: "owner",
        name: "repo",
      });
      await t.run((ctx) => ctx.db.patch(repo._id, { statusChecks }));
      if (skipCheckFails) {
        await t.mutation(internal.actionVersion.set, {
          repo: "ecrofaidem/pullfrog@main",
          version: "0.1.67",
        });
        vi.mocked(github.createCheckRun)
          .mockRejectedValueOnce(new Error("GitHub unavailable"))
          .mockResolvedValueOnce({ id: 11 });
      }
      const before = "a".repeat(40),
        base = "b".repeat(40),
        head = "c".repeat(40),
        ancestor = "d".repeat(40);
      const leaf = (path: string) => ({
        path,
        mode: "100644",
        type: "blob",
        sha: "e".repeat(40),
      });
      vi.mocked(fetch).mockImplementation(async (url) => {
        const path = new URL(String(url)).pathname;
        if (path.endsWith(`/git/commits/${head}`))
          return Response.json({
            sha: head,
            parents: [{ sha: before }, { sha: base }],
            tree: { sha: head },
          });
        if (path.includes("/compare/"))
          return Response.json({ merge_base_commit: { sha: ancestor } });
        const ref = path.split("/").at(-1);
        const tree =
          ref === ancestor
            ? []
            : ref === before
              ? [leaf("feature")]
              : ref === base
                ? [leaf("base")]
                : [leaf("feature"), leaf("base")];
        return Response.json({ tree, truncated: false });
      });
      await seedReview(t, before);
      const payload = pullRequest("synchronize");
      payload.before = before;
      payload.pull_request.head.sha = head;
      Object.assign(payload.pull_request.base, { sha: base });
      const req = await request("pull_request", payload);
      expect(
        (
          await t.fetch("/webhooks/github", {
            method: "POST",
            headers: req.headers,
            body: await req.text(),
          })
        ).status,
      ).toBe(202);
      await t.finishAllScheduledFunctions(vi.runAllTimers);
      if (skipCheckFails) {
        expect(github.dispatchWorkflow).toHaveBeenCalledTimes(1);
        expect(github.createCheckRun).toHaveBeenCalledTimes(2);
        expect(github.createCheckRun).toHaveBeenNthCalledWith(
          1,
          expect.objectContaining({ headSha: head, skippedSummary: expect.any(String) }),
        );
        expect(github.createCheckRun).toHaveBeenNthCalledWith(2, {
          token: "fixture-installation-token",
          owner: "owner",
          repo: "repo",
          name: "pullfrog",
          headSha: head,
        });
        const runs = await t.run((ctx) => ctx.db.query("runs").collect());
        expect(runs).toHaveLength(2);
        expect(runs[1].checkRunId).toBe(11);
        return;
      }
      expect(github.dispatchWorkflow).not.toHaveBeenCalled();
      expect(github.addReaction).not.toHaveBeenCalled();
      expect(await t.run((ctx) => ctx.db.query("runs").collect())).toHaveLength(1);
      if (statusChecks) {
        expect(github.createCheckRun).toHaveBeenCalledWith(
          expect.objectContaining({
            headSha: head,
            skippedSummary:
              "Review skipped: this update only merges the PR base branch, with no conflicts or additional changes.",
          }),
        );
      } else {
        expect(github.createCheckRun).not.toHaveBeenCalled();
      }
      expect(github.finalizeCheckRun).not.toHaveBeenCalled();
    },
  );

  it("dispatches review if GitHub cannot verify the merge", async () => {
    const t = convexTest(schema, modules);
    await t.mutation(internal.actionVersion.set, {
      repo: "ecrofaidem/pullfrog@main",
      version: "0.1.67",
    });
    await seedReview(t, "a".repeat(40));
    const payload = pullRequest("synchronize");
    payload.before = "a".repeat(40);
    payload.pull_request.head.sha = "b".repeat(40);
    Object.assign(payload.pull_request.base, { sha: "c".repeat(40) });
    vi.mocked(fetch).mockResolvedValue(
      new Response("Unavailable", { status: 503 }),
    );
    await t.action(internal.dispatch.handleEvent, {
      delivery: "unavailable",
      ...selectWebhook("pull_request", payload, "pullfrog.yml")!,
    });
    expect(github.dispatchWorkflow).toHaveBeenCalledTimes(1);
  });

  async function dispatch(t: ReturnType<typeof convexTest>, event: string, payload: unknown) {
    const id = (await t.mutation(internal.repos.ensure, { owner: "owner", name: "repo" }))._id;
    await t.run((ctx) => ctx.db.patch(id, { handle: "custom-handle" }));
    await t.mutation(internal.actionVersion.set, {
      repo: "ecrofaidem/pullfrog@main",
      version: "0.1.67",
    });
    await t.action(internal.dispatch.handleEvent, {
      delivery: "direct",
      ...selectWebhook(event, payload, "pullfrog.yml")!,
    });
  }
  function envelope() {
    return JSON.parse(vi.mocked(github.dispatchWorkflow).mock.calls[0][0].inputs.prompt);
  }

  describe("routines app reviews", () => {
    async function setup(target = monorepo) {
      const t = convexTest(schema, modules);
      const repo = await t.mutation(internal.repos.ensure, { owner: target.owner.login, name: target.name });
      await t.run((ctx) => ctx.db.patch(repo._id, {
        reviewAuthors: [human.login, routinesBot.login], handle: "custom-handle",
      }));
      await t.mutation(internal.actionVersion.set, { repo: "ecrofaidem/pullfrog@main", version: "0.1.67" });
      return { t, repo };
    }

    async function dispatchPr(t: ReturnType<typeof convexTest>, payload: unknown) {
      const selected = selectWebhook("pull_request", payload, "pullfrog.yml");
      expect(selected).not.toBeNull();
      await t.action(internal.dispatch.handleEvent, { delivery: "direct", ...selected! });
    }

    it.each(["opened", "ready_for_review", "synchronize"].flatMap(action =>
      [routinesBot, human].map(sender => ({ action, sender }))
    ))(
      "dispatches signed $action by $sender.login directly through Convex in all authors mode",
      async ({ action, sender }) => {
        const { t, repo } = await setup();
        await t.run(ctx => ctx.db.patch(repo._id, { reviewAuthorsMode: "all", reviewAuthors: [] }));
        const req = await request("pull_request", { ...routinesPr(action), sender });
        const response = await t.fetch("/webhooks/github", {
          method: "POST",
          headers: req.headers,
          body: await req.text(),
        });
        expect(response.status).toBe(202);
        await t.finishAllScheduledFunctions(vi.runAllTimers);
        expect(github.createCheckRun).toHaveBeenCalledTimes(1);
        expect(github.dispatchWorkflow).toHaveBeenCalledTimes(1);
        expect(envelope()).toMatchObject({
          type: "review", triggerer: sender.login,
          event: { trigger: `pull_request_${action}`, issue_number: 42, authorPermission: "none" },
        });
        expect(github.collaboratorPermission).not.toHaveBeenCalled();
      },
    );

    it.each(["opened", "ready_for_review", "synchronize"])(
      "dispatches one unprivileged review for a signed %s delivery",
      async (action) => {
        const { t } = await setup();
        vi.stubGlobal("fetch", vi.fn(async (_url, init) => t.fetch("/webhooks/github", init)));
        const req = await request("pull_request", routinesPr(action));
        expect((await worker.fetch(req.clone(), env)).status).toBe(202);
        expect((await worker.fetch(req, env)).status).toBe(200);
        // A separate delivery for the same head must not create another check.
        const duplicate = await request("pull_request", routinesPr(action), "another-delivery");
        expect((await worker.fetch(duplicate, env)).status).toBe(202);
        await t.finishAllScheduledFunctions(vi.runAllTimers);
        expect(github.createCheckRun).toHaveBeenCalledTimes(1);
        expect(github.dispatchWorkflow).toHaveBeenCalledTimes(1);
        expect(github.collaboratorPermission).not.toHaveBeenCalled();
        expect(envelope()).toMatchObject({
          type: "review", triggerer: routinesBot.login, serverManagedReviews: true,
          event: { trigger: `pull_request_${action}`, authorPermission: "none" },
        });
      },
    );

    it.each([routinesBot, human])("reviews a push by $login from the last reviewed head", async (sender) => {
      const { t, repo } = await setup();
      await seedReview(t, "reviewed", false, repo);
      await dispatchPr(t, { ...routinesPr("synchronize"), sender });
      expect(github.dispatchWorkflow).toHaveBeenCalledTimes(1);
      expect(envelope()).toMatchObject({
        type: "incremental_review", triggerer: sender.login,
        event: {
          before_sha: "reviewed",
          issue_number: 42,
          authorPermission: "none",
          ...(sender === human ? { threadAuthorPermission: "none" } : {}),
        },
      });
      expect(github.collaboratorPermission).not.toHaveBeenCalled();
    });

    const push = routinesPr("synchronize");
    it.each([
      ["another owner", { ...push, repository: { ...monorepo, owner: { login: "other" } } }],
      ["another repo", { ...push, repository: { ...monorepo, name: "another" } }],
      ["another bot", { ...push, sender: bot }],
      ["another bot marking the PR ready", { ...routinesPr("ready_for_review"), sender: bot }],
      ["a missing sender", { ...push, sender: undefined }],
      ["a missing sender ID", { ...push, sender: { login: routinesBot.login, type: "Bot" } }],
      ["a different sender ID", { ...push, sender: { ...routinesBot, id: 1 } }],
      ["a bot push on a human PR", { ...push, pull_request: pullRequest().pull_request }],
      ["a draft", { ...push, pull_request: { ...push.pull_request, draft: true } }],
      ...[
        bot,
        { ...routinesBot, type: "User" },
        { ...routinesBot, id: 1 },
        { ...routinesBot, id: String(routinesBot.id) },
        { ...routinesBot, login: "other[bot]" },
        { login: routinesBot.login, type: "Bot" },
      ].map(user => [`author ${JSON.stringify(user)}`, { ...push, sender: human, pull_request: { ...push.pull_request, user } }] as const),
    ] as const)("rejects %s at selection and dispatch even in all mode", async (_, payload) => {
      const { t, repo } = await setup(payload.repository);
      await t.run(ctx => ctx.db.patch(repo._id, { reviewAuthorsMode: "all" }));
      expect(selectWebhook("pull_request", payload, "pullfrog.yml")).toBeNull();
      await t.action(internal.dispatch.handleEvent, { event: "pull_request", delivery: "direct", payload });
      expect(github.findRepoInstallation).not.toHaveBeenCalled();
      expect(github.dispatchWorkflow).not.toHaveBeenCalled();
    });

    it.each([
      ["disabled repo", { enabled: false }, ""],
      ["author allowlist", { reviewAuthors: [human.login] }, ""],
      ["disabled push reviews", { reviewOnSynchronize: false }, ""],
      ["ignore tag", {}, "<!-- custom-handle ignore -->"],
    ])("respects the %s", async (_, patch, body) => {
      const { t, repo } = await setup();
      await t.run(ctx => ctx.db.patch(repo._id, patch));
      const payload = routinesPr("synchronize");
      payload.pull_request.body = body;
      await dispatchPr(t, payload);
      expect(github.findRepoInstallation).not.toHaveBeenCalled();
    });

    it.each(["@custom-handle review", "custom-handle review", "@custom-handle fix this"])(
      "rejects the app's comment command %s", async (body) => {
        const { t } = await setup();
        const payload = comment(body);
        const command = { ...payload, repository: monorepo, comment: { ...payload.comment, user: routinesBot } };
        expect(selectWebhook("issue_comment", command, "pullfrog.yml")).toBeNull();
        await t.action(internal.dispatch.handleEvent, { event: "issue_comment", delivery: "direct", payload: command });
        expect(github.findRepoInstallation).not.toHaveBeenCalled();
        expect(github.dispatchWorkflow).not.toHaveBeenCalled();
      },
    );
  });

  it("distinguishes the maintainer requesting work from the author of the issue", async () => {
    const t = convexTest(schema, modules);
    vi.mocked(github.collaboratorPermission).mockResolvedValueOnce("write").mockResolvedValueOnce("read");
    const payload = comment("@custom-handle inspect this problem");
    await dispatch(t, "issue_comment", { ...payload, issue: { number: 42, user: { login: "outsider", type: "User" } } });
    expect(envelope().event).toMatchObject({ authorPermission: "write", threadAuthorPermission: "read" });
  });

  it("uses the PR author's permission even when a maintainer pushes to their branch", async () => {
    const t = convexTest(schema, modules);
    vi.mocked(github.collaboratorPermission).mockResolvedValueOnce("admin").mockResolvedValueOnce("none");
    await dispatch(t, "pull_request", { ...pullRequest("synchronize"), sender: { login: "maintainer", type: "User" } });
    expect(envelope().event).toMatchObject({ authorPermission: "admin", threadAuthorPermission: "none" });
  });

  it("reserves the same head once, without suppressing a later push or an explicit review", async () => {
    const t = convexTest(schema, modules);
    const first = pullRequest();
    const next = pullRequest("synchronize");
    next.pull_request.head.sha = "second";
    await dispatch(t, "pull_request", first);
    await dispatch(t, "pull_request", first);
    await Promise.all([dispatch(t, "pull_request", next), dispatch(t, "pull_request", next)]);
    expect(github.createCheckRun).toHaveBeenCalledTimes(2);
    expect(github.dispatchWorkflow).toHaveBeenCalledTimes(2);
    const envelopes = vi.mocked(github.dispatchWorkflow).mock.calls.map(([args]) => JSON.parse(args.inputs.prompt));
    expect(envelopes.map(e => e.type)).toEqual(["review", "review"]);
    expect(envelopes[1].event.before_sha).toBe("");
    await dispatch(t, "issue_comment", comment("@custom-handle review"));
    expect(github.dispatchWorkflow).toHaveBeenCalledTimes(3);
    await dispatch(t, "pull_request", first);
    const rows = await t.run(ctx => ctx.db.query("runs").collect());
    expect(rows.map(r => [r.headSha, r.checkRunId])).toEqual([["head", 10], ["second", 10], ["head", 10], ["head", 10]]);
  });

  it("allows another delivery if dispatch failed", async () => {
    const t = convexTest(schema, modules);
    vi.mocked(github.dispatchWorkflow).mockRejectedValueOnce(new Error("rejected"));
    await expect(dispatch(t, "pull_request", pullRequest())).rejects.toThrow("rejected");
    await dispatch(t, "pull_request", pullRequest());
    expect(github.dispatchWorkflow).toHaveBeenCalledTimes(2);
    expect(github.finalizeCheckRun).toHaveBeenCalledOnce();
  });

  it.each(["review", "skip", "bare", "invalid"])("uses a verified checkout as the next baseline (%s)", async kind => {
    const t = convexTest(schema, modules);
    const repo = { owner: "owner", repo: "repo" };
    await seedReview(t, "before");
    const trigger = pullRequest("synchronize");
    await dispatch(t, "pull_request", {
      ...trigger, pull_request: { ...trigger.pull_request, additions: 18_590, deletions: 6_905, changed_files: 402 },
    });
    const current = await t.run(ctx => ctx.db.query("runs").order("desc").first());
    const sha = "a".repeat(40);
    await t.mutation(internal.runs.patchFromAction, {
      ...repo, githubRunId: 99, fields: {
        runAttempt: 1, reviewedLines: 14, reviewedCommitSha: kind === "invalid" ? "not a sha" : sha,
        ...(kind === "review" ? { reviewNodeId: "done" } : { reviewSkipped: kind !== "bare" }),
      },
    });
    const event = {
      ...repo, githubRunId: 99, githubRunAttempt: 1, status: "in_progress" as const, dispatchId: current!.dispatchId,
      title: current!.title, htmlUrl: "url", currentAttemptVerified: true,
    };
    await t.mutation(internal.runs.observeWorkflowRun, event);
    const baseline = () => t.query(internal.runs.lastReviewedHead, { ...repo, prNumber: 42 });
    const lines = async () => (await t.run(ctx => ctx.db.query("runUsage")
      .withIndex("by_run", q => q.eq("runId", current!._id)).unique()))?.lines;
    const verified = ["review", "skip"].includes(kind);
    expect(await baseline()).toBe(verified ? sha : "before");
    expect(await lines()).toBe(verified ? 14 : 25_495);
    await t.mutation(internal.runs.observeWorkflowRun, { ...event, githubRunAttempt: 2 });
    expect(await baseline()).toBe("before");
    expect(await lines()).toBe(25_495);
  });

  it("reviews a push in full when the PR has no reviewed head", async () => {
    const t = convexTest(schema, modules);
    await dispatch(t, "pull_request", pullRequest("synchronize"));
    expect(github.dispatchWorkflow).toHaveBeenCalledTimes(1);
    expect(envelope().type).toBe("review");
    expect(envelope().prompt).toBe("Review pull request #42.");
    expect(envelope().event.before_sha).toBe("");
    const runs = await t.run((ctx) => ctx.db.query("runs").collect());
    expect(runs.map((r) => [r.kind, r.headSha])).toEqual([["review", "head"]]);
  });

  it("reviews a push as the delta since the last reviewed head, not the webhook's before", async () => {
    const t = convexTest(schema, modules);
    await seedReview(t, "reviewed");
    await dispatch(t, "pull_request", pullRequest("synchronize"));
    expect(envelope().type).toBe("incremental_review");
    expect(envelope().prompt).toContain("since the previous review");
    expect(envelope().event.before_sha).toBe("reviewed");
    const runs = await t.run((ctx) => ctx.db.query("runs").collect());
    expect(runs.at(-1)?.kind).toBe("incremental_review");
  });

  it.each(["opened", "ready_for_review", "synchronize"])(
    "skips automatic %s reviews while the description carries the ignore tag",
    async (action) => {
      const t = convexTest(schema, modules);
      await seedReview(t, "before");
      const payload = pullRequest(action);
      payload.pull_request.body = "WIP\n\n<!-- custom-handle ignore -->";
      await dispatch(t, "pull_request", payload);
      expect(github.dispatchWorkflow).not.toHaveBeenCalled();
    },
  );

  it("still reviews an ignored PR when asked by comment, with or without the @", async () => {
    for (const body of ["@custom-handle review", "custom-handle review"]) {
      vi.resetAllMocks();
      const t = convexTest(schema, modules);
      vi.mocked(github.getPullRequest).mockResolvedValue({
        number: 42,
        title: "PR",
        body: "<!-- custom-handle ignore -->",
        state: "open",
        draft: false,
        head: { ref: "branch", sha: "head" },
      } as never);
      await dispatch(t, "issue_comment", comment(body));
      expect(github.dispatchWorkflow).toHaveBeenCalledTimes(1);
      expect(envelope().prompt).toContain("Review pull request #42");
    }
  });

  it("does not take a bare `<handle> review` on a plain issue as a task", async () => {
    const t = convexTest(schema, modules);
    const payload = comment("custom-handle review this");
    payload.issue = { number: 42, title: "Issue title", body: "Issue context" } as never;
    await dispatch(t, "issue_comment", payload);
    expect(github.dispatchWorkflow).not.toHaveBeenCalled();
  });

  it("keeps exact handle and collaborator checks in the backend", async () => {
    const t = convexTest(schema, modules);
    const id = (await t.mutation(internal.repos.ensure, { owner: "owner", name: "repo" }))._id;
    await t.run((ctx) => ctx.db.patch(id, { handle: "custom-handle" }));
    await t.mutation(internal.actionVersion.set, {
      repo: "ecrofaidem/pullfrog@main",
      version: "0.1.67",
    });
    await t.action(internal.dispatch.handleEvent, {
      delivery: "mention",
      ...selectWebhook("issue_comment", comment(), "pullfrog.yml")!,
    });
    expect(github.dispatchWorkflow).toHaveBeenCalledTimes(1);
    vi.mocked(github.collaboratorPermission).mockResolvedValueOnce("read");
    await t.action(internal.dispatch.handleEvent, {
      delivery: "no-permission",
      ...selectWebhook("issue_comment", comment(), "pullfrog.yml")!,
    });
    await t.action(internal.dispatch.handleEvent, {
      delivery: "other-handle",
      ...selectWebhook("issue_comment", comment("@another review"), "pullfrog.yml")!,
    });
    expect(github.dispatchWorkflow).toHaveBeenCalledTimes(1);
  });

  it.each([
    {
      body: "@custom-handle please fix the docs for this",
      isPr: true,
      draft: false,
    },
    { body: "@custom-handle explain this change", isPr: true, draft: true },
    { body: "@custom-handle implement this issue", isPr: false, draft: false },
  ])(
    "dispatches a general request ($isPr PR, $draft draft) through both receivers",
    async ({ body, isPr, draft }) => {
      const t = convexTest(schema, modules);
      const id = (
        await t.mutation(internal.repos.ensure, {
          owner: "owner",
          name: "repo",
        })
      )._id;
      await t.run((ctx) => ctx.db.patch(id, { handle: "custom-handle", reviewAuthors: [] }));
      await t.mutation(internal.actionVersion.set, {
        repo: "ecrofaidem/pullfrog@main",
        version: "0.1.67",
      });
      if (draft)
        vi.mocked(github.getPullRequest).mockResolvedValueOnce({
          number: 42,
          title: "Draft PR",
          body: "Draft context",
          state: "open",
          draft: true,
          head: { ref: "draft-branch", sha: "draft-head" },
        });
      const payload = comment(body);
      const event = isPr
        ? payload
        : {
            ...payload,
            issue: { number: 42, title: "Issue title", body: "Issue context" },
          };
      vi.stubGlobal(
        "fetch",
        vi.fn(async (_url, init) => t.fetch("/webhooks/github", init)),
      );
      const req = await request("issue_comment", event);
      expect((await worker.fetch(req.clone(), env)).status).toBe(202);
      expect((await worker.fetch(req.clone(), env)).status).toBe(200);
      await t.finishAllScheduledFunctions(vi.runAllTimers);
      expect(github.dispatchWorkflow).toHaveBeenCalledTimes(1);
      const args = vi.mocked(github.dispatchWorkflow).mock.calls[0]![0];
      const envelope = JSON.parse(args.inputs.prompt);
      expect(args.ref).toBe("main");
      expect(args.inputs.name).toContain("task");
      expect(envelope.prompt).toContain(body);
      expect(envelope.prompt).not.toContain("Review pull request");
      expect(envelope.event).toMatchObject({
        trigger: "issue_comment_created",
        issue_number: 42,
        comment_id: 24,
        comment_type: "issue",
        authorPermission: "write",
      });
      if (isPr) {
        expect(envelope.event).toMatchObject({
          is_pr: true,
          branch: draft ? "draft-branch" : "branch",
        });
      } else {
        expect(envelope.event).toMatchObject({
          title: "Issue title",
          body: "Issue context",
        });
        expect(envelope.event).not.toHaveProperty("is_pr");
        expect(envelope.event).not.toHaveProperty("branch");
        expect(github.getPullRequest).not.toHaveBeenCalled();
        expect(github.createCheckRun).not.toHaveBeenCalled();
      }
      expect(github.addReaction).toHaveBeenCalledTimes(1);
      const runs = await t.run((ctx) => ctx.db.query("runs").collect());
      expect(runs).toHaveLength(1);
      expect(envelope.type).toBe("task");
      expect(runs[0]).toMatchObject({ kind: "task", triggerer: "alice" });
      expect(runs[0]?.prNumber).toBe(isPr ? 42 : undefined);
    },
  );

  it.each(["@custom-handle review", "@CUSTOM-HANDLE review the docs"])(
    "preserves the explicit review command %s",
    async (body) => {
      const t = convexTest(schema, modules);
      const id = (
        await t.mutation(internal.repos.ensure, {
          owner: "owner",
          name: "repo",
        })
      )._id;
      await t.run((ctx) => ctx.db.patch(id, { handle: "custom-handle" }));
      await t.mutation(internal.actionVersion.set, {
        repo: "ecrofaidem/pullfrog@main",
        version: "0.1.67",
      });
      await t.action(internal.dispatch.handleEvent, {
        delivery: "review",
        event: "issue_comment",
        payload: comment(body),
      });
      const args = vi.mocked(github.dispatchWorkflow).mock.calls[0]![0];
      expect(JSON.parse(args.inputs.prompt).type).toBe("review");
      expect(JSON.parse(args.inputs.prompt).prompt).toBe(
        `Review pull request #42, as requested in the comment below.\n\n${body}`,
      );
      expect((await t.run((ctx) => ctx.db.query("runs").collect()))[0]?.kind).toBe("review");
    },
  );

  it.each([
    { body: "@custom-handle please fix this", permission: "read" },
    { body: "@custom-handle please fix this", permission: "triage" },
    { body: "@custom-handle please fix this", permission: "none" },
    { body: "@another please fix this", permission: "write" },
    { body: "@custom-handle-extra please fix this", permission: "write" },
    { body: "mail@custom-handle please fix this", permission: "write" },
    { body: "@custom-handle   ", permission: "write" },
  ] as const)(
    "does not dispatch an unauthorized or unmatched request: $body ($permission)",
    async ({ body, permission }) => {
      const t = convexTest(schema, modules);
      const id = (
        await t.mutation(internal.repos.ensure, {
          owner: "owner",
          name: "repo",
        })
      )._id;
      await t.run((ctx) => ctx.db.patch(id, { handle: "custom-handle" }));
      vi.mocked(github.collaboratorPermission).mockResolvedValueOnce(permission);
      await t.action(internal.dispatch.handleEvent, {
        delivery: "ignored",
        event: "issue_comment",
        payload: comment(body),
      });
      expect(github.dispatchWorkflow).not.toHaveBeenCalled();
      expect(github.addReaction).not.toHaveBeenCalled();
      expect(await t.run((ctx) => ctx.db.query("runs").collect())).toEqual([]);
    },
  );

  it("still skips explicit reviews of draft PRs", async () => {
    const t = convexTest(schema, modules);
    const id = (await t.mutation(internal.repos.ensure, { owner: "owner", name: "repo" }))._id;
    await t.run((ctx) => ctx.db.patch(id, { handle: "custom-handle" }));
    vi.mocked(github.getPullRequest).mockResolvedValueOnce({
      number: 42,
      title: "Draft",
      body: null,
      state: "open",
      draft: true,
      head: { ref: "branch", sha: "head" },
    });
    await t.action(internal.dispatch.handleEvent, {
      delivery: "draft-review",
      event: "issue_comment",
      payload: comment(),
    });
    expect(github.dispatchWorkflow).not.toHaveBeenCalled();
  });

  it("directs changes requested on a closed PR into a follow-up PR", async () => {
    const t = convexTest(schema, modules);
    const id = (await t.mutation(internal.repos.ensure, { owner: "owner", name: "repo" }))._id;
    await t.run((ctx) => ctx.db.patch(id, { handle: "custom-handle" }));
    await t.mutation(internal.actionVersion.set, {
      repo: "ecrofaidem/pullfrog@main",
      version: "0.1.67",
    });
    vi.mocked(github.getPullRequest).mockResolvedValueOnce({
      number: 42,
      title: "Closed PR",
      body: null,
      state: "closed",
      draft: false,
      head: { ref: "branch", sha: "head" },
    });
    await t.action(internal.dispatch.handleEvent, {
      delivery: "closed-task",
      event: "issue_comment",
      payload: comment("@custom-handle please fix the docs"),
    });
    const args = vi.mocked(github.dispatchWorkflow).mock.calls[0]![0];
    expect(JSON.parse(args.inputs.prompt).prompt).toContain(
      "open a follow-up PR from the default branch because this PR is closed",
    );
    expect((await t.run((ctx) => ctx.db.query("runs").collect()))[0]?.kind).toBe("task");
  });

  it("preserves installation and repository membership changes", async () => {
    const t = convexTest(schema, modules);
    const installation = {
      id: 1,
      account: { login: "owner", type: "Organization" },
      repository_selection: "selected",
      suspended_at: null,
      unused: repository,
    };
    const created = selectWebhook(
      "installation",
      {
        action: "created",
        installation,
        repositories: [{ full_name: "owner/repo", unused: repository }],
      },
      "pullfrog.yml",
    )!;
    expect(JSON.stringify(created).length).toBeLessThan(400);
    await t.action(internal.dispatch.handleEvent, { ...created, delivery: "installed" });
    expect(await t.query(internal.repos.getInstallation, { owner: "owner" })).toMatchObject({
      installationId: 1,
      isOrg: true,
      suspended: false,
    });
    expect(await t.query(internal.repos.get, { owner: "owner", name: "repo" })).toMatchObject({
      enabled: true,
    });
    const changed = selectWebhook(
      "installation_repositories",
      {
        action: "removed",
        installation,
        repositories_removed: [{ name: "repo" }],
        repositories_added: [{ name: "another" }],
      },
      "pullfrog.yml",
    )!;
    await t.action(internal.dispatch.handleEvent, { ...changed, delivery: "membership" });
    expect(await t.query(internal.repos.get, { owner: "owner", name: "repo" })).toMatchObject({
      enabled: false,
    });
    expect(await t.query(internal.repos.get, { owner: "owner", name: "another" })).toMatchObject({
      enabled: true,
    });
  });
});

describe("recovering interrupted check updates", () => {
  const repo = { owner: "owner", repo: "repo" };
  const dispatch = {
    ...repo, dispatchId: "abcdef12", kind: "review", trigger: "pull_request_opened",
    title: "title", prNumber: 42, headSha: "head", checkRunId: 10,
  };
  const event = {
    ...repo, dispatchId: dispatch.dispatchId, githubRunId: 123, currentAttemptVerified: true,
    githubRunAttempt: 1, title: dispatch.title, htmlUrl: "url", status: "cancelled" as const, conclusion: "cancelled",
  };
  const open = { name: "pullfrog", head_sha: "head", status: "in_progress" };
  it.each(["success", "failure", "cancelled", "timed_out"])("repairs a stranded check on %s once", async conclusion => {
    const t = convexTest(schema, modules);
    await t.mutation(internal.runs.recordDispatch, dispatch);
    vi.mocked(github.gh).mockRejectedValueOnce(new Error("network")).mockResolvedValueOnce(open);
    vi.mocked(github.getWorkflowRun).mockResolvedValueOnce({ ...workflow().workflow_run, status: "completed", conclusion });
    const status = conclusion === "success" ? "completed" : conclusion === "cancelled" ? "cancelled" : "failed";
    await t.mutation(internal.runs.observeWorkflowRun, { ...event, status, conclusion });
    await t.mutation(internal.runs.observeWorkflowRun, { ...event, status, conclusion });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(github.gh).toHaveBeenCalledTimes(2);
    expect(github.finalizeCheckRun).toHaveBeenCalledTimes(1);
    expect(github.finalizeCheckRun).toHaveBeenCalledWith(expect.objectContaining({ checkRunId: 10, conclusion }));
  });

  it.each(["closed", "another SHA", "other check", "rerun", "attempt changed", "callback", "gone"])(
    "preserves GitHub check state for %s", async kind => {
      const t = convexTest(schema, modules);
      await t.mutation(internal.runs.recordDispatch, dispatch);
      vi.mocked(github.gh).mockResolvedValueOnce(kind === "gone" ? null : {
        ...open, status: kind === "closed" ? "completed" : open.status,
        head_sha: kind === "another SHA" ? "new" : open.head_sha,
        name: kind === "other check" ? "pullfrog-approval" : open.name,
      });
      vi.mocked(github.getWorkflowRun).mockResolvedValueOnce({ ...workflow().workflow_run, run_attempt: 2, status: "queued" });
      await t.mutation(internal.runs.observeWorkflowRun, event);
      if (kind === "rerun") await t.mutation(internal.runs.observeWorkflowRun, { ...event, githubRunAttempt: 2, status: "queued" });
      if (kind === "callback") await t.mutation(internal.runs.patchFromAction, {
        ...repo, githubRunId: 123, fields: { finalizedCheckRunId: 10, runAttempt: 1 },
      });
      await t.finishAllScheduledFunctions(vi.runAllTimers);
      if (kind === "callback" || kind === "rerun") expect(github.findRepoInstallation).not.toHaveBeenCalled();
      expect(github.finalizeCheckRun).not.toHaveBeenCalled();
    });

  it("expires a dispatch when even its first lifecycle webhook never arrived", async () => {
    const t = convexTest(schema, modules);
    await t.mutation(internal.repos.ensure, { owner: "owner", name: "repo" });
    await t.mutation(internal.runs.recordDispatch, dispatch);
    vi.setSystemTime(Date.now() + 24 * 60 * 60 * 1000);
    vi.mocked(github.gh).mockResolvedValueOnce(open);
    expect(await t.mutation(internal.runs.sweepStale, {})).toEqual({ swept: 1 });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(github.finalizeCheckRun).toHaveBeenCalledWith(expect.objectContaining({ checkRunId: 10, conclusion: "timed_out" }));
  });

  it("does no recovery work when the action closed this check before the webhook", async () => {
    const t = convexTest(schema, modules);
    await t.mutation(internal.runs.recordDispatch, dispatch);
    await t.mutation(internal.runs.patchFromAction, {
      ...repo, githubRunId: 123, fields: { finalizedCheckRunId: 10, runAttempt: 1 },
    });
    await t.mutation(internal.runs.observeWorkflowRun, event);
    expect(await t.run(ctx => ctx.db.system.query("_scheduled_functions").collect())).toEqual([]);
  });
});

describe("retention and run lifecycle", () => {
  it("does not bind another repository or another workflow to a dispatch with the same title", async () => {
    const t = convexTest(schema, modules);
    await seedReview(t, "head", true);
    const event = {
      owner: "owner", repo: "repo", dispatchId: "seed0001", title: "title", status: "queued" as const,
      githubRunId: 123, htmlUrl: "url", currentAttemptVerified: true,
    };
    await t.mutation(internal.runs.observeWorkflowRun, { ...event, repo: "other", githubRunId: 124 });
    await t.mutation(internal.runs.observeWorkflowRun, event);
    await t.mutation(internal.runs.observeWorkflowRun, { ...event, githubRunId: 125 });
    const rows = await t.run(ctx => ctx.db.query("runs").collect());
    expect(rows.filter(row => row.kind === "review").map(row => row.githubRunId)).toEqual([123]);
    expect(rows.filter(row => row.kind === "manual").map(row => row.githubRunId)).toEqual([124, 125]);
    await expect(t.mutation(internal.runs.patchFromAction, {
      owner: "other", repo: "repo", githubRunId: 123, fields: { model: "ignored" },
    })).rejects.toThrow("repository mismatch");
  });

  it("reconciles a legacy row against GitHub before applying an older attempt", async () => {
    const t = convexTest(schema, modules);
    const id = await t.run((ctx) =>
      ctx.db.insert("runs", {
        owner: "owner",
        repo: "repo",
        githubRunId: 123,
        dispatchId: "abcdef12",
        title: "Legacy",
        kind: "review",
        trigger: "manual",
        status: "completed",
        conclusion: "success",
        createdAt: Date.now() - 100_000,
        updatedAt: Date.now() - 1000,
        completedAt: Date.now() - 1000,
      }),
    );
    const current = {
      id: 123,
      name: "Pullfrog",
      display_title: "prfrog: review #42 · abcdef12",
      html_url: "url",
      status: "in_progress",
      conclusion: null,
      run_attempt: 3,
    };
    vi.mocked(github.getWorkflowRun).mockResolvedValueOnce(current);
    const event = {
      delivery: "legacy",
      ...selectWebhook("workflow_run", workflow(), "pullfrog.yml")!,
    };
    await t.action(internal.dispatch.handleEvent, event);
    expect(await t.run((ctx) => ctx.db.get(id))).toMatchObject({
      githubRunAttempt: 3,
      status: "in_progress",
    });
    await t.action(internal.dispatch.handleEvent, { ...event, delivery: "older-again" });
    expect((await t.run((ctx) => ctx.db.get(id)))?.status).toBe("in_progress");
    expect(github.getWorkflowRun).toHaveBeenCalledTimes(1);
  });

  it("retries a failed current-state lookup without applying unverified legacy state", async () => {
    const t = convexTest(schema, modules);
    const id = await t.run((ctx) =>
      ctx.db.insert("runs", {
        owner: "owner",
        repo: "repo",
        githubRunId: 123,
        dispatchId: "abcdef12",
        title: "Legacy",
        kind: "review",
        trigger: "manual",
        status: "in_progress",
        createdAt: Date.now(),
        updatedAt: Date.now(),
      }),
    );
    vi.mocked(github.getWorkflowRun)
      .mockRejectedValueOnce(new Error("temporary GitHub outage"))
      .mockResolvedValueOnce({
        id: 123,
        name: "Pullfrog",
        display_title: "prfrog: review #42 · abcdef12",
        html_url: "url",
        status: "completed",
        conclusion: "cancelled",
        run_attempt: 2,
      });
    await t.action(internal.dispatch.handleEvent, {
      delivery: "retry",
      ...selectWebhook("workflow_run", workflow(), "pullfrog.yml")!,
    });
    expect((await t.run((ctx) => ctx.db.get(id)))?.githubRunAttempt).toBeUndefined();
    expect((await t.run((ctx) => ctx.db.get(id)))?.status).toBe("in_progress");
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(await t.run((ctx) => ctx.db.get(id))).toMatchObject({
      githubRunAttempt: 2,
      status: "cancelled",
    });
    expect(github.getWorkflowRun).toHaveBeenCalledTimes(2);
  });

  it("expires delivery IDs in batches without deleting review history or recent IDs", async () => {
    const t = convexTest(schema, modules);
    const now = Date.now();
    vi.setSystemTime(now - 8 * 24 * 60 * 60 * 1000);
    await t.run(async (ctx) => {
      for (let i = 0; i < 501; i++)
        await ctx.db.insert("webhookDeliveries", { deliveryId: String(i), receivedAt: Date.now() });
    });
    await t.mutation(internal.runs.recordDispatch, {
      owner: "owner",
      repo: "repo",
      dispatchId: "retained",
      kind: "review",
      trigger: "manual",
      title: "Keep history",
    });
    vi.setSystemTime(now);
    await t.run((ctx) =>
      ctx.db.insert("webhookDeliveries", { deliveryId: "recent", receivedAt: now }),
    );
    expect(await t.mutation(internal.webhooks.expireDeliveries, {})).toEqual({ deleted: 500 });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(
      (await t.run((ctx) => ctx.db.query("webhookDeliveries").collect())).map((d) => d.deliveryId),
    ).toEqual(["recent"]);
    expect(await t.run((ctx) => ctx.db.query("runs").collect())).toHaveLength(1);
  });

  it("does not scan completed history to find overdue open runs", async () => {
    const t = convexTest({ schema, modules, transactionLimits: { documentsRead: 50 } });
    await t.mutation(internal.repos.ensure, { owner: "owner", name: "repo" });
    const old = Date.now() - 24 * 60 * 60 * 1000;
    await t.run(async (ctx) => {
      const base = {
        owner: "owner",
        repo: "repo",
        kind: "review",
        trigger: "manual",
        title: "History",
        createdAt: old,
        updatedAt: old,
      };
      for (let i = 0; i < 200; i++) await ctx.db.insert("runs", { ...base, status: "completed" });
      await ctx.db.insert("runs", { ...base, status: "in_progress" });
      await ctx.db.insert("runs", { ...base, status: "queued", createdAt: Date.now() });
    });
    expect(await t.mutation(internal.runs.sweepStale, {})).toEqual({ swept: 1 });
  });

  it("preserves terminal status, accepts a new attempt, and ignores old-attempt events", async () => {
    const t = convexTest(schema, modules);
    const args = {
      owner: "owner",
      repo: "repo",
      githubRunId: 123,
      htmlUrl: "url",
      title: "Manual",
      githubRunAttempt: 1,
    };
    const id = await t.mutation(internal.runs.observeWorkflowRun, {
      ...args,
      status: "completed",
      conclusion: "success",
    });
    await t.mutation(internal.runs.observeWorkflowRun, { ...args, status: "in_progress" });
    expect((await t.run((ctx) => ctx.db.get(id)))?.status).toBe("completed");
    vi.advanceTimersByTime(1000);
    await t.mutation(internal.runs.observeWorkflowRun, {
      ...args,
      githubRunAttempt: 2,
      status: "queued",
    });
    expect(await t.run((ctx) => ctx.db.get(id))).toMatchObject({
      status: "queued",
      githubRunAttempt: 2,
      createdAt: Date.now(),
    });
    expect((await t.run((ctx) => ctx.db.get(id)))?.completedAt).toBeUndefined();
    await t.mutation(internal.runs.observeWorkflowRun, {
      ...args,
      status: "completed",
      conclusion: "failure",
    });
    expect((await t.run((ctx) => ctx.db.get(id)))?.status).toBe("queued");
    await t.mutation(internal.runs.observeWorkflowRun, {
      ...args,
      githubRunAttempt: 2,
      status: "cancelled",
      conclusion: "cancelled",
    });
    expect((await t.run((ctx) => ctx.db.get(id)))?.status).toBe("cancelled");
  });

  it("does not rewrite identical callbacks or lifecycle updates", async () => {
    const t = convexTest(schema, modules);
    const args = {
      owner: "owner",
      repo: "repo",
      githubRunId: 123,
      htmlUrl: "url",
      title: "Manual",
      status: "completed" as const,
      conclusion: "success",
    };
    const id = await t.mutation(internal.runs.observeWorkflowRun, args);
    const first = await t.run((ctx) => ctx.db.get(id));
    vi.advanceTimersByTime(1000);
    await t.mutation(internal.runs.observeWorkflowRun, args);
    expect(await t.run((ctx) => ctx.db.get(id))).toEqual(first);
    await t.mutation(internal.runs.patchFromAction, {
      owner: "owner",
      repo: "repo",
      githubRunId: 123,
      fields: { inputTokens: 100 },
    });
    const patched = await t.run((ctx) => ctx.db.get(id));
    vi.advanceTimersByTime(1000);
    await t.mutation(internal.runs.patchFromAction, {
      owner: "owner",
      repo: "repo",
      githubRunId: 123,
      fields: { inputTokens: 100 },
    });
    expect(await t.run((ctx) => ctx.db.get(id))).toEqual(patched);
  });
});
