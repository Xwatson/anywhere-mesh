const candidateSelector = [
  '.user-message', '.assistant-message', '.turn-fold-note', '.turn-notice', '.tool-step', '.ai-question-card',
].join(', ');

export class ThreadSearch {
  private hits: HTMLElement[] = [];
  private index = -1;
  private root: HTMLElement;
  private counter: HTMLElement;
  private unpin: () => void;

  constructor(root: HTMLElement, counter: HTMLElement, unpin: () => void) {
    this.root = root;
    this.counter = counter;
    this.unpin = unpin;
  }

  get count() { return this.hits.length; }

  clear() {
    for (const el of this.hits) el.classList.remove('thread-search-hit', 'thread-search-current');
    this.hits = [];
    this.index = -1;
    this.counter.textContent = '0 / 0';
  }

  match(query: string, keepPosition = false) {
    const previous = keepPosition ? this.index : 0;
    this.clear();
    const q = query.trim().toLocaleLowerCase();
    if (!q) return;
    for (const el of this.root.querySelectorAll<HTMLElement>(candidateSelector)) {
      if (!el.textContent?.toLocaleLowerCase().includes(q)) continue;
      el.classList.add('thread-search-hit');
      this.hits.push(el);
    }
    this.focus(Math.max(0, Math.min(previous, this.count - 1)));
  }

  move(step: number) { this.focus(this.index + step); }

  private focus(index: number) {
    if (!this.count) return;
    this.hits[this.index]?.classList.remove('thread-search-current');
    this.index = ((index % this.count) + this.count) % this.count;
    const target = this.hits[this.index]!;
    target.classList.add('thread-search-current');
    for (let el: HTMLElement | null = target; el && el !== this.root; el = el.parentElement) {
      if (el instanceof HTMLDetailsElement) el.open = true;
    }
    this.unpin();
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    target.scrollIntoView({ behavior: reduced ? 'auto' : 'smooth', block: 'center' });
    this.counter.textContent = (this.index + 1) + ' / ' + this.count;
  }
}
