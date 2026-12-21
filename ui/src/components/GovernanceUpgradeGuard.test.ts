/**
 * Seam guard for the fork's AI Governance feature. These are the places where upstream-owned UI files carry a
 * governance hook (found with `git diff --stat upstream/master...HEAD -- ui/src`, minus the Governance* files).
 * After an upstream merge, a failure here names the file whose hook was lost.
 */
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { governanceApi } from "@/api/governance";
import { applyCompanyPrefix, isBoardPathWithoutPrefix } from "@/lib/company-routes";
import { queryKeys } from "@/lib/queryKeys";
import * as settingsSection from "./GovernanceSettingsSection";

const uiSrc = fileURLToPath(new URL("..", import.meta.url));
const read = (relative: string) => readFileSync(`${uiSrc}${relative}`, "utf8");

describe("governance seams in upstream-owned UI files", () => {
  it("the app router still routes /governance to GovernanceDashboard, and the unprefixed form redirects", () => {
    const app = read("App.tsx");
    expect(app, "App router lost the lazy GovernanceDashboard import (ui/src/App.tsx): the AI Governance page would not load after an upstream merge")
      .toMatch(/const GovernanceDashboard = lazy\(\(\) => import\("\.\/pages\/GovernanceDashboard"\)[^;]*module\.GovernanceDashboard/);
    expect(app, "App router lost the /governance route (ui/src/App.tsx): the AI Governance page would 404 after an upstream merge")
      .toMatch(/<Route path="governance" element=\{<GovernanceDashboard \/>\} \/>/);
    expect(app, "App router lost the unprefixed /governance redirect (ui/src/App.tsx): links without a company prefix would 404")
      .toMatch(/<Route path="governance" element=\{<UnprefixedBoardRedirect \/>\} \/>/);
  });

  it("/governance is a board route root, so company prefixes are applied to it", () => {
    expect(isBoardPathWithoutPrefix("/governance"), "BOARD_ROUTE_ROOTS lost \"governance\" (ui/src/lib/company-routes.ts): /governance would not be treated as a company page")
      .toBe(true);
    expect(applyCompanyPrefix("/governance", "ACME"), "company-routes no longer prefixes /governance (ui/src/lib/company-routes.ts)").toBe("/ACME/governance");
  });

  it.each(["Sidebar.tsx", "Sidebar.production.tsx", "CoordinatorSidebar.tsx"])("%s still shows the AI Governance entry behind useGovernanceEnabled", file => {
    const source = read(`components/${file}`);
    expect(source, `${file} lost the useGovernanceEnabled import (ui/src/components/${file}): the AI Governance entry cannot be shown`)
      .toMatch(/import \{ useGovernanceEnabled \} from "\.\/GovernanceSettingsSection"/);
    expect(source, `${file} lost the AI Governance sidebar entry (ui/src/components/${file}): owners could not reach /governance after an upstream merge`)
      .toMatch(/<SidebarNavItem[^>]*to="\/governance"[^>]*label="AI Governance"/);
    expect(source, `${file} no longer gates the AI Governance entry on useGovernanceEnabled (ui/src/components/${file})`)
      .toMatch(/useGovernanceEnabled\(\w+\)/);
  });

  it("company settings still renders the governance section", () => {
    expect(read("pages/CompanySettings.tsx"),
      "CompanySettings lost <GovernanceSettingsSection> (ui/src/pages/CompanySettings.tsx): the owner could not turn governance on")
      .toMatch(/<GovernanceSettingsSection [^>]*companyId=/);
  });

  it("the settings section still exports what the sidebars and tests rely on", () => {
    for (const name of ["useGovernanceEnabled", "REQUEST_LABELS", "GovernanceSettingsSection", "invalidateAfterGovernanceApply"] as const) {
      expect(settingsSection[name], `GovernanceSettingsSection no longer exports ${name} (ui/src/components/GovernanceSettingsSection.tsx)`).toBeDefined();
    }
  });
});

describe("governance API client and query keys", () => {
  const governanceSources = [
    ...readdirSync(uiSrc + "components").filter(file => /^Governance.*\.tsx$/.test(file) && !file.includes(".test.")).map(file => `components/${file}`),
    "pages/GovernanceDashboard.tsx", "components/InteractionGovernancePanel.tsx",
    "components/Sidebar.tsx", "components/Sidebar.production.tsx", "components/CoordinatorSidebar.tsx", "pages/CompanySettings.tsx",
  ];

  it("governanceApi still exports every function the governance UI calls", () => {
    const used = new Map<string, string>();
    for (const file of governanceSources) {
      for (const match of read(file).matchAll(/governanceApi\.(\w+)/g)) used.set(match[1]!, file);
    }
    expect(used.size, "Found no governanceApi calls: the guard's source list is out of date (ui/src/components/GovernanceUpgradeGuard.test.ts)").toBeGreaterThan(10);
    for (const [name, file] of used) {
      expect(typeof (governanceApi as Record<string, unknown>)[name],
        `ui/src/api/governance.ts no longer exports governanceApi.${name}, which ui/src/${file} calls`).toBe("function");
    }
  });

  it("every queryKeys entry the governance UI reads still exists", () => {
    const keys = queryKeys as unknown as Record<string, Record<string, unknown>>;
    const used = new Map<string, string>();
    for (const file of governanceSources.filter(item => /Governance|InteractionGovernance/.test(item))) {
      for (const match of read(file).matchAll(/queryKeys\.(\w+)\.(\w+)/g)) used.set(`${match[1]}.${match[2]}`, file);
    }
    expect(used.size, "Found no queryKeys uses: the guard's source list is out of date (ui/src/components/GovernanceUpgradeGuard.test.ts)").toBeGreaterThan(0);
    for (const [key, file] of used) {
      const [group, name] = key.split(".") as [string, string];
      expect(typeof keys[group]?.[name], `queryKeys.${key} is gone from ui/src/lib/queryKeys.ts but ui/src/${file} still uses it`).toBe("function");
    }
  });
});
