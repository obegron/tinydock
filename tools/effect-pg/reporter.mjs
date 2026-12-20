// Use worker timestamps. The Vitest coordinator can receive results in batches.
export default class TestTimings {
  onTestCaseResult(test) {
    const timing = test.diagnostic();
    if (!timing) return;
    const { startTime, duration } = timing;
    console.error("[pg-test]", JSON.stringify({ name: test.fullName, startTime, duration }));
  }
}
