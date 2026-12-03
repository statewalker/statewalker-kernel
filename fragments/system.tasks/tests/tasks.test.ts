// Seam 1: the `task` exposure served headless (statewalker/statewalker-root#408): commands run from
// system.tasks' queue, published through `system.tasks/publish` on system.commands' bus.
import { activeFragmentsSlot, FragmentLifecycleError } from "@statewalker/kernel.core";
import { type CommandContext, harnessTools } from "@statewalker/system.commands";
import { describe, expect, it } from "vitest";
import type { QueueStore } from "../src/index.js";
import { SYSTEM_TASKS_ID, subscriptionName, TASKS_PRINCIPAL, taskSubject } from "../src/index.js";
import { dumpTables, fragment, otherHost, platform, taskCommand, until } from "./helpers.js";

const NOTES = "org.example.notes";
const EXPORT = `${NOTES}/export`;

interface PublishReply {
  task: string;
  job?: string;
  result?: unknown;
  error?: string;
  cancelled?: boolean;
}

describe("the task exposure", () => {
  it("runs a published task through the command, with the task id as callId, and replies", async () => {
    const seen: unknown[] = [];
    const { bus } = await platform([fragment(NOTES, [taskCommand("export")])], {
      [NOTES]: {
        export: (input: { n: number }, context: CommandContext) => {
          seen.push([input, context.callId]);
          return { doubled: input.n * 2 };
        },
      },
    });
    const reply = await bus.call<PublishReply>("system.tasks/publish", {
      subject: taskSubject(EXPORT),
      payload: { n: 21 },
    });
    expect(reply).toMatchObject({ result: { doubled: 42 } });
    expect(seen).toEqual([[{ n: 21 }, reply.task]]);
  });

  it("retries a throwing handler up to the attempts, then dead-letters it with an error reply", async () => {
    let calls = 0;
    const { bus, tasks } = await platform(
      [fragment(NOTES, [taskCommand("export")])],
      {
        [NOTES]: {
          export: () => {
            calls++;
            throw new Error("disk full");
          },
        },
      },
      { maxAttempts: 2 },
    );
    const reply = await bus.call<PublishReply>("system.tasks/publish", {
      subject: taskSubject(EXPORT),
    });
    expect(calls).toBe(2);
    expect(reply.error).toMatch(/export/);
    expect(reply.result).toBeUndefined();
    const dead = tasks.queue.deadLetters("local", subscriptionName(EXPORT));
    expect(dead).toMatchObject([{ attempts: 2 }]);
  });

  it("aborts the handler's signal when the publishing call is cancelled, without a retry", async () => {
    let calls = 0;
    let signal: AbortSignal | undefined;
    let started!: () => void;
    const running = new Promise<void>((resolve) => {
      started = resolve;
    });
    const { bus, tasks, db } = await platform([fragment(NOTES, [taskCommand("export")])], {
      [NOTES]: {
        export: (_input: unknown, context: CommandContext) => {
          calls++;
          signal = context.signal;
          started();
          return new Promise((_resolve, reject) => {
            context.signal.addEventListener("abort", () => reject(context.signal.reason));
          });
        },
      },
    });
    const controller = new AbortController();
    const call = bus.call(
      "system.tasks/publish",
      { subject: taskSubject(EXPORT) },
      {
        signal: controller.signal,
      },
    );
    await running;
    controller.abort();
    await expect(call).rejects.toMatchObject({ kind: "aborted" });
    await until(() => signal?.aborted === true);
    const [job] = db.prepare("SELECT id FROM task_jobs").all() as { id: string }[];
    await until(
      () =>
        tasks.queue.job("local", String(job?.id), "system:tasks").entries.at(-1)?.outcome ===
        "cancelled",
    );
    expect(calls).toBe(1);
    expect(tasks.queue.deadLetters("local", subscriptionName(EXPORT))).toEqual([]);
  });

  it("cancels a task through system.tasks/cancel", async () => {
    const { bus, kernel } = await platform([fragment(NOTES, [taskCommand("export")])], {
      [NOTES]: { export: () => ({}) },
    });
    // With its fragment disabled the task waits; cancelled, it never runs.
    await kernel.disable(NOTES);
    const { task } = await bus.call<PublishReply>("system.tasks/publish", {
      subject: taskSubject(EXPORT),
      wait: false,
    });
    await expect(bus.call("system.tasks/cancel", { task })).resolves.toEqual({ cancelled: true });
    await expect(bus.call("system.tasks/cancel", { task })).rejects.toMatchObject({
      kind: "handler-error",
    });
  });

  it("keeps the handler's progress in the job log, resumable after a stamp", async () => {
    const { bus } = await platform([fragment(NOTES, [taskCommand("export")])], {
      [NOTES]: {
        export: async (_input: unknown, context: CommandContext) => {
          await context.progress({ step: 1 });
          await context.progress({ step: 2 });
          return { ok: true };
        },
      },
    });
    const reply = await bus.call<PublishReply>("system.tasks/publish", {
      subject: taskSubject(EXPORT),
    });
    type Log = { entries: { at: number; progress: unknown; outcome?: string }[] };
    const log = await bus.call<Log>("system.tasks/job", { job: reply.job });
    expect(log.entries.map((e) => e.outcome ?? e.progress)).toEqual([
      { step: 1 },
      { step: 2 },
      "done",
    ]);
    const after = await bus.call<Log>("system.tasks/job", {
      job: reply.job,
      after: log.entries[0]?.at,
    });
    expect(after.entries.map((e) => e.outcome ?? e.progress)).toEqual([{ step: 2 }, "done"]);
  });
});

