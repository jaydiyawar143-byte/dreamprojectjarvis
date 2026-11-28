// ---------------------------------------------------------------------------
// A request to create tasks reaches the tool that creates tasks.
//
// THE DEFECT (production-like run, 2026-11-25). Asked for three HIGH-priority
// tasks, the orchestrator ran `marketing.content.update` three times:
//
//   call 1  status: "HIGH"                       -> status is IDEA|DRAFT|READY|ARCHIVED
//   call 2  status: "DRAFT", priority: "HIGH"    -> contentId was a task title
//           (every call)                         -> "That content item was not found."
//
// and no task was created. The cause was routing, not wording: a request that
// carried a marketing phrase ("content calendar", "social media", "SEO"…) was
// claimed first by the MARKETING agent, which holds no task tool, so the model
// reached for the nearest tool it did have. The message the user actually
// sent is not in the supplied logs; the one below uses marketing words, which
// is the only way the router could have sent a task request there. The
// ARGUMENTS in the "observed failure" test are the ones from the logs.
//
// Each case scripts the model, so the router, the policy and the executor are
// what is under test — not the model's good judgement.
// ---------------------------------------------------------------------------

import { beforeEach, describe, expect, it } from "vitest";
import { MarketingContentUpdateTool, TasksCreateTool, type TodoPort, type TodoView } from "@jarvis/tools";
import { Orchestrator } from "../src/orchestrator.js";
import { AgentRegistry } from "../src/registry.js";
import { AGENT_IDS, AGENT_POLICIES, isToolAllowed } from "../src/agent-policy.js";
import { rankAgentCandidates } from "../src/agent-router.js";
import { ConversationalAssistant } from "../src/agents/conversational-assistant.js";
import { MarketingAgent } from "../src/agents/marketing-agent.js";
import {
  FakePermissionChecker,
  RecordingAuditLogger,
  RecordingToolExecutor,
  ScriptedAIProvider,
  productionLikeTools,
  sessionFor,
  toolRegistryOf,
} from "./helpers/sprint6-harness.js";

/** Marketing words in a task request: the exact situation that mis-routed. */
const THREE_TASKS =
  "Create three high-priority tasks: write the Instagram captions, plan the content calendar for December, and run an SEO audit of the website.";

/** In-memory to-do store behind the REAL `tasks.create` tool. */
function todoStore(options: { failCreate?: boolean } = {}) {
  const rows: Array<TodoView & { userId: string }> = [];
  let n = 0;
  const port: TodoPort = {
    async create(userId, input) {
      if (options.failCreate) return { ok: false, reason: "The to-do could not be saved. Nothing was created." };
      const id = `todo-${++n}`;
      rows.push({ id, userId, title: input.title, description: input.description, priority: input.priority, status: "PENDING", dueAt: input.dueAt, done: false });
      return { ok: true, id };
    },
    async get(userId, id) {
      const row = rows.find((r) => r.id === id && r.userId === userId);
      if (!row) return null;
      const { userId: _u, ...view } = row;
      return view;
    },
  };
  return { port, rows };
}

describe("routing: a task request goes to the agent that holds the task tools", () => {
  it("ranks the general assistant FIRST for a task request that carries marketing words", () => {
    expect(rankAgentCandidates(THREE_TASKS)[0]!.agentId).toBe(AGENT_IDS.general);
    // Before this change the same message ranked the marketing agent first.
    expect(rankAgentCandidates("Review the content calendar for December")[0]!.agentId).toBe(AGENT_IDS.marketing);
  });

  it.each([
    "Create three tasks",
    "add a task: call the printer",
    "make 3 high priority to-dos for tomorrow",
    "Please create a task to publish the Diwali post",
    "Add a to-do to update the SEO keywords",
    "Mere liye 3 tasks banao",
  ])("sends %j to the general assistant", (message) => {
    expect(rankAgentCandidates(message)[0]!.agentId).toBe(AGENT_IDS.general);
  });

  it.each(["List my tasks", "show my pending tasks", "what are my to-dos", "my task list"])("sends the listing request %j to the general assistant", (message) => {
    expect(rankAgentCandidates(message)[0]!.agentId).toBe(AGENT_IDS.general);
  });

  it("lists the general assistant once, not twice", () => {
    expect(rankAgentCandidates(THREE_TASKS).filter((c) => c.agentId === AGENT_IDS.general)).toHaveLength(1);
  });

  it("leaves genuine marketing requests with the marketing agent", () => {
    for (const message of [
      "Reschedule the Diwali post on my content calendar to Friday",
      "Edit the caption of the Diwali post",
      "Run an SEO audit of our competitor",
      "Publish the approved post to our Facebook page",
    ]) {
      expect(rankAgentCandidates(message)[0]!.agentId, message).toBe(AGENT_IDS.marketing);
    }
  });

  it("does not take a request that names a system outright", () => {
    expect(rankAgentCandidates("Add a task to the n8n workflow that posts our content")[0]!.agentId).not.toBe(AGENT_IDS.general);
  });

  it("only the general assistant may create a to-do; the marketing agent still has the content tool", () => {
    expect(isToolAllowed("tasks.create", AGENT_POLICIES[AGENT_IDS.general]!.allowedTools)).toBe(true);
    for (const [id, policy] of Object.entries(AGENT_POLICIES)) {
      if (id !== AGENT_IDS.general) expect(isToolAllowed("tasks.create", policy.allowedTools), id).toBe(false);
    }
    expect(isToolAllowed("marketing.content.update", AGENT_POLICIES[AGENT_IDS.marketing]!.allowedTools)).toBe(true);
  });
});

