// @vitest-environment jsdom

import { QueryClient } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";
import { queryKeys } from "@/lib/queryKeys";
import { invalidateAfterGovernanceApply } from "./GovernanceSettingsSection";

const AGENT_ID = "11111111-1111-4111-8111-111111111111";

function seeded() {
  const client = new QueryClient();
  client.setQueryData(["governance", "co", "requests"], []);
  client.setQueryData(queryKeys.agents.list("co"), [{ id: AGENT_ID, status: "idle" }]);
  client.setQueryData(queryKeys.agents.detail(AGENT_ID), { id: AGENT_ID });
  client.setQueryData(queryKeys.agents.skills(AGENT_ID), []);
  client.setQueryData(queryKeys.agents.list("other"), []);
  return client;
}

const stale = (client: QueryClient, key: readonly unknown[]) => client.getQueryState(key)?.isInvalidated ?? false;

describe("invalidateAfterGovernanceApply", () => {
  it("refreshes governance reads and the native agent data an agent change touches", async () => {
    const client = seeded();
    const spy = vi.spyOn(client, "invalidateQueries");
    await invalidateAfterGovernanceApply(client, "co", { target: { type: "agent", id: AGENT_ID } });
    expect(stale(client, ["governance", "co", "requests"])).toBe(true);
    expect(stale(client, queryKeys.agents.list("co"))).toBe(true);
    expect(stale(client, queryKeys.agents.detail(AGENT_ID))).toBe(true);
    expect(stale(client, queryKeys.agents.skills(AGENT_ID))).toBe(true);
    // Another company's agents are untouched.
    expect(stale(client, queryKeys.agents.list("other"))).toBe(false);
    expect(spy).toHaveBeenCalledTimes(4);
  });

  it("still refreshes the company agent list when the request is not an agent target or is unknown", async () => {
    const client = seeded();
    await invalidateAfterGovernanceApply(client, "co", { target: { type: "routine", id: AGENT_ID } });
    expect(stale(client, queryKeys.agents.list("co"))).toBe(true);
    expect(stale(client, queryKeys.agents.detail(AGENT_ID))).toBe(false);

    const unknown = seeded();
    await invalidateAfterGovernanceApply(unknown, "co", undefined);
    expect(stale(unknown, ["governance", "co", "requests"])).toBe(true);
    expect(stale(unknown, queryKeys.agents.list("co"))).toBe(true);
  });
});
