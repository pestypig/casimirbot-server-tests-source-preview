import { afterEach, describe, expect, it } from "vitest";
import { routeSituationContextTurn } from "../services/helix-ask/situation-context-turn-router";
import { recordLiveSourceObservation, resetLiveSourceObservationStoreForTest } from "../services/live-source/live-source-observation-store";
import { resetStagePlaySourceRouteOverridesForTest, upsertStagePlaySourceRouteOverride } from "../services/situation-room/stage-play-source-window";
import { analyzeVisualFrame, recordVisualFrame, resetVisualSnapshotStoreForTest, startVisualSnapshotSource } from "../services/situation-room/visual-snapshot-store";

afterEach(() => {
  resetLiveSourceObservationStoreForTest();
  resetStagePlaySourceRouteOverridesForTest();
  resetVisualSnapshotStoreForTest();
});

describe("Stage Play visual turn provenance", () => {
  it.each([true, false])("preserves observation references only for a selected narrative graph: %s", (selected) => {
    const threadId = "test:stage-play-turn-provenance";
    const sourceId = "visual_source:turn-provenance";
    const now = new Date().toISOString();
    startVisualSnapshotSource({ thread_id: threadId, source_id: sourceId, status: "active", source_surface: "browser_tab" });
    recordVisualFrame({ thread_id: threadId, source_id: sourceId, frame_id: "visual_frame:provenance", image_ref: "ephemeral://synthetic-frame", ts: now });
    analyzeVisualFrame({
      thread_id: threadId, source_id: sourceId, frame_id: "visual_frame:provenance",
      evidence_id: "visual_evidence:provenance", summary: "A synthetic scene shows a marked waypoint.",
      detected_objects: ["marked waypoint"],
    });
    const observationRefs = ["live_source_observation:provenance-1", "live_source_observation:provenance-2"];
    for (const [index, observationId] of [...observationRefs, "live_source_observation:other-thread"].entries()) {
      recordLiveSourceObservation({
        schema: "helix.live_source_observation.v1", observation_id: observationId,
        thread_id: index === 2 ? "test:other-thread" : threadId, source_id: sourceId,
        room_id: null, source_kind: "screen_capture", event_kind: "visual_summary",
        observed_at: now, freshness: { status: "fresh", age_ms: 0 },
        provenance: { adapter: "test.synthetic", confidence: "high" },
        compact_summary: "Synthetic waypoint observation.", evidence_refs: [],
        assistant_answer: false, raw_content_included: false,
      });
    }
    upsertStagePlaySourceRouteOverride({
      threadId, sourceId, modality: "visual_frame", routeTo: "narrative_stage_play",
      selectedForStagePlay: selected, evidenceRefs: ["visual_evidence:provenance"],
    });
    // The synthetic screen observation is a separate modality; keep its route in
    // the same selection state so an unselected source cannot opt itself in.
    upsertStagePlaySourceRouteOverride({
      threadId, sourceId, modality: "screen_capture", routeTo: "narrative_stage_play",
      selectedForStagePlay: selected, evidenceRefs: [],
    });
    const result = routeSituationContextTurn({
      threadId, promptText: "What is currently visible in the active visual source?",
      turnId: "test:provenance-turn", submittedAt: now, answerStartedAt: now,
    });
    const selection = result.situation_evidence_selection;
    expect(selection.answerable).toBe(true);
    expect(selection.selected_observation_refs).toEqual(expect.arrayContaining(["visual_evidence:provenance", "visual_frame:provenance"]));
    expect(selection.selected_observation_refs).not.toContain("live_source_observation:other-thread");
    expect(selection.selected_observation_refs.length).toBeLessThanOrEqual(12);
    expect(selection.raw_content_included).toBe(false);
    if (selected) {
      expect(selection.selected_interpretation_graph_refs[0]).toMatch(/^stage_play_badge_graph:/);
      expect(selection.selected_observation_refs).toEqual(expect.arrayContaining(observationRefs));
    } else {
      expect(selection.selected_interpretation_graph_refs).toEqual([]);
      expect(selection.selected_observation_refs).not.toEqual(expect.arrayContaining(observationRefs));
    }
  });
});