describe("the subscriptions of task-exposed commands", () => {
  it("follow the fragment: kept while it is disabled, its tasks served when it returns, removed with it", async () => {
    const ran: unknown[] = [];
    const { bus, kernel, tasks } = await platform([fragment(NOTES, [taskCommand("export")])], {
      [NOTES]: {
        export: (input: unknown) => {
          ran.push(input);
          return {};
        },
      },
    });
    const name = subscriptionName(EXPORT);
    expect(tasks.queue.getSubscription("local", name).filter.subject).toBe(taskSubject(EXPORT));
    // A command lives while its fragment is resolved: disabled, it leaves the bus.
    await kernel.disable(NOTES);
    await bus.call("system.tasks/publish", {
      subject: taskSubject(EXPORT),
      payload: { n: 1 },
      wait: false,
    });
    await new Promise((r) => setTimeout(r, 100));
    expect(ran).toEqual([]);
    expect(tasks.queue.getSubscription("local", name).counts).toMatchObject({ waiting: 1 });
    await kernel.enable(NOTES);
    await kernel.activate("client", NOTES);
    await until(() => ran.length === 1);
    expect(ran).toEqual([{ n: 1 }]);
    await kernel.remove(NOTES);
    // The subscription leaves with it, once the queue (in the DO, possibly) has answered.
    await until(() => !tasks.queue.listSubscriptions("local").some((s) => s.name === name));
  });
});

