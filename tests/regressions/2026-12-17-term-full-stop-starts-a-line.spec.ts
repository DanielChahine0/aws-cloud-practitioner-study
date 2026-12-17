import { expect, test } from '../e2e/fixtures.ts';
import { failOnPageProblems } from '../e2e/helpers.ts';

failOnPageProblems();

// A glossary term is a button, which a line cannot break inside but can break right after, so on a desktop the full
// stop after "AWS Shared Responsibility Model" in this lesson's objectives began the next line alone.
test('the characters touching a glossary term stay on its line', async ({ page }) => {
  await page.goto('/#/m/05/l/subnets-security-groups-and-network-access-control-lists');
  await expect(page.locator('.prose button.term').first()).toBeVisible();
  const split = await page.evaluate(() => {
    const out: string[] = [];
    for (const button of document.querySelectorAll<HTMLElement>('.prose button.term')) {
      const next = button.nextSibling;
      const text = next?.textContent ?? '';
      if (next === null || text === '' || /^\s/.test(text)) continue;
      const range = document.createRange();
      range.setStart(next, 0);
      range.setEnd(next, 1);
      const char = range.getBoundingClientRect();
      const term = button.getBoundingClientRect();
      // The button's box is a full line tall, and a glyph on the same line sits inside it.
      const middle = (char.top + char.bottom) / 2;
      if (middle < term.top || middle > term.bottom) out.push(`${button.textContent}${text[0]}`);
    }
    return { split: out, glued: document.querySelectorAll('.prose .term-line').length };
  });
  expect(split.split).toEqual([]);
  expect(split.glued).toBeGreaterThan(0);
});
