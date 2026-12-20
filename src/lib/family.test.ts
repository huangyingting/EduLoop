import { describe, expect, it } from "vitest";
import { activeLearnerSelection } from "./family";

describe("active learner selection", () => {
  it("ignores malformed cookie encodings", () => {
    const request = new Request("http://localhost/", { headers: { cookie: "eduloop-learner=%E0%A4%A" } });
    expect(activeLearnerSelection(request)).toBeNull();
  });
});