describe("the system.tasks fragment", () => {
  it("is a core fragment that cannot be disabled", async () => {
    const { kernel } = await platform([]);
    expect([...kernel.slots.getSnapshot(activeFragmentsSlot("client")).keys()]).toContain(
      SYSTEM_TASKS_ID,
    );
    await expect(kernel.disable(SYSTEM_TASKS_ID)).rejects.toBeInstanceOf(FragmentLifecycleError);
  });

  it("offers system.tasks/publish to agents", async () => {
    const { bus } = await platform([]);
    const tools = harnessTools(bus.list()).map((t) => t["x-dev.cellb.harness"].id);
    expect(tools).toContain("system.tasks/publish");
  });

  it("runs an agent's task as that agent: the handler sees its capability", async () => {
    const callers: unknown[] = [];
    const { bus } = await platform(
      [fragment(NOTES, [taskCommand("export")])],
      {
        [NOTES]: {
          export: (_input: unknown, context: CommandContext) => {
            callers.push(context.caller);
            return {};
          },
        },
      },
      { gate: () => {} },
    );
    await bus.call(
      "system.tasks/publish",
      { subject: taskSubject(EXPORT) },
      { caller: { capability: "agent-1" } },
    );
    expect(callers).toEqual([{ capability: "agent-1" }]);
  });

  it("refuses a waited publish no subscription serves, at once", async () => {
    const { bus } = await platform([]);
    await expect(
      bus.call("system.tasks/publish", { subject: "fragments.nobody.here" }),
    ).rejects.toMatchObject({ kind: "handler-error" });
  });

  it("answers the waiting publishers of a removed fragment's tasks with an error", async () => {
    const { bus, kernel } = await platform([fragment(NOTES, [taskCommand("export")])], {
      [NOTES]: { export: () => ({}) },
    });
    await kernel.disable(NOTES);
    const waiting = bus.call<PublishReply>("system.tasks/publish", {
      subject: taskSubject(EXPORT),
    });
    await new Promise((r) => setTimeout(r, 50));
    await kernel.remove(NOTES);
    expect((await waiting).error).toMatch(/removed/);
  });

  it("runs a task an agent published only if the gate lets the agent run that command", async () => {
    const decided: unknown[] = [];
    let ran = 0;
    const { bus } = await platform(
      [fragment(NOTES, [taskCommand("export")])],
      { [NOTES]: { export: () => ({ ran: ++ran }) } },
      {
        // A refusal is final: the gate is not asked again for the attempts left.
        maxAttempts: 3,
        gate: ({ command, caller }) => {
          decided.push([command.id, caller]);
          if (command.id === EXPORT) throw new Error("no grant for export");
        },
      },
    );
    const reply = await bus.call<PublishReply>(
      "system.tasks/publish",
      { subject: taskSubject(EXPORT) },
      { caller: { capability: "agent-1" } },
    );
    expect(ran).toBe(0);
    expect(reply.error).toMatch(/no grant for export/);
    expect(decided).toEqual([
      ["system.tasks/publish", { capability: "agent-1" }],
      [EXPORT, { capability: "agent-1" }],
    ]);
  });
});

describe("a task's jobs (statewalker/statewalker-root#409)", () => {
  it("lists the jobs that ran a task, each with its reply, for a viewer that knows only the task", async () => {
    const { bus } = await platform([fragment(NOTES, [taskCommand("export")])], {
      [NOTES]: {
        export: async (input: { n: number }, context: CommandContext) => {
          await context.progress({ step: 1 });
          return { doubled: input.n * 2 };
        },
      },
    });
    const { task } = await bus.call<PublishReply>("system.tasks/publish", {
      subject: taskSubject(EXPORT),
      payload: { n: 4 },
      wait: false,
    });
    type Jobs = { jobs: { job: string; at: number; reply?: unknown }[] };
    let found: Jobs = { jobs: [] };
    await until(async () => {
      found = await bus.call<Jobs>("system.tasks/jobs", { task });
      return found.jobs[0]?.reply !== undefined;
    });
    const [job] = found.jobs;
    expect(job?.reply).toEqual({ job: job?.job, result: { doubled: 8 } });
    // The job's log, read by its id, has the handler's progress and the outcome.
    const log = await bus.call<{ entries: { progress: unknown; outcome?: string }[] }>(
      "system.tasks/job",
      { job: job?.job },
    );
    expect(log.entries.map((e) => e.progress)).toContainEqual({ step: 1 });
    expect(log.entries.at(-1)?.outcome).toBe("done");
  });

  it("records an attempt that failed with its error, and a cancelled one as cancelled", async () => {
    let started!: () => void;
    const running = new Promise<void>((resolve) => {
      started = resolve;
    });
    const { bus } = await platform(
      [fragment(NOTES, [taskCommand("export"), taskCommand("fail")])],
      {
        [NOTES]: {
          export: (_input: unknown, context: CommandContext) => {
            started();
            return new Promise((_resolve, reject) => {
              context.signal.addEventListener("abort", () => reject(context.signal.reason));
            });
          },
          fail: () => {
            throw new Error("disk full");
          },
        },
      },
      { maxAttempts: 1 },
    );
    type Jobs = { jobs: { job: string; reply?: Record<string, unknown> }[] };
    const failing = await bus.call<PublishReply>("system.tasks/publish", {
      subject: taskSubject(`${NOTES}/fail`),
      wait: false,
    });
    await until(async () => {
      const { jobs } = await bus.call<Jobs>("system.tasks/jobs", { task: failing.task });
      return typeof jobs[0]?.reply?.error === "string";
    });
    const slow = await bus.call<PublishReply>("system.tasks/publish", {
      subject: taskSubject(EXPORT),
      wait: false,
    });
    await running;
    await bus.call("system.tasks/cancel", { task: slow.task });
    await until(async () => {
      const { jobs } = await bus.call<Jobs>("system.tasks/jobs", { task: slow.task });
      return jobs[0]?.reply?.cancelled === true;
    });
  });
});

