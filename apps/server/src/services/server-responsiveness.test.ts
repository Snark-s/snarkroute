import { expect, it } from "vitest";
import { HANG_MS, serverResponsiveness } from "./server-responsiveness";

it("measures the longest silence of this process and forgets it after the reading", async () => {
  expect(serverResponsiveness()).toEqual({ state: "ok" });
  await new Promise(done => setTimeout(done, 150));
  for (const until = Date.now() + 400; Date.now() < until;) { /* the server answers nobody */ }
  await new Promise(done => setTimeout(done, 150));
  const reading = serverResponsiveness();
  expect(reading.longestMs).toBeGreaterThan(250);
  expect(reading.state).toBe("ok");
  await new Promise(done => setTimeout(done, 200));
  expect(serverResponsiveness().longestMs).toBeLessThan(250);
  expect(HANG_MS).toBe(5000);
});
