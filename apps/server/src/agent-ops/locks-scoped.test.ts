import { describe, it, expect } from "vitest";
import { LockManager } from "./locks";
describe("scoped tool locks", () => {
    it("permits a tool inside its own task workspace, excludes siblings and preserves the parent lock", () => {
        const locks = new LockManager();
        expect(locks.tryAcquire(["workspace:/work"], { taskId: "parent", agentId: "agent" }).ok).toBe(true);
        expect(locks.tryAcquire(["file:/work/scene.tsrct"], { taskId: "op1", agentId: "agent", parentTaskId: "parent" }).ok).toBe(true);
        expect(locks.tryAcquire(["file:/work/scene.tsrct"], { taskId: "op2", agentId: "agent", parentTaskId: "parent" }).ok).toBe(false);
        locks.releaseOwner("op1");
        expect(locks.heldBy("parent")).toHaveLength(1);
    });
});