describe("a cancellation the handler meets in its progress (statewalker/statewalker-root#409)", () => {
  it("ends the task as cancelled, not failed, wherever the queue is", async () => {
    let started!: () => void;
    const running = new Promise<void>((resolve) => {
      started = resolve;
    });
    const { bus } = await platform([fragment(NOTES, [taskCommand("export")])], {
      [NOTES]: {
        // A handler reporting progress: the cancellation reaches it as its progress call's
        // refusal (ECANCELED), before its signal.
        export: async (_input: unknown, context: CommandContext) => {
          started();
          for (;;) {
            await context.progress({ tick: Date.now() });
            await new Promise((r) => setTimeout(r, 5));
          }
        },
      },
    });
    const { task } = await bus.call<PublishReply>("system.tasks/publish", {
      subject: taskSubject(EXPORT),
      wait: false,
    });
    await running;
    await bus.call("system.tasks/cancel", { task });
    type Jobs = { jobs: { job: string; reply?: Record<string, unknown> }[] };
    let jobs: Jobs["jobs"] = [];
    await until(async () => {
      ({ jobs } = await bus.call<Jobs>("system.tasks/jobs", { task }));
      return jobs[0]?.reply !== undefined;
    });
    expect(jobs[0]?.reply).toMatchObject({ cancelled: true });
  });
});

describe("a failed attempt the queue retries (statewalker/statewalker-root#409)", () => {
  it("is recorded with retry, and only the last attempt's error is the task's answer", async () => {
    const { bus } = await platform(
      [fragment(NOTES, [taskCommand("export")])],
      {
        [NOTES]: {
          export: () => {
            throw new Error("disk full");
          },
        },
      },
      { maxAttempts: 2 },
    );
    const { task } = await bus.call<PublishReply>("system.tasks/publish", {
      subject: taskSubject(EXPORT),
      wait: false,
    });
    type Jobs = { jobs: { job: string; reply?: Record<string, unknown> }[] };
    let jobs: Jobs["jobs"] = [];
    await until(async () => {
      ({ jobs } = await bus.call<Jobs>("system.tasks/jobs", { task }));
      return jobs.length === 2 && jobs[1]?.reply !== undefined;
    });
    expect(jobs[0]?.reply).toMatchObject({ error: expect.stringMatching(/export/), retry: true });
    expect(jobs[1]?.reply).toMatchObject({ error: expect.stringMatching(/export/) });
    expect(jobs[1]?.reply?.retry).toBeUndefined();
  });
});

