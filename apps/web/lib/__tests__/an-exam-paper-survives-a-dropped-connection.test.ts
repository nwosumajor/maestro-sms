// The exam room keeps every answer on the device first. These are the rules that
// decide what the pupil SEES and what is SENT — each one a way a paper could
// otherwise lose an answer, or show one the school does not hold.
import { memoryStore } from "@/lib/offline/store";
import { loadExamLog, markSynced, merged, record, saveExamLog, unsynced } from "@/lib/offline/exam-log";

describe("an exam paper survives a dropped connection", () => {
  it("every answer is kept and unsent until the school confirms THAT answer", () => {
    let log = record({}, { questionId: "q1", choiceIndex: 2, at: "2026-12-16T09:00:00.000Z" });
    log = record(log, { questionId: "q2", text: "Photosynthesis is…", at: "2026-12-16T09:01:00.000Z" });
    expect(unsynced(log).map((e) => e.questionId)).toEqual(["q1", "q2"]);
    const sent = unsynced(log);
    // The pupil changes q1 WHILE the sync is in flight.
    log = record(log, { questionId: "q1", choiceIndex: 3, at: "2026-12-16T09:02:00.000Z" });
    log = markSynced(log, sent);
    // q2 is confirmed; q1's NEWER answer was not the one sent, so it stays unsent.
    expect(unsynced(log).map((e) => [e.questionId, e.choiceIndex])).toEqual([["q1", 3]]);
  });

  it("the screen shows the server's copy with UNCONFIRMED answers over it — never a confirmed one the server has replaced", () => {
    let log = record({}, { questionId: "q1", choiceIndex: 1, at: "2026-12-16T09:00:00.000Z" });
    log = markSynced(log, unsynced(log)); // confirmed…
    log = record(log, { questionId: "q2", choiceIndex: 0, at: "2026-12-16T09:05:00.000Z" }); // …and one still on the device
    // The server meanwhile holds a NEWER q1 (given on another device).
    const shown = merged({ answers: { q1: 3 }, theoryAnswers: {} }, log);
    expect(shown.answers).toEqual({ q1: 3, q2: 0 });
  });

  it("the log belongs to the pupil who wrote it", async () => {
    const store = memoryStore();
    await saveExamLog("sit-1", "pupil-a", record({}, { questionId: "q1", choiceIndex: 1, at: "2026-12-16T09:00:00.000Z" }), store);
    expect(Object.keys(await loadExamLog("sit-1", "pupil-a", store))).toEqual(["q1"]);
    expect(await loadExamLog("sit-1", "pupil-b", store)).toEqual({});
  });
});
