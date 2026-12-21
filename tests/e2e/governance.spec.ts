import { randomUUID } from "node:crypto";
import { test, expect, request as pwRequest, type APIRequestContext, type Locator, type Page } from "@playwright/test";
import { createDb } from "../../packages/db/src/client.js";
import { governanceExperiments, heartbeatRuns, issueRecoveryActions, issues } from "../../packages/db/src/schema/index.js";
import { createLocalAgentJwt } from "../../server/src/agent-auth-jwt";
import { resolveDisposableE2eDatabaseUrl } from "./helpers/governance-disposable-db";

/**
 * E2E: owner-facing AI governance controls on the disposable e2e server.
 *
 * Runs only against the throwaway local_trusted instance that playwright.config.ts boots
 * (port PAPERCLIP_E2E_PORT, default 3199, embedded Postgres in a temp dir). It never
 * touches a developer or live instance.
 *
 * Seeding: companies, agents and the governance request go through the public APIs
 * (board session for the owner, a minted agent JWT for the proposing agent). Rows that
 * have no public creation path in a fresh instance (the proposing agent's running
 * heartbeat run, a provider-limit recovery incident and a proposed experiment) are
 * inserted into the disposable database, like the governance integration tests do.
 *
 * Covered: mode change and emergency stop in company settings, the AI Governance sidebar entry that appears once a
 * mode is on, policy edit and save through the policy builder (and the revision history), the health panel,
 * pending request with reason and scope, native approval in the native UI then owner apply, retirement reinstate,
 * recovery cancel control, experiment stop, history filters, and native company settings with governance disabled.
 * Everything past the mode and emergency stop lives on the AI Governance page (/<prefix>/governance), one tab each.
 */

const PORT = Number(process.env.PAPERCLIP_E2E_PORT ?? 3199);
const BASE_URL = `http://127.0.0.1:${PORT}`;
const RETIRE_REASON = "E2E: duties moved to the helper agent.";

type Db = ReturnType<typeof createDb>;
type Company = { id: string; issuePrefix: string };
type Agent = { id: string; name: string };

function disposableDb(): Db {
  return createDb(resolveDisposableE2eDatabaseUrl(process.env.PAPERCLIP_E2E_SERVER_CONFIG, PORT));
}

/** Before seeding, prove the database is the one behind BASE_URL: the company just created through the API must be in it. */
async function assertSameInstance(db: Db, companyId: string) {
  const rows = await db.$client<{ id: string }[]>`select id from companies where id = ${companyId}`;
  if (rows.length !== 1) throw new Error("Refusing to seed: the e2e database is not the one serving BASE_URL");
}

async function json<T>(response: Awaited<ReturnType<APIRequestContext["get"]>>, label: string): Promise<T> {
  if (!response.ok()) throw new Error(`${label} → ${response.status()}: ${await response.text()}`);
  return await response.json() as T;
}

async function createCompany(board: APIRequestContext, name: string): Promise<Company> {
  return json<Company>(await board.post(`${BASE_URL}/api/companies`, { data: { name } }), "POST /api/companies");
}

async function hireAgent(board: APIRequestContext, companyId: string, name: string): Promise<Agent> {
  const hire = await json<{ agent: Agent; approval?: { id: string } | null }>(
    await board.post(`${BASE_URL}/api/companies/${companyId}/agent-hires`, {
      data: {
        name, role: "engineer", title: name, adapterType: "process",
        adapterConfig: { command: process.execPath, args: ["-e", "process.stdout.write('done\\n')"] },
        runtimeConfig: { heartbeat: { enabled: false, intervalSec: 0 } },
      },
    }), "POST agent-hires");
  if (hire.approval) {
    await json(await board.post(`${BASE_URL}/api/approvals/${hire.approval.id}/approve`, {
      data: { decisionNote: "Approved for governance e2e setup." },
    }), "approve hire");
  }
  return hire.agent;
}

/** Opens one tab of the AI Governance page and returns the page (its panels are found by their region names). */
async function openGovernance(page: Page, company: Company, tab: string): Promise<Page> {
  await page.goto(`${BASE_URL}/${company.issuePrefix}/governance${tab === "overview" ? "" : `?tab=${tab}`}`);
  await expect(page.locator("#main-content").getByRole("heading", { name: "AI Governance", level: 1 })).toBeVisible({ timeout: 30_000 });
  return page;
}

