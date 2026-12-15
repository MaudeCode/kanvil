import { expect, it } from "vite-plus/test";
import { filterFieldLabels, filterFieldNames, ticketFilter } from "@kanvil/contracts";
import { fixedFilterChoices } from "./ticket-filters.ts";

it("offers agent readiness and eligibility independently in the filter menu with values the server accepts", () => {
  expect(filterFieldNames).toContain("automation");
  expect(filterFieldNames).toContain("eligibility");
  expect(filterFieldLabels.automation).toBe("Agent readiness");
  expect(filterFieldLabels.eligibility).toBe("Eligibility");
  const { automation, eligibility } = fixedFilterChoices();
  expect(automation).toEqual([
    { value: "ready", label: "Ready for agents" },
    { value: "manual", label: "Needs a person" },
  ]);
  expect(eligibility).toEqual([
    { value: "ready", label: "Ready to claim" },
    { value: "blocked", label: "Dependency blocked" },
    { value: "missing_requirements", label: "Missing requirements" },
    { value: "held", label: "Held" },
    { value: "claimed", label: "Actively claimed" },
    { value: "expired_claim", label: "Expired claim (recovery required)" },
  ]);
  for (const { value } of automation)
    expect(ticketFilter.parse({ automation: value }).automation).toBe(value);
  for (const { value } of eligibility)
    expect(ticketFilter.parse({ eligibility: value, automation: "manual" })).toMatchObject({
      eligibility: value,
      automation: "manual",
    });
});
