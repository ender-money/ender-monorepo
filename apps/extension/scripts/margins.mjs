/**
 * The space around what lights up, for the walks: it runs in the page (`page.evaluate(unevenMargins)`)
 * and gives a line for each fault. The light of a row keeps the same gap to each side of its card,
 * and to the card's top and bottom where the row is the first or the last part. The cards of Swap
 * do not touch, and the same space is between each two. A message does not touch the side of the
 * window, or the field or the card above it.
 */
export const unevenMargins = () => {
  const faults = [];
  const same = (a, b) => Math.abs(a - b) < 0.6;
  const at = (n) => Math.round(n * 10) / 10;
  for (const card of document.querySelectorAll('.card-list')) {
    if (!card.checkVisibility()) continue;
    const box = card.getBoundingClientRect();
    const line = card.clientLeft;
    for (const row of card.querySelectorAll(':scope > .row')) {
      const r = row.getBoundingClientRect();
      const left = r.left - box.left - line;
      const gaps = { right: box.right - line - r.right };
      if (row === card.firstElementChild) gaps.top = r.top - box.top - line;
      if (row === card.lastElementChild) gaps.bottom = box.bottom - line - r.bottom;
      const name = row.querySelector('.row-title')?.textContent;
      if (left < 4) faults.push(`the light of "${name}" is ${at(left)} px from the side of its card`);
      for (const [side, gap] of Object.entries(gaps)) if (!same(left, gap)) faults.push(`"${name}" has ${at(left)} px at its left and ${at(gap)} px at its ${side}`);
    }
  }
  const swap = [...document.querySelectorAll('[data-screen="swap"] .card-list')].filter((c) => c.checkVisibility()).map((c) => c.getBoundingClientRect());
  for (let i = 1; i < swap.length; i++) {
    const gap = swap[i].top - swap[i - 1].bottom;
    if (!same(gap, 8)) faults.push(`the cards ${i} and ${i + 1} of Swap have ${at(gap)} px between them, not 8`);
  }
  for (const message of document.querySelectorAll('.notice')) {
    if (!message.checkVisibility()) continue;
    const box = message.getBoundingClientRect();
    const name = message.querySelector('b')?.textContent ?? message.textContent;
    const side = Math.min(box.left, document.documentElement.clientWidth - box.right);
    if (side < 12) faults.push(`the message "${name}" is ${at(side)} px from the side of the window`);
    const above = (message.parentElement.matches('.form-problem') ? message.parentElement : message).previousElementSibling;
    const gap = above?.checkVisibility() ? box.top - above.getBoundingClientRect().bottom : 8;
    if (gap < 3.5) faults.push(`the message "${name}" is ${at(gap)} px below what is above it`);
  }
  return faults;
};
