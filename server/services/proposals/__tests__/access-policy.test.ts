import { describe, expect, it } from "vitest";
import type { EssenceProposal } from "@shared/proposals";
import { essenceProposalSchema } from "@shared/proposals";
import { canReadFullProposalForAccount, canReadProposalForAccount, projectProposalForAccount, shouldListAllProposalOwnersForAccount } from "../access-policy";

const proposal = (input: Pick<EssenceProposal, "kind" | "status"> & { ownerId?: string | null }) =>
  input as Pick<EssenceProposal, "kind" | "ownerId" | "status">;

describe("proposal access policy", () => {
  it("keeps non-public postulates private to owners and developers", () => {
    const rejectedAnonymous = proposal({ kind: "postulate", status: "rejected", ownerId: null });
    const rejectedOwned = proposal({ kind: "postulate", status: "rejected", ownerId: "profile:owner" });

    expect(canReadProposalForAccount(rejectedAnonymous, null, "user")).toBe(false);
    expect(canReadProposalForAccount(rejectedOwned, "profile:other", "user")).toBe(false);
    expect(canReadProposalForAccount(rejectedOwned, "profile:owner", "user")).toBe(true);
    expect(canReadProposalForAccount(rejectedAnonymous, null, "developer")).toBe(true);
  });

  it("keeps accepted postulates public and preserves shared non-postulate proposal reads", () => {
    const acceptedPostulate = proposal({ kind: "postulate", status: "queued_for_graph_review", ownerId: null });
    const sharedPanel = proposal({ kind: "panel", status: "new", ownerId: null });

    expect(canReadProposalForAccount(acceptedPostulate, null, "user")).toBe(true);
    expect(canReadProposalForAccount(sharedPanel, null, "user")).toBe(true);
  });

  it("widens list queries only for developer review and postulate publication filtering", () => {
    expect(shouldListAllProposalOwnersForAccount("developer", "panel")).toBe(true);
    expect(shouldListAllProposalOwnersForAccount("user", "postulate")).toBe(true);
    expect(shouldListAllProposalOwnersForAccount("user", "panel")).toBe(false);
    expect(shouldListAllProposalOwnersForAccount("user", undefined)).toBe(false);
  });

  it("projects accepted non-owner postulates without owner or developer review metadata", () => {
    const accepted = essenceProposalSchema.parse({
      id: "postulate-1",
      kind: "postulate",
      status: "queued_for_graph_review",
      source: "essence:proposal",
      title: "Public candidate",
      summary: "A public postulate summary.",
      explanation: "Private author comment",
      target: { type: "postulate-board", domain: "physics", badgeGraphLocatorRefs: ["graph:public"] },
      patchKind: "ui-config",
      patch: "private patch payload",
      rewardTokens: 250,
      ownerId: "profile:owner",
      safetyStatus: "passed",
      safetyScore: 0.92,
      safetyReport: "internal scoring detail",
      jobId: "private-job",
      evalRunId: "private-eval",
      createdAt: "2026-10-14T00:00:00.000Z",
      updatedAt: "2026-10-14T00:00:00.000Z",
      createdForDay: "2026-10-14",
      evidence: { traceRef: "private-trace" },
      metadata: { postulate: {
        domain: "physics",
        receiptId: "receipt-public",
        promptLabel: "Send this postulate to be reviewed",
        congruenceScore: 0.9,
        constructivenessScore: 0.8,
        evidenceDepthScore: 0.7,
        rewardCreditStatus: "issued",
        submittedByAgentId: "helix-postulate-gate",
        badgeGraphLocatorRefs: ["graph:public"],
        graphIntegration: "queued_for_developer_patch_review",
        claimBoundary: "review candidate only",
        authorAccountId: "profile:owner",
        originatingSessionId: "private-session",
        originatingAnswerId: "private-answer",
        userComment: "Private author comment",
        receiptIntegrityHash: "private-hash",
        evidenceContext: { evidenceSidecarRefs: ["private-sidecar"] },
        graphPatchReviewTask: { status: "queued", instruction: "private review instruction" },
      } },
    });

    const publicView = projectProposalForAccount(accepted, "profile:other", "user");
    expect(essenceProposalSchema.safeParse(publicView).success).toBe(true);
    expect(publicView.summary).toBe(accepted.summary);
    expect(publicView.safetyScore).toBe(accepted.safetyScore);
    expect(publicView.ownerId).toBeNull();
    expect(publicView.patch).toBe("");
    expect(publicView.explanation).toBe("");
    expect(publicView.safetyReport).toBeUndefined();
    expect(publicView.jobId).toBeUndefined();
    expect(publicView.evalRunId).toBeUndefined();
    expect(publicView.evidence).toBeUndefined();
    expect(publicView.metadata?.postulate).toMatchObject({
      receiptId: "receipt-public",
      claimBoundary: "review candidate only",
    });
    expect(JSON.stringify(publicView)).not.toMatch(/private-(session|answer|hash|sidecar|job|eval|trace)|profile:owner|graphPatchReviewTask|userComment/);
    expect(canReadFullProposalForAccount(accepted, "profile:other", "user")).toBe(false);
    expect(projectProposalForAccount(accepted, "profile:owner", "user")).toBe(accepted);
    expect(projectProposalForAccount(accepted, null, "developer")).toBe(accepted);
    expect(() => projectProposalForAccount({ ...accepted, status: "rejected" }, null, "user"))
      .toThrow("nonpublic_postulate_projection_forbidden");

    const malformed = {
      ...accepted,
      metadata: { postulate: {
        receiptId: { secret: "private-nested-value" },
        congruenceScore: "private-wrong-type",
        badgeGraphLocatorRefs: ["graph:public", { secret: "private-array-value" }],
      } },
    };
    const malformedView = projectProposalForAccount(malformed, null, "user");
    expect(malformedView.metadata?.postulate).toMatchObject({ badgeGraphLocatorRefs: ["graph:public"] });
    expect(JSON.stringify(malformedView)).not.toMatch(/private-nested-value|private-wrong-type|private-array-value/);
  });
});
