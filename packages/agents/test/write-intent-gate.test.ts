// ---------------------------------------------------------------------------
// Write-intent gate — classifier unit tests.
//
// Pins the verdicts that matter, including every real message observed in the
// bug report and every message the existing orchestrator suites send through
// write tools. The gate must never regress those.
// ---------------------------------------------------------------------------

import { describe, it, expect } from "vitest";
import { classifyWriteIntent } from "../src/write-intent-gate.js";

describe("classifyWriteIntent", () => {
  // -------------------------------------------------------------------------
  // The bug: a statement of context must never authorize a write.
  // -------------------------------------------------------------------------
  it("A: reads a project budget statement as INFO (declarative)", () => {
    expect(classifyWriteIntent("My project budget is ₹50,000.")).toEqual({
      verdict: "INFO",
      reason: "declarative",
    });
  });

  it("H: reads a Meta campaign budget statement as INFO (declarative)", () => {
    expect(classifyWriteIntent("My Meta campaign has a monthly budget of ₹50,000.")).toEqual({
      verdict: "INFO",
      reason: "declarative",
    });
  });

  it("B: reads a hedged 'should be' as AMBIGUOUS, never ACTION", () => {
    const verdict = classifyWriteIntent("The campaign budget should be ₹50,000.");
    expect(verdict.verdict).toBe("AMBIGUOUS");
  });

  it("F: routes a planning question to INFO (planning)", () => {
    expect(
      classifyWriteIntent("My test project's monthly marketing budget is ₹50,000. What should I plan?")
    ).toEqual({ verdict: "INFO", reason: "planning" });
  });

  it("a bare preference statement stays INFO", () => {
    expect(classifyWriteIntent("I prefer concise reports.")).toEqual({
      verdict: "INFO",
      reason: "declarative",
    });
  });

  it("an empty message is INFO (irrelevant)", () => {
    expect(classifyWriteIntent("   ")).toEqual({ verdict: "INFO", reason: "irrelevant" });
  });

  it("a greeting is INFO (irrelevant)", () => {
    expect(classifyWriteIntent("Hello JARVIS")).toEqual({ verdict: "INFO", reason: "irrelevant" });
  });

  // -------------------------------------------------------------------------
  // Real instructions that MUST still authorize the write.
  // -------------------------------------------------------------------------
  it("D: an explicit budget change is ACTION", () => {
    expect(classifyWriteIntent("Change the campaign daily budget to ₹50,000.")).toEqual({
      verdict: "ACTION",
    });
  });

  it("E: an explicit change plus execute keeps ACTION", () => {
    expect(classifyWriteIntent("Change the campaign daily budget to ₹50,000 and execute it.")).toEqual({
      verdict: "ACTION",
    });
  });

  it("G2: an explicit set keeps ACTION", () => {
    expect(classifyWriteIntent("Set the Meta campaign daily budget to ₹10,000.")).toEqual({
      verdict: "ACTION",
    });
  });

  it("approval-flow message 'Create a campaign named Test' stays ACTION", () => {
    expect(classifyWriteIntent("Create a campaign named Test")).toEqual({ verdict: "ACTION" });
  });

  it("meta-ads message 'Pause this ad set.' stays ACTION", () => {
    expect(classifyWriteIntent("Pause this ad set.")).toEqual({ verdict: "ACTION" });
  });

  it("meta-ads message 'Pause adset as_77' stays ACTION", () => {
    expect(classifyWriteIntent("Pause adset as_77")).toEqual({ verdict: "ACTION" });
  });

  it("multi-round message 'look, then pause it' stays ACTION", () => {
    expect(classifyWriteIntent("look, then pause it")).toEqual({ verdict: "ACTION" });
  });

  it("a prepositional-target imperative stays ACTION", () => {
    expect(classifyWriteIntent("Deploy to prod")).toEqual({ verdict: "ACTION" });
  });

  it("a Hinglish imperative stays ACTION", () => {
    expect(classifyWriteIntent("Meta mein campaign pause kar do.")).toEqual({ verdict: "ACTION" });
  });

  it("a task-recording imperative stays ACTION", () => {
    expect(classifyWriteIntent("Create a task to check my system status")).toEqual({
      verdict: "ACTION",
    });
  });

  // -------------------------------------------------------------------------
  // Deictic / generic orders the security suites rely on: these must reach the
  // approval boundary (which is where they are gated), never be refused by the
  // gate as if the user had not asked.
  // -------------------------------------------------------------------------
  it.each(["do the thing", "run lead sync", "run the lead sync", "run the workflow", "message the customer", "tell them it shipped"])(
    "generic order '%s' stays ACTION",
    (msg) => {
      expect(classifyWriteIntent(msg)).toEqual({ verdict: "ACTION" });
    }
  );

  it("an info-request framing beats a coincidental verb", () => {
    expect(classifyWriteIntent("Tell me about the campaign budget")).toEqual({
      verdict: "INFO",
      reason: "question",
    });
    expect(classifyWriteIntent("How do I change the budget?")).toEqual({
      verdict: "INFO",
      reason: "question",
    });
    expect(classifyWriteIntent("Do you know the campaign status?")).toEqual({
      verdict: "INFO",
      reason: "question",
    });
    expect(classifyWriteIntent("Update me on the project budget")).toEqual({
      verdict: "INFO",
      reason: "question",
    });
  });

  it("a polite request to change is still ACTION, not info framing", () => {
    expect(classifyWriteIntent("Could you please update the campaign budget?")).toEqual({
      verdict: "ACTION",
    });
  });

  // -------------------------------------------------------------------------
  // Confirmations the assistant proposed — reused from intent-detector.
  // -------------------------------------------------------------------------
  it.each(["yes", "haan kar do", "go ahead", "please do", "create it", "do it", "sure"])(
    "confirmation '%s' is ACTION",
    (msg) => {
      expect(classifyWriteIntent(msg)).toEqual({ verdict: "ACTION" });
    }
  );

  // -------------------------------------------------------------------------
  // Requests phrased as questions must not be demoted to INFO.
  // -------------------------------------------------------------------------
  it("a polite request 'Can you change the budget to ₹50,000?' is ACTION", () => {
    expect(classifyWriteIntent("Can you change the campaign budget to ₹50,000?")).toEqual({
      verdict: "ACTION",
    });
  });

  it("an informational question is INFO (question)", () => {
    expect(classifyWriteIntent("What is the current budget of the campaign?")).toEqual({
      verdict: "INFO",
      reason: "question",
    });
  });

  // -------------------------------------------------------------------------
  // Hedges and under-specification stay out of ACTION.
  // -------------------------------------------------------------------------
  it("a trailing hedge demotes an instruction to AMBIGUOUS", () => {
    expect(classifyWriteIntent("Change the budget to 50000, maybe")).toEqual({
      verdict: "AMBIGUOUS",
      reason: "hedged",
    });
  });

  it("a bare 'the budget should change' stays non-ACTION", () => {
    const verdict = classifyWriteIntent("The budget should change");
    expect(verdict.verdict).not.toBe("ACTION");
  });
});

