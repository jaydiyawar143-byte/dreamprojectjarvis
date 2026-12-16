// ---------------------------------------------------------------------------
// A campaign workspace status is not a JARVIS work-task status.
//
// The failed live UAT read three `MarketingCampaign` rows — two COMPLETED and
// one PLANNING — and called them "Active Tasks". Two separate vocabularies had
// been allowed to look like one:
//
//   TaskStatus     PENDING | RUNNING | COMPLETED | FAILED | UNRESOLVED
//   CampaignStatus PLANNING | ACTIVE | PAUSED | COMPLETED | ARCHIVED
//
// They share the word COMPLETED and mean different things by it, and PLANNING
// exists only on the campaign side. This pins that they stay distinct. The
// routing fix (marketing-agent-p15) is what keeps a task-management turn away
// from the campaign tools; this is the vocabulary half of the same incident.
// ---------------------------------------------------------------------------

import { describe, it, expect } from "vitest";
import { CAMPAIGN_STATUSES, CampaignStatusSchema, TaskStatusSchema } from "../src/index.js";

describe("PLANNING is a campaign status, never a task status", () => {
  it("is a valid campaign status", () => {
    expect(CAMPAIGN_STATUSES).toContain("PLANNING");
    expect(CampaignStatusSchema.safeParse("PLANNING").success).toBe(true);
  });

  it("is refused by the work-task lifecycle", () => {
    expect(TaskStatusSchema.safeParse("PLANNING").success).toBe(false);
  });

  it("keeps COMPLETED in both vocabularies, where it means different things", () => {
    expect(CAMPAIGN_STATUSES).toContain("COMPLETED");
    expect(TaskStatusSchema.safeParse("COMPLETED").success).toBe(true);
  });

  it("shares no other status word with the task lifecycle", () => {
    const taskStatuses = TaskStatusSchema.options as readonly string[];
    const shared = CAMPAIGN_STATUSES.filter((status) => taskStatuses.includes(status));
    expect(shared).toEqual(["COMPLETED"]);
  });
});
