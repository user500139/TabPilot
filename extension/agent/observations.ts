import type { PageObservation } from '../browser';

// Only the current browser lease can resolve live observation numbers.
export class Observations {
  private pages: { url: string; title: string; text: string; links: string[][]; labels: string[] }[] = [];

  observe(page: PageObservation) {
    // Archive text and link labels without executable refs, coordinates or pixels.
    const links: string[][] = [];
    let remaining = 7500;
    for (const { label, href } of page.controls) {
      if (!href) continue;
      const cost = JSON.stringify([label, href]).length + 1;
      if (cost > remaining) continue;
      links.push([label, href]);
      remaining -= cost;
    }
    const labels = [
      ...new Set(page.controls.map((c) => c.label).filter((label) => label && !page.text?.includes(label))),
    ]
      .slice(0, 60)
      .map((label) => label.slice(0, 120));
    const record = { url: page.url, title: page.title, text: page.text, links, labels };
    if (JSON.stringify(record) !== JSON.stringify(this.pages.at(-1))) this.pages.push(record);
    return this.pages.length;
  }

  read(id: unknown) {
    const page = typeof id === 'number' && Number.isInteger(id) && this.pages[id - 1];
    if (!page) throw new Error('观察编号不在本轮记录中');
    return page;
  }
}