describe("an attempt stopped without a cancel (statewalker/statewalker-root#409)", () => {
  it("is recorded as one the queue runs again, not as cancelled", async () => {
    let started!: () => void;
    const running = new Promise<void>((resolve) => {
      started = resolve;
    });
    const { bus, kernel } = await platform([fragment(NOTES, [taskCommand("export")])], {
      [NOTES]: {
        export: (_input: unknown, context: CommandContext) => {
          started();
          return new Promise((_resolve, reject) => {
            context.signal.addEventListener("abort", () => reject(context.signal.reason));
          });
        },
      },
    });
    const { task } = await bus.call<PublishReply>("system.tasks/publish", {
      subject: taskSubject(EXPORT),
      wait: false,
    });
    await running;
    // Its fragment disabled mid-run: the runner stops, the lease goes back to the queue.
    await kernel.disable(NOTES);
    type Jobs = { jobs: { job: string; reply?: Record<string, unknown> }[] };
    let jobs: Jobs["jobs"] = [];
    await until(async () => {
      ({ jobs } = await bus.call<Jobs>("system.tasks/jobs", { task }));
      return jobs[0]?.reply !== undefined;
    });
    expect(jobs[0]?.reply).toMatchObject({ retry: true });
    expect(jobs[0]?.reply?.cancelled).toBeUndefined();
  });
});

// statewalker-root#410: a publish under `fragments.<id>.` goes to the queue on that fragment's
// home; the runners of its commands serve them there; replies come back to the publisher.
describe("publishes forwarded to a fragment's home", () => {
  const handlers = {
    [NOTES]: { export: (input: { n: number }) => ({ doubled: input.n * 2 }) },
  };

  it("runs the task in the home's queue, and the reply reaches the publisher", async () => {
    const home = otherHost();
    const { bus, tasks } = await platform([fragment(NOTES, [taskCommand("export")])], handlers, {
      storeOf: (f) => (f === NOTES ? home.store : undefined),
    });
    // A wildcard subscription on this host: it never sees tasks published to the home.
    await tasks.store.subscribe(
      "local",
      { name: "all", filter: { subject: "fragments.>" } },
      "user",
    );
    const reply = await bus.call<PublishReply>("system.tasks/publish", {
      subject: taskSubject(EXPORT),
      payload: { n: 4 },
    });
    expect(reply).toMatchObject({ result: { doubled: 8 } });
    // Served there: the subscription and the job are the home's, not this host's.
    const there = await home.store.listSubscriptions("local");
    expect(there.some((s) => s.name === subscriptionName(EXPORT))).toBe(true);
    expect((await tasks.store.listSubscriptions("local")).map((s) => s.name)).toEqual(["all"]);
    expect(await home.store.jobsOf("local", reply.task)).toHaveLength(1);
    // Its job reads and cancel follow the task to its home.
    await expect(bus.call("system.tasks/jobs", { task: reply.task })).resolves.toMatchObject({
      jobs: [{ job: reply.job }],
    });
    expect(
      await tasks.store.take("local", "all", { id: "user", destinations: [] }, { limit: 10 }),
    ).toEqual([]);
  });

  it("fails with the home's error when it is unreachable, queueing nothing here", async () => {
    const unreachable = new Proxy({} as QueueStore, {
      get: () => async () => {
        throw Object.assign(new Error("the home of org.example.notes is unreachable"), {
          code: "EHOSTUNREACH",
        });
      },
    });
    const { bus, tasks } = await platform([fragment(NOTES, [taskCommand("export")])], handlers, {
      storeOf: (f) => (f === NOTES ? unreachable : undefined),
    });
    await tasks.store.subscribe(
      "local",
      { name: "all", filter: { subject: "fragments.>" } },
      "user",
    );
    for (const wait of [true, false])
      await expect(
        bus.call("system.tasks/publish", { subject: taskSubject(EXPORT), wait }),
      ).rejects.toMatchObject({ cause: { code: "EHOSTUNREACH" } });
    expect(
      await tasks.store.take("local", "all", { id: "user", destinations: [] }, { limit: 10 }),
    ).toEqual([]);
  });

  it("follows a route's change: after rehome(), new publishes run at the new home", async () => {
    const home = otherHost();
    let moved = false;
    const { bus, tasks } = await platform([fragment(NOTES, [taskCommand("export")])], handlers, {
      storeOf: (f) => (f === NOTES && moved ? home.store : undefined),
    });
    const before = await bus.call<PublishReply>("system.tasks/publish", {
      subject: taskSubject(EXPORT),
      payload: { n: 1 },
    });
    expect(await tasks.store.jobsOf("local", before.task)).toHaveLength(1);
    moved = true;
    tasks.rehome();
    const after = await bus.call<PublishReply>("system.tasks/publish", {
      subject: taskSubject(EXPORT),
      payload: { n: 2 },
    });
    expect(after).toMatchObject({ result: { doubled: 4 } });
    expect(await home.store.jobsOf("local", after.task)).toHaveLength(1);
    expect(await tasks.store.jobsOf("local", after.task)).toHaveLength(0);
  });

  it("keeps wildcard and other subjects on this host", async () => {
    const { subjectFragment } = await import("../src/index.js");
    expect(subjectFragment("fragments.org.example.notes.export")).toBe("org.example.notes");
    expect(subjectFragment("fragments.>")).toBeUndefined();
    expect(subjectFragment("fragments.org.example.*")).toBeUndefined();
    expect(subjectFragment("fragments.org.*.notes.export")).toBeUndefined();
    expect(subjectFragment("jobs.x")).toBeUndefined();
  });
});

