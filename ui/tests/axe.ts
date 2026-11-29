import AxeBuilder from "@axe-core/playwright";
import { expect, type Page } from "@playwright/test";

/** Check the rendered document against axe's WCAG 2.2 A and AA rules. */
export async function expectNoAxeViolations(page: Page) {
  const { violations } = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
    .analyze();
  expect(violations).toEqual([]);
}
