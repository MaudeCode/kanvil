import { expect, it } from "vite-plus/test";
import { agentName, eventAgent, requestAgent } from "./agents.ts";

// The User-Agent values are what each client sent on 2026-12-24.
it.each([
  [
    "Claude Code",
    { "User-Agent": "claude-code/2.1.357 (t3-code, agent-sdk/0.3.326)" },
    "claude",
    "Claude",
  ],
  ["Codex", { "User-Agent": "codex-mcp-client/0.180.0" }, "codex", "Codex"],
  [
    "a bridge that sends the header",
    { "User-Agent": "undici", "X-Kanvil-Agent": "Antigravity" },
    "antigravity",
    "Antigravity",
  ],
  // The header wins, and an agent without a symbol keeps the name it gave.
  [
    "a header over the client",
    { "User-Agent": "codex-mcp-client/0.180.0", "X-Kanvil-Agent": "Zed" },
    "Zed",
    "Zed",
  ],
  // An unusable header falls back to the client.
  [
    "an unusable header",
    { "User-Agent": "codex-mcp-client/0.180.0", "X-Kanvil-Agent": "<b>" },
    "codex",
    "Codex",
  ],
  ["an unknown client", { "User-Agent": "node" }, "agent", "Agent"],
  [
    "a name that is also an object member",
    { "X-Kanvil-Agent": "constructor" },
    "constructor",
    "constructor",
  ],
])("names the agent behind %s", (_, headers, agent, name) => {
  const sent = new Map(Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value]));
  expect(requestAgent({ get: (key) => sent.get(key.toLowerCase()) ?? null })).toBe(agent);
  expect(agentName(agent)).toBe(name);
});

it.each([
  ["a named credential", { source: { kind: "credential", id: "key", agent: "claude" } }, "claude"],
  [
    "a credential before agents were recorded",
    { source: { kind: "credential", id: "key" } },
    "agent",
  ],
  ["a repository webhook", { source: { kind: "credential", id: "repository:1" } }, null],
  ["a session", { source: { kind: "session", id: "user" } }, null],
  ["no source", {}, null],
])("reads the agent of an event from %s", (_, data, agent) => {
  expect(eventAgent({ data })).toBe(agent);
});
