// ---------------------------------------------------------------------------
// Completing a to-do from chat reaches `tasks.update`.
//
// THE DEFECT. Asked to mark a task done, JARVIS answered with an authorization
// refusal and changed nothing. Three things stood behind that:
//
//   1. There was no tool that updates a to-do, so a model reached for one it
//      did not have, and the orchestrator's allowlist answered "Agent … is not
//      authorized to use tool …" — which a model relays as "you are not
//      authorized".
//   2. A task whose TITLE carries marketing words ("Finalize the seven social
//      media draft captions") was routed to the marketing agent, which holds no
//      task tool at all.
//   3. "Complete task …" and "Reopen the task …" were read by the write-intent
//      gate as musings, not orders, and refused as unclear.
// ---------------------------------------------------------------------------

import { beforeEach, describe, expect, it } from "vitest";
import { TasksUpdateTool, type TodoPort, type TodoView } from "@jarvis/tools";
import { Orchestrator } from "../src/orchestrator.js";
import { AgentRegistry } from "../src/registry.js";
import { AGENT_IDS, AGENT_POLICIES, TODO_WRITE_TOOLS, isToolAllowed } from "../src/agent-policy.js";
import { rankAgentCandidates } from "../src/agent-router.js";
import { classifyWriteIntent } from "../src/write-intent-gate.js";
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

const TASK_ID = "cmww0krdv000bys7cy1dksq4p";
const TITLE = "Finalize the seven social media draft captions";

describe("routing: a request to change a task goes to the agent that holds the task tools", () => {
  it.each([
    `Mark the task "${TITLE}" as done`,
    `Mark task ${TASK_ID} as complete`,
    `Complete task ${TASK_ID}`,
    `Please complete the task ${TITLE}`,
    `Reopen the task ${TASK_ID}`,
    `Tick off the task ${TITLE}`,
    `Rename task ${TASK_ID} to Final captions`,
    `Change the priority of task ${TASK_ID} to LOW`,
    `Set task ${TASK_ID} to done`,
    `Update the task ${TITLE}`,
    `Finish the task about the social media captions`,
  ])("sends %j to the general assistant, not marketing", (message) => {
    expect(rankAgentCandidates(message)[0]!.agentId).toBe(AGENT_IDS.general);
  });

  it("keeps the earlier create and list routing", () => {
    expect(rankAgentCandidates("Create three high-priority tasks: write the Instagram captions and run an SEO audit")[0]!.agentId).toBe(AGENT_IDS.general);
    expect(rankAgentCandidates("List my tasks")[0]!.agentId).toBe(AGENT_IDS.general);
  });

  it("leaves genuine marketing requests with the marketing agent", () => {
    for (const message of ["Edit the caption of the Diwali post", "Reschedule the Diwali post on my content calendar to Friday", "Publish the approved post to our Facebook page"]) {
      expect(rankAgentCandidates(message)[0]!.agentId, message).toBe(AGENT_IDS.marketing);
    }
  });

  it("does not take a request that names a system outright", () => {
    expect(rankAgentCandidates("Complete the task in the n8n workflow that posts our content")[0]!.agentId).not.toBe(AGENT_IDS.general);
  });

  it("only the general assistant may update a to-do", () => {
    expect(TODO_WRITE_TOOLS).toContain("tasks.update");
    expect(isToolAllowed("tasks.update", AGENT_POLICIES[AGENT_IDS.general]!.allowedTools)).toBe(true);
    for (const [id, policy] of Object.entries(AGENT_POLICIES)) {
      if (id !== AGENT_IDS.general) expect(isToolAllowed("tasks.update", policy.allowedTools), id).toBe(false);
    }
  });
});

