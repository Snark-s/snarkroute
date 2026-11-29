import Fastify from "fastify";
import { describe, expect, it, vi } from "vitest";
import { registerWhiteRabbitRoutes } from "./white-rabbit";
import type { AgentOps } from "../agent-ops";
import type { AgentIdentity } from "../agent-ops/types";

describe("White Rabbit owner API", () => {
  it("refuses anonymous calls and invalid ids; only passes validated args", async () => {
    const app=Fastify();
    const run=vi.fn(async (args: string[]) => args[0] === "--list" ? { count: 0, items: [], errors: [] } : ["folder"]);
    registerWhiteRabbitRoutes(app, fn => async (req, reply) => {
      const identity = { kind: req.headers.authorization === "test-owner" ? "owner" : "anonymous" } as AgentIdentity;
      try { return await fn({} as AgentOps,identity,req,reply); } catch { return reply.code(401).send({error:"owner required"}); }
    }, identity=>{ if(identity.kind!=="owner") throw new Error("owner required"); },run);
    expect((await app.inject({url:"/api/agent-ops/white-rabbit"})).statusCode).toBe(401);
    expect(run).not.toHaveBeenCalled();
    const headers={authorization:"test-owner"};
    expect((await app.inject({url:"/api/agent-ops/white-rabbit",headers})).statusCode).toBe(200);
    expect((await app.inject({method:"POST",url:"/api/agent-ops/white-rabbit/prepare",headers,payload:{ids:["--help"]}})).statusCode).toBe(400);
    expect((await app.inject({method:"POST",url:"/api/agent-ops/white-rabbit/prepare",headers,payload:{ids:["1234567890abcdef","1234567890abcdef"]}})).json()).toEqual({ok:true,folders:["folder"]});
    expect(run.mock.calls).toEqual([[["--list"]],[["--prepare","1234567890abcdef"]]]);
    await app.close();
  });
});