describe("a task request, end to end through the orchestrator", () => {
  let provider: ScriptedAIProvider;
  let audit: RecordingAuditLogger;
  let executor: RecordingToolExecutor;
  let registry: AgentRegistry;
  let store: ReturnType<typeof todoStore>;
  let tools: ReturnType<typeof toolRegistryOf>;

  function build(failCreate = false) {
    store = todoStore({ failCreate });
    tools = toolRegistryOf([...productionLikeTools().filter((t) => t.id !== "tasks.create"), new TasksCreateTool(store.port)]);
    executor = new RecordingToolExecutor(tools);
  }

  beforeEach(() => {
    provider = new ScriptedAIProvider();
    audit = new RecordingAuditLogger();
    build();
    registry = new AgentRegistry({ requirePolicy: true });
    registry.register(new ConversationalAssistant({ provider }));
    registry.register(new MarketingAgent({ provider }));
  });

  function orchestrator() {
    return new Orchestrator(registry, executor, audit, {
      toolRegistry: tools,
      permissionChecker: new FakePermissionChecker(),
      toolApprovalService: { checkPreExecution: async () => ({ allowed: true, requiresApproval: false }) } as never,
    });
  }

  const send = (message: string, userId = "user-1") =>
    orchestrator().process({ message, conversationId: "conv-1f", stream: false }, sessionFor(userId));

  function threeCalls(priority = "HIGH") {
    provider.push({
      message: {
        role: "assistant",
        content: "",
        toolCalls: [
          { id: "t1", name: "tasks.create", arguments: { title: "Write the Instagram captions", priority } },
          { id: "t2", name: "tasks.create", arguments: { title: "Plan the December content calendar", priority } },
          { id: "t3", name: "tasks.create", arguments: { title: "Run an SEO audit of the website", priority } },
        ],
      },
      finishReason: "tool_calls",
      model: "scripted-model",
    });
  }

  it("runs tasks.create three times with the priority in the priority field, and creates three tasks", async () => {
    threeCalls();
    provider.pushText("All three tasks are on your list.");

    const res = await send(THREE_TASKS);

    expect(res.success).toBe(true);
    expect(res.data?.agentId).toBe(AGENT_IDS.general);
    expect(executor.toolIds()).toEqual(["tasks.create", "tasks.create", "tasks.create"]);
    expect(executor.requests.map((r) => r.params.priority)).toEqual(["HIGH", "HIGH", "HIGH"]);
    // Nothing went near the marketing store.
    expect(executor.toolIds().some((id) => id.startsWith("marketing."))).toBe(false);
    // Three real, persisted rows with real ids, read back from the store.
    expect(store.rows.map((r) => r.id)).toEqual(["todo-1", "todo-2", "todo-3"]);
    expect(store.rows.every((r) => r.priority === "HIGH" && r.status === "PENDING" && r.userId === "user-1")).toBe(true);
  });

  it("hands the model the stored ids and priorities as read back, so it can report them", async () => {
    threeCalls();
    provider.pushText("Done.");

    await send(THREE_TASKS);

    const lastRequest = provider.requests[provider.requests.length - 1]!;
    const toolMessages = lastRequest.messages.filter((m) => m.role === "tool").map((m) => m.content);
    expect(toolMessages).toHaveLength(3);
    for (const [i, id] of ["todo-1", "todo-2", "todo-3"].entries()) {
      expect(toolMessages[i]).toContain(id);
      expect(toolMessages[i]).toContain('"priority": "HIGH"');
      expect(toolMessages[i]).toContain('"verified": true');
    }
  });

  it("a failed creation is never reported as a success", async () => {
    build(true);
    registry = new AgentRegistry({ requirePolicy: true });
    registry.register(new ConversationalAssistant({ provider }));
    registry.register(new MarketingAgent({ provider }));
    threeCalls();
    // Even a model that goes on to claim success cannot make the turn one.
    provider.pushText("Created all three tasks!");

    const res = await send(THREE_TASKS);

    expect(store.rows).toHaveLength(0);
    expect(res.success).toBe(false);
    expect(JSON.stringify(res)).not.toContain("Created all three tasks");
  });

  it("the OBSERVED failure: content updates with HIGH as a status and titles as ids create no task, and are not reported as success", async () => {
    // The logged calls, replayed against the REAL content tool over a port that
    // answers as the service did. This is what a model does when it holds no
    // task tool — the marketing agent. The calls fail, nothing is created, and
    // the turn is an error, never "done".
    const marketing = {
      async updateContent(_user: string, contentId: string, patch: Record<string, unknown>) {
        if (patch.status === "HIGH") return { ok: false, code: "INVALID", message: "status must be IDEA, DRAFT, READY or ARCHIVED." };
        return { ok: false, code: "NOT_FOUND", message: `That content item was not found.${contentId ? "" : ""}` };
      },
    };
    const realContentTool = new MarketingContentUpdateTool(marketing as never);
    tools = toolRegistryOf([...productionLikeTools().filter((t) => t.id !== "marketing.content.update" && t.id !== "tasks.create"), realContentTool, new TasksCreateTool(store.port)]);
    executor = new RecordingToolExecutor(tools);

    provider.push({
      message: {
        role: "assistant",
        content: "",
        toolCalls: [
          { id: "o1", name: "marketing.content.update", arguments: { contentId: "Write the Instagram captions", status: "HIGH" } },
          { id: "o2", name: "marketing.content.update", arguments: { contentId: "Plan the December content calendar", status: "DRAFT", priority: "HIGH" } },
          { id: "o3", name: "marketing.content.update", arguments: { contentId: "Run an SEO audit of the website", status: "DRAFT", priority: "HIGH" } },
        ],
      },
      finishReason: "tool_calls",
      model: "scripted-model",
    });
    provider.pushText("I created three high-priority tasks.");

    const res = await orchestrator().process(
      { message: "Update the content item status", conversationId: "conv-obs", stream: false, agentId: AGENT_IDS.marketing },
      sessionFor("user-1")
    );

    expect(store.rows).toHaveLength(0);
    expect(res.success).toBe(false);
    expect(JSON.stringify(res)).not.toContain("I created three high-priority tasks");

    // And the two things that kept it from happening again.
    expect(realContentTool.description).toMatch(/NOT for tasks, to-dos or reminders \(use tasks\.create/);
    expect(isToolAllowed("tasks.create", AGENT_POLICIES[AGENT_IDS.marketing]!.allowedTools)).toBe(false);
    expect(rankAgentCandidates(THREE_TASKS)[0]!.agentId).toBe(AGENT_IDS.general);
  });

  it("routes 'list my tasks' to the general assistant's tasks.list", async () => {
    provider.pushToolCall("tasks.list", {}, "l1");
    provider.pushText("You have no pending tasks.");

    const res = await send("List my tasks");

    expect(res.success).toBe(true);
    expect(res.data?.agentId).toBe(AGENT_IDS.general);
    expect(executor.toolIds()).toEqual(["tasks.list"]);
  });

  it("still routes a genuine content edit to the marketing agent and marketing.content.update", async () => {
    provider.pushToolCall("marketing.content.update", { contentId: "ci_123", scheduledDate: "2026-12-05" }, "m1");
    provider.pushText("Moved it to Friday.");

    const res = await send("Reschedule the Diwali post on my content calendar to Friday");

    expect(res.success).toBe(true);
    expect(res.data?.agentId).toBe(AGENT_IDS.marketing);
    expect(executor.toolIds()).toEqual(["marketing.content.update"]);
  });

  it("another account's task request writes only to that account", async () => {
    threeCalls();
    provider.pushText("Done.");
    await send(THREE_TASKS, "user-2");
    expect(store.rows.every((r) => r.userId === "user-2")).toBe(true);
  });
});