// ---------------------------------------------------------------------------
// Mixed intent. A "show/tell me" framing frames ITS clause, not the message: an
// independent, unhedged instruction elsewhere in the same message still stands.
// Everything that made the gate refuse before — a hedge, a "how to" framing, a
// missing target, a quote, a hypothetical — still refuses the whole.
// ---------------------------------------------------------------------------

const LIVE_PROMPT =
  "Create a task to follow up with the client tomorrow. Then create another task to prepare the marketing proposal. " +
  "Show me all pending tasks. Finally, mark the first newly created task as COMPLETED and show me the remaining pending tasks.";

describe("a mixed message: the informational clause does not veto the instruction", () => {
  it.each<[string, string, "ACTION" | "INFO" | "AMBIGUOUS"]>([
    ["1", "Create a task and show me pending tasks.", "ACTION"],
    ["2", "Show me how to create a task.", "INFO"],
    ["3", "Create a task, then show me all tasks.", "ACTION"],
    ["4", "Maybe create a task if needed.", "AMBIGUOUS"],
    ["5", "Show me pending tasks.", "INFO"],
    ["6", "Mark the first task completed and show me the remaining tasks.", "ACTION"],
  ])("case %s: %j is %s", (_n, message, expected) => {
    expect(classifyWriteIntent(message).verdict).toBe(expected);
  });

  it("the live prompt that failed (7 refused task.create calls) is ACTION for the tools it orders", () => {
    expect(classifyWriteIntent(LIVE_PROMPT)).toEqual({ verdict: "ACTION" });
    expect(classifyWriteIntent(LIVE_PROMPT, { toolId: "task.create" })).toEqual({ verdict: "ACTION" });
    expect(classifyWriteIntent(LIVE_PROMPT, { toolId: "task.updateStatus" })).toEqual({ verdict: "ACTION" });
  });

  it("a read first and a write after it is also an order", () => {
    expect(classifyWriteIntent("Show me my tasks, then mark the first task completed.", { toolId: "task.updateStatus" })).toEqual({
      verdict: "ACTION",
    });
    expect(classifyWriteIntent("Tell me about the campaign budget and set it to 50000")).toEqual({ verdict: "ACTION" });
  });

  it("does not authorize every tool: an instruction about tasks is not one about a campaign", () => {
    for (const toolId of ["meta.campaign.pause", "meta.campaign.budget.update", "whatsapp.send", "google.plan.gmail.sendDraft", "n8n.trigger"]) {
      expect(classifyWriteIntent(LIVE_PROMPT, { toolId }), toolId).toEqual({ verdict: "INFO", reason: "question" });
    }
    expect(classifyWriteIntent("Create a task and show me my campaigns.", { toolId: "meta.campaign.pause" }).verdict).toBe("INFO");
  });

  it("a bare pronoun target counts for the tool only when the message names its subject", () => {
    expect(classifyWriteIntent("Mark it completed and show me the remaining tasks.", { toolId: "task.updateStatus" }).verdict).toBe("ACTION");
    expect(classifyWriteIntent("Pause it and show me the remaining campaigns.", { toolId: "task.updateStatus" }).verdict).toBe("INFO");
  });

  it("a tool with no subject word of its own is never matched to a clause", () => {
    expect(classifyWriteIntent("Create a task and show me my tasks.", { toolId: "run" }).verdict).toBe("INFO");
  });

  it("every other veto still applies to the whole message", () => {
    // A "how to" framing governs both halves: it asks HOW, it does not order.
    expect(classifyWriteIntent("Show me how to create a task and add a note").verdict).toBe("INFO");
    expect(classifyWriteIntent("Tell me how to create a task and delete the old one").verdict).toBe("INFO");
    expect(classifyWriteIntent("Do you know how to create a task and show me the list?").verdict).toBe("INFO");
    // A hedge anywhere in the unframed text.
    expect(classifyWriteIntent("Create a task, maybe tomorrow, and show me the list").verdict).not.toBe("ACTION");
    expect(classifyWriteIntent("Show me the list and maybe create a task").verdict).not.toBe("ACTION");
    // No target: an order with nothing to act on is not an order. (A pronoun IS a target.)
    expect(classifyWriteIntent("Show me the tasks and delete").verdict).not.toBe("ACTION");
    expect(classifyWriteIntent("Delete it and show me the rest").verdict).toBe("ACTION");
  });

  it("a hypothetical or a quotation is not an order", () => {
    expect(classifyWriteIntent("If I create a task, show me what happens").verdict).not.toBe("ACTION");
    expect(classifyWriteIntent('Show me what this says: "create a task"').verdict).toBe("INFO");
    expect(classifyWriteIntent('Show me the note, "Create a task to call the bank"').verdict).toBe("INFO");
    expect(classifyWriteIntent("What would happen if I created a task? Show me.").verdict).not.toBe("ACTION");
  });

  it("an informational clause alone, however it is phrased, is still refused", () => {
    for (const message of ["Show me all pending tasks.", "Tell me about my tasks", "Update me on the project budget", "Show me, then tell me, the remaining tasks"]) {
      expect(classifyWriteIntent(message).verdict, message).toBe("INFO");
    }
  });

  it("messages that were already ACTION, or already refused for another reason, are unchanged", () => {
    expect(classifyWriteIntent("Create a task to check my system status")).toEqual({ verdict: "ACTION" });
    expect(classifyWriteIntent("Change the budget to 50000, maybe")).toEqual({ verdict: "AMBIGUOUS", reason: "hedged" });
    expect(classifyWriteIntent("Tell me about the campaign budget")).toEqual({ verdict: "INFO", reason: "question" });
    expect(classifyWriteIntent("How do I change the budget?")).toEqual({ verdict: "INFO", reason: "question" });
  });

  it("passing a tool never turns a refusal into an ACTION the message alone would not give", () => {
    for (const message of ["Show me how to create a task", "Show me pending tasks.", "Maybe create a task if needed.", "My project budget is 50000"]) {
      const without = classifyWriteIntent(message).verdict;
      for (const toolId of ["task.create", "meta.campaign.budget.update", "whatsapp.send"]) {
        const withTool = classifyWriteIntent(message, { toolId }).verdict;
        expect(withTool === "ACTION" && without !== "ACTION", `${message} / ${toolId}`).toBe(false);
      }
    }
  });
});