async function openSettings(page: Page, company: Company): Promise<Locator> {
  await page.goto(`${BASE_URL}/${company.issuePrefix}/company/settings`);
  const section = page.getByRole("region", { name: "AI governance" });
  await expect(section.getByLabel("Governance mode")).toBeVisible({ timeout: 30_000 });
  return section;
}

test.describe("AI governance owner controls", () => {
  let board: APIRequestContext;
  let db: Db;
  const companies: string[] = [];

  test.beforeAll(async () => {
    board = await pwRequest.newContext({ baseURL: BASE_URL });
    const health = await json<{ deploymentMode?: string }>(await board.get(`${BASE_URL}/api/health`), "GET /api/health");
    if (health.deploymentMode !== "local_trusted") throw new Error(`Governance e2e needs local_trusted, got ${health.deploymentMode}`);
    db = disposableDb();
  });

  test.afterAll(async () => {
    for (const id of companies) await board.delete(`${BASE_URL}/api/companies/${id}`).catch(() => {});
    await board?.dispose();
    await db?.$client.end({ timeout: 1 }).catch(() => {});
  });

  test("owner drives mode, emergency stop, policy, approval-gated apply, recovery, retirement, experiments and history", async ({ page }) => {
    test.setTimeout(240_000);
    const company = await createCompany(board, `E2E-Governance-${Date.now()}`);
    companies.push(company.id);
    await assertSameInstance(db, company.id);
    const worker = await hireAgent(board, company.id, "Gov Worker");
    const helper = await hireAgent(board, company.id, "Gov Helper");
    const governance = `${BASE_URL}/api/companies/${company.id}/governance`;
    const policy = async () => json<{ revision: number; policy: Record<string, unknown> }>(await board.get(governance), "GET governance");

    const section = await openSettings(page, company);

    await test.step("mode change to approval", async () => {
      await expect(section.getByLabel("Governance mode")).toHaveValue("disabled");
      await section.getByLabel("Governance mode").selectOption("approval");
      await expect(section.getByText("Revision 1", { exact: true }).first()).toBeVisible();
      expect((await policy()).policy).toMatchObject({ mode: "approval", emergencyStop: false });
      // Turning governance on adds a link from settings to the AI Governance page.
      await expect(section.getByRole("link", { name: /Open AI Governance/ })).toBeVisible();
    });

    await test.step("emergency stop on and off", async () => {
      await section.getByRole("button", { name: "Stop automatic provider retries" }).click();
      await expect(section.getByRole("button", { name: "Allow future automatic retries" })).toBeVisible();
      expect((await policy())).toMatchObject({ revision: 2, policy: { emergencyStop: true } });
      await section.getByRole("button", { name: "Allow future automatic retries" }).click();
      await expect(section.getByRole("button", { name: "Stop automatic provider retries" })).toBeVisible();
      expect((await policy())).toMatchObject({ revision: 3, policy: { emergencyStop: false } });
    });

    await test.step("policy edit then save", async () => {
      // Settings has its own sidebar; the app sidebar on the AI Governance page carries the entry.
      await page.getByRole("region", { name: "AI governance" }).getByRole("link", { name: /Open AI Governance/ }).click();
      await expect(page.locator("#main-content").getByRole("heading", { name: "AI Governance", level: 1 })).toBeVisible({ timeout: 30_000 });
      await expect(page.getByRole("link", { name: "AI Governance", exact: true })).toBeVisible();
      await openGovernance(page, company, "policy");
      const section = page;
      // The policy builder edits the same draft as the advanced JSON editor.
      await page.getByRole("region", { name: "Protections" }).getByRole("group", { name: "Protected agents" })
        .getByRole("button", { name: "Choose agents…" }).click();
      const picker = page.getByRole("dialog", { name: "Agents that can never be retired" });
      await picker.getByRole("checkbox", { name: "Gov Helper · Engineer" }).click();
      await picker.getByRole("button", { name: "Done" }).click();
      await page.getByText("Advanced: edit as JSON").click();
      const editor = section.getByLabel("Governance policy JSON");
      await expect(editor).toHaveValue(new RegExp(`"protectedAgentIds": \\[\\s*"${helper.id}"`));
      await expect(editor).toHaveValue(/"mode": "approval"/);
      // Nothing is written until Save; a save without side effects needs no confirmation.
      expect((await policy()).revision).toBe(3);
      await section.getByRole("button", { name: "Save", exact: true }).click();
      await expect(section.getByText("Revision 4", { exact: true }).first()).toBeVisible();
      expect((await policy()).policy).toMatchObject({ protectedAgentIds: [helper.id] });
      // Policy revision history lists the saved revision with its field change.
      const revisions = section.getByRole("region", { name: "Policy revision history" });
      await expect(revisions.getByLabel("Changes in revision 4")).toContainText("protectedAgentIds");
      await expect(revisions.getByLabel("Changes in revision 2")).toContainText("emergencyStop");
    });

    await test.step("governance health panel renders real data", async () => {
      await openGovernance(page, company, "overview");
      const health = page.getByRole("region", { name: "Governance health" });
      await expect(health).toContainText("Status:");
      await expect(health).toContainText("mode approval");
      await expect(health.getByLabel("Governance health metrics")).toBeVisible();
    });

    let requestId = "";
    await test.step("agent files a soft retirement; owner sees it pending with reason and scope", async () => {
      // The proposing agent needs an authenticated running heartbeat run (agentContext in routes/governance.ts).
      const [run] = await db.insert(heartbeatRuns).values({ companyId: company.id, agentId: worker.id, status: "running" }).returning();
      const token = createLocalAgentJwt(worker.id, company.id, "process", run!.id);
      expect(token).toBeTruthy();
      // drizzle-orm is not resolvable from tests/: plain reads and updates go through the postgres client.
      const [row] = await db.$client<{ lifecycle_version: number }[]>`select lifecycle_version from agents where id = ${worker.id}`;
      const agentApi = await pwRequest.newContext({ baseURL: BASE_URL, extraHTTPHeaders: { Authorization: `Bearer ${token}` } });
      try {
        const submitted = await json<{ id: string; state: string; approvalId: string | null }>(
          await agentApi.post(`${governance}/agent-requests`, { data: {
            action: "agent_soft_retire", targetAgentId: worker.id, expectedLifecycleVersion: row!.lifecycle_version,
            reason: RETIRE_REASON, idempotencyKey: randomUUID(),
          } }), "POST agent-requests");
        expect(submitted).toMatchObject({ state: "awaiting_approval" });
        expect(submitted.approvalId).toBeTruthy();
        requestId = submitted.id;
      } finally {
        await agentApi.dispose();
        await db.$client`update heartbeat_runs set status = 'succeeded', finished_at = now() where id = ${run!.id}`;
      }

      const requests = await openGovernance(page, company, "requests");
      await requests.getByRole("button", { name: "Refresh requests" }).click();
      const item = requests.locator("div.border-b").filter({ hasText: "Soft-retire agent" });
      await expect(item).toContainText("awaiting approval");
      await item.getByText("Request details").click();
      await expect(item).toContainText(RETIRE_REASON);
      await expect(item).toContainText(`agent ${worker.id.slice(0, 8)}`);
      await expect(item.getByLabel("Request parameters")).toContainText(RETIRE_REASON);
      await expect(item.getByRole("button", { name: "Apply approved request" })).toHaveCount(0);
    });

    await test.step("owner approves in the native approval UI, then applies in governance", async () => {
      const item = page.locator("div.border-b").filter({ hasText: "Soft-retire agent" });
      await item.getByRole("link", { name: "Open approval" }).click();
      await page.getByRole("button", { name: "Approve", exact: true }).click();
      await expect(page.getByRole("button", { name: "Approve", exact: true })).toHaveCount(0);

      const requestsTab = await openGovernance(page, company, "requests");
      const row = requestsTab.locator("div.border-b").filter({ hasText: "Soft-retire agent" });
      await expect(row).toContainText("authorized");
      await row.getByRole("button", { name: "Apply approved request" }).click();
      await expect(row).toContainText("succeeded");
      const requests = await json<Array<{ id: string; state: string }>>(await board.get(`${governance}/requests`), "GET requests");
      expect(requests.find(entry => entry.id === requestId)?.state).toBe("succeeded");
    });

    await test.step("retirement reinstate control", async () => {
      await openGovernance(page, company, "organization");
      const attention = page.getByRole("region", { name: "Needs your attention" });
      const row = attention.getByRole("list", { name: "Agents being retired" }).getByRole("listitem").filter({ hasText: "Gov Worker" });
      // Retiring while it holds open tasks; this worker holds none, so it is retired at once.
      await expect(row).toContainText(/Retiring|Retired/);
      await expect(row).toContainText(RETIRE_REASON);
      await row.getByRole("button", { name: "Reinstate" }).click();
      // A reinstated agent leaves the open list and is kept under "Reinstated agents".
      await expect(attention.getByRole("button", { name: "Reinstate Gov Worker" })).toHaveCount(0);
      await attention.getByRole("button", { name: /Reinstated agents/ }).click();
      await expect(attention.getByRole("list", { name: "Reinstated agents" }).getByRole("listitem").filter({ hasText: "Gov Worker" }))
        .toContainText("Reinstated");
      const [retirement] = await json<Array<{ id: string; state: string }>>(await board.get(`${governance}/retirements`), "GET retirements");
      expect(retirement?.state).toBe("reinstated");
      // A second reinstatement is refused and audited as a denied governance write (used by the history filter below).
      const again = await board.post(`${governance}/retirements/${retirement!.id}/reinstate`, { data: {} });
      expect(again.status()).toBe(409);
    });

    let incidentId = "";
    await test.step("recovery cancel control renders and cancels", async () => {
      const resetAt = new Date(Date.now() + 60 * 60_000).toISOString();
      const [issue] = await db.insert(issues).values({ companyId: company.id, title: "Provider limit (e2e)", status: "blocked",
        assigneeAgentId: helper.id }).returning();
      const [incident] = await db.insert(issueRecoveryActions).values({
        companyId: company.id, sourceIssueId: issue!.id, kind: "active_run_watchdog", ownerType: "system",
        cause: "native_provider_usage_limit", fingerprint: randomUUID(), nextAction: "Paperclip will retry after the provider reset.",
        attemptCount: 1, maxAttempts: 3, evidence: { runId: randomUUID(), providerLimitResetAt: resetAt, providerLimitAutomatic: true },
      }).returning();
      incidentId = incident!.id;

      const recovery = await openGovernance(page, company, "recovery");
      const recoveryItem = recovery.locator("li").filter({ hasText: "Paperclip will retry after the provider reset." });
      await expect(recoveryItem).toContainText(/reset/);
      const details = recoveryItem.getByLabel("Recovery incident details");
      await expect(details).toContainText("Attempts");
      await expect(details).toContainText("1 of 3");
      const cancel = recoveryItem.getByRole("button", { name: "Cancel automatic retry" });
      await expect(cancel).toBeVisible();
      await cancel.click();
      await expect(cancel).toHaveCount(0);
      const incidents = await json<Array<{ id: string; automatic: boolean; state: string; nextRetryAt: string | null; nextAction: string | null; outcome: { state: string; reason: string | null } | null }>>(
        await board.get(`${governance}/recovery`), "GET recovery");
      // The incident stays listed, no longer automatic, with the owner's cancellation recorded.
      const after = incidents.find(entry => entry.id === incidentId);
      expect(after).toMatchObject({ automatic: false, nextRetryAt: null,
        outcome: { state: "cancelled", reason: "company_owner_cancelled" } });
      expect(after?.nextAction).toContain("The company owner cancelled automatic recovery.");
      const audit = await db.$client<{ actor_type: string }[]>`
        select actor_type from activity_log where company_id = ${company.id}
          and action = 'governance.recovery_cancelled' and details->>'actionId' = ${incidentId}`;
      expect(audit.map(entry => entry.actor_type)).toEqual(["user"]);
    });

    await test.step("experiment stop control", async () => {
      await db.insert(governanceExperiments).values({
        companyId: company.id, agentId: helper.id, state: "proposed", hypothesis: "E2E hypothesis: a smaller skill set is faster.",
        adapterType: "process", candidatePatch: { desiredSkills: [] }, candidateHash: "e".repeat(64), primaryMetric: "success_rate",
        minSample: 5, maxDurationHours: 24, maxCostCents: 500, rollbackPlan: "Restore the previous skills.", proposedByAgentId: helper.id,
      });
      const improvement = await openGovernance(page, company, "improvement");
      const experiments = improvement.getByRole("region", { name: "Experiments" });
      await expect(experiments).toContainText("Waiting for approval to start");
      await experiments.getByRole("button", { name: /Stop the experiment/ }).click();
      await expect(experiments).toContainText("Stopped");
      await expect(experiments.getByRole("button", { name: /Stop the experiment/ })).toHaveCount(0);
      const [stopped] = await db.$client<{ state: string }[]>`
        select state from governance_experiments where company_id = ${company.id} and agent_id = ${helper.id}`;
      expect(stopped?.state).toBe("stopped");
    });

    await test.step("history filters", async () => {
      await openGovernance(page, company, "history");
      const history = page.getByRole("region", { name: "Organizational history" });
      await history.getByRole("button", { name: "Refresh history" }).click();
      const filters = history.getByRole("toolbar", { name: "History filters" });
      await filters.getByLabel("Filter history by outcome").selectOption("applied");
      await expect(history.locator("li").filter({ hasText: "agent soft retire" }).first()).toContainText("applied");
      await expect(history.locator("li").filter({ hasText: "governance.request_denied" })).toHaveCount(0);

      await filters.getByLabel("Filter history by outcome").selectOption("denied");
      await expect(history.locator("li").filter({ hasText: "governance.request_denied" }).first()).toContainText("retirement reinstate");
      await expect(history.locator("li").filter({ hasText: "agent soft retire" })).toHaveCount(0);

      await filters.getByLabel("Filter history by exact kind or action").fill("agent_set_model");
      await expect(history.getByText(/No entries match these filters/)).toBeVisible();
      await filters.getByRole("button", { name: "Clear filters" }).click();
      await expect(history.locator("li").filter({ hasText: "agent soft retire" }).first()).toBeVisible();
    });
  });

  test("with governance disabled the native company settings still work", async ({ page }) => {
    const company = await createCompany(board, `E2E-Governance-Off-${Date.now()}`);
    companies.push(company.id);
    const section = await openSettings(page, company);
    await expect(section.getByLabel("Governance mode")).toHaveValue("disabled");
    // Disabled: no governed panels, requests or recovery are shown.
    await expect(section.getByRole("heading", { name: "Governance requests" })).toHaveCount(0);
    await expect(section.getByRole("heading", { name: "Runtime recovery" })).toHaveCount(0);
    // Disabled: settings offers the setup link instead of the page link.
    await expect(section.getByRole("link", { name: /Set up AI Governance/ })).toBeVisible();

    const companyUrl = `${BASE_URL}/api/companies/${company.id}`;
    const read = async () => json<{ description: string | null; requireBoardApprovalForNewAgents: boolean }>(
      await board.get(companyUrl), "GET company");
    const before = await read();
    await page.getByTestId("company-settings-team-approval-toggle").click();
    await expect.poll(async () => (await read()).requireBoardApprovalForNewAgents).toBe(!before.requireBoardApprovalForNewAgents);

    const description = `Native settings with governance off ${Date.now()}`;
    // Native Field labels are not bound to their input: the input is the label row's next sibling.
    await page.locator("label", { hasText: /^Description$/ }).locator("xpath=../..").locator("input").fill(description);
    // The first "Save changes" is the General section's; agent observability has its own.
    await page.getByRole("button", { name: "Save changes" }).first().click();
    await expect.poll(async () => (await read()).description).toBe(description);

    // Native saves never create a governance revision.
    expect(await json(await board.get(`${companyUrl}/governance`), "GET governance")).toMatchObject({ revision: 0, policy: { mode: "disabled" } });

    // The setup link opens the page in its off state, and the app sidebar has no AI Governance entry.
    await section.getByRole("link", { name: /Set up AI Governance/ }).click();
    await expect(page.getByText("Governance is off").first()).toBeVisible({ timeout: 30_000 });
    await expect(page.getByRole("link", { name: "Inbox" }).first()).toBeVisible();
    await expect(page.getByRole("link", { name: "AI Governance", exact: true })).toHaveCount(0);
  });
});