// statewalker-root#411: a command that runs a script on the host (`x-host-job`) is served by the
// host's processor (host-jobs.node), never by this page's runner.
describe("commands a host runs as jobs", () => {
  it("makes their subscription (the host serves it), and never runs their tasks here", async () => {
    let called = false;
    const hostJob = taskCommand("run-script");
    const operation = (hostJob.data as { operation: Record<string, unknown> }).operation;
    operation["x-host-job"] = { script: "scripts/run.sh" };
    const { tasks } = await platform([fragment(NOTES, [hostJob, taskCommand("export")])], {
      [NOTES]: {
        export: () => ({}),
        "run-script": () => {
          called = true;
          return {};
        },
      },
    });
    const name = subscriptionName(`${NOTES}/run-script`);
    await until(async () =>
      (await tasks.store.listSubscriptions("local")).some((s) => s.name === name),
    );
    const task = await tasks.store.publish(
      "local",
      { subject: taskSubject(`${NOTES}/run-script`) },
      "user",
    );
    await new Promise((r) => setTimeout(r, 200));
    expect(called).toBe(false);
    expect(await tasks.store.jobsOf("local", task.id)).toEqual([]);
  });
});

describe("a gated caller's capability (statewalker/statewalker-platform#64)", () => {
  const TOKEN = "biscuit-SECRET-token-1a2b3c4d5e6f";

  it("never reaches the queue's storage: tasks, inboxes, job logs and dead letters hold an id", async () => {
    const callers: unknown[] = [];
    const { bus, db } = await platform(
      [fragment(NOTES, [taskCommand("export"), taskCommand("fail")])],
      {
        [NOTES]: {
          export: (_input: unknown, context: CommandContext) => {
            callers.push(context.caller);
            return {};
          },
          fail: () => {
            throw new Error("disk full");
          },
        },
      },
      { gate: () => {}, maxAttempts: 1 },
    );
    const as = { caller: { capability: TOKEN } };
    const waited = await bus.call<PublishReply>(
      "system.tasks/publish",
      { subject: taskSubject(EXPORT) },
      as,
    );
    expect(waited.result).toEqual({});
    await bus.call("system.tasks/publish", { subject: taskSubject(EXPORT), wait: false }, as);
    const failed = await bus.call<PublishReply>(
      "system.tasks/publish",
      { subject: taskSubject(`${NOTES}/fail`) },
      as,
    );
    expect(failed.error).toMatch(/fail/);
    await bus.call(
      "system.tasks/publish",
      { subject: taskSubject(`${NOTES}/fail`), wait: false },
      as,
    );
    await until(() => callers.length === 2);
    await new Promise((r) => setTimeout(r, 50));
    // The handler still sees the capability the caller presented.
    expect(callers).toEqual([{ capability: TOKEN }, { capability: TOKEN }]);
    const stored = dumpTables(db);
    expect(stored).toContain("capability:");
    expect(stored).not.toContain(TOKEN);
  });

  it("keeps ownership: a caller cancels and reads its own tasks, never another capability's", async () => {
    const { bus, kernel } = await platform(
      [fragment(NOTES, [taskCommand("export")])],
      { [NOTES]: { export: () => ({}) } },
      { gate: () => {} },
    );
    const a = { caller: { capability: "token-A" } };
    const b = { caller: { capability: "token-B" } };
    const ran = await bus.call<PublishReply>(
      "system.tasks/publish",
      { subject: taskSubject(EXPORT) },
      a,
    );
    expect(ran.job).toBeTypeOf("string");
    expect(
      (await bus.call<{ jobs: unknown[] }>("system.tasks/jobs", { task: ran.task }, a)).jobs,
    ).toHaveLength(1);
    expect(
      (await bus.call<{ jobs: unknown[] }>("system.tasks/jobs", { task: ran.task }, b)).jobs,
    ).toEqual([]);
    await expect(bus.call("system.tasks/job", { job: ran.job }, a)).resolves.toBeTruthy();
    await expect(bus.call("system.tasks/job", { job: ran.job }, b)).rejects.toBeTruthy();

    await kernel.disable(NOTES);
    const { task } = await bus.call<PublishReply>(
      "system.tasks/publish",
      { subject: taskSubject(EXPORT), wait: false },
      a,
    );
    await expect(bus.call("system.tasks/cancel", { task }, b)).rejects.toBeTruthy();
    await expect(bus.call("system.tasks/cancel", { task }, a)).resolves.toEqual({
      cancelled: true,
    });
  });

  it("refuses at once a task whose capability this host does not hold, as after a reload", async () => {
    // The page that published it: the fragment disabled, so the task waits.
    const first = await platform(
      [fragment(NOTES, [taskCommand("export")])],
      { [NOTES]: { export: () => ({}) } },
      { gate: () => {}, maxAttempts: 3 },
    );
    await first.kernel.disable(NOTES);
    const waiting = first.bus.call<PublishReply>(
      "system.tasks/publish",
      { subject: taskSubject(EXPORT) },
      { caller: { capability: TOKEN } },
    );
    await new Promise((r) => setTimeout(r, 50));
    // The reloaded page: same queue, no capability in memory.
    let calls = 0;
    await platform(
      [fragment(NOTES, [taskCommand("export")])],
      { [NOTES]: { export: () => ({ calls: ++calls }) } },
      { gate: () => {}, maxAttempts: 3, sqlite: { sql: first.sql, db: first.db } },
    );
    const reply = await waiting;
    expect(reply.error).toMatch(/capability is not held on this host/);
    await new Promise((r) => setTimeout(r, 100));
    expect(calls).toBe(0);
    expect(
      first.tasks.queue.getSubscription("local", subscriptionName(EXPORT)).counts,
    ).toMatchObject({
      waiting: 0,
    });
  });
});

