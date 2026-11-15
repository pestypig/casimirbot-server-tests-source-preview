import { beforeEach, describe, expect, it } from "vitest";
import { WORKSTATION_GOAL_CONTEXT_UPDATE_SCHEMA } from "@shared/contracts/workstation-goal-context.v1";
import {
  recordStagePlayLiveSourceConversationEvent,
  resetStagePlayLiveSourceConversationStoreForTest,
  subscribeStagePlayLiveSourceConversationEvents,
} from "../../../stage-play/stage-play-live-source-conversation-store";
import {
  recordStagePlayGoalContextUpdate,
  resetStagePlayGoalContextStoreForTest,
  subscribeStagePlayGoalContextChanges,
} from "../../../stage-play/stage-play-goal-context-store";
import { buildHelixRealtimeStagePlayContextPack } from "../context-pack";
import {
  createLiveAnswerEnvironment,
  resetLiveAnswerEnvironments,
  updateLiveAnswerEnvironment,
} from "../../../situation-room/live-answer-environment-store";

describe("Realtime Stage Play context pack", () => {
  beforeEach(() => {
    resetStagePlayLiveSourceConversationStoreForTest();
    resetStagePlayGoalContextStoreForTest();
    resetLiveAnswerEnvironments();
  });

  it("admits a protected hosted observation only for an exact source binding", () => {
    const nowMs = Date.parse("2026-10-27T12:00:00.000Z");
    const observation = { ref: "snapshot:hosted", summary: "Measured world: player at spawn",
      observed_at_ms: nowMs - 500, evidence_refs: ["snapshot:hosted"] };
    const base = { realtimeSessionId: "realtime:hosted", threadId: "helix-ask:desktop",
      nowMs, authorizedProtectedObservation: observation };
    const unbound = buildHelixRealtimeStagePlayContextPack(base);
    const bound = buildHelixRealtimeStagePlayContextPack({ ...base,
      sourceBinding: { shared_context_mode: "hosted_discord_minecraft",
        room_id: "shared_realtime_room:exact",
        binding_id: "room_source_binding:exact" } });
    expect(JSON.stringify(unbound)).not.toContain("player at spawn");
    expect(JSON.stringify(bound)).toContain("player at spawn");
  });

  it("does not use generic room situation data when a hosted Minecraft read is missing", () => {
    const nowMs = Date.parse("2026-10-27T12:00:05.000Z");
    const threadId = "helix-ask:room:room:party-a";
    const environment = createLiveAnswerEnvironment({
      thread_id: threadId,
      created_turn_id: "turn:hosted",
      objective: "Unapproved world objective",
      room_id: "room:party-a",
      source_ids: ["minecraft:generic"],
      now: "2026-10-27T12:00:00.000Z",
    }).environment;
    updateLiveAnswerEnvironment({
      environment_id: environment.environment_id,
      reason: "source_event",
      line_values: {
        situation: {
          value: "Generic room says a player is at spawn.",
          evidence_refs: ["world-event:generic"],
        },
      },
      now: "2026-10-27T12:00:02.000Z",
    });
    const sourceBinding = {
      shared_context_mode: "hosted_discord_minecraft",
      room_id: "room:party-a",
      binding_id: "room_source_binding:exact",
    };
    const base = { realtimeSessionId: "realtime:hosted", threadId, nowMs, sourceBinding };
    const noProtectedRead = buildHelixRealtimeStagePlayContextPack(base);
    expect(noProtectedRead.environment_situation).toEqual([]);
    expect(JSON.stringify(noProtectedRead)).not.toContain("Generic room says a player is at spawn.");
    expect(JSON.stringify(noProtectedRead)).not.toContain("world-event:generic");
    expect(JSON.stringify(noProtectedRead)).not.toContain("Unapproved world objective");

    const protectedObservation = {
      ref: "snapshot:hosted",
      summary: "Protected read: player at village",
      observed_at_ms: nowMs - 500,
      evidence_refs: ["snapshot:hosted"],
    };
    const admitted = buildHelixRealtimeStagePlayContextPack({
      ...base,
      authorizedProtectedObservation: protectedObservation,
    });
    expect(admitted.environment_situation).toEqual([
      expect.objectContaining({ summary: "Protected read: player at village" }),
    ]);
    expect(JSON.stringify(admitted)).not.toContain("world-event:generic");
    const incompleteBinding = buildHelixRealtimeStagePlayContextPack({
      ...base,
      sourceBinding: { shared_context_mode: "hosted_discord_minecraft", room_id: "room:party-a" },
      authorizedProtectedObservation: protectedObservation,
    });
    expect(incompleteBinding.environment_situation).toEqual([]);
  });

  it("selects bounded fresh context, rejects stale refs, and excludes unsafe identity", () => {
    const nowMs = Date.parse("2026-07-16T12:00:05.000Z");
    const staleConversationEvent = recordStagePlayLiveSourceConversationEvent({
      threadId: "helix-ask:desktop",
      source: "user_voice",
      text: "What appeared on screen earlier?",
      now: "2026-07-16T11:00:00.000Z",
    });
    recordStagePlayLiveSourceConversationEvent({
      threadId: "helix-ask:desktop",
      source: "user_voice",
      text: "What is the current workstation objective?",
      evidenceRefs: ["obs:voice:1"],
      now: "2026-07-16T12:00:00.000Z",
    });
    recordStagePlayLiveSourceConversationEvent({
      threadId: "helix-ask:desktop",
      source: "assistant_answer",
      text: "The grounded runtime answer is available.",
      evidenceRefs: ["answer:evidence:1"],
      now: "2026-07-16T12:00:01.000Z",
    });
    recordStagePlayGoalContextUpdate({
      schemaVersion: WORKSTATION_GOAL_CONTEXT_UPDATE_SCHEMA,
      updateId: "goal-update:fresh",
      createdAtMs: nowMs - 1_000,
      sourceRefs: ["source:docs"],
      loopRefs: ["thread:helix-ask:desktop"],
      producerKind: "source_health",
      updateKind: "source_status",
      contentRef: "content:source-health",
      preview: "Docs source is healthy.",
      evidenceRefs: ["evidence:health"],
      receiptRefs: [],
      freshness: { observedAtMs: nowMs - 1_000, staleAfterMs: 5_000, status: "fresh" },
      suggestedDispatch: [],
      authority: {
        assistantAnswer: false,
        terminalEligible: false,
        rawContentIncluded: false,
        postToolModelStepRequired: true,
      },
    });
    recordStagePlayGoalContextUpdate({
      schemaVersion: WORKSTATION_GOAL_CONTEXT_UPDATE_SCHEMA,
      updateId: "goal-update:stale",
      createdAtMs: nowMs - 10_000,
      sourceRefs: ["source:old"],
      loopRefs: ["thread:helix-ask:desktop"],
      producerKind: "source_health",
      updateKind: "source_status",
      contentRef: "content:old-health",
      preview: "This status is stale.",
      evidenceRefs: ["evidence:old"],
      receiptRefs: [],
      freshness: { observedAtMs: nowMs - 10_000, staleAfterMs: 100, status: "fresh" },
      suggestedDispatch: [],
      authority: {
        assistantAnswer: false,
        terminalEligible: false,
        rawContentIncluded: false,
        postToolModelStepRequired: true,
      },
    });

    const first = buildHelixRealtimeStagePlayContextPack({
      realtimeSessionId: "realtime:test",
      threadId: "helix-ask:desktop",
      nowMs,
      sourceBinding: {
        panel_id: "docs-viewer",
        document_ref: "docs/research/paper.md",
        api_key: "must-not-leak",
      },
    });
    const second = buildHelixRealtimeStagePlayContextPack({
      realtimeSessionId: "realtime:test",
      threadId: "helix-ask:desktop",
      nowMs: nowMs + 500,
      sourceBinding: {
        panel_id: "docs-viewer",
        document_ref: "docs/research/paper.md",
        api_key: "must-not-leak",
      },
    });

    expect(first.context_hash).toBe(second.context_hash);
    expect(first.context_pack_id).toBe(second.context_pack_id);
    expect(first.recent_questions).toHaveLength(1);
    expect(first.grounded_answers).toHaveLength(1);
    expect(first.source_health).toEqual([
      expect.objectContaining({ ref: "goal-update:fresh", summary: "Docs source is healthy." }),
    ]);
    expect(first.rejected_refs).toContainEqual({ ref: "goal-update:stale", reason: "stale" });
    expect(first.rejected_refs).toContainEqual({
      ref: staleConversationEvent.eventId,
      reason: "stale",
    });
    expect(first.recent_questions.map((entry) => entry.ref)).not.toContain(staleConversationEvent.eventId);
    expect(first.workstation_sources).toEqual(expect.arrayContaining([
      expect.objectContaining({ source_ref: "docs-viewer", source_kind: "workstation_panel" }),
      expect.objectContaining({ source_ref: "docs/research/paper.md", source_kind: "workstation_document" }),
    ]));
    expect(first).toMatchObject({
      workstation_text_trusted: false,
      raw_audio_included: false,
      raw_logs_included: false,
      raw_transcript_included: false,
      secrets_included: false,
      answer_authority: false,
      terminal_eligible: false,
    });
    expect(JSON.stringify(first)).not.toContain("must-not-leak");
    expect(first.evidence_refs.length).toBeLessThanOrEqual(first.limits.max_evidence_refs);
  });

  it("keeps canonical Stage Play writes independent from observer failures", () => {
    const unsubscribeConversation = subscribeStagePlayLiveSourceConversationEvents(() => {
      throw new Error("observer failed");
    });
    try {
      expect(() => recordStagePlayLiveSourceConversationEvent({
        threadId: "helix-ask:desktop",
        source: "user_voice",
        text: "The canonical conversation write survives.",
      })).not.toThrow();
    } finally {
      unsubscribeConversation();
    }

    const unsubscribeGoalContext = subscribeStagePlayGoalContextChanges(() => {
      throw new Error("observer failed");
    });
    try {
      expect(() => recordStagePlayGoalContextUpdate({
        schemaVersion: WORKSTATION_GOAL_CONTEXT_UPDATE_SCHEMA,
        updateId: "goal-update:observer-isolation",
        createdAtMs: 100,
        sourceRefs: ["source:docs"],
        loopRefs: ["thread:helix-ask:desktop"],
        producerKind: "source_health",
        updateKind: "source_status",
        contentRef: "content:observer-isolation",
        preview: "The canonical goal-context write survives.",
        evidenceRefs: ["evidence:observer-isolation"],
        receiptRefs: [],
        freshness: { observedAtMs: 100, staleAfterMs: 5_000, status: "fresh" },
        suggestedDispatch: [],
        authority: {
          assistantAnswer: false,
          terminalEligible: false,
          rawContentIncluded: false,
          postToolModelStepRequired: true,
        },
      })).not.toThrow();
    } finally {
      unsubscribeGoalContext();
    }
  });

  it("prioritizes active-session conversation evidence over older shared-thread history", () => {
    const threadId = "helix-ask:desktop";
    const currentSessionId = "realtime:current-session";
    for (let index = 0; index < 40; index += 1) {
      recordStagePlayLiveSourceConversationEvent({
        threadId,
        source: index % 2 === 0 ? "user_voice" : "assistant_answer",
        text: `Older shared-thread event ${index}`,
        evidenceRefs: [`realtime:older-session:${index}`, `evidence:older:${index}`],
        now: `2026-07-16T12:${String(index).padStart(2, "0")}:00.000Z`,
      });
    }
    const currentQuestion = recordStagePlayLiveSourceConversationEvent({
      threadId,
      source: "user_voice",
      text: "What does the document mean by noncomputable?",
      evidenceRefs: [currentSessionId, "handoff:current-question"],
      now: "2026-07-16T12:40:00.000Z",
    });
    const currentAnswer = recordStagePlayLiveSourceConversationEvent({
      threadId,
      source: "assistant_answer",
      text: "It means the response operator is not registered yet.",
      evidenceRefs: ["handoff:current-answer", "ask:current-answer"],
      now: "2026-07-16T12:40:01.000Z",
    });

    const context = buildHelixRealtimeStagePlayContextPack({
      realtimeSessionId: currentSessionId,
      threadId,
      nowMs: Date.parse("2026-07-16T12:40:02.000Z"),
    });

    expect(context.recent_questions.map((entry) => entry.ref)).toContain(currentQuestion.eventId);
    expect(context.grounded_answers.map((entry) => entry.ref)).toContain(currentAnswer.eventId);
    expect(context.evidence_refs).toEqual(expect.arrayContaining([
      currentQuestion.eventId,
      currentAnswer.eventId,
      currentSessionId,
      "handoff:current-question",
      "handoff:current-answer",
      "ask:current-answer",
    ]));
    expect(context.evidence_refs.length).toBeLessThanOrEqual(context.limits.max_evidence_refs);
  });

  it("projects only fresh measured lines from the exact room into GPT Live context", () => {
    const nowMs = Date.parse("2026-07-16T12:00:05.000Z");
    const threadId = "helix-ask:room:room:party-a";
    const own = createLiveAnswerEnvironment({
      thread_id: threadId,
      created_turn_id: "turn:own",
      objective: "Observe the Minecraft party",
      room_id: "room:party-a",
      source_ids: ["minecraft:own"],
      now: "2026-07-16T12:00:00.000Z",
    }).environment;
    const other = createLiveAnswerEnvironment({
      thread_id: threadId,
      created_turn_id: "turn:other",
      objective: "Another world",
      room_id: "room:party-b",
      source_ids: ["minecraft:other"],
      now: "2026-07-16T12:00:01.000Z",
    }).environment;
    updateLiveAnswerEnvironment({
      environment_id: own.environment_id,
      reason: "source_event",
      line_values: {
        situation: {
          value: "Two players are near a village.",
          evidence_refs: ["world-event:own"],
        },
      },
      now: "2026-07-16T12:00:02.000Z",
    });
    updateLiveAnswerEnvironment({
      environment_id: other.environment_id,
      reason: "source_event",
      line_values: {
        situation: {
          value: "A player is in the Nether.",
          evidence_refs: ["world-event:other"],
          source_event_ids: ["world-event:other"],
        },
      },
      now: "2026-07-16T12:00:03.000Z",
    });

    const fresh = buildHelixRealtimeStagePlayContextPack({
      realtimeSessionId: "realtime:party",
      threadId,
      nowMs,
    });
    expect(fresh.environment_situation).toEqual([
      expect.objectContaining({
        summary: "Situation: Two players are near a village.",
        evidence_refs: expect.arrayContaining(["world-event:own"]),
      }),
    ]);
    expect(fresh.evidence_refs).toContain("world-event:own");
    expect(JSON.stringify(fresh)).not.toContain("A player is in the Nether");
    expect(JSON.stringify(fresh)).not.toContain("world-event:other");
    expect(fresh.limits.max_environment_lines).toBe(4);
    expect(fresh.answer_authority).toBe(false);

    updateLiveAnswerEnvironment({
      environment_id: own.environment_id,
      reason: "source_event",
      line_values: {
        resources: {
          value: "Nearby chest label password=sample-private-value",
          evidence_refs: ["world-event:chest", "key-abcdefghijklmnop123456"],
        },
      },
      now: "2026-07-16T12:00:04.000Z",
    });
    const redacted = buildHelixRealtimeStagePlayContextPack({
      realtimeSessionId: "realtime:party",
      threadId,
      nowMs,
    });
    expect(redacted.environment_situation.some((line) => line.summary.includes("[redacted]"))).toBe(true);
    expect(JSON.stringify(redacted)).not.toContain("sample-private-value");
    expect(JSON.stringify(redacted)).not.toContain("key-abcdefghijklmnop123456");

    const stale = buildHelixRealtimeStagePlayContextPack({
      realtimeSessionId: "realtime:party",
      threadId,
      nowMs: nowMs + 3 * 60_000,
    });
    expect(stale.environment_situation).toEqual([]);
    expect(stale.rejected_refs).toContainEqual({
      ref: `environment:${own.environment_id}:situation`,
      reason: "stale",
    });
  });

  it("does not use the default Minecraft room for an incomplete room thread", () => {
    const nowMs = Date.parse("2026-07-16T12:00:05.000Z");
    const environment = createLiveAnswerEnvironment({
      thread_id: "helix-ask:room:",
      created_turn_id: "turn:incomplete",
      objective: "Wrong default room",
      room_id: "room:minecraft-minehut",
      now: "2026-07-16T12:00:00.000Z",
    }).environment;
    updateLiveAnswerEnvironment({
      environment_id: environment.environment_id,
      reason: "source_event",
      line_values: {
        situation: {
          value: "An unrelated Minecraft world is active.",
          evidence_refs: ["world-event:unrelated"],
        },
      },
      now: "2026-07-16T12:00:01.000Z",
    });
    const pack = buildHelixRealtimeStagePlayContextPack({
      realtimeSessionId: "realtime:incomplete-room",
      threadId: "helix-ask:room:",
      nowMs,
    });
    expect(pack.environment_situation).toEqual([]);
    expect(JSON.stringify(pack)).not.toContain("An unrelated Minecraft world");
  });
});
