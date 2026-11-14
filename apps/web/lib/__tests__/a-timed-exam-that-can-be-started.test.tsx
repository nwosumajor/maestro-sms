// A TIMED EXAM HAD NO START. The server refuses to submit one that was never
// started, no screen started it, and the screen discarded the refusal — so a
// pupil wrote an answer, pressed Submit, and nothing happened.
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { AssessmentTaker } from "@/components/assessment/AssessmentTaker";

jest.mock("@/components/assessment/AssessmentAnswerField", () => ({
  AssessmentAnswerField: () => <textarea aria-label="answer" />,
}));

const integrity = {
  apiBaseUrl: "/api/sms",
  assessmentId: "a1",
  submissionId: "s1",
  integrityEnabled: false,
  consentGranted: false,
  exempt: false,
  toggles: { pasteCapture: false, focusTracking: false, typingCadence: false },
};
const props = { assessmentTitle: "Maths", timeRemainingLabel: "—", initialContent: "", integrity };
const json = (status: number, body: unknown) => ({ ok: status < 400, status, json: async () => body, text: async () => JSON.stringify(body) });

afterEach(() => jest.restoreAllMocks());

describe("a timed exam", () => {
  it("offers Start, not an answer box, until it has begun — and then starts the server's clock", async () => {
    const deadline = new Date(Date.now() + 30 * 60_000).toISOString();
    const f = jest.fn().mockResolvedValue(json(200, { startedAt: new Date().toISOString(), deadline }));
    global.fetch = f as never;
    render(<AssessmentTaker {...props} exam={{ durationMinutes: 30, deadline: null }} />);
    expect(screen.queryByLabelText("answer")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Start exam" }));
    await screen.findByLabelText("answer");
    expect(f.mock.calls[0][0]).toBe("/api/sms/assessments/a1/submissions/s1/start");
  });

  it("goes straight to the answer when already started — re-opening does not restart the clock", () => {
    global.fetch = jest.fn() as never;
    render(<AssessmentTaker {...props} exam={{ durationMinutes: 30, deadline: new Date(Date.now() + 60_000).toISOString() }} />);
    expect(screen.getByLabelText("answer")).toBeTruthy();
    expect(global.fetch).not.toHaveBeenCalled();
  });

  // Nothing is submitted FOR the pupil, so an expired clock must say so — and
  // must leave Submit usable, because the device's clock is not the server's.
  it("says when time is up, and still lets the pupil submit", () => {
    global.fetch = jest.fn() as never;
    render(<AssessmentTaker {...props} exam={{ durationMinutes: 30, deadline: new Date(Date.now() - 5_000).toISOString() }} />);
    expect(screen.getByRole("status").textContent).toContain("time is up");
    expect((screen.getByRole("button", { name: "Submit" }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("warns in the last minute, and not before", () => {
    global.fetch = jest.fn() as never;
    const { unmount } = render(<AssessmentTaker {...props} exam={{ durationMinutes: 30, deadline: new Date(Date.now() + 30_000).toISOString() }} />);
    expect(screen.getByRole("status").textContent).toContain("Less than a minute");
    unmount();
    render(<AssessmentTaker {...props} exam={{ durationMinutes: 30, deadline: new Date(Date.now() + 600_000).toISOString() }} />);
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("says why it could not start", async () => {
    global.fetch = jest.fn().mockResolvedValue(json(400, { message: "This exam has not opened yet" })) as never;
    render(<AssessmentTaker {...props} exam={{ durationMinutes: 30, deadline: null }} />);
    fireEvent.click(screen.getByRole("button", { name: "Start exam" }));
    await screen.findByText("This exam has not opened yet");
  });
});

describe("any assessment", () => {
  it("SAYS why a submission was refused, rather than a button that does nothing", async () => {
    global.fetch = jest.fn().mockResolvedValue(json(400, { message: "Enter your answer before submitting" })) as never;
    render(<AssessmentTaker {...props} />);
    fireEvent.click(screen.getByRole("button", { name: "Submit" }));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("Enter your answer"));
  });
});