describe("the write-intent gate reads task completion as an order", () => {
  it.each([
    `Complete task ${TASK_ID}`,
    `Reopen the task ${TASK_ID}`,
    `Please complete the task ${TITLE}`,
    `Finish the task ${TASK_ID}`,
    `Mark the task "${TITLE}" as done`,
    `ok, then complete the task ${TASK_ID}`,
  ])("%j is an ACTION", (message) => {
    expect(classifyWriteIntent(message).verdict).toBe("ACTION");
  });

  it.each([
    ["How do I complete a task?", "INFO"],
    ["Tell me about the task I completed yesterday", "INFO"],
    ["Should I complete the task today?", "INFO"],
    ["Maybe complete the task later", "AMBIGUOUS"],
    ["The task is complete", "INFO"],
    ["Finish the analysis", "INFO"], // not a task: "finish" alone is still not an order
  ])("%j is still not an order", (message, verdict) => {
    expect(classifyWriteIntent(message).verdict).toBe(verdict);
  });
});

describe("a refusal is explained as what it was, not as the user lacking authorization", () => {
  let provider: ScriptedAIProvider;
  let audit: RecordingAuditLogger;
  let executor: RecordingToolExecutor;
  let registry: AgentRegistry;

  beforeEach(() => {
    provider = new ScriptedAIProvider();
    audit = new RecordingAuditLogger();
    const tools = toolRegistryOf(productionLikeTools());
    executor = new RecordingToolExecutor(tools);
    registry = new AgentRegistry({ requirePolicy: true });
    registry.register(new ConversationalAssistant({ provider }));
    registry.register(new MarketingAgent({ provider }));
  });

  const orch = () =>
    new Orchestrator(registry, executor, audit, {
      toolRegistry: toolRegistryOf(productionLikeTools()),
      permissionChecker: new FakePermissionChecker(),
    });

  it("an allowlist refusal says the assistant lacks the tool, and that it is not about the user's permissions", async () => {
    // The marketing agent asked to complete a task: it has no such tool.
    provider.pushToolCall("tasks.update", { taskId: TASK_ID, done: true }, "c1");
    provider.pushText("I can't do that here.");

    await orch().process(
      { message: `Mark task ${TASK_ID} as done`, conversationId: "c-ref", stream: false, agentId: AGENT_IDS.marketing },
      sessionFor("user-1")
    );

    expect(executor.requests).toHaveLength(0);
    const refusal = audit.byAction("agent.tool_denied")[0]!;
    expect((refusal.metadata as { reason: string }).reason).toMatch(/not one this assistant has/);
    expect((refusal.metadata as { reason: string }).reason).toMatch(/not a limit on the user's own permissions/);

    const shown = provider.requests[provider.requests.length - 1]!.messages.filter((m) => m.role === "tool").map((m) => m.content).join("\n");
    expect(shown).toContain("STATUS: PERMISSION_DENIED");
    expect(shown).toMatch(/Do NOT tell the user they lack authorization or permission unless the ERROR names THEIR role/);
  });

  it("the general assistant's own envelope carries the same instruction", async () => {
    // A tool the general assistant does not hold: publishing is the marketing agent's.
    provider.pushToolCall("marketing.content.publish", { contentId: "c1" }, "c1");
    provider.pushText("Understood.");

    await orch().process({ message: "Please create a task", conversationId: "c-gen", stream: false, agentId: AGENT_IDS.general }, sessionFor("user-1"));

    const shown = provider.requests[provider.requests.length - 1]!.messages.filter((m) => m.role === "tool").map((m) => m.content).join("\n");
    expect(shown).toMatch(/Do NOT tell the user they lack authorization/);
  });

  it("a role refusal still names the role as the cause", async () => {
    // The viewer role lacks `write`, so a to-do write is refused for THEM — and says so.
    provider.pushToolCall("tasks.update", { taskId: TASK_ID, done: true }, "c1");
    provider.pushText("Noted.");

    await orch().process({ message: `Mark task ${TASK_ID} as done`, conversationId: "c-role", stream: false }, sessionFor("viewer-1", "viewer"));

    // Nothing ran for a viewer, and the refusal text is the role's, not the allowlist's.
    expect(executor.requests).toHaveLength(0);
    const shown = provider.requests[provider.requests.length - 1]?.messages.filter((m) => m.role === "tool").map((m) => m.content).join("\n") ?? "";
    expect(shown).not.toMatch(/not one this assistant has/);
  });
});

describe("a completion request, end to end through the orchestrator", () => {
  let provider: ScriptedAIProvider;
  let audit: RecordingAuditLogger;
  let executor: RecordingToolExecutor;
  let registry: AgentRegistry;
  let rows: Array<TodoView & { userId: string }>;
  let tools: ReturnType<typeof toolRegistryOf>;

  beforeEach(() => {
    provider = new ScriptedAIProvider();
    audit = new RecordingAuditLogger();
    rows = [
      { id: TASK_ID, userId: "user-1", title: TITLE, description: null, priority: "HIGH", status: "PENDING", dueAt: null, done: false },
      { id: "other-task", userId: "user-2", title: "Someone else's", description: null, priority: "NORMAL", status: "PENDING", dueAt: null, done: false },
    ];
    const port: TodoPort & Required<Pick<TodoPort, "update">> = {
      async create() {
        return { ok: false, reason: "unused" };
      },
      async get(userId, id) {
        const row = rows.find((r) => r.id === id && r.userId === userId);
        if (!row) return null;
        const { userId: _u, ...view } = row;
        return { ...view };
      },
      async update(userId, id, changes) {
        const row = rows.find((r) => r.id === id && r.userId === userId);
        if (!row) return { ok: false, code: "NOT_FOUND", reason: "No such to-do." };
        if (changes.done !== undefined) {
          row.done = changes.done;
          row.status = changes.done ? "COMPLETED" : "PENDING";
        }
        return { ok: true };
      },
    };
    tools = toolRegistryOf([...productionLikeTools().filter((t) => t.id !== "tasks.update"), new TasksUpdateTool(port)]);
    executor = new RecordingToolExecutor(tools);
    registry = new AgentRegistry({ requirePolicy: true });
    registry.register(new ConversationalAssistant({ provider }));
    registry.register(new MarketingAgent({ provider }));
  });

  const send = (message: string, userId = "user-1") =>
    new Orchestrator(registry, executor, audit, {
      toolRegistry: tools,
      permissionChecker: new FakePermissionChecker(),
      toolApprovalService: { checkPreExecution: async () => ({ allowed: true, requiresApproval: false }) } as never,
    }).process({ message, conversationId: "c-1g", stream: false }, sessionFor(userId));

  it("completes the task through tasks.update — not a marketing tool — even though its title is full of marketing words", async () => {
    provider.pushToolCall("tasks.update", { taskId: TASK_ID, done: true }, "u1");
    provider.pushText("Done — that task is now complete.");

    const res = await send(`Mark task ${TASK_ID} as done`);

    expect(res.success).toBe(true);
    expect(res.data?.agentId).toBe(AGENT_IDS.general);
    expect(executor.toolIds()).toEqual(["tasks.update"]);
    expect(rows[0]).toMatchObject({ done: true, status: "COMPLETED" });
    const shown = provider.requests[provider.requests.length - 1]!.messages.filter((m) => m.role === "tool").map((m) => m.content).join("\n");
    expect(shown).toContain('"verified": true');
    expect(shown).toContain(TASK_ID);
  });

  it("a completion with the title in the sentence routes the same way", async () => {
    provider.pushToolCall("tasks.update", { taskId: TASK_ID, done: true }, "u1");
    provider.pushText("Done.");

    const res = await send(`Please complete the task ${TITLE}`);

    expect(res.data?.agentId).toBe(AGENT_IDS.general);
    expect(executor.toolIds()).toEqual(["tasks.update"]);
    expect(audit.byAction("agent.tool_not_requested")).toHaveLength(0);
  });

  it("another account's task id changes nothing and is not reported as done", async () => {
    provider.pushToolCall("tasks.update", { taskId: "other-task", done: true }, "u1");
    provider.pushText("Done!");

    const res = await send(`Mark task other-task as done`);

    expect(rows[1]!.done).toBe(false);
    expect(res.success).toBe(false);
    expect(JSON.stringify(res)).not.toContain("Done!");
  });
});