describe("a fragment removed while system.tasks is inactive (statewalker/statewalker-platform#63)", () => {
  const name = subscriptionName(EXPORT);
  const subscribed = (tasks: { queue: { listSubscriptions(p: string): { name: string }[] } }) =>
    tasks.queue.listSubscriptions("local").some((s) => s.name === name);

  it("loses its subscriptions on the next activation, and its waiting publishers get an error", async () => {
    const { kernel, tasks } = await platform([fragment(NOTES, [taskCommand("export")])], {
      [NOTES]: { export: () => ({}) },
    });
    await kernel.disable(NOTES);
    // A publisher that waits for the reply in its inbox (another page's, say): system.tasks'
    // own waited publishes end with its deactivation.
    const user = { id: "user", destinations: [] };
    const inbox = tasks.queue.createInbox("local", "user");
    tasks.queue.publish("local", { subject: taskSubject(EXPORT), reply_to: inbox.name }, "user");
    await kernel.deactivate("client");
    await kernel.remove(NOTES);
    expect(subscribed(tasks)).toBe(true);
    await kernel.activate("client");
    await until(() => !subscribed(tasks));
    const replies: { payload?: unknown }[] = [];
    await until(() => {
      replies.push(...tasks.queue.take("local", inbox.name, user));
      return replies.length > 0;
    });
    expect(replies[0]?.payload).toMatchObject({ error: expect.stringMatching(/removed/) });
  });

  it("keeps the subscription and waiting task of a fragment that is only disabled", async () => {
    const ran: unknown[] = [];
    const { bus, kernel, tasks } = await platform([fragment(NOTES, [taskCommand("export")])], {
      [NOTES]: {
        export: (input: unknown) => {
          ran.push(input);
          return {};
        },
      },
    });
    await kernel.disable(NOTES);
    await bus.call("system.tasks/publish", {
      subject: taskSubject(EXPORT),
      payload: { n: 1 },
      wait: false,
    });
    await kernel.deactivate("client");
    await kernel.activate("client");
    await new Promise((r) => setTimeout(r, 100));
    expect(subscribed(tasks)).toBe(true);
    expect(tasks.queue.getSubscription("local", name).counts).toMatchObject({ waiting: 1 });
    await kernel.enable(NOTES);
    await kernel.activate("client", NOTES);
    await until(() => ran.length === 1);
    expect(ran).toEqual([{ n: 1 }]);
  });

  it("runs none of its old tasks when it is installed again", async () => {
    const ran: unknown[] = [];
    const handlers = {
      [NOTES]: {
        export: (input: unknown) => {
          ran.push(input);
          return {};
        },
      },
    };
    const { bus, kernel, tasks } = await platform(
      [fragment(NOTES, [taskCommand("export")])],
      handlers,
    );
    await kernel.disable(NOTES);
    await bus.call("system.tasks/publish", {
      subject: taskSubject(EXPORT),
      payload: { old: true },
      wait: false,
    });
    await kernel.deactivate("client");
    await kernel.remove(NOTES);
    await kernel.activate("client");
    await until(() => !subscribed(tasks));
    await kernel.install([fragment(NOTES, [taskCommand("export")])]);
    await kernel.enable(NOTES);
    await kernel.activate("client", NOTES);
    await until(() => subscribed(tasks));
    const reply = await bus.call<PublishReply>("system.tasks/publish", {
      subject: taskSubject(EXPORT),
      payload: { fresh: true },
    });
    expect(reply.result).toEqual({});
    await new Promise((r) => setTimeout(r, 50));
    expect(ran).toEqual([{ fresh: true }]);
  });

  it("leaves inboxes, subscriptions system.tasks does not own, and fragments it never saw installed", async () => {
    const { kernel, tasks } = await platform([fragment(NOTES, [taskCommand("export")])], {
      [NOTES]: { export: () => ({}) },
    });
    // Another principal's subscription named as the fragment's would be, and an inbox of system.tasks.
    tasks.queue.subscribe(
      "local",
      { name: `${NOTES}.watch`, filter: { subject: "fragments.>" } },
      "someone",
    );
    const inbox = tasks.queue.createInbox("local", TASKS_PRINCIPAL);
    // A fragment another page of the host installed (the queue is shared): never this one's.
    const other = taskSubject("org.example.other/run");
    tasks.queue.subscribe(
      "local",
      { name: subscriptionName("org.example.other/run"), filter: { subject: other } },
      TASKS_PRINCIPAL,
    );
    await kernel.deactivate("client");
    await kernel.remove(NOTES);
    await kernel.activate("client");
    await until(() => !subscribed(tasks));
    const names = tasks.queue.listSubscriptions("local", { inboxes: true }).map((s) => s.name);
    expect(names).toContain(`${NOTES}.watch`);
    expect(names).toContain(inbox.name);
    expect(names).toContain(subscriptionName("org.example.other/run"));
  });
});
